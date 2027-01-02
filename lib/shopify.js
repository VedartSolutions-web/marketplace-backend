import crypto from 'node:crypto';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { prisma, num } from '../db.js';
import { ApiError } from './http.js';
import { productData, slugify } from './products.js';
import { uploadDir } from './uploads.js';
import { createOrder, updateOrderStatus, updatePaymentStatus } from './orders.js';
import {
  mapShopifyFulfillment,
  mapShopifyFinancial,
  normaliseRestFulfillment,
  normaliseRestShipment,
} from './orderStatus.js';

export const SHOPIFY_API_VERSION = '2026-10';

const REQUIRED_ENV = ['SHOPIFY_SHOP_DOMAIN', 'SHOPIFY_ACCESS_TOKEN'];
const readEnv = (key) => String(process.env[key] || '').trim();

/** Accepts "shop", "shop.myshopify.com" or a full admin URL. */
export function normaliseShopDomain(raw) {
  let value = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
  if (!value) return '';
  if (!value.includes('.')) value = `${value}.myshopify.com`;
  return value;
}

/**
 * Shopify credentials come from backend/.env only. Nothing secret is stored in
 * the database, and nothing secret is ever returned to the browser.
 */
export function shopifyEnvStatus() {
  const missing = REQUIRED_ENV.filter((key) => !readEnv(key));
  const domain = normaliseShopDomain(readEnv('SHOPIFY_SHOP_DOMAIN'));
  return {
    configured: missing.length === 0 && Boolean(domain),
    shop_domain: domain || null,
    api_version: readEnv('SHOPIFY_API_VERSION') || SHOPIFY_API_VERSION,
    has_access_token: Boolean(readEnv('SHOPIFY_ACCESS_TOKEN')),
    has_webhook_secret: Boolean(readEnv('SHOPIFY_WEBHOOK_SECRET')),
    base_url_override: readEnv('SHOPIFY_API_BASE_URL') || null,
    missing,
  };
}

/** Saved admin options, independent of whether .env has credentials yet. */
export const getShopifySettings = () => prisma.shopifyConnection.findUnique({ where: { id: 1 } });
const getSettingsRow = getShopifySettings;

/** Env credentials merged with the admin-editable options saved in the database. */
export async function getConnection() {
  const env = shopifyEnvStatus();
  if (!env.configured) return null;
  const settings = await getSettingsRow();
  return {
    id: 1,
    shopDomain: env.shop_domain,
    accessToken: readEnv('SHOPIFY_ACCESS_TOKEN'),
    apiVersion: env.api_version,
    webhookSecret: readEnv('SHOPIFY_WEBHOOK_SECRET') || null,
    baseUrl: env.base_url_override,
    sellerId: settings?.sellerId ?? null,
    categoryId: settings?.categoryId ?? null,
    autoImportOrders: settings?.autoImportOrders ?? true,
    salesChannel: settings?.salesChannel ?? null,
    formMetafields: Array.isArray(settings?.formMetafields) ? settings.formMetafields : null,
    lastSyncedAt: settings?.lastSyncedAt ?? null,
    lastError: settings?.lastError ?? null,
  };
}

export function connectionSummary(connection, settings = null) {
  const env = shopifyEnvStatus();
  // `connection` is null until .env is filled in; the saved options still load.
  const options = connection || settings;
  return {
    configured: env.configured,
    connected: env.configured && Boolean(connection),
    shop_domain: connection?.shopDomain || env.shop_domain,
    api_version: env.api_version,
    has_webhook_secret: env.has_webhook_secret,
    missing_env: env.missing,
    seller_id: options?.sellerId ?? null,
    category_id: options?.categoryId ?? null,
    auto_import_orders: options?.autoImportOrders ?? true,
    sales_channel: options?.salesChannel ?? null,
    // Metafields shown in the seller product form ("namespace.key"); null = all.
    form_metafields: Array.isArray(options?.formMetafields) ? options.formMetafields : null,
    last_synced_at: options?.lastSyncedAt ?? null,
    last_error: options?.lastError ?? null,
  };
}

/** Saves the admin options (never credentials) into the single settings row. */
export async function saveShopifySettings(data) {
  return prisma.shopifyConnection.upsert({
    where: { id: 1 },
    update: data,
    create: { id: 1, ...data },
  });
}

/** Records sync timestamps/errors on the settings row, creating it if needed. */
export async function touchShopifySettings(data = {}) {
  try {
    await prisma.shopifyConnection.upsert({
      where: { id: 1 },
      update: data,
      create: { id: 1, ...data },
    });
  } catch (err) {
    console.error('[shopify] could not update settings row:', err.message);
  }
}

export async function requireConnection() {
  const connection = await getConnection();
  if (!connection) {
    const { missing } = shopifyEnvStatus();
    throw new ApiError(
      503,
      missing.length
        ? `Marketplace is not configured. Set ${missing.join(' and ')} in backend/.env and restart the API.`
        : 'Marketplace is not configured. Check SHOPIFY_SHOP_DOMAIN in backend/.env.',
      'SHOPIFY_NOT_CONFIGURED',
    );
  }
  return connection;
}

// --- GraphQL transport -----------------------------------------------------
export async function shopifyRequest(connection, query, variables = {}) {
  const version = connection.apiVersion || SHOPIFY_API_VERSION;
  const base = String(connection.baseUrl || `https://${connection.shopDomain}`).replace(/\/+$/, '');
  const url = `${base}/admin/api/${version}/graphql.json`;

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Shopify-Access-Token': connection.accessToken,
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(25000),
    });
  } catch (err) {
    throw new ApiError(
      502,
      // "fetch failed" alone hides the reason; the cause says DNS, timeout, refused…
      `Could not reach ${connection.shopDomain}: ${err.message}${
        err.cause?.code || err.cause?.message ? ` (${err.cause.code || err.cause.message})` : ''
      }. Check this computer's internet connection, firewall or proxy.`,
      'SHOPIFY_UNREACHABLE',
    );
  }

  const text = await res.text();
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }

  if (res.status === 401 || res.status === 403) {
    throw new ApiError(
      502,
      'Marketplace rejected these credentials. Reinstall the app (or regenerate the Admin API access token) and check the scopes.',
      'SHOPIFY_AUTH',
    );
  }
  if (res.status === 404) {
    throw new ApiError(
      502,
      `Marketplace returned 404 for ${connection.shopDomain}. Check the store domain, and that Admin API version ${version} exists for this store (try 2025-10 or 2026-01).`,
      'SHOPIFY_NOT_FOUND',
    );
  }
  if (!res.ok) {
    throw new ApiError(502, `Marketplace returned HTTP ${res.status}.`, 'SHOPIFY_HTTP', {
      body: text.slice(0, 400),
    });
  }
  if (!payload) {
    throw new ApiError(502, 'Marketplace returned an unreadable response.', 'SHOPIFY_BAD_RESPONSE');
  }
  if (payload.errors) {
    const messages = Array.isArray(payload.errors)
      ? payload.errors.map((e) => e.message).join('; ')
      : String(payload.errors);
    throw new ApiError(502, `Marketplace API error: ${messages}`, 'SHOPIFY_ERROR');
  }
  return payload.data;
}

export function assertNoUserErrors(userErrors, action) {
  if (Array.isArray(userErrors) && userErrors.length) {
    throw new ApiError(
      422,
      `Marketplace could not ${action}: ${userErrors.map((e) => e.message).join('; ')}`,
      'SHOPIFY_USER_ERROR',
    );
  }
}

export async function testConnection(connection) {
  const data = await shopifyRequest(
    connection,
    `query ShopInfo {
       shop { name myshopifyDomain currencyCode ianaTimezone plan { displayName } }
     }`,
  );
  return data.shop;
}

// --- Product import (Shopify -> marketplace) -------------------------------
const PRODUCTS_QUERY = `
  query Products($first: Int!, $after: String) {
    products(first: $first, after: $after, sortKey: UPDATED_AT, reverse: true) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id title handle descriptionHtml vendor productType tags status
        featuredImage { url }
        media(first: 10) { nodes { ... on MediaImage { image { url } } } }
        options { name }
        variants(first: 100) {
          nodes { id sku price compareAtPrice inventoryQuantity weight selectedOptions { name value } }
        }
      }
    }
  }
`;

/** Featured image first, then the rest of the Shopify gallery, de-duplicated. */
function shopifyGallery(shopifyProduct) {
  const urls = [
    shopifyProduct.featuredImage?.url,
    ...(shopifyProduct.media?.nodes || []).map((node) => node?.image?.url),
  ].filter(Boolean);
  return [...new Set(urls)].slice(0, 10);
}

