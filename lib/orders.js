import crypto from 'node:crypto';
import { prisma, withTransaction, num, round2 } from '../db.js';
import { ApiError } from './http.js';
import { sendSellerOrderEmail, sendInBackground } from './mailer.js';

export { round2 };

export const ORDER_STATUSES = [
  'pending',
  'confirmed',
  'processing',
  'packed',
  'shipped',
  'delivered',
  'cancelled',
  'returned',
];

export const PLATFORM_FEE_LABEL = 'Platform fee';

export async function loadSettings(db = prisma) {
  const s = await db.platformSetting.findUnique({ where: { id: 1 } });
  return {
    platform_fee_percent: num(s?.platformFeePercent, 5),
    mechitrakar_shipping_fee: num(s?.mechitrakarShippingFee, 79),
    free_shipping_threshold: num(s?.freeShippingThreshold, 999),
  };
}

/**
 * Marketplace fee model (deliberately simple, as specified):
 *  - The only deduction from the seller is the platform fee (% of product value).
 *  - Shipping is billed to the customer ONLY when Mechitrakar fulfils the order.
 *    Seller-fulfilled orders never carry a shipping charge in the payout.
 * Prices are GST-exclusive; GST is added on top and passed to the seller.
 */
export function priceOrder({ lines, fulfillmentBy, settings }) {
  const pct = Number(settings.platform_fee_percent) || 0;
  const shippingFee = Number(settings.mechitrakar_shipping_fee) || 0;
  const threshold = Number(settings.free_shipping_threshold) || 0;

  const computed = lines.map((line) => {
    const quantity = Number(line.quantity) || 0;
    const unitPrice = round2(line.unit_price);
    const lineSubtotal = round2(unitPrice * quantity);
    const gstRate = Number(line.gst_rate) || 0;
    const taxAmount = round2((lineSubtotal * gstRate) / 100);
    return { ...line, quantity, unit_price: unitPrice, line_subtotal: lineSubtotal, tax_amount: taxAmount };
  });

  const subtotal = round2(computed.reduce((sum, l) => sum + l.line_subtotal, 0));
  const taxTotal = round2(computed.reduce((sum, l) => sum + l.tax_amount, 0));
  const platformFeeTotal = round2((subtotal * pct) / 100);
  const shippingTotal =
    fulfillmentBy === 'mechitrakar' ? (subtotal >= threshold ? 0 : shippingFee) : 0;

  // Allocate the platform fee proportionally across the lines.
  const items = computed.map((line) => {
    const share = subtotal > 0 ? line.line_subtotal / subtotal : 0;
    const platformFee = round2(platformFeeTotal * share);
    const sellerPayout = round2(line.line_subtotal + line.tax_amount - platformFee);
    return { ...line, platform_fee: platformFee, seller_payout: sellerPayout };
  });

  const sellerNetTotal = round2(items.reduce((sum, l) => sum + l.seller_payout, 0));
  const total = round2(subtotal + taxTotal + shippingTotal);

  return { items, subtotal, taxTotal, platformFeeTotal, shippingTotal, total, sellerNetTotal };
}

/** MM-YYMMDD-0001, derived from the order id so it is unique without a sequence. */
export function formatOrderNumber(id, date = new Date()) {
  const yy = String(date.getFullYear()).slice(2);
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `MM-${yy}${mm}${dd}-${String(id).padStart(4, '0')}`;
}

/**
 * Creates an order plus its line items, fee breakdown, payout rows and timeline
 * entry inside one transaction.
 */
