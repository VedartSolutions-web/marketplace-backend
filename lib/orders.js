import crypto from 'node:crypto';
import { prisma, withTransaction, num, round2 } from '../db.js';
import { ApiError } from './http.js';
import { upsertCustomerForOrder } from './customers.js';
import { sendSellerOrderEmail, sendOrderPackedEmail, sendInBackground } from './mailer.js';
import {
  ORDER_STATUSES,
  canTransition,
  deriveOrderStatus,
  isPayable,
  isReversedPayment,
  isTerminal,
} from './orderStatus.js';

export { round2 };

export {
  ORDER_STATUSES,
  PAYMENT_STATUSES,
  SELLER_STATUSES,
  OPEN_STATUSES,
  canTransition,
  deriveOrderStatus,
} from './orderStatus.js';

/** Validates shipment details. Returns { number, carrier } or throws a 400. */
export function parseTracking(body = {}, { required = false } = {}) {
  const number = String(body.tracking_number ?? '').trim();
  const carrier = String(body.tracking_carrier ?? '').trim();
  if (!number && !carrier) {
    if (required) {
      throw new ApiError(400, 'Enter the tracking number and choose the shipping carrier.', 'TRACKING_REQUIRED');
    }
    return null;
  }
  if (!number || !carrier) {
    throw new ApiError(400, 'Enter both the tracking number and the shipping carrier.', 'TRACKING_REQUIRED');
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9\-_/ ]{2,39}$/.test(number)) {
    throw new ApiError(400, 'Tracking number must be 3-40 letters, numbers or dashes.', 'INVALID_TRACKING');
  }
  return { number, carrier: carrier.slice(0, 60) };
}

/** Saves shipment details on the lines being shipped (a seller's own, or all). */
export async function saveTracking({ orderId, sellerId = null, tracking }) {
  if (!tracking) return;
  await prisma.orderItem.updateMany({
    where: { orderId, ...(sellerId ? { sellerId } : {}) },
    data: { trackingNumber: tracking.number, trackingCarrier: tracking.carrier },
  });
}

export const PLATFORM_FEE_LABEL = 'Platform fee';

export async function loadSettings(db = prisma) {
  const s = await db.platformSetting.findUnique({ where: { id: 1 } });
  return {
    platform_fee_percent: num(s?.platformFeePercent, 5),
    mechitrakar_shipping_fee: num(s?.mechitrakarShippingFee, 79),
    free_shipping_threshold: num(s?.freeShippingThreshold, 999),
    return_period_days: s?.returnPeriodDays ?? DEFAULT_RETURN_DAYS,
  };
}

export const DEFAULT_RETURN_DAYS = 7;
/** Working days added after the return period before a payout is released. */
export const PAYOUT_EXTRA_WORKING_DAYS = 2;

/** `date` moved forward by `days` working days (Monday–Friday). */
export function addWorkingDays(date, days) {
  const d = new Date(date);
  let left = days;
  while (left > 0) {
    d.setDate(d.getDate() + 1);
    const day = d.getDay();
    if (day !== 0 && day !== 6) left -= 1;
  }
  return d;
}

/**
 * When a delivered line's payout can be paid: the customer's return period
 * (calendar days) after delivery, then 2 working days.
 */
export function payoutReleaseDate(deliveredAt, returnDays = DEFAULT_RETURN_DAYS) {
  const end = new Date(deliveredAt);
  end.setDate(end.getDate() + Number(returnDays || 0));
  return addWorkingDays(end, PAYOUT_EXTRA_WORKING_DAYS);
}

