import express from 'express';
import { prisma } from '../db.js';
import { asyncHandler, ApiError } from '../lib/http.js';
import { requireAuth, requireCompleteProfile } from '../lib/auth.js';
import { ORDER_STATUSES, updateOrderStatus } from '../lib/orders.js';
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
    const order = await fetchOrderForSeller(Number(req.params.id), req.user.id);
    if (!order) throw new ApiError(404, 'Order not found.', 'NOT_FOUND');
    res.json({ order });
  }),
);

router.patch(
  '/:id/status',
  asyncHandler(async (req, res) => {
    const { status, note } = req.body || {};
    if (!ORDER_STATUSES.includes(status)) {
      throw new ApiError(400, 'Choose a valid order status.', 'INVALID_STATUS');
    }
    const orderId = Number(req.params.id);
    const belongs = await prisma.order.findFirst({
      where: { id: orderId, items: { some: { sellerId: req.user.id } } },
      select: { fulfillmentBy: true },
    });
    if (!belongs) throw new ApiError(404, 'Order not found.', 'NOT_FOUND');
    if (belongs.fulfillmentBy === 'mechitrakar') {
      throw new ApiError(
        403,
        'This order is fulfilled by Mechitrakar, so only the Mechitrakar team can update its status.',
        'MECHITRAKAR_FULFILLMENT',
      );
    }

    const updated = await updateOrderStatus({
      orderId,
      status,
      note,
      actor: `seller:${req.user.id}`,
    });
    const order = await fetchOrderForSeller(orderId, req.user.id);
    res.json({ ok: true, status: updated.status, order });
  }),
);

export default router;
