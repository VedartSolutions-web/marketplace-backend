import express from 'express';
import { queueProductPull } from '../lib/productPull.js';
import { prisma } from '../db.js';
import { asyncHandler, ApiError } from '../lib/http.js';
import { requireAuth, requireAdmin } from '../lib/auth.js';
import {
  getConnection,
  getShopifySettings,
  requireConnection,
  connectionSummary,
  shopifyEnvStatus,
  saveShopifySettings,
  touchShopifySettings,
  testConnection,
  listPublications,
  fetchMetafieldDefinitions,
  importProducts,
  importOrders,
  importOrder,
  pushProduct,
  registerWebhooks,
  listWebhooks,
  recentLogs,
  verifyWebhookHmac,
  shopifyOrderFromWebhook,
  logSync,
  SHOPIFY_API_VERSION,
} from '../lib/shopify.js';

const rememberError = (message) =>
  touchShopifySettings({ lastError: String(message || '').slice(0, 500) });
const clearError = () => touchShopifySettings({ lastError: null });

// ---------------------------------------------------------------------------
// Admin: Shopify status, sync options, sync runs and logs
// ---------------------------------------------------------------------------
export const adminShopifyRouter = express.Router();
adminShopifyRouter.use(requireAuth, requireAdmin);

adminShopifyRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const [connection, settings, logs, counts] = await Promise.all([
      getConnection(),
      getShopifySettings(),
      recentLogs(10),
      prisma.product.groupBy({
        by: ['sellerId'],
        where: { shopifyProductId: { not: null } },
        _count: { _all: true },
      }),
    ]);
    res.json({
      configuration: shopifyEnvStatus(),
      connection: connectionSummary(connection, settings),
      synced_products: counts.reduce((sum, row) => sum + row._count._all, 0),
      logs,
      default_api_version: SHOPIFY_API_VERSION,
      webhook_path: '/api/shopify/webhooks/orders',
    });
  }),
);

// Every product metafield definition in the store, for the admin to choose
// which ones sellers fill in.
adminShopifyRouter.get(
  '/metafield-definitions',
  asyncHandler(async (_req, res) => {
    const connection = await getConnection();
    if (!connection) return res.json({ configured: false, definitions: [], selected: null });
    try {
      const definitions = await fetchMetafieldDefinitions(connection);
      res.json({
        configured: true,
        definitions: definitions.map((d) => ({
          key: `${d.namespace}.${d.key}`,
          name: d.name,
          type: d.type,
          description: d.description || null,
          editable: d.editable,
        })),
        selected: connection.formMetafields,
      });
    } catch (err) {
      res.json({ configured: true, definitions: [], selected: connection.formMetafields, error: err.message });
    }
  }),
);

/** Admin-editable options only. Credentials live in backend/.env. */
adminShopifyRouter.put(
  '/settings',
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const data = {};

    if (body.seller_id !== undefined) {
      const sellerId =
        body.seller_id === '' || body.seller_id === null ? null : Number(body.seller_id);
      if (sellerId !== null) {
        const seller = await prisma.user.findUnique({ where: { id: sellerId } });
        if (!seller || seller.role !== 'seller') {
          throw new ApiError(400, 'Choose a valid seller for imported products.', 'INVALID_SELLER');
        }
      }
      data.sellerId = sellerId;
    }

    if (body.category_id !== undefined) {
      const categoryId =
        body.category_id === '' || body.category_id === null ? null : Number(body.category_id);
      if (categoryId !== null) {
        const category = await prisma.category.findUnique({ where: { id: categoryId } });
        if (!category) throw new ApiError(400, 'Choose a valid default category.', 'INVALID_CATEGORY');
      }
      data.categoryId = categoryId;
    }

    if (body.auto_import_orders !== undefined) {
      data.autoImportOrders = Boolean(body.auto_import_orders);
    }
    if (body.sales_channel !== undefined) {
      const channel = String(body.sales_channel || '').trim();
      if (channel.length > 80) {
        throw new ApiError(400, 'Sales channel name is too long.', 'INVALID_CHANNEL');
      }
      data.salesChannel = channel || null;
    }

    // Which metafields sellers see in the product form: a list of
    // "namespace.key", or null to show every metafield definition.
    if (body.form_metafields !== undefined) {
      if (body.form_metafields === null) data.formMetafields = null;
      else if (Array.isArray(body.form_metafields)) {
        const keys = [...new Set(body.form_metafields.map((k) => String(k).trim()))].filter((k) =>
          /^[\w-]{1,64}\.[\w-]{1,64}$/.test(k),
        );
        data.formMetafields = keys.slice(0, 200);
      } else {
        throw new ApiError(400, 'form_metafields must be a list.', 'INVALID_METAFIELDS');
      }
    }

    if (!Object.keys(data).length) {
      throw new ApiError(400, 'Nothing to save.', 'EMPTY_SETTINGS');
    }

    const saved = await saveShopifySettings(data);
    res.json({ ok: true, connection: connectionSummary(await getConnection(), saved) });
  }),
);

