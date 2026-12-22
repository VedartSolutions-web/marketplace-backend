import { getConnection, fetchOrders, importOrder, touchShopifySettings, logSync } from './shopify.js';

/**
 * Automatic Shopify -> marketplace order sync.
 *
 * Webhooks need a public https URL, which localhost does not have, so this
 * poller pulls recently created/updated Shopify orders on a timer. New orders
 * are imported and existing ones get their status mirrored. It works with or
 * without webhooks; with both, the poller is just a safety net.
 *
 * .env (all optional):
 *   SHOPIFY_POLL_SECONDS=30          0 turns the poller off
 *   SHOPIFY_POLL_LOOKBACK_HOURS=24   how far back the first run looks
 */
const SECONDS = Number(process.env.SHOPIFY_POLL_SECONDS ?? 30);
const LOOKBACK_HOURS = Number(process.env.SHOPIFY_POLL_LOOKBACK_HOURS ?? 24);
const OVERLAP_MS = 2 * 60 * 1000; // re-read a little history so nothing slips through

let timer = null;
let running = false;
let cursor = null;
const reported = new Set(); // problems already printed (order|message)

export async function pollShopifyOrders() {
  if (running) return null;
  running = true;
  const startedAt = new Date();
  try {
    const connection = await getConnection();
    if (!connection || !connection.autoImportOrders) return null;

    const since = cursor || new Date(Date.now() - LOOKBACK_HOURS * 3600 * 1000);
    const from = new Date(since.getTime() - OVERLAP_MS).toISOString().replace(/\.\d+Z$/, 'Z');
    const orders = await fetchOrders(connection, { limit: 100, query: `updated_at:>=${from}` });

    const stats = { fetched: orders.length, created: 0, updated: 0, skipped: 0, errors: [] };
    for (const shopifyOrder of orders) {
      try {
        const r = await importOrder(connection, shopifyOrder);
        if (r.skipped) {
          stats.skipped += 1;
          if (r.reason) stats.errors.push({ order: shopifyOrder.name, message: `${r.reason} (${(r.unmatched || []).join(', ') || 'no SKU'})` });
        } else if (r.updated) stats.updated += 1;
        else if (r.created) stats.created += 1;
      } catch (err) {
        stats.errors.push({ order: shopifyOrder.name, message: err.message });
      }
    }

    cursor = startedAt;
    await touchShopifySettings({ lastSyncedAt: new Date(), lastError: null });
    // Only log runs that did something, so the sync log is not flooded.
    if (stats.created || stats.updated || stats.errors.length) {
      await logSync('orders_poll', stats, `Auto sync: ${stats.created} new, ${stats.updated} updated order(s).`);
      console.log(`[shopify] auto sync: ${stats.created} new, ${stats.updated} updated, ${stats.errors.length} problem(s)`);
      // Say which orders and why, once per order and reason, so the console
      // shows what to fix without repeating it every 30 seconds.
      for (const e of stats.errors) {
        const key = `${e.order}|${e.message}`;
        if (reported.has(key)) continue;
        reported.add(key);
        console.log(`[shopify]   order ${e.order || '(no number)'}: ${e.message}`);
      }
      if (reported.size > 500) reported.clear();
    }
    return stats;
  } catch (err) {
    console.error('[shopify] auto sync failed:', err.message);
    await touchShopifySettings({ lastError: String(err.message).slice(0, 500) });
    return null;
  } finally {
    running = false;
  }
}

export function startShopifyPoller() {
  if (!(SECONDS > 0) || timer) return;
  console.log(`[shopify] auto order sync every ${SECONDS}s`);
  setTimeout(pollShopifyOrders, 3000);
  timer = setInterval(pollShopifyOrders, SECONDS * 1000);
}

export function stopShopifyPoller() {
  if (timer) clearInterval(timer);
  timer = null;
}