export async function createOrder({
  customer,
  address,
  lines,
  fulfillmentBy = 'seller',
  source = 'website',
  externalId = null,
  orderNumber = null,
  status = 'pending',
  paymentStatus = 'paid',
  paymentMethod = 'prepaid',
  actor = 'system',
}) {
  if (!lines?.length) throw new ApiError(400, 'An order needs at least one item.', 'EMPTY_ORDER');

  const result = await withTransaction(async (tx) => {
    const settings = await loadSettings(tx);
    const priced = priceOrder({ lines, fulfillmentBy, settings });
    const external = externalId ? String(externalId) : null;

    // Shopify orders keep their own display number (#1042). A temporary unique
    // value is used first because the row id is not known until insert.
    const preferredNumber = orderNumber ? String(orderNumber) : external;
    const created = await tx.order.create({
      data: {
        orderNumber: preferredNumber || `TMP-${crypto.randomUUID()}`,
        customerName: customer?.name || 'Guest customer',
        customerEmail: customer?.email || null,
        customerPhone: customer?.phone || null,
        shippingAddress: address || {},
        fulfillmentBy,
        status,
        paymentStatus,
        paymentMethod,
        source,
        externalId: external,
        subtotal: priced.subtotal,
        taxTotal: priced.taxTotal,
        shippingTotal: priced.shippingTotal,
        platformFeeTotal: priced.platformFeeTotal,
        total: priced.total,
        sellerNetTotal: priced.sellerNetTotal,
      },
    });

    const finalNumber = preferredNumber || formatOrderNumber(created.id);
    const order =
      finalNumber === created.orderNumber
        ? created
        : await tx.order.update({ where: { id: created.id }, data: { orderNumber: finalNumber } });

    await tx.orderItem.createMany({
      data: priced.items.map((line) => ({
        orderId: order.id,
        productId: line.product_id || null,
        sellerId: line.seller_id,
        title: line.title,
        sku: line.sku,
        quantity: line.quantity,
        unitPrice: line.unit_price,
        gstRate: line.gst_rate,
        lineSubtotal: line.line_subtotal,
        taxAmount: line.tax_amount,
        platformFee: line.platform_fee,
        sellerPayout: line.seller_payout,
        status: status === 'delivered' ? 'delivered' : 'pending',
      })),
    });

    await tx.orderEvent.create({
      data: { orderId: order.id, status, note: `Order placed via ${source}.`, actor },
    });

    if (status === 'delivered') await createPayouts(tx, order.id);

    return {
      id: order.id,
      order_number: finalNumber,
      status: order.status,
      source: order.source,
      external_id: order.externalId,
      fulfillment_by: order.fulfillmentBy,
      payment_status: order.paymentStatus,
      subtotal: priced.subtotal,
      tax_total: priced.taxTotal,
      shipping_total: priced.shippingTotal,
      platform_fee_total: priced.platformFeeTotal,
      total: priced.total,
      seller_net_total: priced.sellerNetTotal,
      items_count: priced.items.length,
    };
  });

  // Sellers hear about the sale; a mail failure never affects the order.
  sendInBackground(notifySellersOfOrder(result.id));

  return result;
}

/**
 * One email per seller in a new order, with only their lines and payout. Runs
 * for every intake path (integration API, Shopify webhook, test order) because
 * they all go through createOrder().
 */
export async function notifySellersOfOrder(orderId) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      items: { include: { seller: { select: { name: true, email: true } } } },
    },
  });
  if (!order) return;

  const bySeller = new Map();
  for (const item of order.items) {
    if (!item.seller?.email) continue;
    const entry = bySeller.get(item.sellerId) || { seller: item.seller, items: [], payout: 0 };
    entry.items.push({
      title: item.title,
      sku: item.sku,
      quantity: item.quantity,
      unit_price: num(item.unitPrice),
    });
    entry.payout += num(item.sellerPayout);
    bySeller.set(item.sellerId, entry);
  }

  const address = order.shippingAddress || {};
  await Promise.all(
    [...bySeller.values()].map((entry) =>
      sendSellerOrderEmail({
        to: entry.seller.email,
        name: entry.seller.name,
        order: {
          number: order.orderNumber,
          status: order.status,
          fulfillment_by: order.fulfillmentBy,
          city: address.city || null,
        },
        items: entry.items,
        payout: round2(entry.payout),
      }).catch((err) => console.error('[mail] order:', err.message)),
    ),
  );
}

/** Payout rows are created when the money becomes withdrawable. */
export async function createPayouts(tx, orderId) {
  const items = await tx.orderItem.findMany({
    where: { orderId, status: { not: 'cancelled' } },
    select: { id: true, sellerId: true, sellerPayout: true },
  });
  if (!items.length) return;
  await tx.payout.createMany({
    data: items.map((item) => ({
      sellerId: item.sellerId,
      orderId,
      orderItemId: item.id,
      amount: item.sellerPayout,
      status: 'available',
    })),
    skipDuplicates: true,
  });
}

export async function updateOrderStatus({ orderId, status, note, actor, allowedFulfillment }) {
  if (!ORDER_STATUSES.includes(status)) {
    throw new ApiError(400, 'Unknown order status.', 'INVALID_STATUS');
  }

  return withTransaction(async (tx) => {
    const order = await tx.order.findUnique({ where: { id: orderId } });
    if (!order) throw new ApiError(404, 'Order not found.', 'NOT_FOUND');
    if (allowedFulfillment && order.fulfillmentBy !== allowedFulfillment) {
      throw new ApiError(
        403,
        'This order is fulfilled by Mechitrakar, so its status is managed from the Mechitrakar admin.',
        'NOT_YOUR_FULFILLMENT',
      );
    }

    await tx.order.update({ where: { id: orderId }, data: { status } });

    if (status === 'delivered' || status === 'cancelled') {
      await tx.orderItem.updateMany({ where: { orderId }, data: { status } });
    } else if (status === 'packed' || status === 'shipped') {
      await tx.orderItem.updateMany({
        where: { orderId, status: { not: status } },
        data: { status },
      });
    }

    await tx.orderEvent.create({
      data: { orderId, status, note: note || `Status changed to ${status}.`, actor },
    });

    if (status === 'delivered') await createPayouts(tx, orderId);
    if (status === 'cancelled') {
      await tx.payout.updateMany({
        where: { orderId, status: { not: 'paid' } },
        data: { status: 'cancelled' },
      });
    }

    return tx.order.findUnique({ where: { id: orderId } });
  });
}
