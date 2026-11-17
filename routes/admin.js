import express from 'express';
import { prisma, num } from '../db.js';
import { asyncHandler, ApiError } from '../lib/http.js';
import { requireAuth, requireAdmin } from '../lib/auth.js';
import { ORDER_STATUSES, updateOrderStatus, createOrder } from '../lib/orders.js';
import { fetchOrders, attachEvents } from '../lib/orderQueries.js';
import { adminDashboard } from '../lib/dashboard.js';
import { mapProduct } from '../lib/products.js';
import { sendPayoutEmail, sendInBackground } from '../lib/mailer.js';

const router = express.Router();
router.use(requireAuth, requireAdmin);

router.get(
  '/dashboard',
  asyncHandler(async (_req, res) => {
    res.json(await adminDashboard());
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
    await updateOrderStatus({
      orderId: Number(req.params.id),
      status,
      note,
      actor: `admin:${req.user.id}`,
      allowedFulfillment: 'mechitrakar',
    });
    const orders = await fetchOrders({});
    const order = orders.find((o) => o.id === Number(req.params.id));
    res.json({ ok: true, status, order });
  }),
);

/**
 * Demo helper: generates a customer order from live products so the
 * seller and admin order tabs can be exercised without a checkout.
 */
router.post(
  '/orders/test-order',
  asyncHandler(async (req, res) => {
    const sellerId = req.body?.seller_id ? Number(req.body.seller_id) : null;
    const pool = await prisma.product.findMany({
      where: {
        status: 'active',
        seller: { role: 'seller' },
        ...(sellerId ? { sellerId } : {}),
      },
      include: { seller: { select: { profile: { select: { shippingMode: true } } } } },
      take: 40,
    });
    if (!pool.length) {
      throw new ApiError(400, 'No active products yet. Add a product first.', 'NO_PRODUCTS');
    }

    const products = [...pool].sort(() => Math.random() - 0.5).slice(0, 2);
    const customers = [
      { name: 'Rohit Mehra', email: 'rohit.mehra@example.com', phone: '9812345670', city: 'Pune', state: 'Maharashtra', pin: '411045' },
      { name: 'Priya Nair', email: 'priya.nair@example.com', phone: '9823456781', city: 'Kochi', state: 'Kerala', pin: '682024' },
      { name: 'Arjun Desai', email: 'arjun.desai@example.com', phone: '9834567892', city: 'Ahmedabad', state: 'Gujarat', pin: '380015' },
    ];
    const customer = customers[Math.floor(Math.random() * customers.length)];
    const fulfillmentBy =
      req.body?.fulfillment_by ||
      (products[0].seller?.profile?.shippingMode === 'mechitrakar' ? 'mechitrakar' : 'seller');

    const order = await createOrder({
      customer,
      address: {
        name: customer.name,
        line1: 'B-402, Sunrise Residency',
        line2: 'Near Metro Mall',
        city: customer.city,
        state: customer.state,
        pincode: customer.pin,
        country: 'India',
        phone: customer.phone,
      },
      lines: products.map((product) => ({
        product_id: product.id,
        seller_id: product.sellerId,
        title: product.title,
        sku: product.sku,
        quantity: 1 + Math.floor(Math.random() * 2),
        unit_price: num(product.price),
        gst_rate: num(product.gstRate),
      })),
      fulfillmentBy,
      source: 'website',
      status: 'pending',
      actor: 'admin:test-order',
    });

    res.status(201).json({ ok: true, order });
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

    const sellers = await Promise.all(
      users.map(async (user) => {
        const [products, orders, earnings] = await Promise.all([
          prisma.product.count({ where: { sellerId: user.id, status: { not: 'archived' } } }),
          prisma.order.count({ where: { items: { some: { sellerId: user.id } } } }),
          prisma.orderItem.aggregate({
            where: { sellerId: user.id, order: { status: { not: 'cancelled' } } },
            _sum: { sellerPayout: true },
          }),
        ]);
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
          seller_phone: user.profile?.sellerPhone || null,
          shipping_mode: user.profile?.shippingMode || 'seller',
          business_city: user.profile?.businessCity || null,
          business_state: user.profile?.businessState || null,
          packing_kit_requested: user.profile?.packingKitRequested || false,
          completed_at: user.profile?.completedAt || null,
          products,
          orders,
          net_earnings: num(earnings._sum.sellerPayout),
        };
      }),
    );

    res.json({ sellers });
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
    } else if (shopify === 'none') {
      where.shopifyProductId = null;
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
    const { reference } = req.body || {};
    const existing = await prisma.payout.findFirst({
      where: { id: Number(req.params.id), status: { not: 'paid' } },
    });
    if (!existing) throw new ApiError(404, 'Payout not found or already paid.', 'NOT_FOUND');
    const payout = await prisma.payout.update({
      where: { id: existing.id },
      data: {
        status: 'paid',
        paidAt: new Date(),
        reference: reference ? String(reference).slice(0, 120) : null,
      },
    });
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
    const settings = await prisma.platformSetting.upsert({
      where: { id: 1 },
      update: {
        platformFeePercent: pct,
        mechitrakarShippingFee: shipping,
        freeShippingThreshold: threshold,
      },
      create: {
        id: 1,
        platformFeePercent: pct,
        mechitrakarShippingFee: shipping,
        freeShippingThreshold: threshold,
      },
    });
    res.json({ ok: true, settings: settingsPayload(settings) });
  }),
);

export default router;