const stripHtml = (html) =>
  String(html || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(p|div|li)>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();

export async function fetchProducts(connection, { limit = 50 } = {}) {
  const products = [];
  let after = null;
  while (products.length < limit) {
    const data = await shopifyRequest(connection, PRODUCTS_QUERY, {
      first: Math.min(50, limit - products.length),
      after,
    });
    const page = data.products;
    products.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }
  return products;
}

/**
 * Imports Shopify products into the marketplace catalogue.
 * Our catalogue is single-variant per row, so every variant with a SKU becomes
 * its own product (the variant title is appended when there is more than one).
 */
export async function importProducts(
  connection,
  { sellerId, categoryId, limit = 50, updateExisting = false } = {},
) {
  if (!sellerId) {
    throw new ApiError(400, 'Choose which seller owns imported Marketplace products.', 'NO_SELLER');
  }
  const seller = await prisma.user.findUnique({ where: { id: Number(sellerId) } });
  if (!seller || seller.role !== 'seller') {
    throw new ApiError(400, 'That seller account does not exist.', 'INVALID_SELLER');
  }

  const categories = await prisma.category.findMany();
  const fallbackCategory =
    categories.find((c) => c.id === Number(categoryId)) ||
    categories.find((c) => c.slug === 'other') ||
    categories[0];

  const shopifyProducts = await fetchProducts(connection, { limit });
  const stats = { fetched: shopifyProducts.length, created: 0, updated: 0, skipped: 0, errors: [] };

  for (const shopifyProduct of shopifyProducts) {
    const variants = shopifyProduct.variants?.nodes || [];
    const usable = variants.filter((variant) => String(variant.sku || '').trim());
    if (!usable.length) {
      stats.skipped += 1;
      stats.errors.push({
        title: shopifyProduct.title,
        message: 'No variant has a SKU, so it cannot be matched to marketplace orders.',
      });
      continue;
    }

    // Real options (not Shopify's placeholder "Title / Default Title") keep the
    // variants together as one product with option names and values.
    const optionNames = (shopifyProduct.options || [])
      .map((o) => o.name)
      .filter((name) => name && name.toLowerCase() !== 'title');
    const hasOptions = optionNames.length > 0 && variants.length > 1;
    const optionValuesOf = (variant) =>
      optionNames.map((name) => {
        const hit = (variant.selectedOptions || []).find((o) => String(o.name).toLowerCase() === name.toLowerCase());
        return hit?.value || '';
      });

    for (const variant of usable) {
      const sku = String(variant.sku).trim();
      const title =
        usable.length > 1 && !hasOptions
          ? `${shopifyProduct.title} — ${[variant.title, variant.sku].filter(Boolean)[0] || sku}`
          : shopifyProduct.title;
      const price = Number(variant.price);
      const categoryName = String(shopifyProduct.productType || '').toLowerCase();
      const category =
        categories.find((c) => c.name.toLowerCase() === categoryName) || fallbackCategory;
      const gstRate = Number(category.gstRate);

      const existing = await prisma.product.findFirst({
        where: { sellerId: seller.id, sku: { equals: sku, mode: 'insensitive' } },
      });

      if (existing) {
        if (!updateExisting) {
          stats.skipped += 1;
          continue;
        }
        await prisma.product.update({
          where: { id: existing.id },
          data: {
            title: title.slice(0, 200),
            description: stripHtml(shopifyProduct.descriptionHtml) || null,
            price: Number.isFinite(price) ? price : num(existing.price),
            compareAtPrice:
              variant.compareAtPrice === null || variant.compareAtPrice === undefined
                ? existing.compareAtPrice
                : Number(variant.compareAtPrice),
            stock:
              variant.inventoryQuantity === null || variant.inventoryQuantity === undefined
                ? existing.stock
                : Math.max(0, Math.round(variant.inventoryQuantity)),
            weightGrams:
              variant.weight && Number(variant.weight) > 0
                ? Math.round(Number(variant.weight))
                : existing.weightGrams,
            imageUrl: shopifyProduct.featuredImage?.url || existing.imageUrl,
            images: shopifyGallery(shopifyProduct).length
              ? shopifyGallery(shopifyProduct)
              : existing.images,
            ...(hasOptions ? { optionNames, optionValues: optionValuesOf(variant), handle: shopifyProduct.handle || existing.handle } : {}),
            vendor: shopifyProduct.vendor || existing.vendor,
            productType: shopifyProduct.productType || existing.productType,
            tags: (shopifyProduct.tags || []).join(',') || existing.tags,
            status: shopifyProduct.status === 'ACTIVE' ? 'active' : 'draft',
            shopifyStatus: String(shopifyProduct.status || '').toLowerCase() || null,
            shopifyProductId: shopifyProduct.id,
            shopifyVariantId: variant.id,
            shopifySyncedAt: new Date(),
            shopifyLastError: null,
          },
        });
        stats.updated += 1;
        continue;
      }

      await prisma.product.create({
        data: productData({
          sellerId: seller.id,
          categoryId: category.id,
          title,
          description: stripHtml(shopifyProduct.descriptionHtml) || null,
          handle: shopifyProduct.handle || slugify(title),
          vendor: shopifyProduct.vendor || null,
          productType: shopifyProduct.productType || null,
          tags: (shopifyProduct.tags || []).join(',') || null,
          sku,
          price: Number.isFinite(price) ? price : 0,
          compareAtPrice:
            variant.compareAtPrice === null || variant.compareAtPrice === undefined
              ? null
              : Number(variant.compareAtPrice),
          stock:
            variant.inventoryQuantity === null || variant.inventoryQuantity === undefined
              ? 0
              : Math.max(0, Math.round(variant.inventoryQuantity)),
          weightGrams:
            variant.weight && Number(variant.weight) > 0 ? Math.round(Number(variant.weight)) : null,
          gstRate,
          imageUrl: shopifyProduct.featuredImage?.url || null,
          images: shopifyGallery(shopifyProduct),
          optionNames: hasOptions ? optionNames : [],
          optionValues: hasOptions ? optionValuesOf(variant) : [],
          status: shopifyProduct.status === 'ACTIVE' ? 'active' : 'draft',
          shopifyProductId: shopifyProduct.id,
          shopifyVariantId: variant.id,
        }),
      });
      stats.created += 1;
    }
  }

  await touchShopifySettings({ lastSyncedAt: new Date(), lastError: null });
  await logSync('products_import', stats, `Imported ${stats.created} new product(s) from Marketplace.`);
  return stats;
}

// --- Product push (marketplace -> Shopify) ---------------------------------
const PRODUCT_CREATE = `
  mutation CreateProduct($product: ProductCreateInput!, $media: [CreateMediaInput!]) {
    productCreate(product: $product, media: $media) {
      product {
        id
        handle
        status
        variants(first: 1) { nodes { id inventoryItem { id sku tracked } } }
      }
      userErrors { field message }
    }
  }
`;

const PRODUCT_DELETE = `
  mutation DeleteProduct($input: ProductDeleteInput!) {
    productDelete(input: $input) {
      deletedProductId
      userErrors { field message }
    }
  }
`;

const PRODUCT_UPDATE = `
  mutation UpdateProduct($product: ProductUpdateInput!, $media: [CreateMediaInput!]) {
    productUpdate(product: $product, media: $media) {
      product {
        id
        status
        variants(first: 1) { nodes { id inventoryItem { id sku tracked } } }
      }
      userErrors { field message }
    }
  }
`;

// Used before pushing so images already on the Shopify product are not added
// a second time on every sync.
const PRODUCT_MEDIA = `
  query ProductMedia($id: ID!) {
    product(id: $id) {
      media(first: 30) { nodes { id status ... on MediaImage { image { url } } } }
    }
  }
`;

const PRODUCT_DELETE_MEDIA = `
  mutation DeleteFailedMedia($productId: ID!, $mediaIds: [ID!]!) {
    productDeleteMedia(productId: $productId, mediaIds: $mediaIds) {
      deletedMediaIds
      mediaUserErrors { field message }
    }
  }
`;

const VARIANT_UPDATE = `
  mutation UpdateVariants($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants { id price inventoryItem { id sku } }
      userErrors { field message }
    }
  }
`;

const VARIANT_CREATE = `
  mutation CreateVariants($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkCreate(productId: $productId, variants: $variants) {
      productVariants { id price inventoryItem { id sku } }
      userErrors { field message }
    }
  }
`;

const PUBLICATIONS_QUERY = `
  query Publications {
    publications(first: 25) { nodes { id name } }
  }
`;

const PUBLISH_MUTATION = `
  mutation PublishProduct($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) {
      publishable { availablePublicationsCount { count } }
      userErrors { field message }
    }
  }
`;

const PUBLICATION_TTL_MS = 5 * 60 * 1000;
let publicationCache = { key: '', at: 0, nodes: [] };

/** Sales channels (publications) this store publishes products to. */
export async function listPublications(connection, { refresh = false } = {}) {
  const key = `${connection.baseUrl || connection.shopDomain}|${connection.apiVersion}`;
  if (!refresh && publicationCache.key === key && Date.now() - publicationCache.at < PUBLICATION_TTL_MS) {
    return publicationCache.nodes;
  }
  const data = await shopifyRequest(connection, PUBLICATIONS_QUERY);
  const nodes = data.publications?.nodes || [];
  publicationCache = { key, at: Date.now(), nodes };
  return nodes;
}

function pickPublication(nodes, desired) {
  const list = nodes.filter((node) => node?.name && node?.id);
  const wanted = String(desired || '').trim().toLowerCase();
  if (wanted) {
    const exact = list.find((node) => node.name.toLowerCase() === wanted);
    if (exact) return exact;
    const partial = list.find((node) => node.name.toLowerCase().includes(wanted));
    if (partial) return partial;
  }
  return list.find((node) => node.name.toLowerCase() === 'online store') || null;
}

/**
 * productCreate leaves products unpublished, so a product stays invisible in
 * the storefront until it is published to a sales channel.
 */
export async function publishProduct(connection, productGid, { channel } = {}) {
  const nodes = await listPublications(connection);
  const target = pickPublication(nodes, channel || connection.salesChannel);
  if (!target) {
    const available = nodes.map((node) => node.name).join(', ') || 'none';
    return {
      published: false,
      channel: null,
      warning: `Marketplace has no “${channel || connection.salesChannel || 'Online Store'}” sales channel (available: ${available}), so the product was created but not published.`,
    };
  }
  const data = await shopifyRequest(connection, PUBLISH_MUTATION, {
    id: productGid,
    input: [{ publicationId: target.id }],
  });
  assertNoUserErrors(data.publishablePublish.userErrors, `publish the product to ${target.name}`);
  return { published: true, channel: target.name, publication_id: target.id };
}

const escapeHtml = (value) =>
  String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

/**
 * Search engine listing for Shopify. Only values the seller filled are sent;
 * Shopify uses the product title and description for blank ones.
 */
const seoInput = (row) => {
  const title = String(row.seoTitle || '').trim();
  const description = String(row.seoDescription || '').trim();
  return title || description ? { seo: { ...(title ? { title } : {}), ...(description ? { description } : {}) } } : {};
};

export const toHtml = (text) =>
  text
    ? String(text)
        .split(/\n{2,}/)
        .map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, '<br />')}</p>`)
        .join('')
    : null;

const shopifyStatus = (status) =>
  status === 'archived' ? 'ARCHIVED' : status === 'draft' ? 'DRAFT' : 'ACTIVE';

/** Lower-case filename of an image path or URL, so our file and Shopify's CDN copy compare equal. */
export const mediaKey = (value) => {
  try {
    const pathname = /^https?:\/\//i.test(value) ? new URL(value).pathname : String(value).split('?')[0];
    return decodeURIComponent(pathname).split('/').pop().toLowerCase();
  } catch {
    return '';
  }
};

/** The file on this server behind an /uploads/… path or URL, or null when it is not ours. */
function localUploadFile(value) {
  let pathname = String(value || '');
  try {
    if (/^https?:\/\//i.test(pathname)) pathname = new URL(pathname).pathname;
    pathname = decodeURIComponent(pathname.split('?')[0]);
  } catch {
    return null;
  }
  if (!pathname.startsWith('/uploads/')) return null;
  const file = path.resolve(uploadDir, pathname.slice('/uploads/'.length));
  if (!file.startsWith(uploadDir + path.sep) || !existsSync(file)) return null;
  return file;
}

const IMAGE_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };

/**
 * Product images as CreateMediaInput, featured image first. Files uploaded to
 * this server are sent to Shopify with a staged upload: Shopify cannot open a
 * localhost or private URL, which is what made media "fail to process".
 * Other https images are passed as links. `skip` holds filenames Shopify
 * already has. A single image that cannot be sent is skipped, not fatal.
 */
async function buildMedia(connection, product, skip = null, limit = 10) {
  const list =
    Array.isArray(product.images) && product.images.length
      ? product.images
      : product.imageUrl
        ? [product.imageUrl]
        : [];
  const seen = new Set();
  const media = [];
  for (const raw of list) {
    if (media.length >= limit) break;
    const key = mediaKey(raw);
    if (!key || seen.has(key) || skip?.has(key)) continue;
    seen.add(key);
    try {
      const file = localUploadFile(raw);
      if (file) {
        const bytes = await readFile(file);
        const filename = path.basename(file);
        const resourceUrl = await stageFile(connection, {
          bytes,
          filename,
          mimeType: IMAGE_MIME[filename.split('.').pop().toLowerCase()] || 'image/jpeg',
          resource: 'IMAGE',
        });
        media.push({ originalSource: resourceUrl, mediaContentType: 'IMAGE', alt: product.title });
      } else if (/^https:\/\//i.test(raw)) {
        media.push({ originalSource: raw, mediaContentType: 'IMAGE', alt: product.title });
      } else {
        console.warn(`[shopify] image ${raw} for “${product.title}” was skipped: the file is not on this server.`);
      }
    } catch (err) {
      console.warn(`[shopify] image ${raw} for “${product.title}” could not be uploaded: ${err.message}`);
    }
  }
  return media;
}

/** Filenames already attached to the Shopify product, or null when unknown. */
async function existingMediaKeys(connection, productId) {
  try {
    const data = await shopifyRequest(connection, PRODUCT_MEDIA, { id: productId });
    const nodes = data.product?.media?.nodes || [];
    // Media Shopify could not process (e.g. an earlier localhost link) shows as
    // "Media upload failed" in the admin. Remove it so the image is sent again.
    const failed = nodes.filter((node) => node?.status === 'FAILED' && node.id).map((node) => node.id);
    if (failed.length) {
      try {
        await shopifyRequest(connection, PRODUCT_DELETE_MEDIA, { productId, mediaIds: failed });
      } catch (err) {
        console.warn(`[shopify] could not remove failed media from ${productId}: ${err.message}`);
      }
    }
    const urls = nodes.filter((node) => node?.status !== 'FAILED').map((node) => node?.image?.url).filter(Boolean);
    return new Set(urls.map(mediaKey));
  } catch {
    // Never block a product update because the media lookup failed; without the
    // list we simply leave Shopify's media untouched.
    return null;
  }
}

// --- Stock, weight, variant photos and status --------------------------------

/** Inventory item fields every pushed variant gets: tracked stock and its weight. */
function inventoryItemInput(row) {
  const grams = Number(row.weightGrams);
  return {
    sku: row.sku,
    tracked: true,
    ...(Number.isFinite(grams) && grams > 0 ? { measurement: { weight: { value: grams, unit: 'GRAMS' } } } : {}),
  };
}

const PRIMARY_LOCATION = `query PrimaryLocation { location { id name } }`;
let locationCache = { shop: null, id: null };

/** The location stock is kept at: SHOPIFY_LOCATION_ID, else the store's primary location. */
async function stockLocationId(connection) {
  const fromEnv = String(process.env.SHOPIFY_LOCATION_ID || '').trim();
  if (fromEnv) return fromEnv.startsWith('gid://') ? fromEnv : `gid://shopify/Location/${fromEnv}`;
  if (locationCache.shop === connection.shopDomain && locationCache.id) return locationCache.id;
  const data = await shopifyRequest(connection, PRIMARY_LOCATION);
  const id = data.location?.id || null;
  if (id) locationCache = { shop: connection.shopDomain, id };
  return id;
}

