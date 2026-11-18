import express from 'express';
import { prisma, num } from '../db.js';
import { asyncHandler, ApiError } from '../lib/http.js';
import { requireAuth, requireCompleteProfile } from '../lib/auth.js';
import { validators, str, requireFields } from '../lib/validate.js';
import { parseShopifyCsv } from '../lib/csv.js';
import { mapProduct, normalizeImages, slugify, productData, MAX_PRODUCT_IMAGES } from '../lib/products.js';
import { saveUploadedImage } from '../lib/uploads.js';
import { getConnection, pushProduct, deleteProduct, logSync } from '../lib/shopify.js';

const router = express.Router();
router.use(requireAuth);

const GST_RATES = [0, 5, 12, 18, 28];

export { mapProduct, slugify, productData };

router.get(
  '/',
  requireCompleteProfile,
  asyncHandler(async (req, res) => {
    const { search = '', status = 'all' } = req.query;
    const where = { sellerId: req.user.id };
    if (status && status !== 'all') where.status = status;
    if (search) {
      where.OR = [
        { title: { contains: String(search), mode: 'insensitive' } },
        { sku: { contains: String(search), mode: 'insensitive' } },
      ];
    }
    const products = await prisma.product.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }],
      include: { category: { select: { name: true } } },
    });
    res.json({ products: products.map(mapProduct) });
  }),
);

// Image upload for the add/edit product form. The browser sends the file as a
// base64 data URL, already resized, so no multipart parser is needed.
router.post(
  '/image',
  requireCompleteProfile,
  asyncHandler(async (req, res) => {
    const saved = await saveUploadedImage({ data: req.body?.data });
    res.status(201).json({ image: saved });
  }),
);

router.get(
  '/:id',
  requireCompleteProfile,
  asyncHandler(async (req, res) => {
    const product = await prisma.product.findFirst({
      where: { id: Number(req.params.id), sellerId: req.user.id },
      include: { category: { select: { name: true } } },
    });
    if (!product) throw new ApiError(404, 'Product not found.', 'NOT_FOUND');
    res.json({ product: mapProduct(product) });
  }),
);

// Gallery from the form. Accepts `images` (ordered, first is featured) and
// keeps the legacy `image_url` working for old clients and CSV imports.
function resolveImages(body) {
  const raw = body.images;
  if (raw !== undefined && raw !== null && !Array.isArray(raw)) {
    throw new ApiError(400, 'Product images must be a list.', 'INVALID_IMAGES');
  }
  const supplied = Array.isArray(raw) ? raw : [];
  if (supplied.length > MAX_PRODUCT_IMAGES) {
    throw new ApiError(
      400,
      `A product can have at most ${MAX_PRODUCT_IMAGES} images.`,
      'TOO_MANY_IMAGES',
    );
  }
  // An explicit list wins, including an empty one (seller removed every photo).
  // `image_url` is only a fallback for older clients and CSV-style payloads.
  const images = normalizeImages(supplied, Array.isArray(raw) ? null : str(body.image_url, 500));
  if (supplied.length && !images.length) {
    // Show what was refused: the usual cause is a bare image URL from an old
    // form build or a malformed PUBLIC_API_URL, and neither is guessable from
    // the generic message alone.
    const rejected = supplied
      .filter((value) => !images.includes(value))
      .slice(0, 3)
      .map((value) => String(value ?? '').slice(0, 120));
    throw new ApiError(
      400,
      `Product images must be uploaded files or https links. Rejected: ${rejected.join(', ')}`,
      'INVALID_IMAGES',
      { rejected },
    );
  }
  return images;
}

async function resolveCategoryAndTax(body, sellerId) {
  const categoryId = validators.int(body.category_id, 'Category', { min: 1 });
  const category = await prisma.category.findUnique({ where: { id: categoryId } });
  if (!category) throw new ApiError(400, 'Choose a valid category.', 'INVALID_CATEGORY');

  let gstRate = body.gst_rate;
  if (gstRate === undefined || gstRate === null || gstRate === '') {
    const profile = await prisma.sellerProfile.findUnique({
      where: { userId: sellerId },
      select: { gstDefaults: true },
    });
    const defaults = profile?.gstDefaults || {};
    gstRate = defaults[String(categoryId)] ?? num(category.gstRate);
  }
  const rate = Number(gstRate);
  if (!GST_RATES.includes(rate)) {
    throw new ApiError(400, 'GST rate must be one of 0, 5, 12, 18 or 28.', 'INVALID_GST');
  }
  return { category, gstRate: rate };
}

