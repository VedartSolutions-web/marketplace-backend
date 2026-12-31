import { prisma, num } from '../db.js';

import { OPEN_STATUSES } from './orderStatus.js';
import { publicUploadUrl } from './uploads.js';

export async function adminDashboard() {
  const [totals, openOrders, sellers, completeSellers, payoutGroups, recent, settings] =
    await Promise.all([
      prisma.order.aggregate({
        where: { status: { notIn: ['cancelled', 'returned'] } },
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

// ---------------------------------------------------------------- analytics
const DAY_MS = 24 * 60 * 60 * 1000;
const IST = '+05:30';
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const istToday = () => new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);

/**
 * Date range in India time. Defaults to the last 7 days including today;
 * at most 366 days.
 */
export function parseRange(from, to) {
  const end = isDate(to) ? to : istToday();
  const start = isDate(from) ? from : new Date(Date.parse(`${end}T00:00:00Z`) - 6 * DAY_MS).toISOString().slice(0, 10);
  let gte = new Date(`${start}T00:00:00.000${IST}`);
  const lte = new Date(`${end}T23:59:59.999${IST}`);
  if (gte > lte) gte = new Date(`${end}T00:00:00.000${IST}`);
  if (lte - gte > 366 * DAY_MS) gte = new Date(lte.getTime() - 366 * DAY_MS + 1);
  const days = Math.max(1, Math.round((lte - gte) / DAY_MS));
  return { gte, lte, days, from: start, to: end };
}

const absolute = (url) => (url && url.startsWith('/') ? publicUploadUrl(url) : url || null);

/**
 * Admin dashboard figures for a date range, optionally for one seller.
 * Counted per order line so a seller filter applies to every figure.
 * Sales = product value + GST of lines that were not cancelled or returned.
 */
export async function adminAnalytics({ from, to, sellerId = null } = {}) {
  const range = parseRange(from, to);
  const inRange = { order: { placedAt: { gte: range.gte, lte: range.lte } }, ...(sellerId ? { sellerId } : {}) };
  const sold = { ...inRange, status: { notIn: ['cancelled', 'returned'] } };
  const returned = { ...inRange, status: 'returned' };
  const sumFields = { lineSubtotal: true, taxAmount: true, platformFee: true, sellerPayout: true, quantity: true };

  const [soldAgg, soldOrders, returnAgg, returnOrders, toPay, toPayCount, byProduct, bySeller] = await Promise.all([
    prisma.orderItem.aggregate({ where: sold, _sum: sumFields }),
    prisma.orderItem.groupBy({ by: ['orderId'], where: sold }),
    prisma.orderItem.aggregate({ where: returned, _sum: { lineSubtotal: true, taxAmount: true } }),
    prisma.orderItem.groupBy({ by: ['orderId'], where: returned }),
    prisma.payout.aggregate({ where: { status: 'available', ...(sellerId ? { sellerId } : {}) }, _sum: { amount: true } }),
    prisma.payout.count({ where: { status: 'available', ...(sellerId ? { sellerId } : {}) } }),
    prisma.orderItem.groupBy({
      by: ['productId', 'sellerId'],
      where: { ...sold, productId: { not: null } },
      _sum: { quantity: true, lineSubtotal: true, taxAmount: true },
      orderBy: { _sum: { quantity: 'desc' } },
      take: 8,
    }),
    prisma.orderItem.groupBy({
      by: ['sellerId'],
      where: sold,
      _sum: { lineSubtotal: true, taxAmount: true, sellerPayout: true },
      orderBy: { _sum: { lineSubtotal: 'desc' } },
      take: 8,
    }),
  ]);

  const productIds = byProduct.map((r) => r.productId);
  const sellerIds = [...new Set([...byProduct.map((r) => r.sellerId), ...bySeller.map((r) => r.sellerId)])];
  const [products, sellers] = await Promise.all([
    productIds.length
      ? prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true, title: true, sku: true, imageUrl: true, images: true } })
      : [],
    sellerIds.length
      ? prisma.user.findMany({ where: { id: { in: sellerIds } }, select: { id: true, name: true, profile: { select: { businessName: true } } } })
      : [],
  ]);
  const productById = new Map(products.map((p) => [p.id, p]));
  const sellerName = (id) => {
    const s = sellers.find((u) => u.id === id);
    return s ? s.profile?.businessName || s.name : 'Removed seller';
  };

  const sales = num(soldAgg._sum.lineSubtotal) + num(soldAgg._sum.taxAmount);
  const orders = soldOrders.length;
  const round2 = (n) => Math.round(n * 100) / 100;

  return {
    range: { from: range.from, to: range.to, days: range.days },
    seller_id: sellerId,
    cards: {
      total_sales: round2(sales),
      orders,
      sales_per_day: round2(sales / range.days),
      orders_per_day: round2(orders / range.days),
      returns: round2(num(returnAgg._sum.lineSubtotal) + num(returnAgg._sum.taxAmount)),
      return_orders: returnOrders.length,
      your_earnings: round2(num(soldAgg._sum.platformFee)),
      seller_earnings: round2(num(soldAgg._sum.sellerPayout)),
      to_pay: round2(num(toPay._sum.amount)),
      to_pay_count: toPayCount,
      items_sold: num(soldAgg._sum.quantity),
    },
    top_products: byProduct.map((r) => {
      const p = productById.get(r.productId);
      return {
        product_id: r.productId,
        title: p ? String(p.title) : 'Deleted product',
        sku: p?.sku || null,
        // Same stored address the Products page uses; the panel maps /uploads/...
        // to /api/uploads/... itself, so it works whatever PUBLIC_API_URL says.
        image_url: p?.imageUrl || p?.images?.[0] || null,
        seller_id: r.sellerId,
        seller_name: sellerName(r.sellerId),
        quantity: num(r._sum.quantity),
        sales: round2(num(r._sum.lineSubtotal) + num(r._sum.taxAmount)),
      };
    }),
    top_sellers: bySeller.map((r) => ({
      seller_id: r.sellerId,
      name: sellerName(r.sellerId),
      sales: round2(num(r._sum.lineSubtotal) + num(r._sum.taxAmount)),
      earnings: round2(num(r._sum.sellerPayout)),
    })),
  };
}