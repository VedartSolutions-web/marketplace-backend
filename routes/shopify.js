import express from 'express';
import { prisma } from '../db.js';
import { asyncHandler, ApiError } from '../lib/http.js';
import { requireAuth, requireAdmin, requireCompleteProfile } from '../lib/auth.js';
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
  importProducts,
  importOrders,
  importOrder,
  pushProduct,
  registerWebhooks,
  listWebhooks,
  recentLogs,
  verifyWebhookHmac,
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
    if (body.publish_seller_products !== undefined) {
      data.publishSellerProducts = Boolean(body.publish_seller_products);
    }
    if (body.sales_channel !== undefined) {
      const channel = String(body.sales_channel || '').trim();
      if (channel.length > 80) {
        throw new ApiError(400, 'Sales channel name is too long.', 'INVALID_CHANNEL');
      }
      data.salesChannel = channel || null;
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
      ? req.body.product_ids.map(Number).filter(Number.isInteger)
      : [];
    // `update_linked` re-pushes products that already exist on Shopify and have
    // changed here since their last push (title, price, status, new images).
    const updateLinked = req.body?.update_linked === true;
    // The admin catalogue's per-product button publishes even a draft listing.
    const forcePublish = req.body?.publish === true;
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
    for (const product of products) {
      try {
        const result = await pushProduct(product, connection, forcePublish ? { publish: true } : undefined);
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
        updateLinked ? 'already on Shopify' : 'to Shopify'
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
export const sellerShopifyRouter = express.Router();
sellerShopifyRouter.use(requireAuth, requireCompleteProfile);

sellerShopifyRouter.post(
  '/products/:id/push',
  asyncHandler(async (req, res) => {
    const connection = await getConnection();
    if (!connection) {
      throw new ApiError(
        503,
        'The marketplace has not configured Shopify yet. Please contact the Mechitrakar team.',
        'SHOPIFY_NOT_CONFIGURED',
      );
    }
    const product = await prisma.product.findFirst({
      where: { id: Number(req.params.id), sellerId: req.user.id },
    });
    if (!product) throw new ApiError(404, 'Product not found.', 'NOT_FOUND');

    try {
      const result = await pushProduct(product, connection);
      await logSync(
        'product_push',
        { created: 1 },
        `Pushed “${product.title}” to Shopify${result.published ? ` and published to ${result.sales_channel}` : ''}.`,
      );
      res.json({ ok: true, ...result });
    } catch (err) {
      await rememberError(err.message);
      await logSync('product_push', { errors: [{ message: err.message }] }, err.message);
      throw err;
    }
  }),
);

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
      throw new ApiError(403, 'This webhook is for a different Shopify store.', 'WRONG_SHOP');
    }

    // Acknowledge fast: Shopify expects a 2xx within 5 seconds and retries
    // otherwise. Processing errors are written to the sync log instead.
    res.status(200).json({ ok: true });
    setImmediate(async () => {
      try {
        if (!connection.autoImportOrders) {
          await logSync('order_webhook', { skipped: 1 }, 'Auto import is off; webhook ignored.');
          return;
        }
        const shopifyOrder = {
          id: payload.admin_graphql_api_id || `gid://shopify/Order/${payload.id}`,
          name: payload.name,
          email: payload.email,
          displayFinancialStatus: String(payload.financial_status || '').toUpperCase(),
          displayFulfillmentStatus: String(payload.fulfillment_status || '').toUpperCase(),
          customer: {
            displayName: [payload.customer?.first_name, payload.customer?.last_name]
              .filter(Boolean)
              .join(' '),
            email: payload.customer?.email || payload.email,
            phone: payload.customer?.phone || payload.shipping_address?.phone,
          },
          shippingAddress: {
            name: payload.shipping_address?.name,
            address1: payload.shipping_address?.address1,
            address2: payload.shipping_address?.address2,
            city: payload.shipping_address?.city,
            province: payload.shipping_address?.province,
            zip: payload.shipping_address?.zip,
            country: payload.shipping_address?.country,
            phone: payload.shipping_address?.phone,
          },
          lineItems: {
            nodes: (payload.line_items || []).map((item) => ({
              title: item.title,
              sku: item.sku,
              quantity: item.quantity,
              originalUnitPriceSet: { shopMoney: { amount: item.price } },
            })),
          },
        };

        const result = await importOrder(connection, shopifyOrder);
        await logSync(
          'order_webhook',
          result.skipped
            ? { skipped: 1, errors: result.reason ? [{ message: result.reason }] : [] }
            : { created: 1 },
          result.skipped
            ? `${topic}: order ${payload.name} was not imported${
                result.reason ? ` (${result.reason})` : ''
              }.`
            : `${topic}: imported order ${payload.name}.`,
        );
        if (result.unmatched?.length) {
          console.warn(`[shopify] order ${payload.name} unmatched SKUs:`, result.unmatched.join(', '));
        }
      } catch (err) {
        console.error('[shopify] webhook processing failed:', err.message);
        await logSync('order_webhook', { errors: [{ message: err.message }] }, err.message);
      }
    });
  }),
);