router.post(
  '/',
  requireCompleteProfile,
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    requireFields(body, ['title', 'sku', 'price', 'category_id']);
    const { category, gstRate } = await resolveCategoryAndTax(body, req.user.id);

    const title = str(body.title, 200);
    const sku = str(body.sku, 80);
    const price = validators.money(body.price, 'Price');
    const compareAt =
      body.compare_at_price === '' || body.compare_at_price === null || body.compare_at_price === undefined
        ? null
        : validators.money(body.compare_at_price, 'Compare at price');
    const stock = validators.int(body.stock ?? 0, 'Stock', { min: 0, max: 1000000 });
    const weight =
      body.weight_grams === '' || body.weight_grams === null || body.weight_grams === undefined
        ? null
        : validators.int(body.weight_grams, 'Weight', { min: 1, max: 100000 });
    const status = body.status
      ? validators.oneOf(body.status, ['active', 'draft', 'archived'], 'Status')
      : 'active';
    const images = resolveImages(body);

    const product = await prisma.product.create({
      data: productData({
        sellerId: req.user.id,
        categoryId: category.id,
        title,
        description: str(body.description, 5000),
        handle: str(body.handle, 200) || slugify(title),
        vendor: str(body.vendor, 120),
        productType: str(body.product_type, 120),
        tags: str(body.tags, 500),
        sku,
        price,
        compareAtPrice: compareAt,
        stock,
        weightGrams: weight,
        gstRate,
        imageUrl: str(body.image_url, 500),
        images,
        status,
      }),
      include: { category: { select: { name: true } } },
    });

    // The seller's product is created in Shopify right away, but never
    // published to a sales channel: that stays an admin decision
    // (Admin > Seller products > Publish to channel).
    let shopify = null;
    try {
      const connection = await getConnection();
      if (connection) {
        const result = await pushProduct(product, connection, { publish: false });
        shopify = { ok: true, ...result, published: false };
        await logSync(
          'product_push',
          { created: 1 },
          `Created “${product.title}” in Shopify, unpublished — waiting for an admin to publish it.`,
        );
      }
    } catch (err) {
      // A Shopify problem must never lose the seller's product.
      shopify = { ok: false, error: err.message };
      await logSync(
        'product_push',
        { errors: [{ message: err.message }] },
        `Shopify create failed for “${product.title}”: ${err.message}`,
      );
    }

    const saved = shopify?.ok
      ? await prisma.product.findUnique({
          where: { id: product.id },
          include: { category: { select: { name: true } } },
        })
      : product;
    res.status(201).json({ product: mapProduct(saved), shopify });
  }),
);

router.put(
  '/:id',
  requireCompleteProfile,
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const existing = await prisma.product.findFirst({
      where: { id: Number(req.params.id), sellerId: req.user.id },
    });
    if (!existing) throw new ApiError(404, 'Product not found.', 'NOT_FOUND');

    const merged = {
      ...mapProduct(existing),
      ...body,
    };
    requireFields(merged, ['title', 'sku', 'price', 'category_id']);
    const { category, gstRate } = await resolveCategoryAndTax(merged, req.user.id);
    const images = resolveImages({
      ...merged,
      images: body.images !== undefined ? body.images : existing.images,
    });

    const product = await prisma.product.update({
      where: { id: existing.id },
      data: {
        categoryId: category.id,
        title: str(merged.title, 200),
        description: str(merged.description, 5000),
        handle: str(merged.handle, 200) || slugify(merged.title),
        vendor: str(merged.vendor, 120),
        productType: str(merged.product_type, 120),
        tags: str(merged.tags, 500),
        sku: str(merged.sku, 80),
        price: validators.money(merged.price, 'Price'),
        compareAtPrice:
          merged.compare_at_price === null || merged.compare_at_price === ''
            ? null
            : validators.money(merged.compare_at_price, 'Compare at price'),
        stock: validators.int(merged.stock ?? 0, 'Stock', { min: 0, max: 1000000 }),
        weightGrams:
          merged.weight_grams === null || merged.weight_grams === ''
            ? null
            : validators.int(merged.weight_grams, 'Weight', { min: 1, max: 100000 }),
        gstRate,
        imageUrl: images[0] || null,
        images,
        status: validators.oneOf(merged.status || 'active', ['active', 'draft', 'archived'], 'Status'),
      },
      include: { category: { select: { name: true } } },
    });

    // Keep the Shopify copy current when the seller edits a synced product.
    // Publication is deliberately not touched: a seller edit must never
    // publish or unpublish a listing — that stays with the admin.
    let shopify = null;
    if (product.shopifyProductId) {
      try {
        const connection = await getConnection();
        if (connection) {
          const result = await pushProduct(product, connection, { publish: false });
          shopify = { ok: true, ...result };
          await logSync(
            'product_push',
            { updated: 1 },
            `Updated “${product.title}” on Shopify (publication unchanged).`,
          );
        }
      } catch (err) {
        shopify = { ok: false, error: err.message };
        await logSync(
          'product_push',
          { errors: [{ message: err.message }] },
          `Shopify update failed for “${product.title}”: ${err.message}`,
        );
      }
    }

    const saved = shopify?.ok
      ? await prisma.product.findUnique({
          where: { id: product.id },
          include: { category: { select: { name: true } } },
        })
      : product;
    res.json({ product: mapProduct(saved), shopify });
  }),
);

