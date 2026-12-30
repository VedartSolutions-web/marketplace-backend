import express from 'express';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { prisma } from '../db.js';
import { ApiError, asyncHandler } from '../lib/http.js';
import { requireAuth, requireAdmin, requireCompleteProfile } from '../lib/auth.js';
import { saveUploadedImage, uploadDir, publicUploadUrl } from '../lib/uploads.js';
import { getConnection, shopifyRequest } from '../lib/shopify.js';
import { sendBannerReviewedEmail, sendInBackground } from '../lib/mailer.js';
import { syncSellerCollectionInBackground } from '../lib/sellerCollection.js';

// A store banner that goes live, changes or comes down updates the banner on
// the seller's Shopify collection.
const touchesCollection = (before, after = null) =>
  before?.placement === 'store' || after?.placement === 'store';

/*
 * Seller banners for mechitrakar.com.
 *  - Sellers add banners for their store (vendor) page or a collection page.
 *  - An admin approves or rejects each one; editing sends it back for review.
 *  - The website reads approved banners from GET /api/public/banners.
 */
const MAX_BANNERS_PER_SELLER = 10;

const absolute = (p) => (p ? publicUploadUrl(p) : null);

export function mapBanner(b) {
  return {
    id: b.id,
    seller_id: b.sellerId,
    title: b.title,
    subtitle: b.subtitle || '',
    image_url: absolute(b.imagePath),
    image_path: b.imagePath,
    mobile_image_url: absolute(b.mobileImagePath),
    mobile_image_path: b.mobileImagePath || null,
    link_url: b.linkUrl || '',
    placement: b.placement,
    collection_handle: b.collectionHandle || '',
    collection_title: b.collectionTitle || '',
    status: b.status,
    rejection_reason: b.rejectionReason || null,
    starts_at: b.startsAt,
    ends_at: b.endsAt,
    sort_order: b.sortOrder,
    reviewed_at: b.reviewedAt,
    created_at: b.createdAt,
    updated_at: b.updatedAt,
    ...(b.seller ? { seller_name: b.seller.profile?.businessName || b.seller.name, seller_email: b.seller.email } : {}),
  };
}

/** Only images this server stored in /uploads/banners/ may be used. */
function ownBannerImage(value, label, required) {
  const p = String(value || '').trim();
  if (!p) {
    if (required) throw new ApiError(400, `Upload the ${label}.`, 'VALIDATION');
    return null;
  }
  let rel = p.startsWith('http') ? (() => { try { return new URL(p).pathname; } catch { return ''; } })() : p;
  if (rel.startsWith('/api/uploads/')) rel = rel.slice(4);
  if (!/^\/uploads\/banners\/[A-Za-z0-9._-]+$/.test(rel)) throw new ApiError(400, `The ${label} must be uploaded here.`, 'VALIDATION');
  if (!existsSync(path.join(uploadDir, rel.slice('/uploads/'.length)))) {
    throw new ApiError(400, `The ${label} could not be found. Upload it again.`, 'VALIDATION');
  }
  return rel;
}

/**
 * A seller banner is just images now: it goes on the seller's own collection
 * page on mechitrakar.com (made automatically for every approved seller), as
 * that collection's banner metafields. No title, link or dates are asked for;
 * the business name is used as the image description.
 */
async function parseBanner(body = {}, sellerId) {
  const profile = await prisma.sellerProfile.findUnique({
    where: { userId: sellerId },
    select: { businessName: true },
  });
  const title = String(profile?.businessName || 'Store banner').trim().slice(0, 80);
  return {
    title,
    subtitle: null,
    imagePath: ownBannerImage(body.image_path || body.image_url, 'banner image', true),
    mobileImagePath: ownBannerImage(body.mobile_image_path || body.mobile_image_url, 'mobile image', false),
    linkUrl: null,
    placement: 'store',
    collectionHandle: null,
    collectionTitle: null,
    startsAt: null,
    endsAt: null,
  };
}

// ----------------------------------------------------------------- seller
export const sellerBanners = express.Router();
sellerBanners.use(requireAuth, requireCompleteProfile);

sellerBanners.get(
  '/',
  asyncHandler(async (req, res) => {
    const rows = await prisma.banner.findMany({
      where: { sellerId: req.user.id },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
    });
    res.json({ banners: rows.map(mapBanner), limit: MAX_BANNERS_PER_SELLER });
  }),
);

sellerBanners.post(
  '/image',
  asyncHandler(async (req, res) => {
    const saved = await saveUploadedImage({ data: req.body?.data, folder: 'banners' });
    res.status(201).json({ url: saved.url, path: saved.path });
  }),
);

// Collections on the store, for the "show on collection" choice.
let collectionCache = { at: 0, list: [] };
sellerBanners.get(
  '/collections',
  asyncHandler(async (_req, res) => {
    if (Date.now() - collectionCache.at < 10 * 60 * 1000) return res.json({ collections: collectionCache.list });
    const connection = await getConnection().catch(() => null);
    if (!connection) return res.json({ collections: [], configured: false });
    try {
      const data = await shopifyRequest(
        connection,
        `query Collections { collections(first: 250, sortKey: TITLE) { nodes { handle title } } }`,
      );
      const list = (data.collections?.nodes || []).map((c) => ({ handle: c.handle, title: c.title }));
      collectionCache = { at: Date.now(), list };
      res.json({ collections: list });
    } catch (err) {
      res.json({ collections: [], error: err.message });
    }
  }),
);

