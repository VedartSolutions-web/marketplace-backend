import { prisma, num, round2 } from '../db.js';

const SELLER_SELECT = { select: { id: true, name: true, email: true } };

function mapItem(item) {
  return {
    id: item.id,
    product_id: item.productId,
    seller_id: item.sellerId,
    seller_name: item.seller?.name || null,
    title: item.title,
    sku: item.sku,
    quantity: item.quantity,
    unit_price: num(item.unitPrice),
    gst_rate: num(item.gstRate),
    line_subtotal: num(item.lineSubtotal),
    tax_amount: num(item.taxAmount),
    platform_fee: num(item.platformFee),
    seller_payout: num(item.sellerPayout),
    status: item.status,
  };
}

export function mapOrder(order) {
  const items = (order.items || []).map(mapItem);
  return {
    id: order.id,
    order_number: order.orderNumber,
    customer_name: order.customerName,
    customer_email: order.customerEmail,
    customer_phone: order.customerPhone,
    shipping_address: order.shippingAddress,
    fulfillment_by: order.fulfillmentBy,
    status: order.status,
    payment_status: order.paymentStatus,
    payment_method: order.paymentMethod,
    source: order.source,
    external_id: order.externalId,
    subtotal: num(order.subtotal),
    tax_total: num(order.taxTotal),
    shipping_total: num(order.shippingTotal),
    platform_fee_total: num(order.platformFeeTotal),
    total: num(order.total),
    seller_net_total: num(order.sellerNetTotal),
    placed_at: order.placedAt,
    updated_at: order.updatedAt,
    items,
    seller_subtotal: round2(items.reduce((s, i) => s + i.line_subtotal, 0)),
    seller_tax: round2(items.reduce((s, i) => s + i.tax_amount, 0)),
    seller_platform_fee: round2(items.reduce((s, i) => s + i.platform_fee, 0)),
    seller_payout: round2(items.reduce((s, i) => s + i.seller_payout, 0)),
    items_count: items.reduce((s, i) => s + i.quantity, 0),
  };
}

const itemsInclude = (sellerId) => ({
  where: sellerId ? { sellerId } : undefined,
  orderBy: { id: 'asc' },
  include: { seller: SELLER_SELECT },
});

export async function fetchOrders({ sellerId, status, fulfillment, source, search, limit = 200 } = {}) {
  const where = {};
  if (sellerId) where.items = { some: { sellerId } };
  if (status && status !== 'all') where.status = status;
  if (fulfillment && fulfillment !== 'all') where.fulfillmentBy = fulfillment;
  if (source && source !== 'all') where.source = source;

  if (search) {
    const contains = { contains: String(search), mode: 'insensitive' };
    const itemSome = { title: contains };
    if (sellerId) itemSome.sellerId = sellerId;
    where.OR = [
      { orderNumber: contains },
      { customerName: contains },
      { customerEmail: contains },
      { externalId: contains },
      { items: { some: itemSome } },
    ];
  }

  const orders = await prisma.order.findMany({
    where,
    include: { items: itemsInclude(sellerId) },
    orderBy: [{ placedAt: 'desc' }, { id: 'desc' }],
    take: Math.min(Number(limit) || 200, 500),
  });
  return orders.map(mapOrder);
}

export async function attachEvents(orders) {
  if (!orders.length) return orders;
  const ids = orders.map((o) => o.id);
  const events = await prisma.orderEvent.findMany({
    where: { orderId: { in: ids } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const byId = new Map();
  for (const event of events) {
    if (!byId.has(event.orderId)) byId.set(event.orderId, []);
    byId.get(event.orderId).push({
      id: event.id,
      status: event.status,
      note: event.note,
      actor: event.actor,
      created_at: event.createdAt,
    });
  }
  for (const order of orders) order.events = byId.get(order.id) || [];
  return orders;
}

export async function fetchOrderById(orderId) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: itemsInclude(null) },
  });
  if (!order) return null;
  const mapped = mapOrder(order);
  await attachEvents([mapped]);
  return mapped;
}

export async function fetchOrderForSeller(orderId, sellerId) {
  const order = await prisma.order.findFirst({
    where: { id: orderId, items: { some: { sellerId } } },
    include: { items: itemsInclude(sellerId) },
  });
  if (!order) return null;
  const mapped = mapOrder(order);
  await attachEvents([mapped]);
  return mapped;
}