adminShopifyRouter.post(
  '/test',
  asyncHandler(async (_req, res) => {
    const connection = await requireConnection();
    try {
      const shop = await testConnection(connection);
      await clearError();
      await logSync('connection_test', { created: 1 }, `Connected to ${shop.name}.`);
      res.json({ ok: true, shop });
    } catch (err) {
      await rememberError(err.message);
      await logSync('connection_test', { errors: [{ message: err.message }] }, err.message);
      throw err;
    }
  }),
);

/** Sales channels that products can be published to. */
adminShopifyRouter.get(
  '/channels',
  asyncHandler(async (_req, res) => {
    const connection = await requireConnection();
    const nodes = await listPublications(connection, { refresh: true });
    res.json({ channels: nodes.map((node) => ({ id: node.id, name: node.name })) });
  }),
);

adminShopifyRouter.post(
  '/import-products',
  asyncHandler(async (req, res) => {
    const connection = await requireConnection();
    const sellerId = Number(req.body?.seller_id || connection.sellerId || 0);
    if (!sellerId) {
      throw new ApiError(
        400,
        'Pick the seller that should own imported products, then try again.',
        'NO_SELLER',
      );
    }
    const limit = Math.min(Math.max(Number(req.body?.limit) || 50, 1), 250);
    try {
      const stats = await importProducts(connection, {
        sellerId,
        categoryId: req.body?.category_id || connection.categoryId,
        limit,
        updateExisting: Boolean(req.body?.update_existing),
      });
      res.json({ ok: true, ...stats });
    } catch (err) {
      await rememberError(err.message);
      await logSync('products_import', { errors: [{ message: err.message }] }, err.message);
      throw err;
    }
  }),
);

adminShopifyRouter.post(
  '/import-orders',
  asyncHandler(async (req, res) => {
    const connection = await requireConnection();
    const limit = Math.min(Math.max(Number(req.body?.limit) || 25, 1), 100);
    try {
      const stats = await importOrders(connection, {
        limit,
        query: String(req.body?.query || '').trim(),
      });
      res.json({ ok: true, ...stats });
    } catch (err) {
      await rememberError(err.message);
      await logSync('orders_import', { errors: [{ message: err.message }] }, err.message);
      throw err;
    }
  }),
);

