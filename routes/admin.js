import express from 'express';
import { prisma, num, round2, withTransaction } from '../db.js';
import { asyncHandler, ApiError } from '../lib/http.js';
import { requireAuth, requireAdmin, signImpersonationToken, IMPERSONATION_TTL } from '../lib/auth.js';
import {
  ORDER_STATUSES,
  PAYMENT_STATUSES,
  updateOrderStatus,
  updatePaymentStatus,
  parseTracking,
  saveTracking,
  loadSettings,
  payoutReleaseDate,
  DEFAULT_RETURN_DAYS,
} from '../lib/orders.js';
import { fetchOrders, fetchOrderById, attachEvents } from '../lib/orderQueries.js';
import { adminDashboard, adminAnalytics } from '../lib/dashboard.js';
import { mapProduct } from '../lib/products.js';
import { pushOrderStatusToShopify } from '../lib/shopifyFulfillment.js';
import { sendPayoutEmail, sendProductRejectedEmail, sendInBackground } from '../lib/mailer.js';
import { sendSellerDocument, deleteSellerDocument, DOCUMENT_KINDS } from '../lib/documents.js';
import { mapHsn, parseHsn } from '../lib/hsn.js';
import { mapProductType, parseProductType, parseRate, CURRENT_GST_RATES } from '../lib/productTypes.js';
import { defaultsForCategory } from '../lib/productTypeDefaults.js';
import { ensureCatalogDefaults } from '../lib/catalogDefaults.js';
import { syncSellerCollection } from '../lib/sellerCollection.js';
import { collectionInfo } from '../lib/profile.js';
import { verificationInfo } from '../lib/gstin.js';
import { getConnection, deleteProduct, logSync } from '../lib/shopify.js';

const router = express.Router();
router.use(requireAuth, requireAdmin);

router.get(
  '/dashboard',
  asyncHandler(async (req, res) => {
    const sellerId = Number(req.query.seller) || null;
    const [base, analytics, sellerList] = await Promise.all([
      adminDashboard(),
      adminAnalytics({ from: req.query.from, to: req.query.to, sellerId }),
      prisma.user.findMany({
        where: { role: 'seller' },
        select: { id: true, name: true, profile: { select: { businessName: true } } },
        orderBy: { name: 'asc' },
      }),
    ]);
    res.json({
      ...base,
      analytics,
      sellers: sellerList.map((s) => ({ id: s.id, name: s.profile?.businessName || s.name })),
    });
  }),
);

router.get(
  '/orders',
  asyncHandler(async (req, res) => {
    const { status = 'all', fulfillment = 'all', source = 'all', search = '' } = req.query;
    const orders = await fetchOrders({ status, fulfillment, source, search });
    await attachEvents(orders);
    res.json({ orders });
  }),
);

router.patch(
  '/orders/:id/status',
  asyncHandler(async (req, res) => {
    const { status, note } = req.body || {};
    if (!ORDER_STATUSES.includes(status)) {
      throw new ApiError(400, 'Choose a valid order status.', 'INVALID_STATUS');
    }
    const tracking = status === 'shipped' ? parseTracking(req.body) : null;
    const orderId = Number(req.params.id);
    if (!Number.isInteger(orderId)) throw new ApiError(404, 'Order not found.', 'NOT_FOUND');
    await updateOrderStatus({
      orderId,
      status,
      note: tracking
        ? `Shipped via ${tracking.carrier}, tracking ${tracking.number}.`
        : typeof note === 'string' ? note.slice(0, 300) : undefined,
      actor: `admin:${req.user.id}`,
      // Admin only runs Mechitrakar-fulfilled orders; sellers manage their own.
      allowedFulfillment: 'mechitrakar',
    });
    await saveTracking({ orderId, tracking });
    const shopify = await pushOrderStatusToShopify({
      orderId,
      status,
      actor: `admin:${req.user.id}`,
    });
    res.json({ ok: true, status, order: await fetchOrderById(orderId), shopify_sync: shopify });
  }),
);

