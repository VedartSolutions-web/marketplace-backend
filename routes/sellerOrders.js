import express from 'express';
import { prisma } from '../db.js';
import { asyncHandler, ApiError } from '../lib/http.js';
import { requireAuth, requireCompleteProfile } from '../lib/auth.js';
import { SELLER_STATUSES, updateOrderStatus, parseTracking, saveTracking } from '../lib/orders.js';
import { pushOrderStatusToShopify } from '../lib/shopifyFulfillment.js';
import { fetchOrders, fetchOrderForSeller, attachEvents } from '../lib/orderQueries.js';

const router = express.Router();
router.use(requireAuth, requireCompleteProfile);

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const { status = 'all', search = '', source = 'all' } = req.query;
    const orders = await fetchOrders({ sellerId: req.user.id, status, search, source });
    await attachEvents(orders);
    res.json({ orders });
  }),
);

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const order = Number.isInteger(id) ? await fetchOrderForSeller(id, req.user.id) : null;
    if (!order) throw new ApiError(404, 'Order not found.', 'NOT_FOUND');
    res.json({ order });
  }),
);

router.patch(
  '/:id/status',
  asyncHandler(async (req, res) => {
    const { status, note } = req.body || {};
    if (!SELLER_STATUSES.includes(status)) {
      throw new ApiError(
        400,
        `Choose one of: ${SELLER_STATUSES.map((s) => s.replace('_', ' ')).join(', ')}.`,
        'INVALID_STATUS',
      );
    }
    // Shipping needs a courier and tracking number (they go to Shopify and the slip).
    const tracking = status === 'shipped' ? parseTracking(req.body, { required: true }) : null;
    const orderId = Number(req.params.id);
    if (!Number.isInteger(orderId)) throw new ApiError(404, 'Order not found.', 'NOT_FOUND');
    const belongs = await prisma.order.findFirst({
      where: { id: orderId, items: { some: { sellerId: req.user.id } } },
      select: { fulfillmentBy: true },
    });
    if (!belongs) throw new ApiError(404, 'Order not found.', 'NOT_FOUND');
    if (belongs.fulfillmentBy === 'mechitrakar') {
      throw new ApiError(
        403,
        'This order is fulfilled by MeChitrakar, so only the MeChitrakar team can update its status.',
        'MECHITRAKAR_FULFILLMENT',
      );
    }

    // Only this seller's own lines move; the order status is derived from all
    // lines, so another seller's items are never touched.
    const { order: updated } = await updateOrderStatus({
      orderId,
      status,
      note: tracking
        ? `Shipped via ${tracking.carrier}, tracking ${tracking.number}.`
        : typeof note === 'string' ? note.slice(0, 300) : undefined,
      actor: `seller:${req.user.id}`,
      sellerId: req.user.id,
      allowedFulfillment: 'seller',
    });
    await saveTracking({ orderId, sellerId: req.user.id, tracking });
    // Mirror the change onto the Shopify order (never throws).
    const shopify = await pushOrderStatusToShopify({
      orderId,
      status,
      sellerId: req.user.id,
      actor: `seller:${req.user.id}`,
    });
    const order = await fetchOrderForSeller(orderId, req.user.id);
    res.json({ ok: true, status: updated.status, order, shopify_sync: shopify });
  }),
);

export default router;