adminShopifyRouter.post(
  '/push-products',
  asyncHandler(async (req, res) => {
    const connection = await requireConnection();
    const ids = Array.isArray(req.body?.product_ids)
      ? req.body.product_ids.map(Number).filter(Number.isInteger).slice(0, 50)
      : [];
    // `update_linked` re-pushes products that already exist on Shopify and have
    // changed here since their last push (title, price, status, new images).
    const updateLinked = req.body?.update_linked === true;
    // The admin catalogue's per-product button publishes even a draft listing.
    const forcePublish = req.body?.publish === true;
    // A bulk refresh must not change which listings are live on a channel.
    const pushOptions = forcePublish ? { publish: true } : updateLinked ? { publish: false } : undefined;
    const mode = ids.length ? 'selected' : updateLinked ? 'linked' : 'unsynced';

    let products;
    if (ids.length) {
      products = await prisma.product.findMany({ where: { id: { in: ids } } });
    } else if (updateLinked) {
      // Compare in JS so a push (which stamps shopify_synced_at) removes the
      // product from the next batch — repeated clicks walk the whole catalogue.
      const linked = await prisma.product.findMany({
        where: { status: { not: 'archived' }, shopifyProductId: { not: null } },
        orderBy: { updatedAt: 'desc' },
        take: 200,
      });
      products = linked
        .filter((p) => !p.shopifySyncedAt || p.updatedAt > p.shopifySyncedAt)
        .slice(0, 25);
    } else {
      products = await prisma.product.findMany({
        where: { status: { not: 'archived' }, shopifyProductId: null },
        orderBy: { createdAt: 'desc' },
        take: 25,
      });
    }

    if (!products.length) {
      return res.json({
        ok: true,
        mode,
        pushed: 0,
        errors: [],
        message: updateLinked ? 'Every linked product is already up to date.' : 'Nothing left to push.',
      });
    }

    const results = [];
    const handledGroups = new Set(); // a variant product is pushed once, not once per variant
    for (const product of products) {
      const groupKey = product.optionNames?.length ? `${product.sellerId}:${product.handle}` : null;
      if (groupKey && handledGroups.has(groupKey)) continue;
      if (groupKey) handledGroups.add(groupKey);
      try {
        const result = await pushProduct(product, connection, pushOptions);
        results.push({ ok: true, title: product.title, ...result });
      } catch (err) {
        results.push({ ok: false, title: product.title, error: err.message });
      }
    }

    const pushed = results.filter((r) => r.ok).length;
    const unpublished = results.filter((r) => r.ok && r.published === false).length;
    await logSync(
      'product_push',
      {
        created: updateLinked ? 0 : pushed,
        updated: updateLinked ? pushed : 0,
        errors: results.filter((r) => !r.ok).map((r) => ({ message: r.error })),
      },
      `${updateLinked ? 'Updated' : 'Pushed'} ${pushed} of ${products.length} product(s) ${
        updateLinked ? 'already on Marketplace' : 'to Marketplace'
      }${unpublished ? ` (${unpublished} could not be published to a sales channel)` : ''}.`,
    );
    if (pushed) await clearError();
    res.json({ ok: true, mode, pushed, unpublished, results });
  }),
);

adminShopifyRouter.get(
  '/logs',
  asyncHandler(async (req, res) => {
    res.json({ logs: await recentLogs(Number(req.query.limit) || 25) });
  }),
);

adminShopifyRouter.get(
  '/webhooks',
  asyncHandler(async (_req, res) => {
    const connection = await requireConnection();
    res.json({ webhooks: await listWebhooks(connection) });
  }),
);

adminShopifyRouter.post(
  '/webhooks/register',
  asyncHandler(async (req, res) => {
    const connection = await requireConnection();
    const baseUrl = String(req.body?.base_url || process.env.PUBLIC_API_URL || '').trim();
    if (!baseUrl || !/^https?:\/\//.test(baseUrl)) {
      throw new ApiError(
        400,
        'Enter the public https URL of this API, e.g. https://shop.mechitrakar.com.',
        'INVALID_BASE_URL',
      );
    }
    const result = await registerWebhooks(connection, baseUrl);
    res.json({ ok: result.results.every((r) => r.ok), ...result });
  }),
);

// ---------------------------------------------------------------------------
// Seller: push their own product to the store configured in .env
// ---------------------------------------------------------------------------
// Sellers no longer push products themselves: everything goes through the
// admin catalogue (Admin > Seller products), which owns the sales channel.

// ---------------------------------------------------------------------------
// Public: Shopify webhooks (HMAC verified, no session)
// ---------------------------------------------------------------------------
export const webhookRouter = express.Router();