const VARIANT_STATE = `
  query VariantState($id: ID!, $locationId: ID!) {
    product(id: $id) {
      status
      media(first: 50) { nodes { id status ... on MediaImage { image { url } } } }
      variants(first: 100) {
        nodes {
          id
          media(first: 1) { nodes { id } }
          inventoryItem { id tracked inventoryLevel(locationId: $locationId) { id } }
        }
      }
    }
  }
`;

const INVENTORY_ACTIVATE = `
  mutation ActivateStock($inventoryItemId: ID!, $locationId: ID!, $available: Int, $key: String!) {
    inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId, available: $available) @idempotent(key: $key) {
      inventoryLevel { id }
      userErrors { field message }
    }
  }
`;

const INVENTORY_SET = `
  mutation SetStock($input: InventorySetQuantitiesInput!, $key: String!) {
    inventorySetQuantities(input: $input) @idempotent(key: $key) {
      inventoryAdjustmentGroup { id }
      userErrors { field message }
    }
  }
`;

const VARIANT_MEDIA_UPDATE = `
  mutation SetVariantMedia($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants { id }
      userErrors { field message }
    }
  }
`;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * After the variants are pushed: sends stock the seller changed (never an
 * unchanged number, which would undo sales Shopify counted) and attaches each
 * variant's photo. Problems become warnings; the push itself still counts.
 * `pairs` is [{ row, variantId }]. Returns { stockSent: Map(rowId → stock), status }.
 */
