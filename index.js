import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'node:path';

import authRoutes from './routes/auth.js';
import sellerRoutes, { categoriesRouter } from './routes/seller.js';
import productRoutes from './routes/products.js';
import sellerOrderRoutes from './routes/sellerOrders.js';
import adminRoutes from './routes/admin.js';
import integrationRoutes from './routes/integrations.js';
import {
  adminShopifyRouter,
  sellerShopifyRouter,
  webhookRouter,
} from './routes/shopify.js';
import { errorHandler, notFoundHandler } from './lib/http.js';
import { normaliseShopDomain } from './lib/shopify.js';
import { prisma, disconnect } from './db.js';
import { uploadDir } from './lib/uploads.js';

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

app.set('trust proxy', true);
app.use(cors(corsOptions));
// Keep the raw body: Shopify webhook HMAC signatures are computed over it.
app.use(
  express.json({
    limit: '3mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

// Uploaded product images. Long cache: filenames are unique per upload.
app.use(
  '/uploads',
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
app.use('/api/categories', categoriesRouter);
app.use('/api/seller/products', productRoutes);
app.use('/api/seller/orders', sellerOrderRoutes);
app.use('/api/seller', sellerRoutes);
app.use('/api/admin/shopify', adminShopifyRouter);
app.use('/api/admin', adminRoutes);
// Public webhooks first: they authenticate with Shopify's HMAC, not a session.
app.use('/api/shopify/webhooks', webhookRouter);
app.use('/api/shopify', sellerShopifyRouter);
app.use('/api/integrations', integrationRoutes);

app.use('/api', notFoundHandler);

app.use(errorHandler);

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`[api] Mechitrakar marketplace API listening on http://0.0.0.0:${PORT}`);
});

function shutdown(signal) {
  console.log(`[api] ${signal} received, shutting down`);
  server.close(() => {
    disconnect().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 5000);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