/** Admin marks payment state (e.g. a COD order once cash is collected). */
router.patch(
  '/orders/:id/payment',
  asyncHandler(async (req, res) => {
    const { payment_status: paymentStatus } = req.body || {};
    if (!PAYMENT_STATUSES.includes(paymentStatus)) {
      throw new ApiError(400, 'Choose a valid payment status.', 'INVALID_PAYMENT_STATUS');
    }
    const orderId = Number(req.params.id);
    if (!Number.isInteger(orderId)) throw new ApiError(404, 'Order not found.', 'NOT_FOUND');
    await updatePaymentStatus({ orderId, paymentStatus, actor: `admin:${req.user.id}` });
    res.json({ ok: true, order: await fetchOrderById(orderId) });
  }),
);

// ---- HSN code list (platform list + what sellers added themselves) ----------
router.get(
  '/hsn',
  asyncHandler(async (_req, res) => {
    const rows = await prisma.hsnCode.findMany({
      include: { seller: { select: { name: true } } },
      orderBy: [{ sellerId: { sort: 'asc', nulls: 'first' } }, { code: 'asc' }],
    });
    res.json({ hsn: rows.map(mapHsn) });
  }),
);

async function ensureFreeCode(code, ignoreId = null) {
  const clash = await prisma.hsnCode.findFirst({
    where: { code, sellerId: null, ...(ignoreId ? { id: { not: ignoreId } } : {}) },
  });
  if (clash) throw new ApiError(409, `HSN ${code} is already on the platform list.`, 'DUPLICATE_HSN');
}

router.post(
  '/hsn',
  asyncHandler(async (req, res) => {
    const data = parseHsn(req.body);
    await ensureFreeCode(data.code);
    const row = await prisma.hsnCode.create({ data: { ...data, sellerId: null } });
    res.status(201).json({ hsn: mapHsn(row) });
  }),
);

// Paste many at once: one per line as  code, rate, description
router.post(
  '/hsn/bulk',
  asyncHandler(async (req, res) => {
    const lines = String(req.body?.text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) throw new ApiError(400, 'Paste at least one line: code, rate, description.', 'EMPTY');
    if (lines.length > 2000) throw new ApiError(400, 'Add at most 2000 lines at a time.', 'TOO_MANY');
    let created = 0;
    const errors = [];
    for (const [index, line] of lines.entries()) {
      const match = line.match(/^([\d\s]+?)\s*[,;\t]\s*(\d+(?:\.\d+)?)\s*%?\s*[,;\t]\s*(.+)$/);
      if (!match) {
        errors.push({ line: index + 1, message: 'Use: code, rate, description' });
        continue;
      }
      try {
        const data = parseHsn({ code: match[1], gst_rate: match[2], description: match[3] });
        await ensureFreeCode(data.code);
        await prisma.hsnCode.create({ data: { ...data, sellerId: null } });
        created += 1;
      } catch (err) {
        errors.push({ line: index + 1, message: err.message });
      }
    }
    res.status(created ? 201 : 400).json({ ok: created > 0, created, errors });
  }),
);

router.put(
  '/hsn/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const existing = Number.isInteger(id) ? await prisma.hsnCode.findUnique({ where: { id } }) : null;
    if (!existing) throw new ApiError(404, 'HSN code not found.', 'NOT_FOUND');
    const data = parseHsn({
      code: req.body.code ?? existing.code,
      description: req.body.description ?? existing.description,
      gst_rate: req.body.gst_rate ?? existing.gstRate,
    });
    const patch = { ...data };
    if (typeof req.body.active === 'boolean') patch.active = req.body.active;
    // Promote a seller-added entry to the platform list.
    if (req.body.platform === true && existing.sellerId !== null) {
      await ensureFreeCode(data.code, id);
      patch.sellerId = null;
    } else if (existing.sellerId === null) {
      await ensureFreeCode(data.code, id);
    }
    const row = await prisma.hsnCode.update({
      where: { id },
      data: patch,
      include: { seller: { select: { name: true } } },
    });
    res.json({ hsn: mapHsn(row) });
  }),
);