async function syncStockAndPhotos(connection, productId, pairs, warnings) {
  const stockSent = new Map();
  let status = null;
  let locationId;
  try {
    locationId = await stockLocationId(connection);
  } catch (err) {
    warnings.push(`Stock was not sent: the store location could not be read (${err.message}).`);
    return { stockSent, status };
  }
  if (!locationId) {
    warnings.push('Stock was not sent: the store has no location.');
    return { stockSent, status };
  }

  const wantedPhotos = pairs.filter((p) => p.variantId && p.row.variantImage);
  let state = null;
  // A photo uploaded just now is still processing; wait briefly for its URL.
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      state = (await shopifyRequest(connection, VARIANT_STATE, { id: productId, locationId })).product;
    } catch (err) {
      warnings.push(`Stock and variant photos were not sent: ${err.message}`);
      return { stockSent, status };
    }
    const keys = new Set((state?.media?.nodes || []).map((m) => m?.image?.url).filter(Boolean).map(mediaKey));
    if (!wantedPhotos.length || wantedPhotos.every((p) => keys.has(mediaKey(p.row.variantImage)))) break;
    if (attempt < 5) await wait(2500);
  }
  if (!state) return { stockSent, status };
  status = String(state.status || '').toLowerCase() || null;
  const variants = new Map((state.variants?.nodes || []).map((v) => [v.id, v]));

  // ---- Stock ----
  const toSet = [];
  for (const { row, variantId } of pairs) {
    const variant = variants.get(variantId);
    const item = variant?.inventoryItem;
    if (!item?.id) continue;
    const quantity = Math.max(0, Math.round(Number(row.stock) || 0));
    const changed = row.shopifyStock === null || row.shopifyStock === undefined || row.shopifyStock !== quantity;
    if (!item.inventoryLevel) {
      try {
        const data = await shopifyRequest(connection, INVENTORY_ACTIVATE, {
          inventoryItemId: item.id,
          locationId,
          available: quantity,
          key: crypto.randomUUID(),
        });
        assertNoUserErrors(data.inventoryActivate?.userErrors, 'stock the variant at the store location');
        stockSent.set(row.id, quantity);
      } catch (err) {
        warnings.push(`${row.sku}: stock was not sent (${err.message}).`);
      }
    } else if (changed) {
      toSet.push({ row, quantity, inventoryItemId: item.id });
    }
  }
  if (toSet.length) {
    try {
      const data = await shopifyRequest(connection, INVENTORY_SET, {
        key: crypto.randomUUID(),
        input: {
          name: 'available',
          reason: 'correction',
          // The seller's number replaces Shopify's (null skips the compare check).
          quantities: toSet.map((t) => ({ inventoryItemId: t.inventoryItemId, locationId, quantity: t.quantity, changeFromQuantity: null })),
        },
      });
      assertNoUserErrors(data.inventorySetQuantities?.userErrors, 'update the stock');
      for (const t of toSet) stockSent.set(t.row.id, t.quantity);
    } catch (err) {
      warnings.push(`Stock was not updated: ${err.message}`);
    }
  }

  // ---- Variant photos ----
  if (wantedPhotos.length) {
    const mediaByKey = new Map();
    for (const m of state.media?.nodes || []) {
      if (m?.image?.url && m.status !== 'FAILED') mediaByKey.set(mediaKey(m.image.url), m.id);
    }
    const updates = [];
    let pending = 0;
    for (const { row, variantId } of wantedPhotos) {
      const mediaId = mediaByKey.get(mediaKey(row.variantImage));
      if (!mediaId) {
        pending += 1;
        continue;
      }
      const current = variants.get(variantId)?.media?.nodes?.[0]?.id;
      if (current !== mediaId) updates.push({ id: variantId, mediaId });
    }
    if (updates.length) {
      try {
        const data = await shopifyRequest(connection, VARIANT_MEDIA_UPDATE, { productId, variants: updates });
        assertNoUserErrors(data.productVariantsBulkUpdate?.userErrors, 'set the variant photos');
      } catch (err) {
        warnings.push(`Variant photos were not set: ${err.message}`);
      }
    }
    if (pending) {
      warnings.push(
        `${pending} variant photo${pending === 1 ? ' is' : 's are'} still processing on Marketplace; save the product again in a minute to attach ${pending === 1 ? 'it' : 'them'}.`,
      );
    }
  }
  return { stockSent, status };
}

const PRODUCT_STATUS = `query ProductStatus($id: ID!) { product(id: $id) { status } }`;

/**
 * Status to send on an update. An admin can mark a product Unlisted in Shopify;
 * a seller's save must not turn it back into Active.
 */
async function statusToSend(connection, productId, wanted) {
  if (wanted !== 'ACTIVE') return wanted;
  try {
    const data = await shopifyRequest(connection, PRODUCT_STATUS, { id: productId });
    return data.product?.status === 'UNLISTED' ? 'UNLISTED' : wanted;
  } catch {
    return wanted;
  }
}

const PRODUCT_STATES = `
  query ProductStates($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Product {
        id
        status
        variants(first: 100) { nodes { id inventoryQuantity inventoryItem { tracked } } }
      }
    }
  }
`;

/**
 * Current Shopify status and stock for the given products, keyed by product id:
 * { status: 'active'|'draft'|'unlisted'|'archived'|'deleted', stock: Map(variantId → qty) }.
 */
export async function fetchProductStates(connection, productIds) {
  const ids = [...new Set(productIds.filter(Boolean))];
  const out = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const data = await shopifyRequest(connection, PRODUCT_STATES, { ids: chunk });
    const nodes = data.nodes || [];
    chunk.forEach((id, index) => {
      const node = nodes[index];
      if (!node) {
        out.set(id, { status: 'deleted', stock: new Map() });
        return;
      }
      const stock = new Map();
      for (const v of node.variants?.nodes || []) {
        if (v.inventoryItem?.tracked && Number.isFinite(v.inventoryQuantity)) stock.set(v.id, v.inventoryQuantity);
      }
      out.set(id, { status: String(node.status || '').toLowerCase(), stock });
    });
  }
  return out;
}

// --- Variant products (one Shopify product, many variants) ------------------
const PRODUCT_CREATE_VARIANTS = `
  mutation CreateVariantProduct($product: ProductCreateInput!, $media: [CreateMediaInput!]) {
    productCreate(product: $product, media: $media) {
      product {
        id
        handle
        status
        variants(first: 100) { nodes { id sku selectedOptions { name value } } }
      }
      userErrors { field message }
    }
  }
`;

const PRODUCT_VARIANTS_QUERY = `
  query ProductVariants($id: ID!) {
    product(id: $id) {
      options { name }
      variants(first: 100) { nodes { id sku selectedOptions { name value } } }
    }
  }
`;

const VARIANTS_UPDATE_OPT = `
  mutation UpdateVariants($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants { id selectedOptions { name value } }
      userErrors { field message }
    }
  }
`;

const VARIANTS_CREATE_OPT = `
  mutation CreateVariants($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkCreate(productId: $productId, variants: $variants) {
      productVariants { id selectedOptions { name value } }
      userErrors { field message }
    }
  }
`;

const VARIANTS_DELETE = `
  mutation DeleteVariants($productId: ID!, $variantsIds: [ID!]!) {
    productVariantsBulkDelete(productId: $productId, variantsIds: $variantsIds) {
      userErrors { field message }
    }
  }
`;

// --- Metafield definitions (so sellers can see which keys exist) ------------
const METAFIELD_DEFINITIONS_QUERY = `
  query MetafieldDefinitions($cursor: String) {
    metafieldDefinitions(ownerType: PRODUCT, first: 100, after: $cursor) {
      nodes {
        name
        namespace
        key
        description
        type { name }
        validations { name value }
        pinnedPosition
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

// Types the product form can edit (see METAFIELD_TYPES in lib/products.js).
const EDITABLE_METAFIELD_TYPES = new Set([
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
]);

// Search & Discovery settings the marketplace form should not offer.
const HIDDEN_METAFIELDS = new Set([
  'shopify--discovery--product_recommendation.related_products_display',
  'shopify--discovery--product_search_boost.queries',
]);

const METAOBJECT_DEFINITION_QUERY = `
  query MetaobjectDefinition($id: ID!) {
    metaobjectDefinition(id: $id) { type }
  }
`;
const METAOBJECT_ENTRIES_QUERY = `
  query MetaobjectEntries($type: String!) {
    metaobjects(type: $type, first: 250) { nodes { id displayName } }
  }
