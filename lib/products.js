import { num } from '../db.js';

/** How many images one product can carry — the add/edit form offers the same. */
export const MAX_PRODUCT_IMAGES = 8;

const isImageSource = (value) => /^(https?:\/\/|\/uploads\/)/i.test(value);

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
    tags: product.tags,
    sku: product.sku,
    price: num(product.price),
    compare_at_price: product.compareAtPrice === null ? null : num(product.compareAtPrice),
    stock: product.stock,
    weight_grams: product.weightGrams,
    gst_rate: num(product.gstRate),
    image_url: product.imageUrl || images[0] || null,
    images,
    status: product.status,
    created_at: product.createdAt,
    updated_at: product.updatedAt,
    category_name: product.category?.name || null,
    shopify_product_id: product.shopifyProductId || null,
    shopify_variant_id: product.shopifyVariantId || null,
    shopify_synced_at: product.shopifySyncedAt || null,
    shopify_published_at: product.shopifyPublishedAt || null,
    shopify_last_error: product.shopifyLastError || null,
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
  gstRate = 18,
  imageUrl = null,
  images = [],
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
    gstRate,
    imageUrl: gallery[0] || null,
    images: gallery,
    status,
    shopifyProductId,
    shopifyVariantId,
  };
}