router.delete(
  '/hsn/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const existing = Number.isInteger(id) ? await prisma.hsnCode.findUnique({ where: { id } }) : null;
    if (!existing) throw new ApiError(404, 'HSN code not found.', 'NOT_FOUND');
    await prisma.hsnCode.delete({ where: { id } });
    res.json({ ok: true });
  }),
);

// ---- Product types: what a product is inside a category, with its HSN + GST --
router.get(
  '/product-types',
  asyncHandler(async (_req, res) => {
    const [rows, categories] = await Promise.all([
      prisma.productType.findMany({
        include: { category: { select: { name: true } }, _count: { select: { products: true } } },
        orderBy: [{ categoryId: 'asc' }, { sortOrder: 'asc' }, { name: 'asc' }],
      }),
      prisma.category.findMany({ orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] }),
    ]);
    res.json({
      product_types: rows.map(mapProductType),
      categories: categories.map((c) => ({
        id: c.id,
        name: c.name,
        gst_rate: num(c.gstRate),
        has_defaults: defaultsForCategory(c.name).length > 0,
      })),
      gst_rates: CURRENT_GST_RATES,
    });
  }),
);

router.post(
  '/product-types',
  asyncHandler(async (req, res) => {
    const data = await parseProductType(req.body || {});
    const row = await prisma.productType.create({ data, include: { category: { select: { name: true } } } });
    res.status(201).json({ product_type: mapProductType(row) });
  }),
);

// Adds the starter list (lib/productTypeDefaults.js) to categories whose names
// match. Existing types with the same name are left alone.
router.post(
  '/product-types/load-defaults',
  asyncHandler(async (_req, res) => {
    const result = await ensureCatalogDefaults({ log: false });
    res.json({
      ok: true,
      created: result.productTypes,
      hsn_created: result.hsnCodes,
      categories_without_list: result.categoriesWithoutList,
    });
  }),
);

router.put(
  '/product-types/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const existing = Number.isInteger(id) ? await prisma.productType.findUnique({ where: { id } }) : null;
    if (!existing) throw new ApiError(404, 'Product type not found.', 'NOT_FOUND');
    const data = await parseProductType(req.body || {}, existing);
    const row = await prisma.productType.update({
      where: { id },
      data,
      include: { category: { select: { name: true } }, _count: { select: { products: true } } },
    });
    // Existing products keep the HSN and rate they were saved with; they pick
    // up the new values the next time the seller saves them.
    res.json({ product_type: mapProductType(row) });
  }),
);

router.delete(
  '/product-types/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const existing = Number.isInteger(id)
      ? await prisma.productType.findUnique({ where: { id }, include: { _count: { select: { products: true } } } })
      : null;
    if (!existing) throw new ApiError(404, 'Product type not found.', 'NOT_FOUND');
    if (existing._count.products > 0) {
      throw new ApiError(
        409,
        `${existing._count.products} product(s) use “${existing.name}”. Hide it instead, so those products keep their HSN.`,
        'PRODUCT_TYPE_IN_USE',
      );
    }
    await prisma.productType.delete({ where: { id } });
    res.json({ ok: true });
  }),
);

// Category default GST rate (used when a product has no product type).
router.put(
  '/categories/:id/gst',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const existing = Number.isInteger(id) ? await prisma.category.findUnique({ where: { id } }) : null;
    if (!existing) throw new ApiError(404, 'Category not found.', 'NOT_FOUND');
    const rate = parseRate(req.body?.gst_rate);
    const row = await prisma.category.update({ where: { id }, data: { gstRate: rate } });
    res.json({ category: { id: row.id, name: row.name, gst_rate: num(row.gstRate) } });
  }),
);