`;

/** Entries (id + name) of the metaobject definitions a metafield can point to. */
async function metaobjectOptions(connection, definitionIds) {
  const out = [];
  for (const id of definitionIds) {
    try {
      const def = await shopifyRequest(connection, METAOBJECT_DEFINITION_QUERY, { id });
      const type = def.metaobjectDefinition?.type;
      if (!type) continue;
      const entries = await shopifyRequest(connection, METAOBJECT_ENTRIES_QUERY, { type });
      for (const node of entries.metaobjects?.nodes || []) {
        out.push({ value: node.id, label: node.displayName || node.id });
      }
    } catch {
      // This list stays empty; the field is then shown as not editable.
    }
  }
  return out;
}

/** Product metafield definitions that exist in the Shopify store. */
export async function fetchMetafieldDefinitions(connection) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 5; page += 1) {
    const data = await shopifyRequest(connection, METAFIELD_DEFINITIONS_QUERY, { cursor });
    const block = data.metafieldDefinitions;
    for (const def of block?.nodes || []) {
      const type = def.type?.name || 'single_line_text_field';
      const choicesRaw = (def.validations || []).find((v) => v.name === 'choices')?.value;
      let choices = null;
      if (choicesRaw) {
        try {
          const parsed = JSON.parse(choicesRaw);
          if (Array.isArray(parsed) && parsed.length) choices = parsed.map(String);
        } catch {
          choices = null;
        }
      }
      if (HIDDEN_METAFIELDS.has(`${def.namespace}.${def.key}`)) continue;
      let definitionIds = [];
      for (const v of def.validations || []) {
        if (v.name === 'metaobject_definition_id' && v.value) definitionIds = [v.value];
        if (v.name === 'metaobject_definition_ids' && v.value) {
          try { definitionIds = JSON.parse(v.value); } catch { /* ignore */ }
        }
      }
      out.push({
        namespace: def.namespace,
        key: def.key,
        name: def.name,
        description: def.description || '',
        type,
        choices,
        definitionIds,
        options: null,
        pinned: def.pinnedPosition ?? null,
        editable: EDITABLE_METAFIELD_TYPES.has(type),
      });
    }
    if (!block?.pageInfo?.hasNextPage) break;
    cursor = block.pageInfo.endCursor;
  }

  // Reference metafields need the list of entries to choose from.
  const cache = new Map();
  for (const def of out) {
    if (!def.type.endsWith('metaobject_reference')) continue;
    const key = def.definitionIds.join('|');
    if (!cache.has(key)) cache.set(key, await metaobjectOptions(connection, def.definitionIds));
    def.options = cache.get(key);
    if (!def.options.length) def.editable = false;
  }
  return out.sort((a, b) => (a.pinned ?? 1e9) - (b.pinned ?? 1e9) || a.name.localeCompare(b.name));
}

const comboKey = (values) => values.map((v) => String(v ?? '').trim().toLowerCase()).join('\u0001');

/** A Shopify variant's option values, ordered like our option names. */
function shopifyComboKey(variant, optionNames) {
  const byName = new Map(
    (variant.selectedOptions || []).map((o) => [String(o.name).toLowerCase(), o.value]),
  );
  return comboKey(optionNames.map((name) => byName.get(name.toLowerCase())));
}

/** Removes variants from a Shopify product. Already-missing ones are ignored. */
export async function deleteVariants(connection, shopifyProductId, variantIds) {
  const ids = (variantIds || []).filter(Boolean);
  if (!shopifyProductId || !ids.length) return { deleted: 0 };
  const data = await shopifyRequest(connection, VARIANTS_DELETE, {
    productId: shopifyProductId,
    variantsIds: ids,
  });
  const errors = (data.productVariantsBulkDelete?.userErrors || []).filter(
    (err) => !/not found|does not exist|couldn't find/i.test(err.message || ''),
  );
  if (errors.length) {
    throw new ApiError(502, errors.map((e) => e.message).join(' '), 'SHOPIFY_DELETE_FAILED');
  }
  return { deleted: ids.length };
}

/**
 * Pushes every variant row of a product (same seller + handle) as ONE Shopify
 * product with options and variants. Called for any row of the group; the
 * result describes the row that was passed in.
 */
async function pushVariantProduct(product, connection, { publish } = {}) {
  const found = await prisma.product.findMany({
    where: { sellerId: product.sellerId, handle: product.handle, optionNames: { isEmpty: false } },
    orderBy: { id: 'asc' },
  });
  const rows = found.some((r) => r.id === product.id) ? found : [...found, product].sort((a, b) => a.id - b.id);
  const lead = rows[0];
  const optionNames = lead.optionNames;
  const live = rows.filter((r) => r.status !== 'archived');
  const warnings = [];

  for (const row of live) {
    if (!row.sku) throw new ApiError(400, 'Every variant needs a SKU before pushing to Marketplace.', 'MISSING_SKU');
  }

  const tags = String(lead.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
  const metafields = (Array.isArray(lead.metafields) ? lead.metafields : []).map((m) => ({
    namespace: m.namespace,
    key: m.key,
    type: m.type,
    value: String(m.value),
  }));
  const status = !live.length ? 'ARCHIVED' : live.some((r) => r.status === 'active') ? 'ACTIVE' : 'DRAFT';
  const base = {
    title: lead.title,
    descriptionHtml: toHtml(lead.description),
    vendor: lead.vendor || undefined,
    productType: lead.productType || undefined,
    tags,
    ...seoInput(lead),
    status,
  };
  const gallery = [...new Set(rows.flatMap((r) => (Array.isArray(r.images) ? r.images : [])))];
  // Variant photos must be product media before a variant can show one.
  const variantPhotos = [...new Set(live.map((r) => r.variantImage).filter(Boolean))];
  const baseImages = gallery.length ? gallery : lead.images || [];
  const mediaSource = {
    title: lead.title,
    images: [...baseImages, ...variantPhotos.filter((v) => !baseImages.includes(v))],
    imageUrl: lead.imageUrl,
  };
  const mediaLimit = 10 + variantPhotos.length;

  let productId = rows.map((r) => r.shopifyProductId).find(Boolean) || null;
  const isNew = !productId;
  let shopifyVariants = [];

  try {
    if (isNew) {
      const productOptions = optionNames.map((name, i) => ({
        name,
        values: [...new Set(live.map((r) => r.optionValues[i]))].map((value) => ({ name: value })),
      }));
      const variables = {
        product: { ...base, productOptions, ...(metafields.length ? { metafields } : {}) },
      };
      const media = await buildMedia(connection, mediaSource, null, mediaLimit);
      if (media.length) variables.media = media;
      const data = await shopifyRequest(connection, PRODUCT_CREATE_VARIANTS, variables);
      assertNoUserErrors(data.productCreate.userErrors, 'create the product');
      productId = data.productCreate.product.id;
      shopifyVariants = data.productCreate.product.variants?.nodes || [];
    } else {
      const variables = {
        product: { id: productId, ...base, status: await statusToSend(connection, productId, status), ...(metafields.length ? { metafields } : {}) },
      };
      const existing = await existingMediaKeys(connection, productId);
      if (existing) {
        const missing = await buildMedia(connection, mediaSource, existing, mediaLimit);
        if (missing.length) variables.media = missing;
      }
      const data = await shopifyRequest(connection, PRODUCT_UPDATE, variables);
      assertNoUserErrors(data.productUpdate.userErrors, 'update the product');
      const current = await shopifyRequest(connection, PRODUCT_VARIANTS_QUERY, { id: productId });
      const names = (current.product?.options || []).map((o) => String(o.name).toLowerCase());
      if (names.join('|') !== optionNames.map((n) => n.toLowerCase()).join('|')) {
        throw new ApiError(
          409,
          `This product on Marketplace has options “${(current.product?.options || []).map((o) => o.name).join(', ')}”. Option names cannot be changed after the product is on Marketplace.`,
          'OPTIONS_LOCKED',
        );
      }
      shopifyVariants = current.product?.variants?.nodes || [];
    }

    // Match each of our rows to a Shopify variant (by id, then option values).
    const byId = new Map(shopifyVariants.map((v) => [v.id, v]));
    const byCombo = new Map(shopifyVariants.map((v) => [shopifyComboKey(v, optionNames), v]));
    const toUpdate = [];
    const toCreate = [];
    const rowVariant = new Map();
    for (const row of live) {
      const price = Math.max(0, num(row.price));
      const compareAt = row.compareAtPrice === null || row.compareAtPrice === undefined ? null : num(row.compareAtPrice);
      const input = { price: price.toFixed(2), inventoryItem: inventoryItemInput(row) };
      if (compareAt !== null) {
        if (compareAt >= price) input.compareAtPrice = compareAt.toFixed(2);
        else warnings.push(`${row.sku}: compare-at price is below the price, so Marketplace ignored it.`);
      }
      const match = byId.get(row.shopifyVariantId) || byCombo.get(comboKey(row.optionValues));
      if (match) {
        toUpdate.push({ id: match.id, ...input });
        rowVariant.set(row.id, match.id);
      } else {
        toCreate.push({
          row,
          input: {
            ...input,
            inventoryItem: inventoryItemInput(row),
            optionValues: optionNames.map((optionName, i) => ({ optionName, name: row.optionValues[i] })),
          },
        });
      }
    }

    if (toUpdate.length) {
      const data = await shopifyRequest(connection, VARIANTS_UPDATE_OPT, { productId, variants: toUpdate });
      assertNoUserErrors(data.productVariantsBulkUpdate.userErrors, 'update the variants');
    }
    if (toCreate.length) {
      const data = await shopifyRequest(connection, VARIANTS_CREATE_OPT, {
        productId,
        variants: toCreate.map((c) => c.input),
      });
      assertNoUserErrors(data.productVariantsBulkCreate.userErrors, 'create the variants');
      const made = new Map(
        (data.productVariantsBulkCreate.productVariants || []).map((v) => [shopifyComboKey(v, optionNames), v.id]),
      );
      for (const { row } of toCreate) rowVariant.set(row.id, made.get(comboKey(row.optionValues)) || null);
    }

    const synced = await syncStockAndPhotos(
      connection,
      productId,
      live.map((row) => ({ row, variantId: rowVariant.get(row.id) || null })),
      warnings,
    );

    // Publish on request, like single products.
    const shouldPublish = publish === undefined ? status === 'ACTIVE' : Boolean(publish);
    let published = false;
    let salesChannel = null;
    if (shouldPublish) {
      try {
        const result = await publishProduct(connection, productId);
        published = result.published;
        salesChannel = result.channel;
        if (result.warning) warnings.push(result.warning);
      } catch (err) {
        warnings.push(`Could not publish to a sales channel: ${err.message}`);
      }
    }

    const now = new Date();
    for (const row of rows) {
      await prisma.product.update({
        where: { id: row.id },
        data: {
          shopifyProductId: productId,
          shopifyVariantId: rowVariant.get(row.id) || row.shopifyVariantId || null,
          shopifySyncedAt: now,
          shopifyLastError: null,
          ...(synced.stockSent.has(row.id) ? { shopifyStock: synced.stockSent.get(row.id) } : {}),
          ...(synced.status ? { shopifyStatus: synced.status } : {}),
          ...(published ? { shopifyPublishedAt: now, rejectedAt: null, rejectionReason: null } : {}),
        },
      });
    }

    return {
      product_id: product.id,
      shopify_product_id: productId,
      shopify_variant_id: rowVariant.get(product.id) || product.shopifyVariantId || null,
      variants_pushed: live.length,
      shopify_status: synced.status,
      group_product_ids: rows.map((r) => r.id),
      admin_url: `https://${connection.shopDomain}/admin/products/${String(productId).split('/').pop()}`,
      synced_at: now,
      published,
      sales_channel: salesChannel,
      warnings,
    };
  } catch (err) {
    await prisma.product.updateMany({
      where: { id: { in: rows.map((r) => r.id) } },
      data: { shopifyLastError: String(err.message || err).slice(0, 500) },
    });
    if (err instanceof ApiError) throw err;
    throw new ApiError(502, `Marketplace push failed: ${err.message}`, 'SHOPIFY_ERROR');
  }
}