sellerBanners.post(
  '/',
  asyncHandler(async (req, res) => {
    const count = await prisma.banner.count({ where: { sellerId: req.user.id } });
    if (count >= MAX_BANNERS_PER_SELLER) {
      throw new ApiError(400, `You can have up to ${MAX_BANNERS_PER_SELLER} banners. Delete one to add another.`, 'LIMIT');
    }
    const data = await parseBanner(req.body, req.user.id);
    const row = await prisma.banner.create({ data: { ...data, sellerId: req.user.id, status: 'pending' } });
    res.status(201).json({ banner: mapBanner(row) });
  }),
);

const ownBanner = async (req) => {
  const id = Number(req.params.id);
  const row = Number.isInteger(id) ? await prisma.banner.findFirst({ where: { id, sellerId: req.user.id } }) : null;
  if (!row) throw new ApiError(404, 'Banner not found.', 'NOT_FOUND');
  return row;
};

sellerBanners.put(
  '/:id',
  asyncHandler(async (req, res) => {
    const before = await ownBanner(req);
    const data = await parseBanner(req.body, req.user.id);
    // Any change goes back to the admin for review.
    const row = await prisma.banner.update({
      where: { id: Number(req.params.id) },
      data: { ...data, status: 'pending', rejectionReason: null, reviewedAt: null },
    });
    if (before.status === 'approved' && touchesCollection(before, row)) syncSellerCollectionInBackground(req.user.id, 'banner edited');
    res.json({ banner: mapBanner(row) });
  }),
);

sellerBanners.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const row = await ownBanner(req);
    await prisma.banner.delete({ where: { id: row.id } });
    if (row.status === 'approved' && touchesCollection(row)) syncSellerCollectionInBackground(req.user.id, 'banner deleted');
    res.json({ deleted: true });
  }),
);

// ------------------------------------------------------------------ admin
export const adminBanners = express.Router();
adminBanners.use(requireAuth, requireAdmin);

const withSeller = { seller: { select: { name: true, email: true, profile: { select: { businessName: true } } } } };

adminBanners.get(
  '/',
  asyncHandler(async (req, res) => {
    const status = ['pending', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : undefined;
    const [rows, counts] = await Promise.all([
      prisma.banner.findMany({
        where: status ? { status } : {},
        include: withSeller,
        orderBy: [{ updatedAt: 'desc' }],
        take: 300,
      }),
      prisma.banner.groupBy({ by: ['status'], _count: { _all: true } }),
    ]);
    res.json({
      banners: rows.map(mapBanner),
      counts: Object.fromEntries(counts.map((c) => [c.status, c._count._all])),
    });
  }),
);

async function review(req, status, reason = null) {
  const id = Number(req.params.id);
  const row = Number.isInteger(id) ? await prisma.banner.findUnique({ where: { id }, include: withSeller }) : null;
  if (!row) throw new ApiError(404, 'Banner not found.', 'NOT_FOUND');
  const saved = await prisma.banner.update({
    where: { id },
    data: { status, rejectionReason: reason, reviewedAt: new Date() },
    include: withSeller,
  });
  if (touchesCollection(row) && (status === 'approved' || row.status === 'approved')) {
    syncSellerCollectionInBackground(row.sellerId, `banner ${status}`);
  }
  if (row.seller?.email) {
    sendInBackground(
      sendBannerReviewedEmail({ to: row.seller.email, name: row.seller.name, title: row.title, approved: status === 'approved', reason }),
    );
  }
  return saved;
}

adminBanners.post(
  '/:id/approve',
  asyncHandler(async (req, res) => {
    res.json({ banner: mapBanner(await review(req, 'approved')) });
  }),
);

adminBanners.post(
  '/:id/reject',
  asyncHandler(async (req, res) => {
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 5) throw new ApiError(400, 'Write the reason for rejection (at least 5 characters).', 'VALIDATION');
    res.json({ banner: mapBanner(await review(req, 'rejected', reason.slice(0, 1000))) });
  }),
);

// ----------------------------------------------------------------- public
// Read by mechitrakar.com (the Shopify theme). Approved banners only, within
// their dates; no personal data. Any site may read it.
export const publicBanners = express.Router();

publicBanners.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  return next();
});

publicBanners.get(
  '/',
  asyncHandler(async (req, res) => {
    const handle = String(req.query.collection || '').trim().toLowerCase().slice(0, 100);
    const vendor = String(req.query.vendor || '').trim().slice(0, 120);
    if (!handle && !vendor) return res.json({ banners: [] });

    const now = new Date();
    const live = {
      status: 'approved',
      AND: [{ OR: [{ startsAt: null }, { startsAt: { lte: now } }] }, { OR: [{ endsAt: null }, { endsAt: { gt: now } }] }],
    };
    let where;
    if (vendor) {
      // A seller's store page on Shopify is their vendor (brand) name.
      const sellers = await prisma.user.findMany({
        where: {
          role: 'seller',
          OR: [
            { products: { some: { vendor: { equals: vendor, mode: 'insensitive' } } } },
            { profile: { businessName: { equals: vendor, mode: 'insensitive' } } },
          ],
        },
        select: { id: true },
        take: 5,
      });
      if (!sellers.length) return res.json({ banners: [] });
      where = { ...live, placement: 'store', sellerId: { in: sellers.map((s) => s.id) } };
    } else {
      where = { ...live, placement: 'collection', collectionHandle: handle };
    }
    const rows = await prisma.banner.findMany({ where, orderBy: [{ sortOrder: 'asc' }, { reviewedAt: 'desc' }], take: 8 });
    res.set('Cache-Control', 'public, max-age=300');
    res.json({
      banners: rows.map((b) => ({
        id: b.id,
        title: b.title,
        subtitle: b.subtitle || '',
        image_url: absolute(b.imagePath),
        mobile_image_url: absolute(b.mobileImagePath) || absolute(b.imagePath),
        link_url: b.linkUrl || null,
      })),
    });
  }),
);