// KYC documents of any seller (admin only).
router.get(
  '/sellers/:id/documents/:kind',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const kind = req.params.kind;
    if (!Number.isInteger(id) || !DOCUMENT_KINDS.includes(kind)) {
      throw new ApiError(404, 'Document not found.', 'NOT_FOUND');
    }
    const profile = await prisma.sellerProfile.findUnique({ where: { userId: id } });
    const relative = kind === 'pan' ? profile?.panDocPath : profile?.gstDocPath;
    if (!relative) throw new ApiError(404, 'No document uploaded.', 'NOT_FOUND');
    await sendSellerDocument(res, { relative, name: kind === 'pan' ? profile.panDocName : profile.gstDocName });
  }),
);

router.get(
  '/sellers',
  asyncHandler(async (_req, res) => {
    const users = await prisma.user.findMany({
      where: { role: 'seller' },
      orderBy: [{ createdAt: 'desc' }],
      include: { profile: true },
    });

    const since30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const sellers = await Promise.all(
      users.map(async (user) => {
        const live = { sellerId: user.id, order: { status: { notIn: ['cancelled', 'returned'] } } };
        const [products, orders, earnings, recent, pending] = await Promise.all([
          prisma.product.count({ where: { sellerId: user.id, status: { not: 'archived' } } }),
          prisma.order.count({ where: { items: { some: { sellerId: user.id } } } }),
          prisma.orderItem.aggregate({
            where: live,
            _sum: { sellerPayout: true, lineSubtotal: true, taxAmount: true },
          }),
          prisma.orderItem.aggregate({
            where: { ...live, order: { ...live.order, placedAt: { gte: since30 } } },
            _sum: { sellerPayout: true, lineSubtotal: true, taxAmount: true },
          }),
          prisma.payout.aggregate({ where: { sellerId: user.id, status: 'available' }, _sum: { amount: true } }),
        ]);
        const sales = (agg) => round2(num(agg?._sum?.lineSubtotal) + num(agg?._sum?.taxAmount));
        return {
          id: user.id,
          name: user.name,
          email: user.email,
          created_at: user.createdAt,
          email_verified_at: user.emailVerifiedAt,
          profile_status: user.profile?.status || 'pending',
          business_name: user.profile?.businessName || null,
          business_type: user.profile?.businessType || null,
          gstin: user.profile?.gstin || null,
          pan: user.profile?.pan || null,
          has_pan_document: Boolean(user.profile?.panDocPath),
          has_gst_document: Boolean(user.profile?.gstDocPath),
          gst_verification: user.profile ? verificationInfo(user.profile) : null,
          seller_phone: user.profile?.sellerPhone || null,
          shipping_mode: user.profile?.shippingMode || 'seller',
          business_city: user.profile?.businessCity || null,
          business_state: user.profile?.businessState || null,
          packing_kit_requested: user.profile?.packingKitRequested || false,
          completed_at: user.profile?.completedAt || null,
          shopify_collection: user.profile ? collectionInfo(user.profile) : null,
          products,
          orders,
          net_earnings: num(earnings._sum.sellerPayout),
          earnings_30d: num(recent?._sum?.sellerPayout),
          sales_all: sales(earnings),
          sales_30d: sales(recent),
          pending_payout: num(pending?._sum?.amount),
          last_active_at: user.lastActiveAt || null,
        };
      }),
    );

    res.json({ sellers });
  }),
);

/**
 * Make (or refresh) the seller's collection on mechitrakar.com: a smart
 * collection of their vendor's products with logo, banner and description
 * metafields. Normally runs by itself when a seller is approved.
 */
router.post(
  '/sellers/shopify-collections',
  asyncHandler(async (req, res) => {
    const onlyMissing = req.body?.only_missing !== false;
    const profiles = await prisma.sellerProfile.findMany({
      where: {
        status: 'complete',
        user: { role: 'seller' },
        ...(onlyMissing ? { shopifyCollectionId: null } : {}),
      },
      select: { userId: true, businessName: true },
      orderBy: { completedAt: 'asc' },
      take: 50,
    });
    const results = [];
    for (const p of profiles) {
      try {
        const r = await syncSellerCollection(p.userId);
        results.push({ seller_id: p.userId, ok: true, created: r.created, handle: r.collection.handle });
      } catch (err) {
        results.push({ seller_id: p.userId, ok: false, error: err.message });
      }
    }
    res.json({ results, done: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length });
  }),
);

