import express from 'express';
import { pullShopifyProduct } from '../lib/productPull.js';
import { prisma, num } from '../db.js';
import { asyncHandler, ApiError } from '../lib/http.js';
import { requireAuth, requireCompleteProfile } from '../lib/auth.js';
import { validators, str, requireFields } from '../lib/validate.js';
import { parseShopifyCsv } from '../lib/csv.js';
import {
  mapProduct,
  normalizeImages,
  slugify,
  productData,
  MAX_PRODUCT_IMAGES,
  MAX_VARIANTS,
  normalizeOptionNames,
  normalizeOptionValues,
  normalizeMetafields,
  parseDimensions,
} from '../lib/products.js';
import { saveUploadedImage, saveUploadedVideo, ownVideoPath } from '../lib/uploads.js';
import { GST_RATES, CURRENT_GST_RATES, findUsableType, rateFor } from '../lib/productTypes.js';
import { findUsableHsn } from '../lib/hsn.js';
import { loadSettings } from '../lib/orders.js';
import {
  getConnection,
  pushProduct,
  deleteProduct,
  deleteVariants,
  fetchMetafieldDefinitions,
  fetchProductStates,
  logSync,
} from '../lib/shopify.js';

const router = express.Router();
router.use(requireAuth);


export { mapProduct, slugify, productData };

// Fresh Shopify status and stock for the seller's list, at most once a minute
// per seller. Stock counted down by Shopify sales comes back to our catalogue,
// unless the seller changed the number here and it has not been sent yet.
const stateChecks = new Map();
async function refreshShopifyStates(sellerId, products) {
  const linked = products.filter((p) => p.shopifyProductId);
  if (!linked.length) return products;
  const last = stateChecks.get(sellerId) || 0;
  if (Date.now() - last < 60 * 1000) return products;
  stateChecks.set(sellerId, Date.now());
  let states;
  try {
    const connection = await getConnection();
    if (!connection) return products;
    states = await fetchProductStates(connection, linked.map((p) => p.shopifyProductId));
  } catch (err) {
    console.warn(`[shopify] status refresh for seller ${sellerId} failed: ${err.message}`);
    return products;
  }
  const out = [];
  for (const product of products) {
    const state = product.shopifyProductId ? states.get(product.shopifyProductId) : null;
    if (!state) {
      out.push(product);
      continue;
    }
    const data = {};
    if (state.status && state.status !== product.shopifyStatus) data.shopifyStatus = state.status;
    const qty = product.shopifyVariantId ? state.stock.get(product.shopifyVariantId) : undefined;
    const untouched = product.shopifyStock === null || product.shopifyStock === undefined || product.shopifyStock === product.stock;
    if (qty !== undefined && untouched && (qty !== product.stock || product.shopifyStock !== qty)) {
      data.stock = Math.max(0, qty);
      data.shopifyStock = qty;
    }
    if (Object.keys(data).length) {
      await prisma.product.update({ where: { id: product.id }, data });
      out.push({ ...product, ...data });
    } else {
      out.push(product);
    }
  }
  return out;
}

