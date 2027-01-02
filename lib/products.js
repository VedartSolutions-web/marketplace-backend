import { num } from '../db.js';
import { ApiError } from './http.js';
import { publicUploadUrl } from './uploads.js';

/** How many images one product can carry — the add/edit form offers the same. */
export const MAX_PRODUCT_IMAGES = 6;

export const MAX_VARIANTS = 100;
export const MAX_OPTIONS = 3;
export const MAX_METAFIELDS = 40;
export const METAFIELD_TYPES = [
  'single_line_text_field',
  'multi_line_text_field',
  'number_integer',
  'number_decimal',
  'boolean',
  'url',
  'date',
  'date_time',
  'color',
  'json',
  'rich_text_field',
  'metaobject_reference',
  'list.metaobject_reference',
  'product_reference',
  'list.product_reference',
  'list.single_line_text_field',
];

/** Option names for a variant product, e.g. ["Size", "Color"] (1-3, unique). */
export function normalizeOptionNames(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const names = [];
  for (const item of list) {
    const name = String(item ?? '').trim().slice(0, 30);
    if (!name) continue;
    if (names.some((n) => n.toLowerCase() === name.toLowerCase())) {
      throw new ApiError(400, `Option name “${name}” is used twice.`, 'INVALID_OPTIONS');
    }
    names.push(name);
  }
  if (!names.length) throw new ApiError(400, 'Add at least one option, like Size or Color.', 'INVALID_OPTIONS');
  if (names.length > MAX_OPTIONS) {
    throw new ApiError(400, `A product can have at most ${MAX_OPTIONS} options.`, 'INVALID_OPTIONS');
  }
  return names;
}

/** One variant's option values, one per option name. */
export function normalizeOptionValues(raw, names) {
  const list = Array.isArray(raw) ? raw : [];
  const values = names.map((_, i) => String(list[i] ?? '').trim().slice(0, 60));
  if (values.some((v) => !v)) {
    throw new ApiError(400, 'Every variant needs a value for each option.', 'INVALID_OPTIONS');
  }
  return values;
}

/** Metafields from the form: [{ namespace, key, type, value }]. */
export function normalizeMetafields(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  if (!Array.isArray(raw)) throw new ApiError(400, 'Metafields must be a list.', 'INVALID_METAFIELDS');
  if (raw.length > MAX_METAFIELDS) {
    throw new ApiError(400, `Add at most ${MAX_METAFIELDS} metafields.`, 'INVALID_METAFIELDS');
  }
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const namespace = String(item?.namespace ?? 'custom').trim() || 'custom';
    const key = String(item?.key ?? '').trim();
    const type = String(item?.type ?? 'single_line_text_field').trim();
    const value = String(item?.value ?? '').trim();
    if (!key && !value) continue; // ignore an untouched blank row
    const label = `${namespace}.${key || '?'}`;
    if (!/^[A-Za-z0-9_-]{3,255}$/.test(namespace)) {
      throw new ApiError(400, `Metafield namespace “${namespace}” needs 3+ letters, numbers, - or _.`, 'INVALID_METAFIELDS');
    }
    if (!/^[A-Za-z0-9_-]{3,64}$/.test(key)) {
      throw new ApiError(400, `Metafield key “${key}” needs 3+ letters, numbers, - or _.`, 'INVALID_METAFIELDS');
    }
    if (!METAFIELD_TYPES.includes(type)) {
      throw new ApiError(400, `Metafield ${label} has an unsupported type.`, 'INVALID_METAFIELDS');
    }
    if (!value) throw new ApiError(400, `Metafield ${label} needs a value.`, 'INVALID_METAFIELDS');
    const maxLength = ['rich_text_field', 'multi_line_text_field', 'json'].includes(type) ? 20000 : 2000;
    if (value.length > maxLength) throw new ApiError(400, `Metafield ${label} is too long.`, 'INVALID_METAFIELDS');
    if (type === 'number_integer' && !/^-?\d+$/.test(value)) {
      throw new ApiError(400, `Metafield ${label} must be a whole number.`, 'INVALID_METAFIELDS');
    }
    if (type === 'number_decimal' && !Number.isFinite(Number(value))) {
      throw new ApiError(400, `Metafield ${label} must be a number.`, 'INVALID_METAFIELDS');
    }
    if (type === 'boolean' && !['true', 'false'].includes(value.toLowerCase())) {
      throw new ApiError(400, `Metafield ${label} must be true or false.`, 'INVALID_METAFIELDS');
    }
    if (type === 'url' && !/^https?:\/\//i.test(value)) {
      throw new ApiError(400, `Metafield ${label} must be a full https link.`, 'INVALID_METAFIELDS');
    }
    if (type === 'color' && !/^#[0-9a-fA-F]{6}$/.test(value)) {
      throw new ApiError(400, `Metafield ${label} must be a color like #1a2b3c.`, 'INVALID_METAFIELDS');
    }
    if (type === 'date_time' && Number.isNaN(Date.parse(value))) {
      throw new ApiError(400, `Metafield ${label} must be a date and time.`, 'INVALID_METAFIELDS');
    }
    if (type === 'rich_text_field') {
      let parsed;
      try { parsed = JSON.parse(value); } catch { parsed = undefined; }
      if (!parsed || parsed.type !== 'root' || !Array.isArray(parsed.children)) {
        throw new ApiError(400, `Metafield ${label} has an invalid rich text value.`, 'INVALID_METAFIELDS');
      }
    }
    if (type.endsWith('_reference')) {
      const ok = (v) => typeof v === 'string' && /^gid:\/\/shopify\/(Metaobject|Product)\/\d+$/.test(v);
      let refs;
      if (type.startsWith('list.')) {
        try { refs = JSON.parse(value); } catch { refs = null; }
        if (!Array.isArray(refs) || !refs.length || !refs.every(ok)) refs = null;
      } else {
        refs = ok(value) ? [value] : null;
      }
      if (!refs) throw new ApiError(400, `Metafield ${label} has an invalid selection.`, 'INVALID_METAFIELDS');
    }
    if (type === 'json' || type.startsWith('list.')) {
      let parsed;
      try { parsed = JSON.parse(value); } catch { parsed = undefined; }
      if (parsed === undefined || (type.startsWith('list.') && !Array.isArray(parsed))) {
        throw new ApiError(400, `Metafield ${label} has an invalid value.`, 'INVALID_METAFIELDS');
      }
    }
    if (type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw new ApiError(400, `Metafield ${label} must be a date like 2026-11-19.`, 'INVALID_METAFIELDS');
    }
    const id = `${namespace}.${key}`.toLowerCase();
    if (seen.has(id)) throw new ApiError(400, `Metafield ${label} is listed twice.`, 'INVALID_METAFIELDS');
    seen.add(id);
    out.push({ namespace, key, type, value: type === 'boolean' ? value.toLowerCase() : value });
  }
  return out;
}