router.post(
  '/sellers/:id/shopify-collection',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new ApiError(404, 'Seller not found.', 'NOT_FOUND');
    const result = await syncSellerCollection(id);
    const profile = await prisma.sellerProfile.findUnique({ where: { userId: id } });
    res.json({ ...result, shopify_collection: collectionInfo(profile) });
  }),
);

/**
 * Open the seller's panel as that seller. The admin's own session stays in
 * their browser and "Back to admin" returns to it. The seller session lasts
 * 2 hours and is marked as the admin's, so bank details cannot be changed in it.
 */
router.post(
  '/sellers/:id/login-as',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const seller = Number.isInteger(id)
      ? await prisma.user.findUnique({ where: { id }, include: { profile: { select: { status: true } } } })
      : null;
    if (!seller || seller.role !== 'seller') throw new ApiError(404, 'Seller not found.', 'NOT_FOUND');
    if (seller.profile?.status === 'removed') {
      throw new ApiError(409, 'This seller account is closed. Restore it first.', 'ACCOUNT_REMOVED');
    }
    console.log(`[admin] ${req.user.email} signed in as seller ${seller.email} (#${seller.id})`);
    res.json({
      token: signImpersonationToken(seller, req.user),
      expires_in: IMPERSONATION_TTL,
      seller: { id: seller.id, name: seller.name, email: seller.email },
    });
  }),
);

/**
 * Remove a seller.
 *  - No orders and no payouts: the account is deleted for good (profile,
 *    products, KYC files), so the email can register again.
 *  - Otherwise the account is closed instead: deleting it would also delete
 *    their lines in customers' orders and their payout records. A closed
 *    seller cannot sign in, their products are archived, order history and
 *    payouts stay, and an admin can restore the account.
 * Either way their listings are removed from Shopify first; if that fails
 * nothing here changes, so no listing stays live without a seller.
 */
router.delete(
  '/sellers/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const user = Number.isInteger(id)
      ? await prisma.user.findUnique({ where: { id }, include: { profile: true } })
      : null;
    if (!user || user.role !== 'seller') throw new ApiError(404, 'Seller not found.', 'NOT_FOUND');

    const [orderItems, payouts] = await Promise.all([
      prisma.orderItem.count({ where: { sellerId: id } }),
      prisma.payout.count({ where: { sellerId: id } }),
    ]);

    // 1. Take their listings off Shopify.
    const listed = await prisma.product.findMany({
      where: { sellerId: id, shopifyProductId: { not: null } },
      select: { shopifyProductId: true, title: true },
      distinct: ['shopifyProductId'],
    });
    if (listed.length) {
      const connection = await getConnection();
      if (connection) {
        for (const p of listed) {
          try {
            await deleteProduct(connection, p.shopifyProductId);
          } catch (err) {
            if (!/not found|does not exist/i.test(err.message)) {
              throw new ApiError(
                502,
                `“${p.title}” could not be removed from Marketplace, so the seller was not removed: ${err.message}`,
                'SHOPIFY_DELETE_FAILED',
              );
            }
          }
          await prisma.product.updateMany({
            where: { sellerId: id, shopifyProductId: p.shopifyProductId },
            data: { shopifyProductId: null, shopifyVariantId: null, shopifyPublishedAt: null },
          });
        }
        await logSync('product_push', { updated: listed.length }, `Removed ${listed.length} listing(s) of seller ${user.email} from Marketplace.`);
      }
    }

    // 2a. Never sold anything: delete the account.
    if (!orderItems && !payouts) {
      const files = [user.profile?.panDocPath, user.profile?.gstDocPath].filter(Boolean);
      await prisma.user.delete({ where: { id } }); // cascades: profile, products, OTPs, own HSN codes
      await Promise.all(files.map((f) => deleteSellerDocument(f).catch(() => {})));
      return res.json({ ok: true, result: 'deleted' });
    }

    // 2b. Has orders: close the account and keep the history.
    await withTransaction(async (tx) => {
      await tx.product.updateMany({ where: { sellerId: id }, data: { status: 'archived' } });
      await tx.sellerProfile.upsert({
        where: { userId: id },
        create: { userId: id, status: 'removed' },
        update: { status: 'removed' },
      });
    });
    res.json({ ok: true, result: 'closed', order_lines: orderItems, payouts });
  }),
);

