import { prisma, num, round2 } from '../db.js';
import { deriveOrderStatus } from './orderStatus.js';
import { loadSettings, payoutReleaseDate, PAYOUT_EXTRA_WORKING_DAYS } from './orders.js';

const SELLER_SELECT = {
  select: {
    id: true,
    name: true,
    email: true,
    profile: {
      select: {
        businessName: true,
        gstin: true,
        pan: true,
        businessAddress: true,
        businessCity: true,
        businessState: true,
        businessPincode: true,
        sellerPhone: true,
        pickupAddress: true,
        pickupCity: true,
        pickupState: true,
        pickupPincode: true,
        pickupPhone: true,
      },
    },
  },
};

function mapItem(item) {
  return {
    id: item.id,
    product_id: item.productId,
    seller_id: item.sellerId,
    seller_name: item.seller?.name || null,
    // Business details printed on the tax invoice / return address.
    seller_business: item.seller?.profile
      ? {
          name: item.seller.profile.businessName || item.seller.name,
          gstin: item.seller.profile.gstin,
          pan: item.seller.profile.pan,
          address: item.seller.profile.businessAddress,
          city: item.seller.profile.businessCity,
          state: item.seller.profile.businessState,
          pincode: item.seller.profile.businessPincode,
          phone: item.seller.profile.sellerPhone,
          pickup_address: item.seller.profile.pickupAddress,
          pickup_city: item.seller.profile.pickupCity,
          pickup_state: item.seller.profile.pickupState,
          pickup_pincode: item.seller.profile.pickupPincode,
          pickup_phone: item.seller.profile.pickupPhone,
        }
      : null,
    title: item.title,
    sku: item.sku,
    // HSN for the tax invoice, from the product (null if it was deleted).
    hsn_code: item.product?.hsnCode || null,
    quantity: item.quantity,
    unit_price: num(item.unitPrice),
    gst_rate: num(item.gstRate),
    line_subtotal: num(item.lineSubtotal),
    tax_amount: num(item.taxAmount),
    platform_fee: num(item.platformFee),
    seller_payout: num(item.sellerPayout),
    status: item.status,
    tracking_number: item.trackingNumber || null,
    tracking_carrier: item.trackingCarrier || null,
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
    // Status of the lines in `items` (a seller's own lines for seller queries,
    // every line for admin). `status` is the whole order's derived status.
    items_status: deriveOrderStatus(items.map((i) => i.status)),
    seller_subtotal: round2(items.reduce((s, i) => s + i.line_subtotal, 0)),
    seller_tax: round2(items.reduce((s, i) => s + i.tax_amount, 0)),
    seller_platform_fee: round2(items.reduce((s, i) => s + i.platform_fee, 0)),
    seller_payout: round2(items.reduce((s, i) => s + i.seller_payout, 0)),
    items_count: items.reduce((s, i) => s + i.quantity, 0),
    // Courier details entered at shipping time (first line that has them).
    tracking_number: items.find((i) => i.tracking_number)?.tracking_number || null,
    tracking_carrier: items.find((i) => i.tracking_carrier)?.tracking_carrier || null,
  };
}

const itemsInclude = (sellerId) => ({
  where: sellerId ? { sellerId } : undefined,
  orderBy: { id: 'asc' },
  include: { seller: SELLER_SELECT, product: { select: { hsnCode: true } } },
});

export async function fetchOrders({ sellerId, status, fulfillment, source, search, limit = 200 } = {}) {
  const where = {};
  if (sellerId) where.items = { some: { sellerId } };
  if (status && status !== 'all') {
    // A seller filters by the status of their own lines; admin by the order.
    if (sellerId) where.items = { some: { sellerId, status: String(status) } };
    else where.status = String(status);
  }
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
  return attachPayoutInfo(orders.map(mapOrder), sellerId);
}

/**
 * When the payout for each order is released: return period after delivery
 * + 2 working days. A payout row is created at delivery, so its creation time
 * is the delivery time. One query for the whole list.
 */
export async function attachPayoutInfo(orders, sellerId = null) {
  if (!orders.length) return orders;
  const [settings, payouts] = await Promise.all([
    loadSettings(),
    prisma.payout.findMany({
      where: { orderId: { in: orders.map((o) => o.id) }, ...(sellerId ? { sellerId } : {}), status: { not: 'cancelled' } },
      select: { orderId: true, createdAt: true, status: true },
    }),
  ]);
  const byOrder = new Map();
  for (const p of payouts) {
    const seen = byOrder.get(p.orderId);
    if (!seen || p.createdAt < seen.createdAt) byOrder.set(p.orderId, { ...p, allPaid: (seen?.allPaid ?? true) && p.status === 'paid' });
    else seen.allPaid = seen.allPaid && p.status === 'paid';
  }
  for (const order of orders) {
    const p = byOrder.get(order.id);
    order.return_period_days = settings.return_period_days;
    order.payout_extra_working_days = PAYOUT_EXTRA_WORKING_DAYS;
    order.delivered_at = p ? p.createdAt : null;
    order.payout_release_at = p ? payoutReleaseDate(p.createdAt, settings.return_period_days) : null;
    order.payout_paid = Boolean(p?.allPaid);
  }
  return orders;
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
  await attachPayoutInfo([mapped]);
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
  await attachPayoutInfo([mapped], sellerId);
  return mapped;
}