router.get(
  '/',
  requireCompleteProfile,
  asyncHandler(async (req, res) => {
    const { search = '', status = 'all' } = req.query;
    const where = { sellerId: req.user.id };
    if (status === 'in_review') {
      where.rejectedAt = null;
      where.shopifyPublishedAt = null;
      where.status = { not: 'archived' };
    } else if (status === 'rejected') {
      where.rejectedAt = { not: null };
    } else if (status && status !== 'all') {
      where.status = status;
    }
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
    const fresh = await refreshShopifyStates(req.user.id, products);
    res.json({ products: fresh.map(mapProduct) });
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

// Product video upload (MP4, MOV or WebM, max 5 MB), sent as base64 like images.
router.post(
  '/video',
  requireCompleteProfile,
  asyncHandler(async (req, res) => {
    const saved = await saveUploadedVideo({ data: req.body?.data });
    res.status(201).json({ video: saved });
  }),
);

// Metafield definitions that already exist in Shopify, so sellers can pick a
// real namespace/key instead of guessing. Cached briefly; ?refresh=1 reloads.
let definitionCache = { at: 0, definitions: [] };
router.get(
  '/metafield-definitions',
  asyncHandler(async (req, res) => {
    const connection = await getConnection();
    if (!connection) return res.json({ configured: false, definitions: [] });
    const fresh = Date.now() - definitionCache.at < 5 * 60 * 1000;
    if (!fresh || req.query.refresh) {
      try {
        definitionCache = { at: Date.now(), definitions: await fetchMetafieldDefinitions(connection) };
      } catch (err) {
        if (!definitionCache.definitions.length) {
          return res.json({ configured: true, definitions: [], error: `Could not load Marketplace metafields: ${err.message}` });
        }
      }
    }
    // Product-reference fields (related / complementary products) pick from the
    // seller's own products that already exist in Shopify.
    const own = await prisma.product.findMany({
      where: { sellerId: req.user.id, shopifyProductId: { not: null } },
      select: { shopifyProductId: true, title: true },
      orderBy: { title: 'asc' },
    });
    const seen = new Set();
    const productOptions = [];
    for (const p of own) {
      if (seen.has(p.shopifyProductId)) continue;
      seen.add(p.shopifyProductId);
      productOptions.push({ value: p.shopifyProductId, label: p.title });
    }
    // The admin chooses which metafields appear in this form (null = all).
    const chosen = connection.formMetafields;
    const definitions = chosen
      ? definitionCache.definitions.filter((d) => chosen.includes(`${d.namespace}.${d.key}`))
      : definitionCache.definitions;
    res.json({ configured: true, definitions, productOptions, limited: Boolean(chosen) });
  }),
);

// --- Saved package sizes ("Saved dimensions" in the product form) -----------
const mapPreset = (p) => ({
  id: p.id,
  name: p.name,
  length_cm: num(p.lengthCm),
  width_cm: num(p.widthCm),
  height_cm: num(p.heightCm),
  weight_grams: p.weightGrams ?? null,
});

router.get(
  '/package-presets',
  asyncHandler(async (req, res) => {
    const presets = await prisma.packagePreset.findMany({
      where: { sellerId: req.user.id },
      orderBy: { name: 'asc' },
      take: 100,
    });
    res.json({ presets: presets.map(mapPreset) });
  }),
);

router.post(
  '/package-presets',
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const name = str(body.name, 60);
    if (!name || name.length < 2) throw new ApiError(400, 'Give these dimensions a name (2–60 characters).', 'VALIDATION');
    const dims = parseDimensions(body);
    if (!dims.lengthCm || !dims.widthCm || !dims.heightCm) {
      throw new ApiError(400, 'Enter the length, width and height before saving.', 'VALIDATION');
    }
    const weightGrams =
      body.weight_grams === undefined || body.weight_grams === null || body.weight_grams === ''
        ? null
        : validators.int(body.weight_grams, 'Weight', { min: 1, max: 100000 });
    const count = await prisma.packagePreset.count({ where: { sellerId: req.user.id } });
    const existing = await prisma.packagePreset.findUnique({
      where: { sellerId_name: { sellerId: req.user.id, name } },
    });
    if (!existing && count >= 100) throw new ApiError(400, 'You can save up to 100 sets of dimensions.', 'LIMIT');
    // Saving under an existing name updates it.
    const preset = await prisma.packagePreset.upsert({
      where: { sellerId_name: { sellerId: req.user.id, name } },
      update: { ...dims, weightGrams },
      create: { sellerId: req.user.id, name, ...dims, weightGrams },
    });
    res.status(existing ? 200 : 201).json({ preset: mapPreset(preset), updated: Boolean(existing) });
  }),
);

router.delete(
  '/package-presets/:presetId',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.presetId);
    const result = Number.isInteger(id)
      ? await prisma.packagePreset.deleteMany({ where: { id, sellerId: req.user.id } })
      : { count: 0 };
    if (!result.count) throw new ApiError(404, 'Saved dimensions not found.', 'NOT_FOUND');
    res.json({ deleted: true });
  }),
);

