import express from 'express';
import { prisma, num, round2 } from '../db.js';
import { asyncHandler, ApiError } from '../lib/http.js';
import { requireAuth } from '../lib/auth.js';
import { validators, str } from '../lib/validate.js';
import { loadSettings } from '../lib/orders.js';
import { OPEN_STATUSES } from '../lib/orderStatus.js';
import { mapProfile, PROFILE_FIELD_MAP, PROFILE_REVERSE_MAP } from '../lib/profile.js';
import { fetchOrders } from '../lib/orderQueries.js';
import { adminDashboard } from '../lib/dashboard.js';
import { sendProfileCompleteEmail, sendInBackground } from '../lib/mailer.js';
import { lookupIfsc } from '../lib/ifsc.js';
import { saveSellerDocument, deleteSellerDocument, sendSellerDocument, DOCUMENT_KINDS } from '../lib/documents.js';

const router = express.Router();
router.use(requireAuth);

const TEXT_FIELDS = Object.keys(PROFILE_FIELD_MAP);

const FORMATTED_FIELDS = {
  gstin: 'gstin',
  pan: 'pan',
  business_pincode: 'pincode',
  pickup_pincode: 'pincode',
  seller_phone: 'phone',
  pickup_phone: 'phone',
  bank_ifsc: 'ifsc',
};

const COMPLETION_REQUIRED = [
  'business_name', 'business_type', 'pan',
  'business_address', 'business_city', 'business_state', 'business_pincode',
  'seller_name', 'seller_phone',
  'pickup_address', 'pickup_city', 'pickup_state', 'pickup_pincode', 'pickup_phone',
  'bank_account_name', 'bank_account_number', 'bank_ifsc',
];

const FIELD_LABELS = {
  business_name: 'Business name',
  business_type: 'Business type',
  gstin: 'GSTIN',
  pan: 'PAN',
  pan_document: 'PAN card document',
  gst_document: 'GST certificate',
  business_address: 'Registered address',
  business_city: 'City',
  business_state: 'State',
  business_pincode: 'PIN code',
  seller_name: 'Seller name',
  seller_phone: 'Seller phone',
  pickup_address: 'Pickup address',
  pickup_city: 'Pickup city',
  pickup_state: 'Pickup state',
  pickup_pincode: 'Pickup PIN code',
  pickup_phone: 'Pickup phone',
  bank_account_name: 'Account holder name',
  bank_account_number: 'Account number',
  bank_ifsc: 'IFSC code',
};

const isEmpty = (value) => value === null || value === undefined || String(value).trim() === '';

async function getOrCreateProfile(userId) {
  const existing = await prisma.sellerProfile.findUnique({ where: { userId } });
  if (existing) return existing;
  return prisma.sellerProfile.create({ data: { userId } });
}

async function profileWithDefaults(userId) {
  const profile = await getOrCreateProfile(userId);
  const categories = await prisma.category.findMany({
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    select: { id: true, gstRate: true },
  });
  const defaults = profile.gstDefaults || {};
  const gstDefaults = {};
  for (const category of categories) {
    const existing = defaults[String(category.id)];
    gstDefaults[String(category.id)] =
      existing !== undefined ? Number(existing) : num(category.gstRate);
  }
  return {
    profile: { ...mapProfile(profile), gst_defaults: gstDefaults },
    profileComplete: profile.status === 'complete',
  };
}

router.get(
  '/profile',
  asyncHandler(async (req, res) => {
    res.json(await profileWithDefaults(req.user.id));
  }),
);