// Re-open a closed seller account. Their products stay archived until they
// bring them back themselves.
router.post(
  '/sellers/:id/restore',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const profile = Number.isInteger(id) ? await prisma.sellerProfile.findUnique({ where: { userId: id } }) : null;
    if (!profile || profile.status !== 'removed') throw new ApiError(404, 'No removed seller with that id.', 'NOT_FOUND');
    await prisma.sellerProfile.update({
      where: { userId: id },
      data: { status: profile.completedAt ? 'complete' : 'pending' },
    });
    res.json({ ok: true });
  }),
);

/**
 * Admin catalogue: every seller product in one list, with the seller behind it
 * and its Shopify state, so listings can be reviewed and published one by one.
 */
router.get(
  '/products',
  asyncHandler(async (req, res) => {
    const { search = '', seller = 'all', shopify = 'all', status = 'all' } = req.query;
    const where = {};

    const term = String(search || '').trim();
    if (term) {
      where.OR = [
        { title: { contains: term, mode: 'insensitive' } },
        { sku: { contains: term, mode: 'insensitive' } },
        { vendor: { contains: term, mode: 'insensitive' } },
      ];
    }
    if (seller !== 'all' && Number.isInteger(Number(seller))) where.sellerId = Number(seller);
    if (status !== 'all') where.status = String(status);
    // `waiting` = created in Shopify but not on a sales channel yet.
    if (shopify === 'live') {
      where.shopifyProductId = { not: null };
      where.shopifyPublishedAt = { not: null };
    } else if (shopify === 'waiting') {
      where.shopifyProductId = { not: null };
      where.shopifyPublishedAt = null;
      where.rejectedAt = null;
    } else if (shopify === 'none') {
      where.shopifyProductId = null;
      where.rejectedAt = null;
    } else if (shopify === 'rejected') {
      where.rejectedAt = { not: null };
    }

    const [products, sellers] = await Promise.all([
      prisma.product.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        include: {
          category: { select: { name: true } },
          seller: {
            select: {
              id: true,
              name: true,
              email: true,
              profile: { select: { businessName: true } },
            },
          },
        },
      }),
      prisma.user.findMany({
        where: { role: 'seller' },
        orderBy: [{ name: 'asc' }],
        select: { id: true, name: true, profile: { select: { businessName: true } } },
      }),
    ]);

    res.json({
      products: products.map((product) => ({
        ...mapProduct(product),
        seller_name: product.seller?.profile?.businessName || product.seller?.name || null,
        seller_email: product.seller?.email || null,
      })),
      sellers: sellers.map((user) => ({
        id: user.id,
        name: user.profile?.businessName || user.name,
      })),
    });
  }),
);

/**
 * Reject a listing (all variants of one product) with a reason. The seller
 * sees the reason in their product list and gets it by email; saving the
 * product again sends it back to review. Live listings are not rejected here:
 * unpublish them in Shopify first.
 */