router.delete(
  '/:id',
  requireCompleteProfile,
  asyncHandler(async (req, res) => {
    const product = await prisma.product.findFirst({
      where: { id: Number(req.params.id), sellerId: req.user.id },
    });
    if (!product) throw new ApiError(404, 'Product not found.', 'NOT_FOUND');

    // Delete the Shopify copy first: if that fails the marketplace row stays, so
    // a listing can never linger in the store with nothing behind it here.
    let shopify = null;
    if (product.shopifyProductId) {
      const connection = await getConnection();
      if (connection) {
        try {
          const result = await deleteProduct(connection, product.shopifyProductId);
          shopify = { ok: true, ...result };
          await logSync('product_push', { updated: 1 }, `Deleted “${product.title}” from Shopify.`);
        } catch (err) {
          await logSync(
            'product_push',
            { errors: [{ message: err.message }] },
            `Shopify delete failed for “${product.title}”: ${err.message}`,
          );
          throw new ApiError(
            502,
            `This product could not be removed from Shopify, so it was kept here: ${err.message}`,
            'SHOPIFY_DELETE_FAILED',
          );
        }
      } else {
        shopify = { ok: false, skipped: 'shopify_not_configured' };
      }
    }

    await prisma.product.delete({ where: { id: product.id } });
    res.json({ ok: true, deleted_id: product.id, shopify });
  }),
);

// --- Bulk upload: Shopify product CSV --------------------------------------
router.post(
  '/bulk',
  requireCompleteProfile,
  asyncHandler(async (req, res) => {
    const csv = req.body?.csv;
    if (typeof csv !== 'string' || !csv.trim()) {
      throw new ApiError(400, 'Paste or upload a CSV file to continue.', 'EMPTY_CSV');
    }
    if (csv.length > 2_000_000) {
      throw new ApiError(413, 'That file is too large. Split it into smaller files.', 'FILE_TOO_LARGE');
    }

    const parsed = parseShopifyCsv(csv);
    if (parsed.rows.length > 500) {
      throw new ApiError(400, 'Please upload at most 500 products per file.', 'TOO_MANY_ROWS');
    }
    if (!parsed.rows.length) {
      throw new ApiError(400, 'No product rows were found in this CSV.', 'EMPTY_CSV');
    }

    const [categories, profile] = await Promise.all([
      prisma.category.findMany(),
      prisma.sellerProfile.findUnique({
        where: { userId: req.user.id },
        select: { gstDefaults: true },
      }),
    ]);
    const gstDefaults = profile?.gstDefaults || {};

    const errors = [...parsed.errors];
    let created = 0;
    let skipped = 0;

    for (const row of parsed.rows) {
      const label = `Row ${row.line}`;
      if (!row.title) {
        errors.push({ row: row.line, message: `${label}: missing Title.` });
        continue;
      }
      if (!row.sku) {
        errors.push({ row: row.line, message: `${label}: missing Variant SKU, which is the product identifier.` });
        continue;
      }
      if (row.price === null || !Number.isFinite(row.price) || row.price < 0) {
        errors.push({ row: row.line, message: `${label}: Variant Price must be a number of 0 or more.` });
        continue;
      }

      const category =
        categories.find((c) => c.name.toLowerCase() === String(row.category || '').toLowerCase()) ||
        categories.find((c) => c.name.toLowerCase() === String(row.productType || row.product_type || '').toLowerCase()) ||
        categories.find((c) => c.slug === 'other') ||
        categories[0];

      const gstRate = Number(gstDefaults[String(category.id)] ?? num(category.gstRate));
      const duplicate = await prisma.product.findFirst({
        where: { sellerId: req.user.id, sku: { equals: row.sku, mode: 'insensitive' } },
        select: { id: true },
      });
      if (duplicate) {
        skipped += 1;
        errors.push({ row: row.line, message: `${label}: SKU ${row.sku} already exists and was skipped.` });
        continue;
      }

      await prisma.product.create({
        data: productData({
          sellerId: req.user.id,
          categoryId: category.id,
          title: row.title,
          description: row.description || null,
          handle: row.handle,
          vendor: row.vendor || null,
          productType: row.product_type || null,
          tags: row.tags || null,
          sku: row.sku,
          price: row.price,
          compareAtPrice: row.compare_at_price,
          stock: row.stock ?? 0,
          weightGrams: row.grams ?? null,
          gstRate,
          imageUrl: row.image_url || null,
          status: row.status || 'active',
        }),
      });
      created += 1;
    }

    res.status(created > 0 ? 201 : 400).json({
      ok: created > 0,
      created,
      skipped,
      errors,
      message:
        created > 0
          ? `${created} product${created === 1 ? '' : 's'} imported${skipped ? `, ${skipped} skipped` : ''}.`
          : 'No products were imported. Please fix the errors below.',
    });
  }),
);

export default router;