router.put(
  '/profile',
  asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const body = req.body || {};
    if (req.user.role === 'admin') {
      throw new ApiError(400, 'Administrator accounts do not have a seller profile.', 'NOT_SELLER');
    }

    const existing = await getOrCreateProfile(userId);
    const updates = {};

    for (const field of TEXT_FIELDS) {
      if (!(field in body)) continue;
      // GSTIN is optional: leaving it blank just clears it. PAN is checked
      // below (it is required), so a blank PAN is also reported there.
      if ((field === 'gstin' || field === 'pan') && isEmpty(body[field])) {
        updates[PROFILE_FIELD_MAP[field]] = null;
        continue;
      }
      const validatorKey = FORMATTED_FIELDS[field];
      updates[PROFILE_FIELD_MAP[field]] = validatorKey
        ? validators[validatorKey](body[field])
        : str(body[field], 400);
    }

    if ('shipping_mode' in body) {
      updates.shippingMode = validators.oneOf(
        body.shipping_mode,
        ['seller', 'mechitrakar'],
        'Shipping mode',
      );
    }

    if (body.gst_defaults && typeof body.gst_defaults === 'object') {
      const cleaned = {};
      const categories = await prisma.category.findMany({ select: { id: true, gstRate: true } });
      const allowedRates = [0, 5, 12, 18, 28];
      for (const category of categories) {
        const raw = body.gst_defaults[String(category.id)];
        if (raw === undefined || raw === null || raw === '') continue;
        const rate = Number(raw);
        if (!allowedRates.includes(rate)) {
          throw new ApiError(400, `GST rate ${raw} is not allowed. Use 0, 5, 12, 18 or 28.`, 'INVALID_GST');
        }
        cleaned[String(category.id)] = rate;
      }
      updates.gstDefaults = cleaned;
    }

    // ---- KYC rules: PAN + PAN card are compulsory; GSTIN is optional, but if
    // one is given the GST certificate must be uploaded too.
    const markingComplete = body.complete === true;
    const mergedPan = 'pan' in updates ? updates.pan : existing.pan;
    const mergedGstin = 'gstin' in updates ? updates.gstin : existing.gstin;
    const gstinCleared = 'gstin' in updates && updates.gstin === null;
    const hasGstDoc = Boolean(existing.gstDocPath) && !gstinCleared;
    if (markingComplete || 'pan' in body || 'gstin' in body) {
      if (!mergedPan) {
        throw new ApiError(400, 'Enter your PAN. It is required.', 'PAN_REQUIRED');
      }
      if (!existing.panDocPath) {
        throw new ApiError(400, 'Upload a copy of your PAN card. It is required.', 'PAN_DOCUMENT_REQUIRED');
      }
      if (mergedGstin && !hasGstDoc) {
        throw new ApiError(
          400,
          'You entered a GSTIN, so please upload your GST certificate too.',
          'GST_DOCUMENT_REQUIRED',
        );
      }
    }
    if (gstinCleared) {
      // No GSTIN any more: the old certificate no longer applies.
      updates.gstDocPath = null;
      updates.gstDocName = null;
      updates.gstDocUploadedAt = null;
    }

    if (markingComplete) {
      const merged = { ...mapProfile(existing) };
      for (const [camel, value] of Object.entries(updates)) {
        merged[PROFILE_REVERSE_MAP[camel] || camel] = value;
      }
      const missing = COMPLETION_REQUIRED.filter((field) => isEmpty(merged[field]));
      if (missing.length) {
        throw new ApiError(
          400,
          'Please finish the required fields before completing your profile.',
          'PROFILE_INCOMPLETE',
          { missing, labels: missing.map((m) => FIELD_LABELS[m] || m) },
        );
      }
      // Fill any category without a default with the category's GST rate.
      const categories = await prisma.category.findMany({ select: { id: true, gstRate: true } });
      const defaults = { ...(existing.gstDefaults || {}), ...(updates.gstDefaults || {}) };
      for (const category of categories) {
        if (defaults[String(category.id)] === undefined) {
          defaults[String(category.id)] = num(category.gstRate);
        }
      }
      updates.gstDefaults = defaults;
      updates.status = 'complete';
      updates.completedAt = new Date();
    }

    if (!Object.keys(updates).length) {
      return res.json(await profileWithDefaults(userId));
    }

    const profile = await prisma.sellerProfile.update({ where: { userId }, data: updates });
    if (gstinCleared && existing.gstDocPath) await deleteSellerDocument(existing.gstDocPath);
    const justCompleted = markingComplete && existing.status !== 'complete';

    const result = await profileWithDefaults(userId);
    if (justCompleted) {
      sendInBackground(
        sendProfileCompleteEmail({
          to: req.user.email,
          name: req.user.name,
          businessName: profile.businessName,
        }),
      );
    }
    res.json({ ...result, justCompleted, shipping_mode: profile.shippingMode });
  }),
);

