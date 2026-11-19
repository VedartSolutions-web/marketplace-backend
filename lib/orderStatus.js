/**
 * Order and payment status model, aligned with Shopify.
 *
 * Marketplace status  <-  Shopify equivalent
 * ------------------------------------------------------------------------
 * pending             <-  Unfulfilled / pending fulfilment / open
 * processing          <-  In progress
 * on_hold             <-  On hold / scheduled / request declined
 * packed              <-  (marketplace only) ready to ship, label printed
 * shipped             <-  Partially fulfilled / Fulfilled (in transit)
 * delivered           <-  Fulfilment display status Delivered / Picked up
 * cancelled           <-  Cancelled (cancelledAt set) / Restocked
 * returned            <-  Returned (set by admin; Shopify returns are separate)
 *
 * Payment status uses Shopify's financial statuses:
 * pending, authorized, partially_paid, paid, partially_refunded, refunded, voided.
 */

export const ORDER_STATUSES = [
  'pending',
  'processing',
  'on_hold',
  'packed',
  'shipped',
  'delivered',
  'cancelled',
  'returned',
];

export const PAYMENT_STATUSES = [
  'pending',
  'authorized',
  'partially_paid',
  'paid',
  'partially_refunded',
  'refunded',
  'voided',
];

/** Statuses a seller may set on an order they fulfil themselves. */
export const SELLER_STATUSES = ['processing', 'on_hold', 'packed', 'shipped', 'delivered', 'cancelled'];

/** Statuses that still need work (used by dashboards and counters). */
export const OPEN_STATUSES = ['pending', 'processing', 'on_hold', 'packed', 'shipped'];

const TRANSITIONS = {
  pending: ['processing', 'on_hold', 'packed', 'shipped', 'cancelled'],
  processing: ['on_hold', 'packed', 'shipped', 'cancelled'],
  on_hold: ['pending', 'processing', 'packed', 'cancelled'],
  packed: ['processing', 'on_hold', 'shipped', 'cancelled'],
  shipped: ['delivered', 'returned'],
  delivered: ['returned'],
  cancelled: [],
  returned: [],
};

export const canTransition = (from, to) =>
  from !== to && Boolean(TRANSITIONS[from]?.includes(to));

export const isTerminal = (status) => status === 'cancelled' || status === 'returned';

const RANK = { pending: 0, processing: 1, on_hold: 1, packed: 2, shipped: 3, delivered: 4 };

/**
 * One order can hold lines from several sellers, each progressing on their
 * own. The order shows the least advanced active line, so it is never
 * "delivered" while another seller's items are still on their way.
 */
export function deriveOrderStatus(itemStatuses) {
  if (!itemStatuses.length) return 'pending';
  const active = itemStatuses.filter((s) => !isTerminal(s));
  if (!active.length) {
    return itemStatuses.some((s) => s === 'returned') ? 'returned' : 'cancelled';
  }
  const lowest = Math.min(...active.map((s) => RANK[s] ?? 0));
  if (lowest <= 1 && active.includes('on_hold')) return 'on_hold';
  return active.find((s) => (RANK[s] ?? 0) === lowest) || 'pending';
}

// --- Shopify mapping -------------------------------------------------------

const DELIVERED_DISPLAY = new Set(['DELIVERED', 'PICKED_UP']);

/**
 * Maps a Shopify order's fulfilment state to a marketplace status.
 * `displayStatus` is the GraphQL `displayFulfillmentStatus` (REST webhook
 * values are normalised by `normaliseRestFulfillment`).
 * `fulfillmentStatuses` are the display statuses of each fulfilment
 * (IN_TRANSIT, OUT_FOR_DELIVERY, DELIVERED, ...).
 */
export function mapShopifyFulfillment({ displayStatus, cancelledAt = null, fulfillmentStatuses = [] }) {
  if (cancelledAt) return 'cancelled';
  const value = String(displayStatus || '').toUpperCase();
  if (value === 'RESTOCKED' || value === 'CANCELLED') return 'cancelled';

  const live = fulfillmentStatuses
    .map((s) => String(s || '').toUpperCase())
    .filter((s) => s && s !== 'CANCELED' && s !== 'CANCELLED' && s !== 'LABEL_VOIDED');

  if (value === 'FULFILLED') {
    if (live.length && live.every((s) => DELIVERED_DISPLAY.has(s))) return 'delivered';
    return 'shipped';
  }
  if (value === 'PARTIALLY_FULFILLED') return 'shipped';
  if (value === 'IN_PROGRESS') return 'processing';
  if (value === 'ON_HOLD' || value === 'SCHEDULED' || value === 'REQUEST_DECLINED') return 'on_hold';
  return 'pending'; // UNFULFILLED, PENDING_FULFILLMENT, OPEN, unknown
}

/** REST webhook `fulfillment_status` (null | partial | fulfilled | restocked) -> GraphQL style. */
export function normaliseRestFulfillment(value) {
  const v = String(value || '').toLowerCase();
  if (v === 'fulfilled') return 'FULFILLED';
  if (v === 'partial') return 'PARTIALLY_FULFILLED';
  if (v === 'restocked') return 'RESTOCKED';
  return 'UNFULFILLED';
}

/** REST `shipment_status` -> display status used above. */
export function normaliseRestShipment(value) {
  const v = String(value || '').toLowerCase();
  if (v === 'delivered') return 'DELIVERED';
  if (v) return v.toUpperCase();
  return '';
}

export function mapShopifyFinancial(value) {
  const v = String(value || '').toLowerCase();
  if (v === 'expired') return 'voided';
  return PAYMENT_STATUSES.includes(v) ? v : 'pending';
}

/** Money is only owed to sellers on fully paid orders. */
export const isPayable = (paymentStatus) => paymentStatus === 'paid';

/** Payment states where unreleased payouts must be cancelled. */
export const isReversedPayment = (paymentStatus) =>
  paymentStatus === 'refunded' || paymentStatus === 'voided';