/**
 * Marketplace fee model (deliberately simple, as specified):
 *  - The only deduction from the seller is the platform fee (% of product value).
 *  - Shipping is billed to the customer ONLY when Mechitrakar fulfils the order.
 *    Seller-fulfilled orders never carry a shipping charge in the payout.
 * Prices are GST-exclusive; GST is added on top. The GST is passed to the
 * seller only when they gave GST details (a GSTIN): a registered seller files
 * and pays that GST. For a seller without a GSTIN the marketplace keeps the
 * GST it collected, so their payout is product value minus the platform fee.
 * Lines say this with `seller_gst_registered`; when it is missing the GST is
 * passed on, as before.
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
  let allocatedFee = 0;
  const items = computed.map((line, index) => {
    const share = subtotal > 0 ? line.line_subtotal / subtotal : 0;
    // The last line takes the rounding remainder so line fees always add up
    // to the order's platform fee.
    const platformFee =
      index === computed.length - 1
        ? round2(platformFeeTotal - allocatedFee)
        : round2(platformFeeTotal * share);
    allocatedFee = round2(allocatedFee + platformFee);
    const gstToSeller = line.seller_gst_registered !== false;
    const sellerPayout = round2(line.line_subtotal + (gstToSeller ? line.tax_amount : 0) - platformFee);
    return { ...line, platform_fee: platformFee, seller_payout: sellerPayout, gst_to_seller: gstToSeller };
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
 * entry inside one transaction. Orders with an `externalId` are idempotent per
 * `source`: a retried webhook returns the existing order with `duplicate: true`.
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
  if (!ORDER_STATUSES.includes(status)) status = 'pending';
  const external = externalId ? String(externalId) : null;

  const findDuplicate = async () => {
    if (!external) return null;
    const existing = await prisma.order.findFirst({
      where: { source, externalId: external },
      select: { id: true, orderNumber: true, status: true },
    });
    return existing
      ? { id: existing.id, order_number: existing.orderNumber, status: existing.status, duplicate: true }
      : null;
  };

  const already = await findDuplicate();
  if (already) return already;

  let result;
  try {
    result = await withTransaction(async (tx) => {
      const settings = await loadSettings(tx);
      // GST goes into the payout only for sellers who gave a GSTIN (see priceOrder).
      const sellerIds = [...new Set(lines.map((l) => Number(l.seller_id)).filter(Boolean))];
      const profiles = sellerIds.length
        ? await tx.sellerProfile.findMany({ where: { userId: { in: sellerIds } }, select: { userId: true, gstin: true } })
        : [];
      const registered = new Set(profiles.filter((p) => String(p.gstin || '').trim()).map((p) => p.userId));
      const priced = priceOrder({
        lines: lines.map((l) => ({ ...l, seller_gst_registered: registered.has(Number(l.seller_id)) })),
        fulfillmentBy,
        settings,
      });

      // Shopify orders keep their own display number (#1042). A temporary unique
      // value is used first because the row id is not known until insert.
      const preferredNumber = orderNumber ? String(orderNumber) : external;
      // Admin > Customers: one record per buyer, matched by email (else phone).
      const customerId = await upsertCustomerForOrder(tx, {
        name: customer?.name,
        email: customer?.email,
        phone: customer?.phone,
        address,
      });
      const created = await tx.order.create({
        data: {
          orderNumber: preferredNumber || `TMP-${crypto.randomUUID()}`,
          customerId,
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
          // Every line starts in the order's status so per-seller progress is
          // tracked from the first moment.
          status,
        })),
      });

      // Reserve stock for the new order (never below zero).
      if (!isTerminal(status)) {
        for (const line of priced.items) {
          if (!line.product_id) continue;
          await tx.$executeRaw`UPDATE products SET stock = GREATEST(stock - ${line.quantity}, 0) WHERE id = ${line.product_id}`;
        }
      }

      await tx.orderEvent.create({
        data: { orderId: order.id, status, note: `Order placed via Marketplace.`, actor },
      });

      await createPayouts(tx, order.id);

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
  } catch (err) {
    // A concurrent webhook/import created the same order first.
    if (err?.code === 'P2002') {
      const raced = await findDuplicate();
      if (raced) return raced;
    }
    throw err;
  }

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

/**
 * Payout rows exist only for lines that are delivered AND on a fully paid
 * order. Call it whenever either of those can have just become true; it is
 * idempotent. A payout can be paid after the return period + 2 working days
 * (see payoutReleaseDate; the return period is in Marketplace settings).
 */
export async function createPayouts(tx, orderId) {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { paymentStatus: true },
  });
  if (!order || !isPayable(order.paymentStatus)) return 0;

  const items = await tx.orderItem.findMany({
    where: { orderId, status: 'delivered' },
    select: { id: true, sellerId: true, sellerPayout: true },
  });
  if (!items.length) return 0;
  const created = await tx.payout.createMany({
    data: items.map((item) => ({
      sellerId: item.sellerId,
      orderId,
      orderItemId: item.id,
      amount: item.sellerPayout,
      status: 'available',
    })),
    skipDuplicates: true,
  });
  return created.count;
}

/** Cancels payouts that have not been paid yet. Returns how many were already paid. */
async function reversePayouts(tx, { orderId, itemIds = null }) {
  const scope = { orderId, ...(itemIds ? { orderItemId: { in: itemIds } } : {}) };
  await tx.payout.updateMany({
    where: { ...scope, status: { not: 'paid' } },
    data: { status: 'cancelled' },
  });
  return tx.payout.count({ where: { ...scope, status: 'paid' } });
}

/** Puts reserved stock back when lines are cancelled. */
async function restockItems(tx, items) {
  for (const item of items) {
    if (!item.productId) continue;
    await tx.$executeRaw`UPDATE products SET stock = stock + ${item.quantity} WHERE id = ${item.productId}`;
  }
}

/**
 * Moves an order (or one seller's lines of it) to a new status.
 *
 *  - `sellerId`: only that seller's lines move; the order status is derived
 *    from all lines, so one seller can never advance another seller's items.
 *  - `lenient`: used by Shopify sync. An impossible move (for example a late
 *    webhook trying to move a delivered order back to shipped) is ignored
 *    instead of raising an error.
 *  - Only allowed transitions are applied (see orderStatus.js).
 */
