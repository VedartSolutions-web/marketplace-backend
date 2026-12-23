import { prisma } from '../db.js';
import { getConnection, shopifyRequest } from './shopify.js';

/**
 * Marketplace -> Shopify order status push.
 *
 * Marketplace status   Shopify action
 * ---------------------------------------------------------------
 * processing           fulfillmentOrderReportProgress  (In progress)
 * on_hold              fulfillmentOrderHold            (On hold)
 * packed               nothing (Shopify has no "packed" state)
 * shipped              fulfillmentCreate               (Fulfilled)
 * delivered            fulfillmentCreate if needed, then
 *                      fulfillmentEventCreate DELIVERED
 * cancelled            orderCancel (only when every line is cancelled)
 *
 * Needs these Admin API scopes on the custom app:
 *   read_orders, write_orders,
 *   read_merchant_managed_fulfillment_orders,
 *   write_merchant_managed_fulfillment_orders
 * Never throws: the marketplace status is already saved, so a Shopify failure
 * is returned as { synced: false, message } and written to the order timeline.
 */

const ORDER_QUERY = `
  query OrderFulfillment($id: ID!) {
    order(id: $id) {
      id
      cancelledAt
      fulfillmentOrders(first: 30) {
        nodes {
          id
          status
          lineItems(first: 100) {
            nodes {
              id
              remainingQuantity
              lineItem { sku variant { id } }
            }
          }
        }
      }
      fulfillments(first: 30) {
        id
        status
        displayStatus
        fulfillmentLineItems(first: 100) {
          nodes { lineItem { sku variant { id } } }
        }
      }
    }
  }
`;

const REPORT_PROGRESS = `
  mutation Progress($id: ID!) {
    fulfillmentOrderReportProgress(id: $id) {
      fulfillmentOrder { id status }
      userErrors { field message }
    }
  }
`;

const HOLD = `
  mutation Hold($id: ID!, $hold: FulfillmentOrderHoldInput!) {
    fulfillmentOrderHold(id: $id, fulfillmentHold: $hold) {
      fulfillmentOrder { id status }
      userErrors { field message }
    }
  }
`;

const RELEASE_HOLD = `
  mutation Release($id: ID!) {
    fulfillmentOrderReleaseHold(id: $id) {
      fulfillmentOrder { id status }
      userErrors { field message }
    }
  }
`;

const FULFILL = `
  mutation Fulfill($fulfillment: FulfillmentInput!) {
    fulfillmentCreate(fulfillment: $fulfillment) {
      fulfillment { id status displayStatus }
      userErrors { field message }
    }
  }
`;

const FULFILLMENT_EVENT = `
  mutation Event($event: FulfillmentEventInput!) {
    fulfillmentEventCreate(fulfillmentEvent: $event) {
      fulfillmentEvent { id status }
      userErrors { field message }
    }
  }
`;

const ORDER_CANCEL = `
  mutation Cancel($orderId: ID!) {
    orderCancel(
      orderId: $orderId
      reason: OTHER
      refund: false
      restock: true
      notifyCustomer: false
      staffNote: "Cancelled from Mechitrakar marketplace"
    ) {
      job { id done }
      orderCancelUserErrors { field message code }
    }
  }
`;

const lower = (v) => String(v || '').trim().toLowerCase();
const errText = (errors) => (errors || []).map((e) => e.message).join('; ');

/** Is this Shopify line one of the lines being moved? (variant id first, SKU fallback) */
function lineMatches(shopifyLine, wanted) {
  if (!wanted) return true; // whole order
  const variantId = shopifyLine?.variant?.id;
  if (variantId && wanted.variantIds.has(variantId)) return true;
  const sku = lower(shopifyLine?.sku);
  return Boolean(sku) && wanted.skus.has(sku);
}

async function loadScope(orderId, sellerId) {
  const items = await prisma.orderItem.findMany({
    where: { orderId, ...(sellerId ? { sellerId } : {}) },
    select: { sku: true, product: { select: { shopifyVariantId: true } } },
  });
  return {
    skus: new Set(items.map((i) => lower(i.sku)).filter(Boolean)),
    variantIds: new Set(items.map((i) => i.product?.shopifyVariantId).filter(Boolean)),
  };
}