webhookRouter.post(
  '/orders',
  asyncHandler(async (req, res) => {
    const connection = await getConnection();
    const hmac = req.headers['x-shopify-hmac-sha256'];
    const rawBody = req.rawBody || (Buffer.isBuffer(req.body) ? req.body : null);

    if (!connection) {
      // Respond 200 so Shopify does not disable the subscription while the
      // marketplace is being set up; the event is simply ignored.
      return res.status(200).json({ ok: true, ignored: 'shopify_not_configured' });
    }
    const secret = connection.webhookSecret;
    if (!secret) {
      console.warn('[shopify] webhook received but SHOPIFY_WEBHOOK_SECRET is not set');
      return res.status(200).json({ ok: true, ignored: 'no_webhook_secret' });
    }
    if (!rawBody || !verifyWebhookHmac(rawBody, hmac, secret)) {
      throw new ApiError(401, 'Webhook signature could not be verified.', 'BAD_HMAC');
    }

    let payload;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new ApiError(400, 'Webhook payload was not valid JSON.', 'BAD_PAYLOAD');
    }

    const topic = String(req.headers['x-shopify-topic'] || 'orders/create');
    const shopDomain = String(req.headers['x-shopify-shop-domain'] || connection.shopDomain);
    if (shopDomain && shopDomain !== connection.shopDomain) {
      throw new ApiError(403, 'This webhook is for a different Marketplace store.', 'WRONG_SHOP');
    }

    // Process before answering: if anything fails we reply 5xx and Shopify
    // retries the delivery (up to ~48h), so an order is never silently lost.
    // The import is a handful of indexed queries and fits Shopify's 5s window.
    try {
      if (!connection.autoImportOrders) {
        await logSync('order_webhook', { skipped: 1 }, 'Auto import is off; webhook ignored.');
        return res.status(200).json({ ok: true, ignored: 'auto_import_off' });
      }
      const shopifyOrder = shopifyOrderFromWebhook(payload);

      const result = await importOrder(connection, shopifyOrder);
      if (result.skipped) {
        await logSync(
          'order_webhook',
          { skipped: 1, errors: result.reason ? [{ message: result.reason }] : [] },
          `${topic}: order ${payload.name} was not imported${
            result.reason ? ` (${result.reason})` : ''
          }.`,
        );
      } else if (result.updated) {
        await logSync(
          'order_webhook',
          { updated: 1 },
          `${topic}: order ${payload.name} updated — ${result.changes.join(', ')}.`,
        );
      } else if (result.created) {
        await logSync('order_webhook', { created: 1 }, `${topic}: imported order ${payload.name}.`);
      } else {
        await logSync('order_webhook', { skipped: 1 }, `${topic}: order ${payload.name} unchanged.`);
      }
      if (result.unmatched?.length) {
        console.warn(`[shopify] order ${payload.name} unmatched SKUs:`, result.unmatched.join(', '));
      }
      return res.status(200).json({ ok: true });
    } catch (err) {
      console.error('[shopify] webhook processing failed:', err.message);
      await logSync('order_webhook', { errors: [{ message: err.message }] }, err.message).catch(() => {});
      // Non-2xx makes Shopify retry the delivery.
      return res.status(500).json({ ok: false, error: 'Processing failed, please retry.' });
    }
  }),
);

// Products changed or deleted in Shopify admin: update the seller's copy.
// Answers at once; the product is read from Shopify a few seconds later.
webhookRouter.post(
  '/products',
  asyncHandler(async (req, res) => {
    const connection = await getConnection();
    if (!connection) return res.status(200).json({ ok: true, ignored: 'shopify_not_configured' });
    const secret = connection.webhookSecret;
    if (!secret) {
      console.warn('[shopify] product webhook received but SHOPIFY_WEBHOOK_SECRET is not set');
      return res.status(200).json({ ok: true, ignored: 'no_webhook_secret' });
    }
    const rawBody = req.rawBody || (Buffer.isBuffer(req.body) ? req.body : null);
    if (!rawBody || !verifyWebhookHmac(rawBody, req.headers['x-shopify-hmac-sha256'], secret)) {
      throw new ApiError(401, 'Webhook signature could not be verified.', 'BAD_HMAC');
    }
    const shopDomain = String(req.headers['x-shopify-shop-domain'] || connection.shopDomain);
    if (shopDomain && shopDomain !== connection.shopDomain) {
      throw new ApiError(403, 'This webhook is for a different Marketplace store.', 'WRONG_SHOP');
    }
    let payload;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new ApiError(400, 'Webhook payload was not valid JSON.', 'BAD_PAYLOAD');
    }
    const topic = String(req.headers['x-shopify-topic'] || 'products/update');
    const id = payload.admin_graphql_api_id || (payload.id ? `gid://shopify/Product/${payload.id}` : null);
    queueProductPull(id, { deleted: topic === 'products/delete' });
    res.status(200).json({ ok: true });
  }),
);