router.post(
  '/products/reject',
  asyncHandler(async (req, res) => {
    const ids = [...new Set((Array.isArray(req.body?.product_ids) ? req.body.product_ids : []).map(Number))].filter(
      (id) => Number.isInteger(id) && id > 0,
    );
    if (!ids.length || ids.length > 100) throw new ApiError(400, 'Choose the product to reject.', 'VALIDATION');
    const reason = String(req.body?.reason ?? '').trim();
    if (reason.length < 5) throw new ApiError(400, 'Write the reason for rejection (at least 5 characters).', 'VALIDATION');
    if (reason.length > 1000) throw new ApiError(400, 'Keep the reason under 1000 characters.', 'VALIDATION');

    const products = await prisma.product.findMany({
      where: { id: { in: ids } },
      include: { seller: { select: { email: true, name: true } } },
      orderBy: { id: 'asc' },
    });
    if (products.length !== ids.length) throw new ApiError(404, 'Product not found.', 'NOT_FOUND');
    if (new Set(products.map((p) => p.sellerId)).size > 1) {
      throw new ApiError(400, 'Reject one seller’s product at a time.', 'VALIDATION');
    }
    if (products.some((p) => p.shopifyPublishedAt)) {
      throw new ApiError(
        409,
        'This product is already live on the sales channel. Unpublish it in Marketplace before rejecting it.',
        'ALREADY_LIVE',
      );
    }

    const rejectedAt = new Date();
    await prisma.product.updateMany({
      where: { id: { in: ids } },
      data: { rejectedAt, rejectionReason: reason },
    });

    const lead = products[0];
    const title = String(lead.title).split(' - ')[0];
    if (lead.seller?.email) {
      sendInBackground(
        sendProductRejectedEmail({
          to: lead.seller.email,
          name: lead.seller.name,
          title,
          sku: products.length === 1 ? lead.sku : null,
          reason,
        }),
      );
    }

    res.json({ rejected: ids.length, rejected_at: rejectedAt, emailed: Boolean(lead.seller?.email) });
  }),
);

router.get(
  '/payouts',
  asyncHandler(async (_req, res) => {
    const [groups, payouts] = await Promise.all([
      prisma.payout.groupBy({ by: ['status'], _sum: { amount: true } }),
      prisma.payout.findMany({
        orderBy: [{ createdAt: 'desc' }],
        include: {
          order: { select: { orderNumber: true } },
          orderItem: { select: { title: true, sku: true, quantity: true } },
          seller: { select: { name: true, email: true } },
        },
      }),
    ]);

    const sum = (status) => num(groups.find((group) => group.status === status)?._sum.amount);

    res.json({
      summary: { available: sum('available'), paid: sum('paid'), processing: sum('processing') },
      payouts: payouts.map((payout) => ({
        id: payout.id,
        seller_id: payout.sellerId,
        order_id: payout.orderId,
        order_item_id: payout.orderItemId,
        amount: num(payout.amount),
        status: payout.status,
        reference: payout.reference,
        paid_at: payout.paidAt,
        created_at: payout.createdAt,
        order_number: payout.order.orderNumber,
        title: payout.orderItem.title,
        sku: payout.orderItem.sku,
        quantity: payout.orderItem.quantity,
        seller_name: payout.seller.name,
        seller_email: payout.seller.email,
      })),
    });
  }),
);


