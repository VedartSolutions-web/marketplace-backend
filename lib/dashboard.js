import { prisma, num } from '../db.js';

const OPEN_STATUSES = ['pending', 'confirmed', 'processing', 'packed', 'shipped'];

export async function adminDashboard() {
  const [totals, openOrders, sellers, completeSellers, payoutGroups, recent, settings] =
    await Promise.all([
      prisma.order.aggregate({
        where: { status: { not: 'cancelled' } },
        _count: { _all: true },
        _sum: { total: true, platformFeeTotal: true },
      }),
      prisma.order.count({ where: { status: { in: OPEN_STATUSES } } }),
      prisma.user.count({ where: { role: 'seller' } }),
      prisma.sellerProfile.count({ where: { status: 'complete', user: { role: 'seller' } } }),
      prisma.payout.groupBy({ by: ['status'], _sum: { amount: true } }),
      prisma.order.findMany({
        orderBy: [{ placedAt: 'desc' }],
        take: 6,
        include: {
          items: { select: { quantity: true, seller: { select: { name: true } } } },
        },
      }),
      prisma.platformSetting.findUnique({ where: { id: 1 } }),
    ]);

  const payoutSum = (status) =>
    num(payoutGroups.find((group) => group.status === status)?._sum.amount);

  return {
    stats: {
      orders: totals._count._all,
      open_orders: openOrders,
      gmv: num(totals._sum.total),
      platform_fees: num(totals._sum.platformFeeTotal),
      sellers,
      complete_sellers: completeSellers,
      pending_payouts: payoutSum('available'),
      paid_payouts: payoutSum('paid'),
    },
    recent_orders: recent.map((order) => ({
      id: order.id,
      order_number: order.orderNumber,
      customer_name: order.customerName,
      status: order.status,
      fulfillment_by: order.fulfillmentBy,
      source: order.source,
      placed_at: order.placedAt,
      subtotal: num(order.subtotal),
      tax_total: num(order.taxTotal),
      shipping_total: num(order.shippingTotal),
      platform_fee_total: num(order.platformFeeTotal),
      total: num(order.total),
      seller_net_total: num(order.sellerNetTotal),
      items_count: order.items.reduce((sum, item) => sum + item.quantity, 0),
      seller_name: order.items[0]?.seller?.name || null,
    })),
    settings: {
      platform_fee_percent: num(settings?.platformFeePercent, 5),
      mechitrakar_shipping_fee: num(settings?.mechitrakarShippingFee, 79),
      free_shipping_threshold: num(settings?.freeShippingThreshold, 999),
    },
    profileComplete: true,
  };
}