// What the product form needs to show the seller's earnings per sale.
router.get(
  '/fees',
  asyncHandler(async (req, res) => {
    const [settings, profile] = await Promise.all([
      loadSettings(),
      prisma.sellerProfile.findUnique({ where: { userId: req.user.id }, select: { gstin: true } }),
    ]);
    res.json({
      platform_fee_percent: settings.platform_fee_percent,
      // Only sellers with a GSTIN get the GST in their payout.
      gst_registered: Boolean(String(profile?.gstin || '').trim()),
    });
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
    // Opening the form reads the product from Shopify first, so edits made in
    // Shopify admin (metafields, SEO, prices…) are what the seller sees.
    if (product.shopifyProductId && req.query.fresh !== '0') {
      try {
        const connection = await getConnection();
        if (connection) {
          const pulled = await Promise.race([
            pullShopifyProduct(connection, product.shopifyProductId),
            new Promise((resolve) => setTimeout(() => resolve(null), 8000)),
          ]);
          if (pulled?.changed) Object.assign(product, await prisma.product.findUnique({ where: { id: product.id }, include: { category: { select: { name: true } } } }));
        }
      } catch (err) {
        console.warn(`[shopify] could not refresh product ${product.id} from Shopify: ${err.message}`);
      }
    }
    // Variant products: return every row of the group so the form can edit them together.
    let variants = [];
    if (product.optionNames?.length) {
      const rows = await prisma.product.findMany({
        where: { sellerId: req.user.id, handle: product.handle, optionNames: { isEmpty: false } },
        orderBy: { id: 'asc' },
        include: { category: { select: { name: true } } },
      });
      variants = rows.map(mapProduct);
    }
    res.json({ product: mapProduct(product), variants });
  }),
);

// Gallery from the form. Accepts `images` (ordered, first is featured) and
// keeps the legacy `image_url` working for old clients and CSV imports.
/** The product video: one of our own uploads, '' / null to remove, undefined = keep. */
function resolveVideo(body) {
  if (body.video_url === undefined) return undefined;
  if (body.video_url === null || body.video_url === '') return null;
  const path = ownVideoPath(body.video_url);
  if (!path) throw new ApiError(400, 'Upload the product video with the video uploader.', 'INVALID_VIDEO');
  return path;
}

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

/**
 * Category + tax for a product. Two ways:
 *  - product_type_id: the type decides the HSN code and the GST rate (the rate
 *    can depend on the price, so use taxFor(price) for every variant);
 *  - no type ("Other"): gst_rate from the form, else the seller's category
 *    default, with the seller's default HSN when its rate matches.
 * `keepTypeId` lets a product keep a type an admin has since switched off.
 */
async function resolveCategoryAndTax(body, sellerId, { keepTypeId = null } = {}) {
  const categoryId = validators.int(body.category_id, 'Category', { min: 1 });
  const category = await prisma.category.findUnique({ where: { id: categoryId } });
  if (!category) throw new ApiError(400, 'Choose a valid category.', 'INVALID_CATEGORY');

  // An HSN code picked on the Pricing & tax step decides HSN + GST rate.
  if (body.hsn_id !== undefined && body.hsn_id !== null && body.hsn_id !== '') {
    const row = await findUsableHsn(sellerId, body.hsn_id);
    if (!row) throw new ApiError(400, 'That HSN code is no longer available. Please choose again.', 'INVALID_HSN');
    const rate = num(row.gstRate);
    const hsn = { code: row.code, description: row.description };
    const taxFor = () => ({ gstRate: rate, hsn, productTypeId: null });
    return { category, type: null, gstRate: rate, hsn, taxFor };
  }

  const typeId = body.product_type_id;
  if (typeId !== undefined && typeId !== null && typeId !== '') {
    const type =
      keepTypeId && Number(typeId) === keepTypeId
        ? (await prisma.productType.findFirst({ where: { id: keepTypeId, categoryId } })) ||
          (await findUsableType(typeId, categoryId))
        : await findUsableType(typeId, categoryId);
    const hsn = { code: type.hsnCode, description: type.name };
    const taxFor = (price) => ({ gstRate: rateFor(type, price), hsn, productTypeId: type.id });
    return { category, type, gstRate: num(type.gstRate), hsn, taxFor };
  }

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
    throw new ApiError(400, `GST rate must be one of ${CURRENT_GST_RATES.join(', ')}%.`, 'INVALID_GST');
  }
  // The seller's default HSN for this category, when the GST rate still matches it.
  const hsnProfile = await prisma.sellerProfile.findUnique({
    where: { userId: sellerId },
    select: { hsnDefaults: true },
  });
  const snapshot = (hsnProfile?.hsnDefaults || {})[String(categoryId)];
  const hsn = snapshot && Number(snapshot.rate) === rate ? { code: snapshot.code, description: snapshot.description } : null;
  // No HSN chosen: use the seller's category default if there is one, else
  // leave the product's saved HSN as it is (undefined = not changed).
  const taxFor = () => ({ gstRate: rate, hsn: hsn || undefined, productTypeId: null });
  return { category, type: null, gstRate: rate, hsn, taxFor };
}