const isImageSource = (value) => /^(https?:\/\/|\/uploads\/|\/api\/uploads\/)/i.test(value);

/**
 * Ordered gallery for a product: uploaded files (`/uploads/...`) and https
 * URLs (Shopify imports, CSV rows) are allowed. Returns [] when nothing valid
 * is supplied, and falls back to a single legacy `image_url`.
 */
export function normalizeImages(images, fallback = null, limit = MAX_PRODUCT_IMAGES) {
  const list = Array.isArray(images) ? images : images ? [images] : [];
  const cleaned = [];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const value = raw.trim();
    if (!value || value.length > 500 || !isImageSource(value)) continue;
    // Keep our own files in their stored form (/uploads/...), whichever address the browser had.
    if (value.startsWith('/api/uploads/')) {
      const stored = value.slice(4);
      if (!cleaned.includes(stored)) cleaned.push(stored);
      if (cleaned.length >= limit) break;
      continue;
    }
    if (!cleaned.includes(value)) cleaned.push(value);
    if (cleaned.length >= limit) break;
  }
  if (!cleaned.length && typeof fallback === 'string') {
    const value = fallback.trim();
    if (value && value.length <= 500 && isImageSource(value)) cleaned.push(value);
  }
  return cleaned;
}

/** Prisma product -> JSON contract used by the React app (snake_case). */
export function mapProduct(product) {
  const images = normalizeImages(product.images, product.imageUrl);
  return {
    id: product.id,
    seller_id: product.sellerId,
    category_id: product.categoryId,
    title: product.title,
    description: product.description,
    handle: product.handle,
    vendor: product.vendor,
    product_type: product.productType,
    product_type_id: product.productTypeId ?? null,
    tags: product.tags,
    sku: product.sku,
    price: num(product.price),
    compare_at_price: product.compareAtPrice === null ? null : num(product.compareAtPrice),
    stock: product.stock,
    weight_grams: product.weightGrams,
    length_cm: product.lengthCm === null || product.lengthCm === undefined ? null : num(product.lengthCm),
    width_cm: product.widthCm === null || product.widthCm === undefined ? null : num(product.widthCm),
    height_cm: product.heightCm === null || product.heightCm === undefined ? null : num(product.heightCm),
    gst_rate: num(product.gstRate),
    image_url: product.imageUrl || images[0] || null,
    // Stored as /uploads/videos/…; sent with the API origin so it plays from any frontend host.
    video_url: product.videoUrl ? publicUploadUrl(product.videoUrl) : null,
    images,
    hsn_code: product.hsnCode || null,
    hsn_description: product.hsnDescription || null,
    option_names: product.optionNames || [],
    option_values: product.optionValues || [],
    variant_label: (product.optionValues || []).join(' / '),
    variant_image: product.variantImage || null,
    seo_title: product.seoTitle || '',
    seo_description: product.seoDescription || '',
    metafields: Array.isArray(product.metafields) ? product.metafields : [],
    status: product.status,
    created_at: product.createdAt,
    updated_at: product.updatedAt,
    category_name: product.category?.name || null,
    shopify_product_id: product.shopifyProductId || null,
    shopify_variant_id: product.shopifyVariantId || null,
    shopify_synced_at: product.shopifySyncedAt || null,
    shopify_published_at: product.shopifyPublishedAt || null,
    shopify_last_error: product.shopifyLastError || null,
    // Status the product has in the Shopify store: active, draft, unlisted,
    // archived or deleted (null when it is not on the store yet).
    shopify_status: product.shopifyProductId ? product.shopifyStatus || null : null,
    rejected_at: product.rejectedAt || null,
    rejection_reason: product.rejectionReason || null,
    // Admin approval = published to the sales channel. Until then it is in review.
    review_status: product.rejectedAt ? 'rejected' : product.shopifyPublishedAt ? 'approved' : 'in_review',
  };
}