/**
 * Push a product (and its variants) to Shopify, then its video if it has one.
 * A video problem never fails the push: it comes back as a warning.
 */
// Shopify products a push is sending right now. Their products/update webhooks
// describe a half-finished push, so the Shopify -> marketplace sync waits.
export const pushesInProgress = new Set();

export async function pushProduct(product, connection, options = {}) {
  const key = product?.shopifyProductId || null;
  if (key) pushesInProgress.add(key);
  try {
    return await pushProductInner(product, connection, options);
  } finally {
    if (key) pushesInProgress.delete(key);
  }
}

async function pushProductInner(product, connection, { publish } = {}) {
  // A seller with their own Shopify collection always sells under its vendor
  // name, so every listing lands in that collection.
  if (product.sellerId) {
    const profile = await prisma.sellerProfile
      .findUnique({ where: { userId: product.sellerId }, select: { shopifyVendor: true } })
      .catch(() => null);
    if (profile?.shopifyVendor) product = { ...product, vendor: profile.shopifyVendor };
  }
  const result = await pushProductData(product, connection, { publish });
  if (product.videoUrl && result?.shopify_product_id) {
    try {
      const sent = await syncProductVideo(connection, result.shopify_product_id, product);
      if (sent) result.video_sent = true;
    } catch (err) {
      result.warnings = [...(result.warnings || []), `The product video was not sent to Marketplace: ${err.message}`];
    }
  }
  return result;
}

async function pushProductData(product, connection, { publish } = {}) {
  if (Array.isArray(product.optionNames) && product.optionNames.length) {
    return pushVariantProduct(product, connection, { publish });
  }
  if (!product.sku) throw new ApiError(400, 'Add a SKU before pushing to Marketplace.', 'MISSING_SKU');

  const tags = String(product.tags || '')
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);
  const price = Math.max(0, num(product.price));
  const compareAt =
    product.compareAtPrice === null || product.compareAtPrice === undefined
      ? null
      : num(product.compareAtPrice);
  const warnings = [];

  const base = {
    title: product.title,
    descriptionHtml: toHtml(product.description),
    vendor: product.vendor || undefined,
    productType: product.productType || undefined,
    tags,
    ...seoInput(product),
    status: shopifyStatus(product.status),
  };

  let productId = product.shopifyProductId || null;
  let variantId = product.shopifyVariantId || null;

  try {
    if (!productId) {
      const variables = {
        // No handle: Shopify derives a unique one from the title (handles are
        // unique store-wide, and two sellers can pick the same name).
        product: { ...base },
      };
      const media = await buildMedia(connection, product);
      if (media.length) variables.media = media;
      const data = await shopifyRequest(connection, PRODUCT_CREATE, variables);
      assertNoUserErrors(data.productCreate.userErrors, 'create the product');
      productId = data.productCreate.product.id;
      variantId = data.productCreate.product.variants?.nodes?.[0]?.id || null;
    } else {
      const variables = { product: { id: productId, ...base, status: await statusToSend(connection, productId, base.status) } };
      // Append images that are not on the Shopify product yet. Skip the media
      // argument entirely when the existing list cannot be read, so a sync never
      // duplicates a gallery.
      const existing = await existingMediaKeys(connection, productId);
      if (existing) {
        const missing = await buildMedia(connection, product, existing);
        if (missing.length) variables.media = missing;
      }
      const data = await shopifyRequest(connection, PRODUCT_UPDATE, variables);
      assertNoUserErrors(data.productUpdate.userErrors, 'update the product');
      variantId = variantId || data.productUpdate.product?.variants?.nodes?.[0]?.id || null;
    }

    // Our catalogue stores one variant per product. `sku` is not a
    // ProductVariantsBulkInput field — it belongs to the inventory item.
    const variantInput = {
      price: price.toFixed(2),
      inventoryItem: inventoryItemInput(product),
    };
    if (compareAt !== null) {
      if (compareAt >= price) variantInput.compareAtPrice = compareAt.toFixed(2);
      else warnings.push('Compare-at price is below the price, so Marketplace ignored it.');
    }

    if (variantId) {
      const data = await shopifyRequest(connection, VARIANT_UPDATE, {
        productId,
        variants: [{ id: variantId, ...variantInput }],
      });
      assertNoUserErrors(data.productVariantsBulkUpdate.userErrors, 'update the variant');
      variantId = data.productVariantsBulkUpdate.productVariants?.[0]?.id || variantId;
    } else {
      const data = await shopifyRequest(connection, VARIANT_CREATE, {
        productId,
        variants: [variantInput],
      });
      assertNoUserErrors(data.productVariantsBulkCreate.userErrors, 'create the variant');
      variantId = data.productVariantsBulkCreate.productVariants?.[0]?.id || null;
    }

    const synced = await syncStockAndPhotos(connection, productId, [{ row: product, variantId }], warnings);

    // productCreate creates unpublished products; publish drafts only on request.
    const shouldPublish = publish === undefined ? product.status === 'active' : Boolean(publish);
    let published = false;
    let salesChannel = null;
    if (shouldPublish) {
      try {
        const result = await publishProduct(connection, productId);
        published = result.published;
        salesChannel = result.channel;
        if (result.warning) warnings.push(result.warning);
      } catch (err) {
        warnings.push(`Could not publish to a sales channel: ${err.message}`);
      }
    }

    const updated = await prisma.product.update({
      where: { id: product.id },
      data: {
        shopifyProductId: productId,
        shopifyVariantId: variantId,
        shopifySyncedAt: new Date(),
        shopifyLastError: null,
        ...(synced.stockSent.has(product.id) ? { shopifyStock: synced.stockSent.get(product.id) } : {}),
        ...(synced.status ? { shopifyStatus: synced.status } : {}),
        // Stamp when it actually went live. A push that does not publish
        // (seller create/edit) must leave an earlier publication date alone.
        ...(published ? { shopifyPublishedAt: new Date(), rejectedAt: null, rejectionReason: null } : {}),
      },
    });

    return {
      product_id: product.id,
      shopify_product_id: productId,
      shopify_variant_id: variantId,
      shopify_status: synced.status,
      admin_url: `https://${connection.shopDomain}/admin/products/${String(productId).split('/').pop()}`,
      synced_at: updated.shopifySyncedAt,
      published,
      sales_channel: salesChannel,
      warnings,
    };
  } catch (err) {
    await prisma.product.update({
      where: { id: product.id },
      data: { shopifyLastError: String(err.message || err).slice(0, 500) },
    });
    if (err instanceof ApiError) throw err;
    throw new ApiError(502, `Marketplace push failed: ${err.message}`, 'SHOPIFY_ERROR');
  }
}

/**
 * Deletes a product from Shopify. A product that is already gone counts as
 * deleted, so the marketplace copy can be removed without getting stuck.
 */