/** Tax fields for productData / prisma from a taxFor() result. */
const taxFields = (tax) => ({
  gstRate: tax.gstRate,
  ...(tax.hsn ? { hsnCode: tax.hsn.code ?? null, hsnDescription: tax.hsn.description ?? null } : {}),
  productTypeId: tax.productTypeId,
});


/**
 * Variant payload from the form:
 *   option_names: ["Size","Color"]
 *   variants: [{ id?, option_values: ["S","Blue"], sku, price, compare_at_price, stock, weight_grams }]
 */
function resolveVariants(body) {
  const names = normalizeOptionNames(body.option_names);
  const list = Array.isArray(body.variants) ? body.variants : [];
  if (!list.length) throw new ApiError(400, 'Add at least one variant.', 'INVALID_VARIANTS');
  if (list.length > MAX_VARIANTS) {
    throw new ApiError(400, `A product can have at most ${MAX_VARIANTS} variants.`, 'INVALID_VARIANTS');
  }
  const seenSku = new Set();
  const seenCombo = new Set();
  return {
    names,
    variants: list.map((raw, index) => {
      const label = `Variant ${index + 1}`;
      const values = normalizeOptionValues(raw.option_values, names);
      const combo = values.map((v) => v.toLowerCase()).join('\u0001');
      if (seenCombo.has(combo)) {
        throw new ApiError(400, `${values.join(' / ')} is listed twice.`, 'INVALID_VARIANTS');
      }
      seenCombo.add(combo);
      const sku = str(raw.sku, 80);
      if (!sku) throw new ApiError(400, `${label} (${values.join(' / ')}) needs a SKU.`, 'INVALID_VARIANTS');
      if (seenSku.has(sku.toLowerCase())) {
        throw new ApiError(400, `SKU ${sku} is used by more than one variant.`, 'INVALID_VARIANTS');
      }
      seenSku.add(sku.toLowerCase());
      const price = validators.money(raw.price, `Price for ${values.join(' / ')}`);
      const compareAt =
        raw.compare_at_price === '' || raw.compare_at_price === null || raw.compare_at_price === undefined
          ? null
          : validators.money(raw.compare_at_price, `Compare at price for ${values.join(' / ')}`);
      return {
        id: raw.id ? Number(raw.id) : null,
        values,
        sku,
        price,
        compareAt,
        stock: validators.int(raw.stock ?? 0, `Stock for ${values.join(' / ')}`, { min: 0, max: 1000000 }),
        // Optional photo for this variant (an uploaded file or https link).
        image: raw.image ? normalizeImages([raw.image], null, 1)[0] || null : null,
        // Weight is required: couriers price shipping by it.
        weight: validators.int(raw.weight_grams, `Weight for ${values.join(' / ')}`, { min: 1, max: 100000 }),
      };
    }),
  };
}

/** A handle no other product of this seller uses, so variant groups never merge by accident. */
async function uniqueHandle(sellerId, wanted) {
  const base = slugify(wanted) || 'product';
  let handle = base;
  for (let n = 2; n < 50; n += 1) {
    const taken = await prisma.product.findFirst({ where: { sellerId, handle }, select: { id: true } });
    if (!taken) return handle;
    handle = `${base}-${n}`;
  }
  return `${base}-${Date.now()}`;
}

async function skuTaken(sellerId, skus, ignoreIds = []) {
  const clash = await prisma.product.findFirst({
    where: {
      sellerId,
      id: { notIn: ignoreIds },
      OR: skus.map((sku) => ({ sku: { equals: sku, mode: 'insensitive' } })),
    },
    select: { sku: true },
  });
  if (clash) throw new ApiError(409, `SKU ${clash.sku} is already used by another product.`, 'DUPLICATE_SKU');
}

/**
 * Every product is sold under the seller's business name (the brand/vendor on
 * mechitrakar.com), which is also what fills the seller's own collection.
 * The name saved on their collection wins, so a renamed business keeps its
 * collection full.
 */
