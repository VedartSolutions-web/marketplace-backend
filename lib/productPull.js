import { prisma, num } from '../db.js';
import { getConnection, shopifyRequest, toHtml, mediaKey, logSync, pushesInProgress, fetchMetafieldDefinitions } from './shopify.js';
import { MAX_PRODUCT_IMAGES, MAX_METAFIELDS, METAFIELD_TYPES, productData } from './products.js';

/**
 * Shopify -> marketplace product sync (the other half of the two-way sync).
 *
 * When a product is changed in Shopify admin (title, description, prices,
 * SKUs, stock, weight, photos, status, variants), the seller's copy here is
 * updated to match. Changes arrive two ways:
 *   - the products/update and products/delete webhooks (instant), and
 *   - a poller that reads products changed in Shopify (safety net; it also
 *     works where webhooks cannot reach the server).
 *
 * The seller's own unsent edits always win: a product whose last push to
 * Shopify failed is not overwritten, and stock the seller changed here but
 * has not sent yet is kept. The vendor name stays the seller's business name.
 *
 * .env (optional):
 *   SHOPIFY_PRODUCT_POLL_MINUTES=5   0 turns the product poller off
 */
const POLL_MINUTES = Number(process.env.SHOPIFY_PRODUCT_POLL_MINUTES ?? 5);
// Our own pushes also fire products/update; wait until a push has settled.
const SETTLE_MS = 12 * 1000;

const PULL_FIELDS = `
  id
  title
  descriptionHtml
  productType
  tags
  status
  updatedAt
  seo { title description }
  metafields(first: 100) { nodes { namespace key type value } }
  options { name }
  media(first: 50) { nodes { id ... on MediaImage { image { url } } } }
  variants(first: 100) {
    nodes {
      id
      sku
      price
      compareAtPrice
      inventoryQuantity
      selectedOptions { name value }
      media(first: 1) { nodes { id ... on MediaImage { image { url } } } }
      inventoryItem { tracked measurement { weight { value unit } } }
    }
  }
`;