async function loadTracking(orderId, sellerId) {
  const item = await prisma.orderItem.findFirst({
    where: { orderId, ...(sellerId ? { sellerId } : {}), trackingNumber: { not: null } },
    select: { trackingNumber: true, trackingCarrier: true },
    orderBy: { id: 'asc' },
  });
  return item ? { number: item.trackingNumber, company: item.trackingCarrier || undefined } : null;
}

async function fulfillLines(connection, fulfillmentOrders, wanted, tracking = null) {
  const groups = [];
  for (const fo of fulfillmentOrders) {
    if (!['OPEN', 'IN_PROGRESS'].includes(fo.status)) continue;
    const lines = fo.lineItems.nodes
      .filter((n) => n.remainingQuantity > 0 && lineMatches(n.lineItem, wanted))
      .map((n) => ({ id: n.id, quantity: n.remainingQuantity }));
    if (lines.length) {
      groups.push({ fulfillmentOrderId: fo.id, fulfillmentOrderLineItems: lines });
    }
  }
  if (!groups.length) return null;
  const data = await shopifyRequest(connection, FULFILL, {
    fulfillment: {
      lineItemsByFulfillmentOrder: groups,
      notifyCustomer: false,
      ...(tracking ? { trackingInfo: tracking } : {}),
    },
  });
  const res = data.fulfillmentCreate;
  if (res.userErrors?.length) throw new Error(errText(res.userErrors));
  return res.fulfillment;
}