export const slugify = (value) =>
  String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/** Shared record builder so manual entry, CSV and Shopify imports agree. */
export function productData({
  sellerId,
  categoryId,
  title,
  description = null,
  handle = null,
  vendor = null,
  productType = null,
  tags = null,
  sku,
  price,
  compareAtPrice = null,
  stock = 0,
  weightGrams = null,
  lengthCm = undefined,
  widthCm = undefined,
  heightCm = undefined,
  gstRate = 18,
  imageUrl = null,
  images = [],
  videoUrl = undefined,
  optionNames = [],
  optionValues = [],
  variantImage = undefined,
  seoTitle = undefined,
  seoDescription = undefined,
  hsnCode = undefined,
  hsnDescription = undefined,
  productTypeId = undefined,
  metafields = null,
  status = 'active',
  shopifyProductId = null,
  shopifyVariantId = null,
}) {
  const gallery = normalizeImages(images, imageUrl);
  return {
    sellerId,
    categoryId,
    title: String(title).slice(0, 200),
    description,
    handle: handle || slugify(title),
    vendor,
    productType,
    tags,
    sku: String(sku).slice(0, 80),
    price,
    compareAtPrice,
    stock,
    weightGrams,
    ...(lengthCm !== undefined ? { lengthCm } : {}),
    ...(widthCm !== undefined ? { widthCm } : {}),
    ...(heightCm !== undefined ? { heightCm } : {}),
    gstRate,
    imageUrl: gallery[0] || null,
    images: gallery,
    videoUrl,
    optionNames,
    optionValues,
    ...(variantImage !== undefined ? { variantImage } : {}),
    ...(seoTitle !== undefined ? { seoTitle } : {}),
    ...(seoDescription !== undefined ? { seoDescription } : {}),
    hsnCode,
    hsnDescription,
    productTypeId,
    metafields: Array.isArray(metafields) ? metafields : undefined,
    status,
    shopifyProductId,
    shopifyVariantId,
  };
}
const DIMENSIONS = [
  ['length_cm', 'lengthCm', 'Length'],
  ['width_cm', 'widthCm', 'Width'],
  ['height_cm', 'heightCm', 'Height'],
];

/**
 * Package length/width/height in cm from a request body. Only the fields sent
 * are returned (blank clears one), each 0.1–1000 cm, rounded to 0.1 cm.
 */
export function parseDimensions(body = {}) {
  const out = {};
  for (const [key, field, label] of DIMENSIONS) {
    if (!(key in body) || body[key] === undefined) continue;
    const raw = body[key];
    if (raw === null || raw === '') {
      out[field] = null;
      continue;
    }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0.1 || n > 1000) {
      throw new ApiError(400, `${label} must be between 0.1 and 1000 cm.`, 'INVALID_DIMENSION');
    }
    out[field] = Math.round(n * 10) / 10;
  }
  return out;
}