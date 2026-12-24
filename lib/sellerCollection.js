import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { prisma } from '../db.js';
import { ApiError } from './http.js';
import { uploadDir } from './uploads.js';

/*
 * Every approved seller gets their own collection on mechitrakar.com.
 *  - The collection is smart: it holds every product whose vendor is the
 *    seller's vendor name, so new listings appear in it by themselves.
 *  - Its metafields carry the seller's logo, store banner (desktop + mobile)
 *    and short description, the same fields the theme already reads:
 *      custom.vendor_logo, custom.collection_image (desktop banner),
 *      custom.collection_banner_mobile, custom.short_description.
 *  - A collection with the same title that already exists (made by hand,
 *    like "Kajva") is used instead of making a second one.
 */

// shopify.js is loaded only when a sync runs, so routes that merely start a
// sync do not pull in the whole Shopify module.
let shop = null;
const loadShop = async () => (shop ||= await import('./shopify.js'));
const shopifyRequest = async (...args) => (await loadShop()).shopifyRequest(...args);
const stageFile = async (...args) => (await loadShop()).stageFile(...args);
const assertNoUserErrors = (...args) => shop.assertNoUserErrors(...args);

export const COLLECTION_METAFIELDS = {
  logo: { namespace: 'custom', key: 'vendor_logo', type: 'file_reference' },
  bannerDesktop: { namespace: 'custom', key: 'collection_image', type: 'file_reference' },
  bannerMobile: { namespace: 'custom', key: 'collection_banner_mobile', type: 'file_reference' },
  description: { namespace: 'custom', key: 'short_description', type: 'rich_text_field' },
};

/** Theme template the seller collections use (the "Kajva" collection uses physical-products). */
export const collectionTemplate = () =>
  process.env.SELLER_COLLECTION_TEMPLATE === undefined ? 'physical-products' : process.env.SELLER_COLLECTION_TEMPLATE.trim();

const IMAGE_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

const FIND_COLLECTION = `
  query FindCollection($query: String!) {
    collections(first: 10, query: $query) { nodes { id title handle } }
  }
`;

const GET_COLLECTION = `
  query GetCollection($id: ID!) { collection(id: $id) { id title handle } }
`;

const CREATE_COLLECTION = `
  mutation CreateSellerCollection($collection: CollectionCreateInput!) {
    collectionCreate(collection: $collection) {
      collection { id title handle }
      userErrors { field message }
    }
  }
`;

const PUBLICATIONS = `
  query SellerCollectionPublications {
    publications(first: 25) { nodes { id channels(first: 5) { nodes { handle } } } }
  }
`;

const PUBLISH = `
  mutation PublishSellerCollection($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) { userErrors { field message } }
  }
`;

const FILE_CREATE = `
  mutation CreateSellerFile($files: [FileCreateInput!]!) {
    fileCreate(files: $files) {
      files { id fileStatus }
      userErrors { field message }
    }
  }
`;

const METAFIELDS_DELETE = `
  mutation ClearSellerCollectionMetafields($metafields: [MetafieldIdentifierInput!]!) {
    metafieldsDelete(metafields: $metafields) { userErrors { field message } }
  }
`;

const METAFIELDS_SET = `
  mutation SetSellerCollectionMetafields($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields { namespace key }
      userErrors { field message }
    }
  }
`;

/** Shopify rich text JSON for a plain description (one paragraph per line). */
export function richText(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return JSON.stringify({
    type: 'root',
    children: lines.map((value) => ({ type: 'paragraph', children: [{ type: 'text', value }] })),
  });
}

const vendorNameFor = (profile, user) =>
  String(profile.shopifyVendor || profile.businessName || user?.name || '').trim().slice(0, 255);