async function runPush({ orderId, status, sellerId }) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { id: true, source: true, externalId: true, status: true },
  });
  if (!order || order.source !== 'shopify' || !order.externalId) {
    return { synced: false, skipped: true, message: 'Not a Marketplace order.' };
  }
  if (!['processing', 'on_hold', 'packed', 'shipped', 'delivered', 'cancelled', 'pending'].includes(status)) {
    return { synced: false, skipped: true, message: `Status ${status} is not pushed to Marketplace.` };
  }
  if (status === 'packed') {
    return { synced: false, skipped: true, message: 'Packed has no Marketplace equivalent.' };
  }

  const connection = await getConnection();
  if (!connection) {
    return { synced: false, message: 'The store is not connected, so the order status was not sent.' };
  }

  const gid = `gid://shopify/Order/${order.externalId}`;
  const wanted = sellerId ? await loadScope(orderId, sellerId) : null;
  const tracking = await loadTracking(orderId, sellerId);

  if (status === 'cancelled') {
    if (order.status !== 'cancelled') {
      return {
        synced: false,
        skipped: true,
        message: 'Other sellers still have active items, so the Marketplace order was not cancelled.',
      };
    }
    const data = await shopifyRequest(connection, ORDER_CANCEL, { orderId: gid });
    const errs = data.orderCancel?.orderCancelUserErrors || [];
    if (errs.length && !/already.*cancel/i.test(errText(errs))) throw new Error(errText(errs));
    return { synced: true, message: 'Order cancelled in Marketplace.' };
  }

  const data = await shopifyRequest(connection, ORDER_QUERY, { id: gid });
  const shopifyOrder = data.order;
  if (!shopifyOrder) throw new Error('Order was not found in Marketplace.');
  if (shopifyOrder.cancelledAt) {
    return { synced: false, skipped: true, message: 'Order is cancelled in Marketplace.' };
  }
  const fulfillmentOrders = shopifyOrder.fulfillmentOrders.nodes;

  const relevant = (fo) => fo.lineItems.nodes.some((n) => lineMatches(n.lineItem, wanted));

  if (status === 'processing' || status === 'pending') {
    for (const fo of fulfillmentOrders.filter(relevant)) {
      if (status === 'processing' && fo.status === 'OPEN') {
        const r = await shopifyRequest(connection, REPORT_PROGRESS, { id: fo.id });
        if (r.fulfillmentOrderReportProgress.userErrors?.length) {
          throw new Error(errText(r.fulfillmentOrderReportProgress.userErrors));
        }
      }
      if (fo.status === 'ON_HOLD') {
        const r = await shopifyRequest(connection, RELEASE_HOLD, { id: fo.id });
        if (r.fulfillmentOrderReleaseHold.userErrors?.length) {
          throw new Error(errText(r.fulfillmentOrderReleaseHold.userErrors));
        }
        if (status === 'processing') {
          await shopifyRequest(connection, REPORT_PROGRESS, { id: fo.id }).catch(() => {});
        }
      }
    }
    return { synced: true, message: 'Marketplace marked In progress.' };
  }

  if (status === 'on_hold') {
    for (const fo of fulfillmentOrders.filter(relevant)) {
      if (!['OPEN', 'IN_PROGRESS'].includes(fo.status)) continue;
      const r = await shopifyRequest(connection, HOLD, {
        id: fo.id,
        hold: { reason: 'OTHER', reasonNotes: 'Put on hold by seller in MeChitrakar marketplace' },
      });
      if (r.fulfillmentOrderHold.userErrors?.length) {
        throw new Error(errText(r.fulfillmentOrderHold.userErrors));
      }
    }
    return { synced: true, message: 'Marketplace marked On hold.' };
  }

  if (status === 'shipped') {
    // A fulfillment order on hold must be released before it can be fulfilled.
    for (const fo of fulfillmentOrders.filter((f) => relevant(f) && f.status === 'ON_HOLD')) {
      await shopifyRequest(connection, RELEASE_HOLD, { id: fo.id });
      fo.status = 'OPEN';
    }
    const created = await fulfillLines(connection, fulfillmentOrders, wanted, tracking);
    return {
      synced: true,
      message: created ? 'Marketplace marked Fulfilled.' : 'Marketplace was already fulfilled.',
    };
  }

  if (status === 'delivered') {
    for (const fo of fulfillmentOrders.filter((f) => relevant(f) && f.status === 'ON_HOLD')) {
      await shopifyRequest(connection, RELEASE_HOLD, { id: fo.id });
      fo.status = 'OPEN';
    }
    // Make sure the items are fulfilled first (covers shipped->delivered
    // jumps and an earlier push that failed).
    const created = await fulfillLines(connection, fulfillmentOrders, wanted, tracking);

    const existing = (shopifyOrder.fulfillments || []).filter(
      (f) =>
        lower(f.status) !== 'cancelled' &&
        f.fulfillmentLineItems.nodes.some((n) => lineMatches(n.lineItem, wanted)),
    );
    const targets = [...existing, ...(created ? [created] : [])].filter(
      (f, i, arr) => arr.findIndex((x) => x.id === f.id) === i,
    );
    if (!targets.length) throw new Error('No Marketplace fulfillment found to mark as delivered.');

    for (const f of targets) {
      if (String(f.displayStatus || '').toUpperCase() === 'DELIVERED') continue;
      const r = await shopifyRequest(connection, FULFILLMENT_EVENT, {
        event: { fulfillmentId: f.id, status: 'DELIVERED' },
      });
      if (r.fulfillmentEventCreate.userErrors?.length) {
        throw new Error(errText(r.fulfillmentEventCreate.userErrors));
      }
    }
    return { synced: true, message: 'Marketplace marked Fulfilled and Delivered.' };
  }

  return { synced: false, skipped: true, message: 'Nothing to push.' };
}

export async function pushOrderStatusToShopify({ orderId, status, sellerId = null, actor = 'system' }) {
  let result;
  try {
    result = await runPush({ orderId, status, sellerId });
  } catch (err) {
    console.error(`[shopify] status push failed for order ${orderId}:`, err.message);
    result = { synced: false, message: `Marketplace not updated: ${err.message}`.slice(0, 280) };
  }

  if (!result.skipped) {
    try {
      const order = await prisma.order.findUnique({ where: { id: orderId }, select: { status: true } });
      await prisma.orderEvent.create({
        data: {
          orderId,
          status: order?.status || status,
          note: `Marketplace: ${result.message}`,
          actor: actor || 'system',
        },
      });
    } catch (err) {
      console.error('[shopify] could not log push result:', err.message);
    }
  }
  return result;
}