async function sellerVendor(sellerId) {
  const profile = await prisma.sellerProfile.findUnique({
    where: { userId: sellerId },
    select: { shopifyVendor: true, businessName: true },
  });
  return str(profile?.shopifyVendor || profile?.businessName, 120);
}

/** Search engine listing: blank uses the product title and description. */
const seoFields = (body) => ({
  seoTitle: str(body.seo_title, 255),
  seoDescription: str(body.seo_description, 320),
});

const shared = (body, category, gstRate, images, metafields, hsn = null, type = null) => ({
  hsnCode: hsn?.code,
  hsnDescription: hsn?.description,
  sellerId: undefined,
  categoryId: category.id,
  title: str(body.title, 200),
  description: str(body.description, 5000),
  vendor: str(body.vendor, 120),
  // Shopify "Product type": the seller's text, else the chosen type's name.
  productType: str(body.product_type, 120) || type?.name || null,
  tags: str(body.tags, 500),
  ...seoFields(body),
  gstRate,
  images,
  videoUrl: resolveVideo(body),
  metafields,
  // Every variant of a product ships in the same box size.
  ...parseDimensions(body),
});

async function pushGroupSafely(product, label) {
  try {
    const connection = await getConnection();
    if (!connection) return null;
    const result = await pushProduct(product, connection, { publish: false });
    await logSync('product_push', { updated: 1 }, `${label} “${product.title}” on Marketplace (publication unchanged).`);
    return { ok: true, ...result };
  } catch (err) {
    await logSync(
      'product_push',
      { errors: [{ message: err.message }] },
      `Marketplace ${label.toLowerCase()} failed for “${product.title}”: ${err.message}`,
    );
    return { ok: false, error: err.message };
  }
}