// Verifies an IFSC code against the public bank directory and returns the bank
// name and branch address, so the form can fill them in.
router.get(
  '/ifsc/:code',
  asyncHandler(async (req, res) => {
    res.json({ ifsc: await lookupIfsc(req.params.code) });
  }),
);

// ---- KYC documents --------------------------------------------------------
// Uploaded as { kind: 'pan' | 'gst', data: <base64 / data URL>, filename }.
router.post(
  '/documents',
  asyncHandler(async (req, res) => {
    if (req.user.role === 'admin') {
      throw new ApiError(400, 'Administrator accounts do not have a seller profile.', 'NOT_SELLER');
    }
    const kind = String(req.body?.kind || '');
    if (!DOCUMENT_KINDS.includes(kind)) throw new ApiError(400, 'Choose PAN or GST for the document type.', 'BAD_DOCUMENT');
    const existing = await getOrCreateProfile(req.user.id);
    const saved = await saveSellerDocument({
      userId: req.user.id,
      kind,
      data: req.body?.data,
      filename: req.body?.filename,
    });
    const previous = kind === 'pan' ? existing.panDocPath : existing.gstDocPath;
    await prisma.sellerProfile.update({
      where: { userId: req.user.id },
      data:
        kind === 'pan'
          ? { panDocPath: saved.path, panDocName: saved.name, panDocUploadedAt: new Date() }
          : { gstDocPath: saved.path, gstDocName: saved.name, gstDocUploadedAt: new Date() },
    });
    if (previous) await deleteSellerDocument(previous);
    res.status(201).json(await profileWithDefaults(req.user.id));
  }),
);

// A seller can open their own documents. Needs the login token, so the browser
// fetches it as a file and shows it (the path is never exposed).
router.get(
  '/documents/:kind',
  asyncHandler(async (req, res) => {
    const kind = req.params.kind;
    if (!DOCUMENT_KINDS.includes(kind)) throw new ApiError(404, 'Document not found.', 'NOT_FOUND');
    const profile = await getOrCreateProfile(req.user.id);
    const relative = kind === 'pan' ? profile.panDocPath : profile.gstDocPath;
    if (!relative) throw new ApiError(404, 'No document uploaded yet.', 'NOT_FOUND');
    await sendSellerDocument(res, { relative, name: kind === 'pan' ? profile.panDocName : profile.gstDocName });
  }),
);

router.post(
  '/packing-kit',
  asyncHandler(async (req, res) => {
    const profile = await getOrCreateProfile(req.user.id);
    if (profile.status !== 'complete') {
      throw new ApiError(403, 'Complete your profile to claim the free packing kit.', 'PROFILE_INCOMPLETE');
    }
    const updated = await prisma.sellerProfile.update({
      where: { userId: req.user.id },
      data: {
        packingKitRequested: true,
        packingKitRequestedAt: profile.packingKitRequestedAt || new Date(),
      },
    });
    const { profile: mapped, profileComplete } = await profileWithDefaults(req.user.id);
    res.json({
      ok: true,
      profile: { ...mapped, packing_kit_requested_at: updated.packingKitRequestedAt },
      profileComplete,
      message: 'Your free packing kit request is confirmed.',
    });
  }),
);