/** The banner shown on the seller's store page right now, if any. */
export async function currentStoreBanner(sellerId, now = new Date()) {
  return prisma.banner.findFirst({
    where: {
      sellerId,
      placement: 'store',
      status: 'approved',
      AND: [
        { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
        { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
      ],
    },
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
  });
}

/** Find the seller's collection: the saved one, else one with the same title. */
async function findCollection(connection, profile, title) {
  if (profile.shopifyCollectionId) {
    const data = await shopifyRequest(connection, GET_COLLECTION, { id: profile.shopifyCollectionId });
    if (data.collection) return data.collection;
  }
  const quoted = title.replace(/'/g, "\\'");
  const data = await shopifyRequest(connection, FIND_COLLECTION, { query: `title:'${quoted}'` });
  const wanted = title.toLowerCase();
  return (data.collections?.nodes || []).find((c) => String(c.title).trim().toLowerCase() === wanted) || null;
}

async function createCollection(connection, { title, vendor }) {
  const template = collectionTemplate();
  const data = await shopifyRequest(connection, CREATE_COLLECTION, {
    collection: {
      title,
      ...(template ? { templateSuffix: template } : {}),
      sortOrder: 'CREATED_DESC',
      sources: [
        {
          source: {
            title: `Vendor: ${vendor}`,
            inclusion: {
              matchType: 'ALL',
              conditions: [{ productVendor: { matchType: 'ANY', relation: 'EQUALS', values: [vendor] } }],
            },
          },
        },
      ],
    },
  });
  assertNoUserErrors(data.collectionCreate.userErrors, `create the collection “${title}”`);
  return data.collectionCreate.collection;
}

/** A new collection is on no sales channel: put it on the Online Store. */
async function publishToOnlineStore(connection, collectionId) {
  const data = await shopifyRequest(connection, PUBLICATIONS);
  const store = (data.publications?.nodes || []).find((p) =>
    (p.channels?.nodes || []).some((c) => c.handle === 'online_store'),
  );
  if (!store) return 'The collection was made but the store has no Online Store channel, so it is not published.';
  const result = await shopifyRequest(connection, PUBLISH, { id: collectionId, input: [{ publicationId: store.id }] });
  assertNoUserErrors(result.publishablePublish.userErrors, 'publish the collection to the Online Store');
  return null;
}

/**
 * Upload one of our images to Shopify Files, once. Returns the MediaImage id,
 * or null when the file is missing here.
 */
async function shopifyFileFor(connection, localPath, files, alt) {
  if (!localPath) return null;
  if (files[localPath]) return files[localPath];
  if (!/^\/uploads\/[A-Za-z0-9/_.-]+$/.test(localPath) || localPath.includes('..')) return null;
  const file = path.join(uploadDir, localPath.slice('/uploads/'.length));
  if (!existsSync(file)) return null;
  const bytes = await readFile(file);
  const filename = path.basename(file);
  const mimeType = IMAGE_MIME[filename.split('.').pop().toLowerCase()] || 'image/jpeg';
  const resourceUrl = await stageFile(connection, { bytes, filename, mimeType, resource: 'IMAGE' });
  const data = await shopifyRequest(connection, FILE_CREATE, {
    files: [{ originalSource: resourceUrl, contentType: 'IMAGE', alt: String(alt || '').slice(0, 500), filename }],
  });
  assertNoUserErrors(data.fileCreate.userErrors, `upload ${filename}`);
  const id = data.fileCreate.files?.[0]?.id;
  if (!id) throw new ApiError(502, 'Marketplace did not return the uploaded file.', 'SHOPIFY_ERROR');
  files[localPath] = id;
  return id;
}

/**
 * Create (first time) or refresh the seller's Shopify collection and its
 * metafields. Throws on a Shopify error; the error is also saved on the
 * profile so the admin can see it.
 */
export async function syncSellerCollection(sellerId, { connection } = {}) {
  const profile = await prisma.sellerProfile.findUnique({ where: { userId: sellerId }, include: { user: true } });
  if (!profile || profile.user?.role !== 'seller') throw new ApiError(404, 'Seller not found.', 'NOT_FOUND');
  if (profile.status !== 'complete') {
    throw new ApiError(409, 'The seller is not approved yet, so no collection is made.', 'NOT_APPROVED');
  }
  const vendor = vendorNameFor(profile, profile.user);
  if (!vendor) throw new ApiError(400, 'The seller has no business name to name the collection.', 'NO_NAME');

  const conn = connection || (await (await loadShop()).getConnection());
  if (!conn) throw new ApiError(409, 'Marketplace (Shopify) is not connected.', 'SHOPIFY_NOT_CONNECTED');

  try {
    const warnings = [];
    let collection = await findCollection(conn, profile, vendor);
    let created = false;
    if (!collection) {
      collection = await createCollection(conn, { title: vendor, vendor });
      created = true;
      const warning = await publishToOnlineStore(conn, collection.id);
      if (warning) warnings.push(warning);
    }

    // shopifyFiles maps our image paths to Shopify file ids. Keys starting
    // with "@" remember which metafields this app filled, so only those are
    // cleared when the seller removes a logo, banner or description; values
    // an admin set by hand in Shopify are never removed.
    const files = { ...(profile.shopifyFiles && typeof profile.shopifyFiles === 'object' ? profile.shopifyFiles : {}) };
    const banner = await currentStoreBanner(sellerId);
    const metafields = [];
    const clear = [];
    const apply = (fields, marker, value) => {
      if (value) {
        for (const field of fields) {
          metafields.push({ ...COLLECTION_METAFIELDS[field], ownerId: collection.id, value: value[field] ?? value });
        }
        files[marker] = true;
      } else if (files[marker]) {
        for (const field of fields) {
          const { namespace, key } = COLLECTION_METAFIELDS[field];
          clear.push({ namespace, key, ownerId: collection.id });
        }
        delete files[marker];
      }
    };
    try {
      apply(['logo'], '@logo', await shopifyFileFor(conn, profile.storeLogoPath, files, `${vendor} logo`));
      let bannerValue = null;
      if (banner) {
        const desktop = await shopifyFileFor(conn, banner.imagePath, files, banner.title);
        const mobile = banner.mobileImagePath
          ? await shopifyFileFor(conn, banner.mobileImagePath, files, banner.title)
          : desktop;
        if (desktop) bannerValue = { bannerDesktop: desktop, bannerMobile: mobile || desktop };
      }
      apply(['bannerDesktop', 'bannerMobile'], '@banner', bannerValue);
      apply(['description'], '@description', profile.storeDescription ? richText(profile.storeDescription) : null);

      if (metafields.length) {
        const data = await shopifyRequest(conn, METAFIELDS_SET, { metafields });
        assertNoUserErrors(data.metafieldsSet.userErrors, 'save the collection details');
      }
      if (clear.length) {
        const data = await shopifyRequest(conn, METAFIELDS_DELETE, { metafields: clear });
        assertNoUserErrors(data.metafieldsDelete.userErrors, 'clear old collection details');
      }
    } finally {
      // Keep the ids of files that did upload, even if a later step failed.
      await prisma.sellerProfile.update({ where: { userId: sellerId }, data: { shopifyFiles: files } });
    }

    const saved = await prisma.sellerProfile.update({
      where: { userId: sellerId },
      data: {
        shopifyCollectionId: collection.id,
        shopifyCollectionHandle: collection.handle,
        shopifyVendor: vendor,
        shopifyCollectionSyncedAt: new Date(),
        shopifyCollectionError: warnings[0] || null,
      },
    });
    return {
      created,
      collection: { id: collection.id, title: collection.title, handle: collection.handle },
      vendor,
      metafields: metafields.map((m) => `${m.namespace}.${m.key}`),
      cleared: clear.map((m) => `${m.namespace}.${m.key}`),
      warnings,
      synced_at: saved.shopifyCollectionSyncedAt,
    };
  } catch (err) {
    await prisma.sellerProfile
      .update({ where: { userId: sellerId }, data: { shopifyCollectionError: String(err.message || err).slice(0, 500) } })
      .catch(() => {});
    throw err;
  }
}

/** Run the sync without blocking the request; errors are logged and saved. */
export function syncSellerCollectionInBackground(sellerId, reason = '') {
  setImmediate(() => {
    syncSellerCollection(sellerId).catch((err) => {
      if (err?.code === 'NOT_APPROVED') return;
      console.warn(`[collections] seller #${sellerId}${reason ? ` (${reason})` : ''}: ${err.message}`);
    });
  });
}