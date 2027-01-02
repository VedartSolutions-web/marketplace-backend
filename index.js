import 'dotenv/config'; // must stay first: later modules read process.env while loading
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';
import path from 'node:path';

import authRoutes from './routes/auth.js';
import sellerRoutes, { categoriesRouter } from './routes/seller.js';
import hsnRoutes from './routes/hsn.js';
import productTypeRoutes from './routes/productTypes.js';
import productRoutes from './routes/products.js';
import sellerOrderRoutes from './routes/sellerOrders.js';
import adminRoutes from './routes/admin.js';
import customerRoutes from './routes/customers.js';
import i18nRoutes from './routes/i18n.js';
import { sellerBanners, adminBanners, publicBanners } from './routes/banners.js';
import integrationRoutes from './routes/integrations.js';
import inviteRoutes from './routes/invites.js';
import packingKitRoutes from './routes/packingKits.js';
import publicInfoRoutes from './routes/publicInfo.js';
import { startTrackingSync, stopTrackingSync } from './lib/trackingSync.js';
import trackRoutes from './routes/track.js';
import { ensureCatalogDefaults } from './lib/catalogDefaults.js';
import { adminShopifyRouter, webhookRouter } from './routes/shopify.js';
import { errorHandler, notFoundHandler } from './lib/http.js';
import { normaliseShopDomain } from './lib/shopify.js';
import { prisma, disconnect } from './db.js';
import { uploadDir } from './lib/uploads.js';
import { startShopifyPoller, stopShopifyPoller } from './lib/shopifyPoller.js';
import { startProductPoller, stopProductPoller } from './lib/productPull.js';

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT || 4000);

// In development the Vite dev server proxies /api, so requests are same-origin.
// In production (frontend hosted separately) set CORS_ORIGIN to the allowed
// origin(s), e.g. CORS_ORIGIN=https://shop.mechitrakar.com
const allowedOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((origin) => origin.trim().replace(/\/+$/, ''))
  .filter(Boolean);

const isLoopbackOrigin = (origin) =>
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin);

// A running dev server (VITE_API_URL=http://localhost:4000) talks to the API
// cross-origin, and the Vite port is not guaranteed. Allow any loopback origin
// outside production, on top of whatever CORS_ORIGIN lists, so a Vite dev
// server on :3000/:5173 is never rejected by a production-only allow-list.
const corsOptions = {
  origin(origin, callback) {
    // No Origin header: curl, webhooks, server-to-server, same-origin requests.
    if (!origin) return callback(null, true);
    const normalised = origin.replace(/\/+$/, '');
    if (!allowedOrigins.length) return callback(null, true);
    if (allowedOrigins.includes(normalised)) return callback(null, true);
    if (process.env.NODE_ENV !== 'production' && isLoopbackOrigin(normalised)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
};

// Number of reverse proxies in front of the API (nginx, a load balancer, ...).
// `true` would trust any client-supplied X-Forwarded-For and defeat rate
// limiting, so it is a hop count. Use 0 when the API is exposed directly.
const trustProxy = process.env.TRUST_PROXY !== undefined
  ? Number(process.env.TRUST_PROXY)
  : process.env.NODE_ENV === 'production' ? 1 : 0;
app.set('trust proxy', Number.isFinite(trustProxy) ? trustProxy : 0);

app.use(
  helmet({
    // Product images are loaded cross-origin by the storefront and Shopify.
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  }),
);
app.use(cors(corsOptions));

// Keep the raw body: Shopify webhook HMAC signatures are computed over it.
const keepRawBody = (req, _res, buf) => {
  req.rawBody = buf;
};
// Only routes that really need big bodies get big limits; everything else is
// capped small so unauthenticated endpoints can't be used to burn memory.
const bigJson = express.json({ limit: '2.5mb', verify: keepRawBody });
// KYC documents (PDF / photo up to 3 MB) arrive as base64, so they need more room.
app.use('/api/seller/documents', express.json({ limit: '4.5mb', verify: keepRawBody }));
// Product images (2 MB) and the product video (5 MB) arrive as base64, a third bigger.
app.use('/api/seller/products/image', express.json({ limit: '3mb', verify: keepRawBody }));
app.use('/api/seller/products/video', express.json({ limit: '7.5mb', verify: keepRawBody }));
// Banner images (2 MB) arrive as base64 too.
app.use('/api/seller/banners/image', express.json({ limit: '3mb', verify: keepRawBody }));
app.use('/api/seller/store/logo', express.json({ limit: '3mb', verify: keepRawBody }));
app.use('/api/seller/products/bulk', bigJson);
app.use('/api/shopify/webhooks', bigJson);
app.use(express.json({ limit: '200kb', verify: keepRawBody }));

// --- Rate limiting -----------------------------------------------------------
const limiter = (windowMs, limit, message) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: message, code: 'RATE_LIMITED' },
  });