export async function deleteProduct(connection, shopifyProductId) {
  if (!shopifyProductId) return { deleted: false, warnings: ['No Marketplace product id.'] };
  const data = await shopifyRequest(connection, PRODUCT_DELETE, {
    input: { id: shopifyProductId },
  });
  const errors = data.productDelete?.userErrors || [];
  const fatal = errors.filter((err) => !/not found|does not exist|couldn't find/i.test(err.message || ''));
  if (fatal.length) {
    throw new ApiError(502, fatal.map((err) => err.message).join(' '), 'SHOPIFY_DELETE_FAILED');
  }
  return {
    deleted: Boolean(data.productDelete?.deletedProductId),
    already_gone: Boolean(!data.productDelete?.deletedProductId && errors.length),
  };
}

// --- Order import (Shopify -> marketplace) ---------------------------------
// discountedUnitPriceSet is the price the customer actually paid per unit
// (after line discounts); originalUnitPriceSet is the pre-discount price.
const LINE_ITEM_FIELDS = `title sku quantity variant { id }
      originalUnitPriceSet { shopMoney { amount } }
      discountedUnitPriceSet { shopMoney { amount } }`;

const ORDER_FIELDS = `
  id
  name
  email
  createdAt
  displayFinancialStatus
  displayFulfillmentStatus
  cancelledAt
  fulfillments(first: 10) { displayStatus }
  currentTotalPriceSet { shopMoney { amount currencyCode } }
  customer { displayName email phone }
  shippingAddress { name address1 address2 city province zip country phone }
  lineItems(first: 100) {
    nodes { ${LINE_ITEM_FIELDS} }
  }
`;

const ORDERS_QUERY = (fields) => `
  query Orders($first: Int!, $after: String, $query: String) {
    orders(first: $first, after: $after, query: $query, sortKey: CREATED_AT, reverse: true) {
      pageInfo { hasNextPage endCursor }
      nodes { ${fields} }
    }
  }
`;

async function fetchOrderPage(connection, { first, after, query, withCustomer = true }) {
  const run = (withCustomerFields) =>
    shopifyRequest(connection, ORDERS_QUERY(withCustomerFields ? ORDER_FIELDS : `
      id name createdAt displayFinancialStatus displayFulfillmentStatus cancelledAt
      fulfillments(first: 10) { displayStatus }
      currentTotalPriceSet { shopMoney { amount currencyCode } }
      lineItems(first: 100) {
        nodes { ${LINE_ITEM_FIELDS} }
      }
    `), { first, after, query: query || null });

  try {
    return await run(withCustomer);
  } catch (err) {
    // Without protected-customer-data approval Shopify rejects customer,
    // email and shippingAddress. Import the order anyway, without PII.
    const denied =
      err?.code === 'SHOPIFY_ERROR' &&
      /protected customer data|access denied|customer/i.test(String(err.message));
    if (!withCustomer || !denied) throw err;
    return run(false);
  }
}

export async function fetchOrders(connection, { limit = 25, query = '' } = {}) {
  const orders = [];
  let after = null;
  let withCustomer = true;
  while (orders.length < limit) {
    const page = await fetchOrderPage(connection, {
      first: Math.min(50, limit - orders.length),
      after,
      query,
      withCustomer,
    });
    if (!page) break;
    const connectionPage = page.orders;
    withCustomer = withCustomer && Boolean(connectionPage.nodes[0]?.shippingAddress !== undefined);
    orders.push(...connectionPage.nodes);
    if (!connectionPage.pageInfo.hasNextPage) break;
    after = connectionPage.pageInfo.endCursor;
  }
  return orders;
}

const numericId = (gid) => String(gid || '').split('/').pop();

const shopifyStatusOf = (shopifyOrder) =>
  mapShopifyFulfillment({
    displayStatus: shopifyOrder.displayFulfillmentStatus,
    cancelledAt: shopifyOrder.cancelledAt || null,
    fulfillmentStatuses: (shopifyOrder.fulfillments || []).map((f) => f.displayStatus),
  });

/**
 * Converts a REST `orders/*` webhook payload into the GraphQL-shaped object
 * the importer works with, so webhooks and manual imports share one code path.
 */
export function shopifyOrderFromWebhook(payload) {
  const address = payload.shipping_address || {};
  return {
    id: payload.admin_graphql_api_id || `gid://shopify/Order/${payload.id}`,
    name: payload.name,
    email: payload.email,
    cancelledAt: payload.cancelled_at || null,
    displayFinancialStatus: String(payload.financial_status || '').toUpperCase(),
    displayFulfillmentStatus: normaliseRestFulfillment(payload.fulfillment_status),
    fulfillments: (payload.fulfillments || [])
      .filter((f) => String(f.status || '').toLowerCase() !== 'cancelled')
      .map((f) => ({ displayStatus: normaliseRestShipment(f.shipment_status) || 'FULFILLED' })),
    customer: {
      displayName: [payload.customer?.first_name, payload.customer?.last_name]
        .filter(Boolean)
        .join(' '),
      email: payload.customer?.email || payload.email,
      phone: payload.customer?.phone || address.phone,
    },
    shippingAddress: {
      name: address.name,
      address1: address.address1,
      address2: address.address2,
      city: address.city,
      province: address.province,
      zip: address.zip,
      country: address.country,
      phone: address.phone,
    },
    lineItems: {
      nodes: (payload.line_items || []).map((item) => {
        const quantity = Math.max(1, Number(item.quantity) || 1);
        const discount = Number(item.total_discount) || 0;
        return {
          title: item.title,
          sku: item.sku,
          quantity,
          variant: item.variant_id ? { id: `gid://shopify/ProductVariant/${item.variant_id}` } : null,
          originalUnitPriceSet: { shopMoney: { amount: item.price } },
          discountedUnitPriceSet: {
            shopMoney: { amount: Math.max(0, Number(item.price) - discount / quantity) },
          },
        };
      }),
    },
  };
}

/**
 * Matches order lines to marketplace products.
 *
 * SKUs are only unique per seller, so a SKU can belong to several sellers.
 * Lines are matched by Shopify variant id first (exact, can't be spoofed by a
 * seller reusing someone's SKU). SKU is only a fallback, and only when exactly
 * one non-archived product carries it; ambiguous SKUs are reported back as
 * unmatched instead of being routed to an arbitrary seller.
 */
export async function buildLines(items) {
  const variantIds = [...new Set(items.map((item) => item.variantId).filter(Boolean))];
  const skus = [...new Set(items.map((item) => String(item.sku || '').trim()).filter(Boolean))];
  const select = {
    id: true,
    sellerId: true,
    title: true,
    sku: true,
    price: true,
    gstRate: true,
    shopifyVariantId: true,
  };

  const [byVariant, bySku] = await Promise.all([
    variantIds.length
      ? prisma.product.findMany({
          where: { shopifyVariantId: { in: variantIds }, status: { not: 'archived' } },
          select,
        })
      : [],
    skus.length
      ? prisma.product.findMany({
          where: { sku: { in: skus, mode: 'insensitive' }, status: { not: 'archived' } },
          select,
        })
      : [],
  ]);

  const lines = [];
  const unmatched = [];

  for (const item of items) {
    const sku = String(item.sku || '').trim();
    const quantity = Math.max(1, Number(item.quantity) || 1);

    let product = item.variantId
      ? byVariant.find((p) => p.shopifyVariantId === item.variantId)
      : null;
    if (!product && sku) {
      const candidates = bySku.filter((p) => p.sku.toLowerCase() === sku.toLowerCase());
      if (candidates.length === 1) product = candidates[0];
    }

    if (product) {
      lines.push({
        product_id: product.id,
        seller_id: product.sellerId,
        title: product.title,
        sku: product.sku,
        quantity,
        // Price actually paid (after discounts), so seller payout and
        // platform fee are computed on real revenue.
        unit_price: item.price !== null && item.price !== undefined ? num(item.price) : num(product.price),
        gst_rate: num(product.gstRate),
      });
      continue;
    }

    unmatched.push(sku || item.title || '(unnamed item)');
  }

  return { lines, unmatched };
}

function orderPayload({ customer, address, lines, externalId, orderNumber, status, paymentStatus }) {
  return {
    customer,
    address,
    lines,
    source: 'shopify',
    externalId,
    orderNumber,
    status,
    paymentStatus,
    paymentMethod: 'shopify',
    fulfillmentBy: 'seller',
    actor: 'shopify:import',
  };
}

/**
 * Applies Shopify's fulfilment and payment state to an order we already have.
 * Sync only ever moves an order forward (or to cancelled): a late or
 * out-of-order webhook can never move a shipped/delivered order backwards.
 * Returns `updated: false` when nothing changed, so repeated webhooks stay
 * quiet instead of piling up timeline events.
 */
async function syncImportedOrder(existing, shopifyOrder) {
  const nextStatus = shopifyStatusOf(shopifyOrder);
  const nextPayment = mapShopifyFinancial(shopifyOrder.displayFinancialStatus);
  const changes = [];

  if (nextPayment !== existing.paymentStatus) {
    const result = await updatePaymentStatus({
      orderId: existing.id,
      paymentStatus: nextPayment,
      actor: 'shopify:webhook',
    });
    if (result.changed) changes.push(`payment ${existing.paymentStatus} → ${nextPayment}`);
  }

  if (nextStatus !== existing.status) {
    const result = await updateOrderStatus({
      orderId: existing.id,
      status: nextStatus,
      note: `Synced from Marketplace (${shopifyOrder.displayFulfillmentStatus || 'status changed'}).`,
      actor: 'shopify:webhook',
      lenient: true,
    });
    if (result.changed) changes.push(`status ${existing.status} → ${nextStatus}`);
  }

  return {
    skipped: false,
    created: false,
    updated: changes.length > 0,
    orderId: existing.id,
    orderNumber: existing.orderNumber,
    changes,
  };
}

export async function importOrder(connection, shopifyOrder) {
  const id = numericId(shopifyOrder.id);
  if (!id) throw new ApiError(400, 'Marketplace order has no id.', 'INVALID_SHOPIFY_ORDER');

  const existing = await prisma.order.findFirst({
    where: { source: 'shopify', externalId: id },
    select: { id: true, orderNumber: true, status: true, paymentStatus: true },
  });
  // orders/updated webhooks land here too: mirror Shopify's fulfilment and
  // payment state onto the marketplace order instead of dropping the event.
  if (existing) return syncImportedOrder(existing, shopifyOrder);

  const items = (shopifyOrder.lineItems?.nodes || []).map((item) => {
    const original = item.originalUnitPriceSet?.shopMoney?.amount;
    const discounted = item.discountedUnitPriceSet?.shopMoney?.amount;
    return {
      title: item.title,
      sku: item.sku,
      quantity: item.quantity,
      variantId: item.variant?.id || null,
      price: num(discounted ?? original),
    };
  });

  const { lines, unmatched } = await buildLines(items);
  if (!lines.length) {
    return {
      skipped: true,
      unmatched,
      reason:
        'Skipped: none of its SKUs belongs to an active marketplace product (not a seller product, archived, or SKU differs from Marketplace)',
    };
  }

  const address = shopifyOrder.shippingAddress || {};
  const customer = {
    name:
      shopifyOrder.customer?.displayName ||
      address.name ||
      shopifyOrder.email ||
      'Marketplace customer',
    email: shopifyOrder.customer?.email || shopifyOrder.email || null,
    phone: shopifyOrder.customer?.phone || address.phone || null,
  };

  const order = await createOrder(
    orderPayload({
      customer,
      address: {
        name: address.name || customer.name,
        line1: address.address1 || '',
        line2: address.address2 || '',
        city: address.city || '',
        state: address.province || '',
        pincode: address.zip || '',
        country: address.country || 'India',
      },
      lines,
      externalId: id,
      orderNumber: shopifyOrder.name || `#${id}`,
      status: shopifyStatusOf(shopifyOrder),
      paymentStatus: mapShopifyFinancial(shopifyOrder.displayFinancialStatus),
    }),
  );

  return {
    skipped: false,
    created: !order.duplicate,
    orderId: order.id,
    orderNumber: order.order_number,
    unmatched,
  };
}

export async function importOrders(connection, { limit = 25, query = '' } = {}) {
  const shopifyOrders = await fetchOrders(connection, { limit, query });
  const stats = {
    fetched: shopifyOrders.length,
    created: 0,
    updated: 0,
    skipped: 0,
    unmatched: [],
    errors: [],
  };

  for (const shopifyOrder of shopifyOrders) {
    try {
      const result = await importOrder(connection, shopifyOrder);
      if (result.skipped) {
        stats.skipped += 1;
        if (result.reason) {
          stats.errors.push({ order: shopifyOrder.name, message: result.reason });
        }
        if (result.unmatched?.length) {
          stats.unmatched.push({ order: shopifyOrder.name, skus: result.unmatched });
        }
      } else {
        if (result.updated) stats.updated += 1;
        else stats.created += 1;
        if (result.unmatched?.length) {
          stats.unmatched.push({ order: result.orderNumber, skus: result.unmatched });
        }
      }
    } catch (err) {
      stats.errors.push({ order: shopifyOrder.name, message: err.message });
    }
  }

  await touchShopifySettings({ lastSyncedAt: new Date(), lastError: null });
  await logSync(
    'orders_import',
    stats,
    `Imported ${stats.created} Marketplace order(s), updated ${stats.updated}.`,
  );
  return stats;
}

// --- Webhooks --------------------------------------------------------------
export function verifyWebhookHmac(rawBody, hmacHeader, secret) {
  if (!rawBody || !hmacHeader || !secret) return false;
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody);
  const digest = crypto.createHmac('sha256', secret).update(body).digest('base64');
  const provided = Buffer.from(String(hmacHeader));
  const expected = Buffer.from(digest);
  return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
}