router.post(
  '/',
  requireCompleteProfile,
  asyncHandler(async (req, res) => {
    const body = req.body || {};

    // ---- Product with options (Size / Color …): one row per variant ----
    if (Array.isArray(body.option_names) && body.option_names.length) {
      requireFields(body, ['title', 'category_id']);
      const { category, gstRate, hsn, type, taxFor } = await resolveCategoryAndTax(body, req.user.id);
      const { names, variants } = resolveVariants(body);
      const images = resolveImages(body);
      const metafields = normalizeMetafields(body.metafields);
      const status = body.status
        ? validators.oneOf(body.status, ['active', 'draft', 'archived'], 'Status')
        : 'active';
      await skuTaken(req.user.id, variants.map((v) => v.sku));
      const handle = await uniqueHandle(req.user.id, str(body.handle, 200) || body.title);
      const base = { ...shared(body, category, gstRate, images, metafields, hsn, type), vendor: await sellerVendor(req.user.id) };

      const created = [];
      for (const v of variants) {
        created.push(
          await prisma.product.create({
            data: productData({
              ...base,
              ...taxFields(taxFor(v.price)),
              sellerId: req.user.id,
              handle,
              sku: v.sku,
              price: v.price,
              compareAtPrice: v.compareAt,
              stock: v.stock,
              weightGrams: v.weight,
              optionNames: names,
              optionValues: v.values,
              variantImage: v.image,
              status,
            }),
          }),
        );
      }

      // One Shopify product with all variants (unpublished — admin publishes).
      const shopify = await pushGroupSafely(created[0], 'Created');
      const rows = await prisma.product.findMany({
        where: { id: { in: created.map((p) => p.id) } },
        orderBy: { id: 'asc' },
        include: { category: { select: { name: true } } },
      });
      return res.status(201).json({
        product: mapProduct(rows[0]),
        variants: rows.map(mapProduct),
        shopify: shopify ? { ...shopify, published: false } : null,
      });
    }

    requireFields(body, ['title', 'sku', 'price', 'category_id']);
    const { category, type, taxFor } = await resolveCategoryAndTax(body, req.user.id);

    const title = str(body.title, 200);
    const sku = str(body.sku, 80);
    const price = validators.money(body.price, 'Price');
    const compareAt =
      body.compare_at_price === '' || body.compare_at_price === null || body.compare_at_price === undefined
        ? null
        : validators.money(body.compare_at_price, 'Compare at price');
    const stock = validators.int(body.stock ?? 0, 'Stock', { min: 0, max: 1000000 });
    const weight = validators.int(body.weight_grams, 'Weight', { min: 1, max: 100000 });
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
        handle: await uniqueHandle(req.user.id, str(body.handle, 200) || title),
        metafields: normalizeMetafields(body.metafields),
        vendor: await sellerVendor(req.user.id),
        productType: str(body.product_type, 120) || type?.name || null,
        tags: str(body.tags, 500),
        ...seoFields(body),
        sku,
        price,
        compareAtPrice: compareAt,
        stock,
        weightGrams: weight,
        ...parseDimensions(body),
        ...taxFields(taxFor(price)),
        imageUrl: str(body.image_url, 500),
        images,
        videoUrl: resolveVideo(body) ?? null,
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
          `Created “${product.title}” in Marketplace, unpublished — waiting for an admin to publish it.`,
        );
      }
    } catch (err) {
      // A Shopify problem must never lose the seller's product.
      shopify = { ok: false, error: err.message };
      await logSync(
        'product_push',
        { errors: [{ message: err.message }] },
        `Marketplace create failed for “${product.title}”: ${err.message}`,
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

    // ---- Edit a product together with all of its variants ----
    if (Array.isArray(body.option_names) && body.option_names.length) {
      const merged = { ...mapProduct(existing), ...body };
      requireFields(merged, ['title', 'category_id']);
      const { category, gstRate, hsn, type, taxFor } = await resolveCategoryAndTax(merged, req.user.id, {
        keepTypeId: existing.productTypeId,
      });
      const { names, variants } = resolveVariants(body);
      const images = resolveImages({ ...merged, images: body.images !== undefined ? body.images : existing.images });
      const metafields = normalizeMetafields(body.metafields);
      const status = validators.oneOf(merged.status || 'active', ['active', 'draft', 'archived'], 'Status');

      const group = await prisma.product.findMany({
        where: { sellerId: req.user.id, handle: existing.handle },
        orderBy: { id: 'asc' },
      });
      if (!group.some((p) => p.id === existing.id)) group.push(existing);
      const onShopify = group.find((p) => p.shopifyProductId);
      const oldNames = group.find((p) => p.optionNames?.length)?.optionNames || [];
      if (onShopify && oldNames.join('|').toLowerCase() !== names.join('|').toLowerCase()) {
        throw new ApiError(
          409,
          'Option names cannot be changed once the product is on Marketplace. Add values to the existing options, or create a new product.',
          'OPTIONS_LOCKED',
        );
      }
      const groupIds = new Set(group.map((p) => p.id));
      for (const v of variants) {
        if (v.id && !groupIds.has(v.id)) throw new ApiError(400, 'One of the variants does not belong to this product.', 'INVALID_VARIANTS');
      }
      await skuTaken(req.user.id, variants.map((v) => v.sku), [...groupIds]);

      const keepIds = new Set(variants.filter((v) => v.id).map((v) => v.id));
      const removed = group.filter((p) => !keepIds.has(p.id));
      const base = { ...shared(merged, category, gstRate, images, metafields, hsn, type), vendor: await sellerVendor(req.user.id) };

      // Variants taken off the product are removed from Shopify first.
      const shopifyProductId = group.find((p) => p.shopifyProductId)?.shopifyProductId;
      let shopify = null;
      if (shopifyProductId && removed.length) {
        try {
          const connection = await getConnection();
          if (connection) {
            const ids = removed.map((p) => p.shopifyVariantId).filter(Boolean);
            if (ids.length && variants.length) await deleteVariants(connection, shopifyProductId, ids);
          }
        } catch (err) {
          throw new ApiError(502, `A removed variant could not be deleted from Marketplace, so nothing was changed: ${err.message}`, 'SHOPIFY_DELETE_FAILED');
        }
      }
      if (removed.length) await prisma.product.deleteMany({ where: { id: { in: removed.map((p) => p.id) } } });

      const saved = [];
      for (const v of variants) {
        const data = productData({
          ...base,
          ...taxFields(taxFor(v.price)),
          sellerId: req.user.id,
          handle: existing.handle,
          sku: v.sku,
          price: v.price,
          compareAtPrice: v.compareAt,
          stock: v.stock,
          weightGrams: v.weight,
          optionNames: names,
          optionValues: v.values,
          variantImage: v.image,
          status,
          shopifyProductId: shopifyProductId || null,
        });
        if (v.id) {
          const { sellerId: _s, shopifyProductId: _p, shopifyVariantId: _v, ...updateData } = data;
          // Saving again sends a rejected listing back to review.
          saved.push(await prisma.product.update({ where: { id: v.id }, data: { ...updateData, rejectedAt: null, rejectionReason: null } }));
        } else {
          saved.push(await prisma.product.create({ data }));
        }
      }

      if (shopifyProductId) shopify = await pushGroupSafely(saved[0], 'Updated');
      const rows = await prisma.product.findMany({
        where: { id: { in: saved.map((p) => p.id) } },
        orderBy: { id: 'asc' },
        include: { category: { select: { name: true } } },
      });
      return res.json({ product: mapProduct(rows[0]), variants: rows.map(mapProduct), shopify });
    }

    const merged = {
      ...mapProduct(existing),
      ...body,
    };
    requireFields(merged, ['title', 'sku', 'price', 'category_id']);
    const { category, type, taxFor } = await resolveCategoryAndTax(merged, req.user.id, {
      keepTypeId: existing.productTypeId,
    });
    const price = validators.money(merged.price, 'Price');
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
        metafields: body.metafields !== undefined ? normalizeMetafields(body.metafields) : undefined,
        vendor: await sellerVendor(req.user.id),
        productType: str(merged.product_type, 120) || type?.name || null,
        tags: str(merged.tags, 500),
        ...seoFields(merged),
        sku: str(merged.sku, 80),
        price,
        compareAtPrice:
          merged.compare_at_price === null || merged.compare_at_price === ''
            ? null
            : validators.money(merged.compare_at_price, 'Compare at price'),
        stock: validators.int(merged.stock ?? 0, 'Stock', { min: 0, max: 1000000 }),
        weightGrams: validators.int(merged.weight_grams, 'Weight', { min: 1, max: 100000 }),
        ...parseDimensions(body),
        ...taxFields(taxFor(price)),
        imageUrl: images[0] || null,
        images,
        ...(body.video_url !== undefined ? { videoUrl: resolveVideo(body) } : {}),
        status: validators.oneOf(merged.status || 'active', ['active', 'draft', 'archived'], 'Status'),
        // Saving again sends a rejected listing back to review.
        rejectedAt: null,
        rejectionReason: null,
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
            `Updated “${product.title}” on Marketplace (publication unchanged).`,
          );
        }
      } catch (err) {
        shopify = { ok: false, error: err.message };
        await logSync(
          'product_push',
          { errors: [{ message: err.message }] },
          `Marketplace update failed for “${product.title}”: ${err.message}`,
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
      // Other variants of the same Shopify product remain: remove only this one.
      const siblings = await prisma.product.count({
        where: { shopifyProductId: product.shopifyProductId, id: { not: product.id } },
      });
      if (connection && siblings > 0) {
        try {
          const result = await deleteVariants(connection, product.shopifyProductId, [product.shopifyVariantId]);
          shopify = { ok: true, variant_only: true, ...result };
          await logSync('product_push', { updated: 1 }, `Removed variant ${product.sku} of “${product.title}” from Marketplace.`);
        } catch (err) {
          throw new ApiError(502, `This variant could not be removed from Marketplace, so it was kept here: ${err.message}`, 'SHOPIFY_DELETE_FAILED');
        }
      } else if (connection) {
        try {
          const result = await deleteProduct(connection, product.shopifyProductId);
          shopify = { ok: true, ...result };
          await logSync('product_push', { updated: 1 }, `Deleted “${product.title}” from Marketplace.`);
        } catch (err) {
          await logSync(
            'product_push',
            { errors: [{ message: err.message }] },
            `Marketplace delete failed for “${product.title}”: ${err.message}`,
          );
          throw new ApiError(
            502,
            `This product could not be removed from Marketplace, so it was kept here: ${err.message}`,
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

    const [categories, profile, types] = await Promise.all([
      prisma.category.findMany(),
      prisma.sellerProfile.findUnique({
        where: { userId: req.user.id },
        select: { gstDefaults: true, hsnDefaults: true },
      }),
      prisma.productType.findMany({ where: { active: true } }),
    ]);
    const gstDefaults = profile?.gstDefaults || {};
    const hsnDefaults = profile?.hsnDefaults || {};

    const errors = [...parsed.errors];
    let created = 0;
    let skipped = 0;
    let updated = 0;
    const handles = new Set();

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

      // A "Type" column that names one of the category's product types sets
      // the HSN and GST from that type; otherwise the category defaults apply.
      const typeName = String(row.product_type || '').trim().toLowerCase();
      const defaultTypeId = hsnDefaults[String(category.id)]?.product_type_id;
      const type =
        (typeName ? types.find((t) => t.categoryId === category.id && t.name.toLowerCase() === typeName) : null) ||
        (defaultTypeId ? types.find((t) => t.id === defaultTypeId) : null) ||
        null;
      const gstRate = type ? rateFor(type, row.price) : Number(gstDefaults[String(category.id)] ?? num(category.gstRate));
      const duplicate = await prisma.product.findFirst({
        where: { sellerId: req.user.id, sku: { equals: row.sku, mode: 'insensitive' } },
        select: { id: true, images: true, imageUrl: true, optionNames: true },
      });
      if (duplicate) {
        // Re-importing a product that was saved as separate rows: turn it into a variant.
        if (row.option_names?.length && !(duplicate.optionNames || []).length) {
          const hasImages = (duplicate.images || []).length > 0 || Boolean(duplicate.imageUrl);
          const gallery = productData({
            sellerId: req.user.id, categoryId: category.id, title: row.title, sku: row.sku, price: 0, images: row.images || [],
          });
          await prisma.product.update({
            where: { id: duplicate.id },
            data: {
              title: row.title,
              handle: row.handle || undefined,
              optionNames: row.option_names,
              optionValues: row.option_values,
              ...(!hasImages && row.images?.length ? { images: gallery.images, imageUrl: gallery.imageUrl } : {}),
            },
          });
          updated += 1;
          continue;
        }
        // Re-importing a product that was saved without pictures: fill them in.
        const hasImages = (duplicate.images || []).length > 0 || Boolean(duplicate.imageUrl);
        if (!hasImages && row.images?.length) {
          const gallery = productData({
            sellerId: req.user.id, categoryId: category.id, title: row.title, sku: row.sku, price: 0, images: row.images,
          });
          await prisma.product.update({
            where: { id: duplicate.id },
            data: { images: gallery.images, imageUrl: gallery.imageUrl },
          });
          updated += 1;
          continue;
        }
        skipped += 1;
        errors.push({ row: row.line, message: `${label}: SKU ${row.sku} already exists and was skipped.` });
        continue;
      }

      if (!(Number(row.grams) > 0)) {
        skipped += 1;
        errors.push({ row: row.line, message: `${label}: weight is missing. Fill the "Variant Grams" column (weight in grams).` });
        continue;
      }

      await prisma.product.create({
        data: productData({
          sellerId: req.user.id,
          categoryId: category.id,
          title: row.title,
          description: row.description || null,
          handle: row.handle,
          vendor: await sellerVendor(req.user.id),
          productType: row.product_type || null,
          tags: row.tags || null,
          sku: row.sku,
          price: row.price,
          compareAtPrice: row.compare_at_price,
          stock: row.stock ?? 0,
          weightGrams: row.grams ?? null,
          gstRate,
          imageUrl: row.image_url || null,
          images: row.images || [],
          optionNames: row.option_names || [],
          optionValues: row.option_values || [],
          // The seller's default HSN for the category, when its rate still matches.
          ...(() => {
            if (type) return { hsnCode: type.hsnCode, hsnDescription: type.name, productTypeId: type.id };
            const h = hsnDefaults[String(category.id)];
            return h && Number(h.rate) === gstRate ? { hsnCode: h.code, hsnDescription: h.description } : {};
          })(),
          status: row.status || 'active',
        }),
      });
      created += 1;
      handles.add(row.handle || row.sku);
    }

    const productCount = handles.size;
    const ok = created > 0 || updated > 0;
    res.status(ok ? 201 : 400).json({
      ok,
      created,
      products: productCount,
      updated,
      skipped,
      errors,
      message: ok
        ? [
            created
              ? `${productCount} product${productCount === 1 ? '' : 's'} imported${
                  created !== productCount ? ` (${created} variants)` : ''
                }`
              : '',
            updated ? `${updated} existing variant${updated === 1 ? '' : 's'} updated with images` : '',
            skipped ? `${skipped} skipped` : '',
          ]
            .filter(Boolean)
            .join(', ') + '.'
        : 'No products were imported. Please fix the errors below.',
    });
  }),
);

export default router;