// --- Dashboard -------------------------------------------------------------
router.get(
  '/dashboard',
  asyncHandler(async (req, res) => {
    if (req.user.role === 'admin') return res.json(await adminDashboard());

    const sellerId = req.user.id;
    const liveOrder = { items: { some: { sellerId } } };

    const [sales, pendingOrders, productStats, payoutGroups, recentRaw] = await Promise.all([
      prisma.orderItem.aggregate({
        where: { sellerId, order: { status: { notIn: ['cancelled', 'returned'] } } },
        _sum: { lineSubtotal: true, taxAmount: true, platformFee: true, sellerPayout: true },
      }),
      prisma.order.count({
        where: {
          ...liveOrder,
          status: { in: OPEN_STATUSES },
        },
      }),
      prisma.product.groupBy({
        by: ['status'],
        where: { sellerId },
        _count: { _all: true },
      }),
      prisma.payout.groupBy({ by: ['status'], where: { sellerId }, _sum: { amount: true } }),
      prisma.order.findMany({
        where: liveOrder,
        orderBy: [{ placedAt: 'desc' }],
        take: 5,
      }),
    ]);

    const ordersCount = await prisma.order.count({
      where: { ...liveOrder, status: { notIn: ['cancelled', 'returned'] } },
    });
    const recent = recentRaw.length
      ? await fetchOrders({ sellerId, limit: 5 })
      : [];

    const totalProducts = productStats.reduce((sum, row) => sum + row._count._all, 0);
    const activeProducts =
      productStats.find((row) => row.status === 'active')?._count._all || 0;
    const payoutSum = (status) =>
      num(payoutGroups.find((group) => group.status === status)?._sum.amount);

    const { profile, profileComplete } = await profileWithDefaults(sellerId);

    res.json({
      stats: {
        orders: ordersCount,
        pending_orders: pendingOrders,
        sales: round2(num(sales._sum.lineSubtotal) + num(sales._sum.taxAmount)),
        platform_fees: num(sales._sum.platformFee),
        net_earnings: num(sales._sum.sellerPayout),
        products: totalProducts,
        active_products: activeProducts,
        available_payout: payoutSum('available'),
        paid_payout: payoutSum('paid'),
      },
      recent_orders: recent,
      profile,
      profileComplete,
    });
  }),
);

// --- Payouts ---------------------------------------------------------------
router.get(
  '/payouts',
  asyncHandler(async (req, res) => {
    const sellerId = req.user.id;

    const [summaryGroups, inProgress, fees, ledger, settings] = await Promise.all([
      prisma.payout.groupBy({ by: ['status'], where: { sellerId }, _sum: { amount: true } }),
      prisma.orderItem.aggregate({
        where: {
          sellerId,
          order: { status: { in: OPEN_STATUSES } },
        },
        _sum: { sellerPayout: true, platformFee: true },
      }),
      prisma.orderItem.aggregate({
        where: { sellerId, order: { status: { notIn: ['cancelled', 'returned'] } } },
        _sum: { platformFee: true },
      }),
      prisma.payout.findMany({
        where: { sellerId },
        orderBy: [{ createdAt: 'desc' }],
        include: {
          order: { select: { orderNumber: true } },
          orderItem: { select: { title: true, sku: true, quantity: true } },
        },
      }),
      loadSettings(),
    ]);

    const payoutSum = (status) =>
      num(summaryGroups.find((group) => group.status === status)?._sum.amount);

    res.json({
      platform_fee_percent: settings.platform_fee_percent,
      summary: {
        available: payoutSum('available'),
        paid: payoutSum('paid'),
        processing: payoutSum('processing'),
        in_progress: num(inProgress._sum.sellerPayout),
        platform_fees: num(fees._sum.platformFee),
      },
      payouts: ledger.map((payout) => ({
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
      })),
    });
  }),
);

// --- Categories ------------------------------------------------------------
export const categoriesRouter = express.Router();
categoriesRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const categories = await prisma.category.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true, slug: true, gstRate: true, sortOrder: true },
    });
    res.json({
      categories: categories.map((category) => ({
        id: category.id,
        name: category.name,
        slug: category.slug,
        gst_rate: num(category.gstRate),
        sort_order: category.sortOrder,
      })),
    });
  }),
);

export default router;