const WEBHOOK_CREATE = `
  mutation Subscribe($topic: WebhookSubscriptionTopic!, $webhookSubscription: WebhookSubscriptionInput!) {
    webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) {
      webhookSubscription { id topic uri }
      userErrors { field message }
    }
  }
`;

const WEBHOOK_LIST = `
  query Webhooks {
    webhookSubscriptions(first: 50) {
      nodes { id topic uri format createdAt }
    }
  }
`;

export const WEBHOOK_TOPICS = ['ORDERS_CREATE', 'ORDERS_UPDATED', 'ORDERS_CANCELLED'];

export async function listWebhooks(connection) {
  const data = await shopifyRequest(connection, WEBHOOK_LIST);
  return data.webhookSubscriptions.nodes;
}

// Product changes made in Shopify admin flow back to the sellers' products.
export const PRODUCT_WEBHOOK_TOPICS = ['PRODUCTS_UPDATE', 'PRODUCTS_DELETE'];

export async function registerWebhooks(connection, baseUrl) {
  const root = String(baseUrl).replace(/\/+$/, '');
  const callbackUrl = `${root}/api/shopify/webhooks/orders`;
  const productCallbackUrl = `${root}/api/shopify/webhooks/products`;
  const results = [];

  for (const topic of [...WEBHOOK_TOPICS, ...PRODUCT_WEBHOOK_TOPICS]) {
    try {
      const data = await shopifyRequest(connection, WEBHOOK_CREATE, {
        topic,
        webhookSubscription: { uri: PRODUCT_WEBHOOK_TOPICS.includes(topic) ? productCallbackUrl : callbackUrl, format: 'JSON' },
      });
      assertNoUserErrors(data.webhookSubscriptionCreate.userErrors, `subscribe to ${topic}`);
      results.push({ topic, ok: true, id: data.webhookSubscriptionCreate.webhookSubscription.id });
    } catch (err) {
      // Registering twice is fine: the existing subscription keeps working.
      if (/already been taken|already exists/i.test(err.message)) results.push({ topic, ok: true, existing: true });
      else results.push({ topic, ok: false, message: err.message });
    }
  }

  await logSync(
    'webhook_register',
    { callback_url: callbackUrl, results },
    results.every((r) => r.ok)
      ? 'Webhook subscriptions registered.'
      : 'Some webhook subscriptions failed (check the write_webhooks scope).',
  );
  return { callback_url: callbackUrl, results };
}

// --- Sync log --------------------------------------------------------------
export async function logSync(kind, stats = {}, message = null) {
  const errors = stats.errors?.length || 0;
  const status =
    errors === 0 ? 'success' : stats.created || stats.updated ? 'partial' : 'failed';
  try {
    await prisma.shopifySyncLog.create({
      data: {
        kind,
        status,
        message: String(message || '').slice(0, 500) || null,
        stats,
        createdCount: stats.created || 0,
        updatedCount: stats.updated || 0,
        skippedCount: stats.skipped || 0,
        errorCount: errors,
      },
    });
  } catch (err) {
    console.error('[shopify] could not write sync log:', err.message);
  }
}

export async function recentLogs(limit = 20) {
  const logs = await prisma.shopifySyncLog.findMany({
    orderBy: { createdAt: 'desc' },
    take: Math.min(Number(limit) || 20, 100),
  });
  return logs.map((log) => ({
    id: log.id,
    kind: log.kind,
    status: log.status,
    message: log.message,
    stats: log.stats,
    created: log.createdCount,
    updated: log.updatedCount,
    skipped: log.skippedCount,
    error_count: log.errorCount,
    created_at: log.createdAt,
  }));
}
// --- Product video -------------------------------------------------------------
// Shopify only takes videos through a staged upload: ask for an upload target,
// send the file there, then attach it to the product as VIDEO media.
// https://shopify.dev/docs/api/admin-graphql/latest/mutations/stagedUploadsCreate

const STAGED_UPLOADS_CREATE = `
  mutation StageFile($input: [StagedUploadInput!]!) {
    stagedUploadsCreate(input: $input) {
      stagedTargets { url resourceUrl parameters { name value } }
      userErrors { field message }
    }
  }
`;

const VIDEO_MIME = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' };

/** Upload a file to Shopify's staging storage; returns the resourceUrl to attach as media. */
export async function stageFile(connection, { bytes, filename, mimeType, resource }) {
  const staged = await shopifyRequest(connection, STAGED_UPLOADS_CREATE, {
    input: [{ filename, mimeType, resource, fileSize: String(bytes.length), httpMethod: 'POST' }],
  });
  assertNoUserErrors(staged.stagedUploadsCreate.userErrors, `prepare the ${resource.toLowerCase()} upload`);
  const target = staged.stagedUploadsCreate.stagedTargets?.[0];
  if (!target?.url) throw new ApiError(502, 'Marketplace did not return an upload address.', 'SHOPIFY_ERROR');

  const form = new FormData();
  for (const p of target.parameters || []) form.append(p.name, p.value);
  form.append('file', new Blob([bytes], { type: mimeType }), filename);
  const upload = await fetch(target.url, { method: 'POST', body: form, signal: AbortSignal.timeout(120000) });
  if (!upload.ok) {
    throw new ApiError(502, `Marketplace refused the ${resource.toLowerCase()} upload (HTTP ${upload.status}).`, 'SHOPIFY_ERROR');
  }
  return target.resourceUrl;
}

/**
 * Send the product's video to Shopify once. Returns true when it was sent,
 * false when there was nothing new to send. Throws on a Shopify error.
 */
export async function syncProductVideo(connection, shopifyProductId, product) {
  const video = product.videoUrl;
  if (!video || product.shopifyVideoSource === video) return false;
  if (!video.startsWith('/uploads/videos/')) return false;

  const file = path.join(uploadDir, video.slice('/uploads/'.length));
  const bytes = await readFile(file);
  const filename = path.basename(file);
  const mimeType = VIDEO_MIME[filename.split('.').pop()] || 'video/mp4';

  const resourceUrl = await stageFile(connection, { bytes, filename, mimeType, resource: 'VIDEO' });

  const data = await shopifyRequest(connection, PRODUCT_UPDATE, {
    product: { id: shopifyProductId },
    media: [{ originalSource: resourceUrl, mediaContentType: 'VIDEO', alt: product.title }],
  });
  assertNoUserErrors(data.productUpdate.userErrors, 'attach the video');

  await prisma.product.updateMany({
    where: { shopifyProductId },
    data: { shopifyVideoSource: video },
  });
  return true;
}