router.patch(
  '/payouts/:id/pay',
  asyncHandler(async (req, res) => {
    const { reference, override_hold: overrideHold } = req.body || {};
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new ApiError(404, 'Payout not found.', 'NOT_FOUND');

    const existing = await prisma.payout.findUnique({ where: { id } });
    if (!existing) throw new ApiError(404, 'Payout not found.', 'NOT_FOUND');
    if (existing.status !== 'available' && existing.status !== 'processing') {
      throw new ApiError(
        409,
        existing.status === 'paid' ? 'This payout is already paid.' : `A ${existing.status} payout cannot be paid.`,
        'PAYOUT_NOT_PAYABLE',
      );
    }
    // Payouts are released after the return period + 2 working days from
    // delivery (the payout row is created at delivery).
    const { return_period_days: returnDays } = await loadSettings();
    const releaseAt = payoutReleaseDate(existing.createdAt, returnDays);
    if (releaseAt > new Date() && overrideHold !== true) {
      throw new ApiError(
        409,
        `This payout is on hold until ${releaseAt.toLocaleDateString('en-IN')} (${returnDays}-day return period + 2 working days after delivery).`,
        'PAYOUT_ON_HOLD',
        { release_at: releaseAt },
      );
    }

    // Atomic: only one request can flip an unpaid payout to paid.
    const claimed = await prisma.payout.updateMany({
      where: { id, status: { in: ['available', 'processing'] } },
      data: {
        status: 'paid',
        paidAt: new Date(),
        reference: reference ? String(reference).slice(0, 120) : null,
      },
    });
    if (claimed.count === 0) {
      throw new ApiError(409, 'This payout was just updated by someone else.', 'PAYOUT_CONFLICT');
    }
    console.log(`[payout] #${id} marked paid by admin:${req.user.id}${overrideHold ? ' (hold overridden)' : ''}`);
    const payout = await prisma.payout.findUnique({ where: { id } });
    // Tell the seller the money is on its way.
    const [seller, order] = await Promise.all([
      prisma.user.findUnique({
        where: { id: payout.sellerId },
        select: { name: true, email: true },
      }),
      prisma.order.findUnique({ where: { id: payout.orderId }, select: { orderNumber: true } }),
    ]);
    if (seller?.email) {
      sendInBackground(
        sendPayoutEmail({
          to: seller.email,
          name: seller.name,
          payout: {
            amount: num(payout.amount),
            order_number: order?.orderNumber || `#${payout.orderId}`,
            reference: payout.reference,
          },
        }),
      );
    }

    res.json({
      ok: true,
      payout: {
        id: payout.id,
        seller_id: payout.sellerId,
        order_id: payout.orderId,
        order_item_id: payout.orderItemId,
        amount: num(payout.amount),
        status: payout.status,
        reference: payout.reference,
        paid_at: payout.paidAt,
      },
    });
  }),
);

const settingsPayload = (settings) => ({
  platform_fee_percent: num(settings?.platformFeePercent, 5),
  mechitrakar_shipping_fee: num(settings?.mechitrakarShippingFee, 79),
  free_shipping_threshold: num(settings?.freeShippingThreshold, 999),
  return_period_days: settings?.returnPeriodDays ?? DEFAULT_RETURN_DAYS,
});

router.get(
  '/settings',
  asyncHandler(async (_req, res) => {
    const settings = await prisma.platformSetting.findUnique({ where: { id: 1 } });
    res.json({ settings: settingsPayload(settings) });
  }),
);

router.put(
  '/settings',
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const pct = Number(body.platform_fee_percent);
    const shipping = Number(body.mechitrakar_shipping_fee);
    const threshold = Number(body.free_shipping_threshold);
    if (!Number.isFinite(pct) || pct < 0 || pct > 50) {
      throw new ApiError(400, 'Platform fee must be between 0 and 50 percent.', 'INVALID_FEE');
    }
    if (!Number.isFinite(shipping) || shipping < 0) {
      throw new ApiError(400, 'Shipping fee must be 0 or more.', 'INVALID_SHIPPING');
    }
    if (!Number.isFinite(threshold) || threshold < 0) {
      throw new ApiError(400, 'Free shipping threshold must be 0 or more.', 'INVALID_THRESHOLD');
    }
    // Optional so older admin pages that do not send it keep the saved value.
    const returnDays =
      body.return_period_days === undefined || body.return_period_days === ''
        ? undefined
        : Number(body.return_period_days);
    if (returnDays !== undefined && (!Number.isInteger(returnDays) || returnDays < 0 || returnDays > 60)) {
      throw new ApiError(400, 'Return period must be a whole number of days from 0 to 60.', 'INVALID_RETURN_DAYS');
    }
    const settings = await prisma.platformSetting.upsert({
      where: { id: 1 },
      update: {
        platformFeePercent: pct,
        mechitrakarShippingFee: shipping,
        freeShippingThreshold: threshold,
        ...(returnDays !== undefined ? { returnPeriodDays: returnDays } : {}),
      },
      create: {
        id: 1,
        platformFeePercent: pct,
        mechitrakarShippingFee: shipping,
        freeShippingThreshold: threshold,
        ...(returnDays !== undefined ? { returnPeriodDays: returnDays } : {}),
      },
    });
    res.json({ ok: true, settings: settingsPayload(settings) });
  }),
);

export default router;