const PRODUCT_PULL = `query PullProduct($id: ID!) { product(id: $id) { ${PULL_FIELDS} } }`;
const PRODUCTS_CHANGED = `
  query ChangedProducts($query: String!, $after: String) {
    products(first: 50, after: $after, query: $query, sortKey: UPDATED_AT) {
      nodes { ${PULL_FIELDS} }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

const GRAMS_PER = { GRAMS: 1, KILOGRAMS: 1000, OUNCES: 28.3495, POUNDS: 453.592 };
const toGrams = (weight) => {
  const value = Number(weight?.value);
  const factor = GRAMS_PER[weight?.unit];
  return Number.isFinite(value) && value > 0 && factor ? Math.round(value * factor) : null;
};

/** Shopify HTML description as the plain text (with paragraphs) our form uses. */
export function htmlToText(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6])>/gi, '\n\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<\/li>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Metafields the seller's form shows (the admin can limit the list); cached.
let definitionCache = { at: 0, keys: null };
async function formMetafieldKeys(connection) {
  if (!connection) return null;
  if (Date.now() - definitionCache.at > 10 * 60 * 1000 || !definitionCache.keys) {
    try {
      const defs = await fetchMetafieldDefinitions(connection);
      definitionCache = { at: Date.now(), keys: defs.filter((d) => d.editable !== false).map((d) => `${d.namespace}.${d.key}`) };
    } catch (err) {
      console.warn(`[shopify] could not read metafield definitions: ${err.message}`);
      if (!definitionCache.keys) return null;
    }
  }
  const chosen = Array.isArray(connection.formMetafields) ? new Set(connection.formMetafields) : null;
  return new Set(definitionCache.keys.filter((k) => !chosen || chosen.has(k)));
}

/**
 * The product's metafields as the seller's form should hold them: Shopify's
 * value for every metafield the form shows, and ours for the rest. Null when
 * nothing differs.
 */
function mergedMetafields(local, shopifyNodes, shown) {
  if (!shown) return null;
  const current = Array.isArray(local) ? local : [];
  const fromShopify = (shopifyNodes || []).filter(
    (m) => shown.has(`${m.namespace}.${m.key}`) && METAFIELD_TYPES.includes(m.type) && String(m.value ?? '').trim() !== '',
  );
  const kept = current.filter((m) => !shown.has(`${m.namespace}.${m.key}`));
  const next = [...kept, ...fromShopify.map((m) => ({ namespace: m.namespace, key: m.key, type: m.type, value: String(m.value) }))].slice(0, MAX_METAFIELDS);
  const norm = (list) =>
    JSON.stringify(
      list.map((m) => [`${m.namespace}.${m.key}`, m.type, String(m.value)]).sort((a, b) => a[0].localeCompare(b[0])),
    );
  return norm(next) === norm(current) ? null : next;
}

const sameHtml = (a, b) => String(a || '').replace(/\s+/g, '') === String(b || '').replace(/\s+/g, '');
const localStatus = (status, current) =>
  status === 'ACTIVE' ? 'active' : status === 'DRAFT' ? 'draft' : status === 'ARCHIVED' ? 'archived' : current; // UNLISTED keeps ours
const sameList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const money = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const sameMoney = (a, b) => (a === null || a === undefined ? null : Number(a)) === (b === null || b === undefined ? null : Number(b));

/**
 * Brings the marketplace rows of one Shopify product in line with Shopify.
 * `shopifyProduct` is the product as PULL_FIELDS reads it, or null when it was
 * deleted in Shopify. Returns { changed, skipped?, reason? }.
 */
export async function applyShopifyProduct(shopifyProductId, shopifyProduct, connection = null) {
  const rows = await prisma.product.findMany({ where: { shopifyProductId }, orderBy: { id: 'asc' } });
  if (!rows.length) return { changed: 0, skipped: true, reason: 'not a marketplace product' };

  // The seller's unsent edits win: retry of the push will send them.
  if (rows.some((r) => r.shopifyLastError)) return { changed: 0, skipped: true, reason: 'local changes not yet sent' };
  // A push is still running (or just finished); its own webhook is not news.
  if (pushesInProgress.has(shopifyProductId)) return { changed: 0, skipped: true, reason: 'push in progress', retryInMs: SETTLE_MS };
  const lastPush = Math.max(...rows.map((r) => (r.shopifySyncedAt ? new Date(r.shopifySyncedAt).getTime() : 0)));
  if (Date.now() - lastPush < SETTLE_MS) return { changed: 0, skipped: true, reason: 'push in progress', retryInMs: SETTLE_MS };

  if (!shopifyProduct) {
    const live = rows.filter((r) => r.shopifyStatus !== 'deleted');
    if (live.length) {
      await prisma.product.updateMany({ where: { shopifyProductId }, data: { shopifyStatus: 'deleted' } });
    }
    return { changed: live.length };
  }

  const lead = rows[0];
  const common = {};
  if (shopifyProduct.title && shopifyProduct.title !== lead.title) common.title = shopifyProduct.title.slice(0, 200);
  if (!sameHtml(toHtml(lead.description), shopifyProduct.descriptionHtml)) {
    common.description = htmlToText(shopifyProduct.descriptionHtml) || null;
  }
  const productType = shopifyProduct.productType || null;
  if (productType !== (lead.productType || null)) common.productType = productType;
  const tags = (shopifyProduct.tags || []).join(',') || null;
  const localTags = (lead.tags || '').split(',').map((t) => t.trim()).filter(Boolean).join(',') || null;
  if (tags !== localTags) common.tags = tags;
  const seoTitle = shopifyProduct.seo?.title?.trim() || null;
  const seoDescription = shopifyProduct.seo?.description?.trim() || null;
  if (shopifyProduct.seo && seoTitle !== (lead.seoTitle || null)) common.seoTitle = seoTitle;
  if (shopifyProduct.seo && seoDescription !== (lead.seoDescription || null)) common.seoDescription = seoDescription;
  if (shopifyProduct.metafields) {
    const metafields = mergedMetafields(lead.metafields, shopifyProduct.metafields.nodes, await formMetafieldKeys(connection || (await getConnection())));
    if (metafields) common.metafields = metafields;
  }
  const shopifyStatus = String(shopifyProduct.status || '').toLowerCase() || null;
  const status = localStatus(shopifyProduct.status, lead.status);

  // ---- gallery: Shopify's photos, keeping our stored address for the same file ----
  const variantOnly = new Set();
  const galleryKeys = new Set(rows.flatMap((r) => (Array.isArray(r.images) ? r.images : [])).map(mediaKey));
  for (const v of shopifyProduct.variants?.nodes || []) {
    const url = v.media?.nodes?.[0]?.image?.url;
    if (url && !galleryKeys.has(mediaKey(url))) variantOnly.add(mediaKey(url));
  }
  const known = new Map();
  for (const r of rows) {
    for (const img of [...(Array.isArray(r.images) ? r.images : []), r.variantImage].filter(Boolean)) known.set(mediaKey(img), img);
  }
  const shopifyGallery = (shopifyProduct.media?.nodes || [])
    .map((m) => m?.image?.url)
    .filter(Boolean)
    .filter((url) => !variantOnly.has(mediaKey(url)))
    .map((url) => known.get(mediaKey(url)) || url)
    .slice(0, MAX_PRODUCT_IMAGES);
  const localGallery = Array.isArray(lead.images) ? lead.images : [];
  if (shopifyGallery.length && !sameList(shopifyGallery.map(mediaKey), localGallery.map(mediaKey))) {
    common.images = shopifyGallery;
    common.imageUrl = shopifyGallery[0];
  }

  const optionNames = (shopifyProduct.options || []).map((o) => o.name).filter((n) => n && n !== 'Title');
  const variants = shopifyProduct.variants?.nodes || [];
  const byVariant = new Map(rows.filter((r) => r.shopifyVariantId).map((r) => [r.shopifyVariantId, r]));
  let changed = 0;

  for (const v of variants) {
    const row = byVariant.get(v.id);
    const values = optionNames.length ? (v.selectedOptions || []).filter((o) => optionNames.includes(o.name)).map((o) => o.value) : [];
    const grams = toGrams(v.inventoryItem?.measurement?.weight);
    const photoUrl = v.media?.nodes?.[0]?.image?.url || null;

    if (!row) {
      // A variant added in Shopify admin: add it for the seller too.
      if (!optionNames.length || !v.sku) continue;
      await prisma.product.create({
        data: productData({
          sellerId: lead.sellerId,
          categoryId: lead.categoryId,
          title: common.title || lead.title,
          description: common.description !== undefined ? common.description : lead.description,
          handle: lead.handle,
          vendor: lead.vendor,
          productType: common.productType !== undefined ? common.productType : lead.productType,
          tags: common.tags !== undefined ? common.tags : lead.tags,
          seoTitle: common.seoTitle !== undefined ? common.seoTitle : lead.seoTitle,
          seoDescription: common.seoDescription !== undefined ? common.seoDescription : lead.seoDescription,
          sku: String(v.sku).trim(),
          price: Number(v.price) || 0,
          compareAtPrice: money(v.compareAtPrice),
          stock: Math.max(0, Math.round(Number(v.inventoryQuantity) || 0)),
          weightGrams: grams || lead.weightGrams,
          lengthCm: lead.lengthCm ?? undefined,
          widthCm: lead.widthCm ?? undefined,
          heightCm: lead.heightCm ?? undefined,
          gstRate: num(lead.gstRate),
          hsnCode: lead.hsnCode ?? undefined,
          hsnDescription: lead.hsnDescription ?? undefined,
          productTypeId: lead.productTypeId ?? undefined,
          metafields: common.metafields || lead.metafields || null,
          videoUrl: lead.videoUrl ?? undefined,
          imageUrl: common.imageUrl || lead.imageUrl,
          images: common.images || lead.images,
          optionNames,
          optionValues: values,
          variantImage: photoUrl ? known.get(mediaKey(photoUrl)) || photoUrl : null,
          status,
          shopifyProductId,
          shopifyVariantId: v.id,
        }),
      }).then((created) =>
        prisma.product.update({
          where: { id: created.id },
          data: { shopifyStatus, shopifyStock: Math.round(Number(v.inventoryQuantity) || 0), shopifyPublishedAt: lead.shopifyPublishedAt || null },
        }),
      ).catch((err) => console.warn(`[shopify] could not add variant ${v.sku}: ${err.message}`));
      changed += 1;
      continue;
    }

    const data = { ...common };
    if (status !== row.status) data.status = status;
    if (shopifyStatus && shopifyStatus !== row.shopifyStatus) data.shopifyStatus = shopifyStatus;
    if (!sameMoney(v.price, row.price)) data.price = Number(v.price);
    if (!sameMoney(v.compareAtPrice, row.compareAtPrice)) data.compareAtPrice = money(v.compareAtPrice);
    if (v.sku && v.sku.trim() !== row.sku) data.sku = v.sku.trim();
    if (grams && grams !== row.weightGrams) data.weightGrams = grams;
    if (optionNames.length && !sameList(optionNames, row.optionNames || [])) data.optionNames = optionNames;
    if (optionNames.length && !sameList(values, row.optionValues || [])) data.optionValues = values;
    const photo = photoUrl ? known.get(mediaKey(photoUrl)) || photoUrl : null;
    if (mediaKey(photo || '') !== mediaKey(row.variantImage || '')) data.variantImage = photo;
    // Stock: Shopify's number, unless the seller changed ours and it is not sent yet.
    if (v.inventoryItem?.tracked && Number.isFinite(v.inventoryQuantity)) {
      const untouched = row.shopifyStock === null || row.shopifyStock === undefined || row.shopifyStock === row.stock;
      if (untouched && (v.inventoryQuantity !== row.stock || row.shopifyStock !== v.inventoryQuantity)) {
        data.stock = Math.max(0, v.inventoryQuantity);
        data.shopifyStock = v.inventoryQuantity;
      }
    }
    if (Object.keys(data).length) {
      try {
        await prisma.product.update({ where: { id: row.id }, data });
        changed += 1;
      } catch (err) {
        // e.g. the new SKU is already used by another of the seller's products.
        console.warn(`[shopify] could not update ${row.sku} from Shopify: ${err.message}`);
      }
    }
  }

  // Variants deleted in Shopify admin: hide them here too (orders keep their history).
  const liveIds = new Set(variants.map((v) => v.id));
  const gone = rows.filter((r) => r.shopifyVariantId && !liveIds.has(r.shopifyVariantId) && r.status !== 'archived');
  if (gone.length && variants.length) {
    await prisma.product.updateMany({
      where: { id: { in: gone.map((r) => r.id) } },
      data: { status: 'archived', shopifyVariantId: null },
    });
    changed += gone.length;
  }
  return { changed };
}

/** Reads one product from Shopify and applies it. */
export async function pullShopifyProduct(connection, shopifyProductId) {
  const data = await shopifyRequest(connection, PRODUCT_PULL, { id: shopifyProductId });
  return applyShopifyProduct(shopifyProductId, data.product || null, connection);
}

// ---- webhooks: debounced, so a burst of updates becomes one read ----------
const pending = new Map();

/** Called by the products/update and products/delete webhooks. */
export function queueProductPull(shopifyProductId, { deleted = false } = {}) {
  if (!shopifyProductId) return;
  clearTimeout(pending.get(shopifyProductId));
  const run = async (attempt = 0) => {
    pending.delete(shopifyProductId);
    try {
      const connection = await getConnection();
      if (!connection) return;
      const result = deleted ? await applyShopifyProduct(shopifyProductId, null) : await pullShopifyProduct(connection, shopifyProductId);
      if (result.retryInMs && attempt < 3) {
        pending.set(shopifyProductId, setTimeout(() => run(attempt + 1), result.retryInMs));
        return;
      }
      if (result.changed) {
        await logSync('product_webhook', { updated: result.changed }, `Product ${shopifyProductId} updated from Shopify.`).catch(() => {});
      }
    } catch (err) {
      console.warn(`[shopify] product pull ${shopifyProductId} failed: ${err.message}`);
    }
  };
  pending.set(shopifyProductId, setTimeout(run, 5000));
}

// ---- poller ----------------------------------------------------------------
let timer = null;
let running = false;
let cursor = null;

export async function pollShopifyProducts() {
  if (running) return null;
  running = true;
  const startedAt = new Date();
  try {
    const connection = await getConnection();
    if (!connection) return null;
    // First run looks back one poll interval plus a margin; later runs overlap 2 minutes.
    const since = cursor || new Date(Date.now() - (POLL_MINUTES + 10) * 60 * 1000);
    const from = new Date(since.getTime() - 2 * 60 * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
    const stats = { fetched: 0, updated: 0, skipped: 0, errors: [] };
    let after = null;
    for (let page = 0; page < 6; page += 1) {
      const data = await shopifyRequest(connection, PRODUCTS_CHANGED, { query: `updated_at:>='${from}'`, after });
      const nodes = data.products?.nodes || [];
      stats.fetched += nodes.length;
      for (const product of nodes) {
        try {
          const result = await applyShopifyProduct(product.id, product, connection);
          if (result.changed) stats.updated += 1;
          else if (result.skipped && result.reason !== 'not a marketplace product') stats.skipped += 1;
        } catch (err) {
          stats.errors.push({ product: product.id, message: err.message });
        }
      }
      if (!data.products?.pageInfo?.hasNextPage) break;
      after = data.products.pageInfo.endCursor;
    }
    cursor = startedAt;
    if (stats.updated || stats.errors.length) {
      await logSync('products_poll', stats, `Auto sync: ${stats.updated} product(s) updated from Shopify.`);
      console.log(`[shopify] product sync: ${stats.updated} updated from Shopify, ${stats.errors.length} problem(s)`);
    }
    return stats;
  } catch (err) {
    console.error('[shopify] product sync failed:', err.message);
    return null;
  } finally {
    running = false;
  }
}

export function startProductPoller() {
  if (!(POLL_MINUTES > 0) || timer) return;
  console.log(`[shopify] product sync from Shopify every ${POLL_MINUTES} min`);
  setTimeout(pollShopifyProducts, 20 * 1000).unref?.();
  timer = setInterval(pollShopifyProducts, POLL_MINUTES * 60 * 1000);
  timer.unref?.();
}

export function stopProductPoller() {
  if (timer) clearInterval(timer);
  timer = null;
  for (const t of pending.values()) clearTimeout(t);
  pending.clear();
}