export async function updateOrderStatus({
  orderId,
  status,
  note,
  actor,
  sellerId = null,
  allowedFulfillment = null,
  lenient = false,
}) {
  if (!ORDER_STATUSES.includes(status)) {
    throw new ApiError(400, 'Unknown order status.', 'INVALID_STATUS');
  }

  const result = await applyOrderStatus({ orderId, status, note, actor, sellerId, allowedFulfillment, lenient });
  // Tell the customer their items are packed. Not for Shopify sync moves
  // (lenient), where Shopify sends its own customer emails.
  if (result.changed && status === 'packed' && !lenient) {
    sendInBackground(notifyCustomerPacked(orderId, sellerId));
  }
  return result;
}

/** Email the customer that their order (or one seller's part of it) is packed. */
async function notifyCustomerPacked(orderId, sellerId) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: { where: sellerId ? { sellerId } : undefined, orderBy: { id: 'asc' } } },
  });
  if (!order?.customerEmail) return null;
  const allPacked = sellerId
    ? (await prisma.orderItem.count({ where: { orderId, status: { in: ['pending', 'processing', 'on_hold'] } } })) === 0
    : true;
  return sendOrderPackedEmail({
    to: order.customerEmail,
    name: order.customerName,
    orderNumber: order.orderNumber,
    items: order.items.map((i) => ({ title: i.title, quantity: i.quantity })),
    partial: !allPacked,
  });
}

async function applyOrderStatus({ orderId, status, note, actor, sellerId, allowedFulfillment, lenient }) {
  return withTransaction(async (tx) => {
    const order = await tx.order.findUnique({ where: { id: orderId }, include: { items: true } });
    if (!order) throw new ApiError(404, 'Order not found.', 'NOT_FOUND');
    if (allowedFulfillment && order.fulfillmentBy !== allowedFulfillment) {
      throw new ApiError(
        403,
        'This order is fulfilled by MeChitrakar, so its status is managed from the MeChitrakar admin.',
        'NOT_YOUR_FULFILLMENT',
      );
    }

    const mine = order.items.filter((item) => !sellerId || item.sellerId === sellerId);
    if (!mine.length) throw new ApiError(404, 'Order not found.', 'NOT_FOUND');

    const movable = mine.filter((item) => canTransition(item.status, status));
    if (!movable.length) {
      if (lenient) return { order, changed: false };
      throw new ApiError(
        409,
        `This order is ${mine[0].status.replace('_', ' ')} and cannot be changed to ${status.replace('_', ' ')}.`,
        'INVALID_TRANSITION',
      );
    }

    const movableIds = movable.map((item) => item.id);
    await tx.orderItem.updateMany({ where: { id: { in: movableIds } }, data: { status } });

    const statuses = (
      await tx.orderItem.findMany({ where: { orderId }, select: { status: true } })
    ).map((item) => item.status);
    const orderStatus = deriveOrderStatus(statuses);
    await tx.order.update({ where: { id: orderId }, data: { status: orderStatus } });

    let eventNote = note || `Status changed to ${status.replace('_', ' ')}.`;

    if (status === 'delivered') await createPayouts(tx, orderId);

    if (status === 'cancelled' || status === 'returned') {
      const alreadyPaid = await reversePayouts(tx, { orderId, itemIds: movableIds });
      if (status === 'cancelled') await restockItems(tx, movable);
      if (alreadyPaid) {
        eventNote += ' A payout for these items was already paid — reconcile it with the seller.';
      }
    }

    await tx.orderEvent.create({
      data: {
        orderId,
        status: orderStatus,
        note: sellerId ? `${eventNote} (seller lines)` : eventNote,
        actor,
      },
    });

    return { order: await tx.order.findUnique({ where: { id: orderId } }), changed: true };
  });
}

/**
 * Applies a payment status change (Shopify financial status, or an admin
 * marking a COD order paid). Releases payouts when the order becomes paid and
 * cancels unpaid ones when it is refunded or voided.
 */
export async function updatePaymentStatus({ orderId, paymentStatus, actor = 'system' }) {
  return withTransaction(async (tx) => {
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: { id: true, paymentStatus: true },
    });
    if (!order) throw new ApiError(404, 'Order not found.', 'NOT_FOUND');
    if (order.paymentStatus === paymentStatus) return { changed: false };

    await tx.order.update({ where: { id: orderId }, data: { paymentStatus } });
    await tx.orderEvent.create({
      data: {
        orderId,
        status: (await tx.order.findUnique({ where: { id: orderId }, select: { status: true } })).status,
        note: `Payment ${order.paymentStatus.replace('_', ' ')} → ${paymentStatus.replace('_', ' ')}.`,
        actor,
      },
    });

    if (isReversedPayment(paymentStatus)) await reversePayouts(tx, { orderId });
    else await createPayouts(tx, orderId);
    return { changed: true, from: order.paymentStatus };
  });
}