// Login, registration and the email-code endpoints are the brute-force targets.
app.use(
  '/api/auth',
  limiter(15 * 60 * 1000, 30, 'Too many attempts. Please wait a few minutes and try again.'),
);
// Public order tracking: each lookup needs the order's email/phone, and this
// keeps anyone from guessing those at scale.
app.use(
  '/api/track',
  limiter(15 * 60 * 1000, 20, 'Too many tracking requests. Please wait a few minutes and try again.'),
);
// General safety net. Shopify webhooks and the integration key are exempt: they
// authenticate themselves and legitimately arrive in bursts.
app.use(
  '/api',
  rateLimit({
    windowMs: 60 * 1000,
    limit: 600,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) =>
      req.path.startsWith('/shopify/webhooks') || req.path.startsWith('/integrations') || req.path.startsWith('/uploads/'),
    message: { error: 'Too many requests. Slow down a little.', code: 'RATE_LIMITED' },
  }),
);

// Uploaded images and videos. Long cache: filenames are unique per upload.
// Also served under /api/uploads, which reaches the API on hosting that only
// forwards /api to it (the seller panel and the API share one domain).
app.use(
  ['/uploads', '/api/uploads'],
  express.static(path.join(uploadDir), { maxAge: '30d', immutable: true, index: false }),
);

app.get('/api/health', async (_req, res) => {
  try {
    const [row] = await prisma.$queryRaw`SELECT now() AS time`;
    res.json({
      ok: true,
      time: row.time,
      environment: process.env.NODE_ENV || 'development',
      database: 'prisma',
      // Credentials come from backend/.env, so no database lookup is needed.
      shopify_configured: Boolean(normaliseShopDomain(process.env.SHOPIFY_SHOP_DOMAIN)) &&
        Boolean(String(process.env.SHOPIFY_ACCESS_TOKEN || '').trim()),
    });
  } catch (err) {
    res.status(503).json({ ok: false, error: 'Database unavailable.', code: 'DB_UNAVAILABLE' });
  }
});

app.use('/api/auth', authRoutes);
app.use('/api/i18n', i18nRoutes);
app.use('/api/categories', categoriesRouter);
app.use('/api/hsn', hsnRoutes);
app.use('/api/product-types', productTypeRoutes);
app.use('/api/seller/products', productRoutes);
app.use('/api/seller/orders', sellerOrderRoutes);
app.use('/api/seller/banners', sellerBanners);
app.use('/api/seller', sellerRoutes);
app.use('/api/admin/shopify', adminShopifyRouter);
app.use('/api/admin/customers', customerRoutes);
app.use('/api/admin/banners', adminBanners);
app.use('/api/admin/invites', inviteRoutes);
app.use('/api/admin/packing-kits', packingKitRoutes);
app.use('/api/admin', adminRoutes);
// Public webhooks first: they authenticate with Shopify's HMAC, not a session.
app.use('/api/shopify/webhooks', webhookRouter);
app.use('/api/integrations', integrationRoutes);
app.use('/api/track', trackRoutes);
// Read by mechitrakar.com to show approved seller banners.
app.use('/api/public/banners', publicBanners);
app.use('/api/public/marketplace', publicInfoRoutes);

app.use('/api', notFoundHandler);

app.use(errorHandler);

if (process.env.NODE_ENV === 'production') {
  const missing = ['JWT_SECRET', 'DATABASE_URL', 'CORS_ORIGIN', 'PUBLIC_API_URL'].filter(
    (key) => !String(process.env[key] || '').trim(),
  );
  if (missing.length) {
    throw new Error(`Missing required environment variables for production: ${missing.join(', ')}`);
  }
  if (!String(process.env.INTEGRATION_API_KEY || '').trim()) {
    console.warn('[api] INTEGRATION_API_KEY is not set: /api/integrations/orders will reject every request.');
  }
}

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`[api] Mechitrakar marketplace API listening on http://0.0.0.0:${PORT}`);
  ensureCatalogDefaults().catch((err) => console.error('[catalog] could not load starter lists:', err.message));
  startShopifyPoller();
  startProductPoller();
  startTrackingSync();
});

function shutdown(signal) {
  console.log(`[api] ${signal} received, shutting down`);
  stopShopifyPoller();
  stopProductPoller();
  stopTrackingSync();
  server.close(() => {
    disconnect().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 5000);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));