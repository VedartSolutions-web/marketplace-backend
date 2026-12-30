import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { ApiError } from './http.js';

const here = path.dirname(fileURLToPath(import.meta.url));

// Product images live outside the source tree paths we ship, but on the same
// machine as the API. Point UPLOAD_DIR at a persistent volume in production.
export const uploadDir = path.resolve(process.env.UPLOAD_DIR || path.join(here, '..', 'uploads'));

// Product images: at most 2 MB each (the form also checks this before upload).
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
// Product video: one per product, at most 5 MB.
export const MAX_VIDEO_BYTES = 5 * 1024 * 1024;
const MAX_BYTES = MAX_IMAGE_BYTES;

const SIGNATURES = [
  {
    mime: 'image/jpeg',
    ext: 'jpg',
    test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  {
    mime: 'image/png',
    ext: 'png',
    test: (b) =>
      b.length > 8 &&
      b[0] === 0x89 &&
      b[1] === 0x50 &&
      b[2] === 0x4e &&
      b[3] === 0x47 &&
      b[4] === 0x0d &&
      b[5] === 0x0a &&
      b[6] === 0x1a &&
      b[7] === 0x0a,
  },
  {
    mime: 'image/webp',
    ext: 'webp',
    test: (b) =>
      b.length > 12 &&
      b.toString('ascii', 0, 4) === 'RIFF' &&
      b.toString('ascii', 8, 12) === 'WEBP',
  },
];

export function detectImageType(buffer) {
  return SIGNATURES.find((sig) => sig.test(buffer)) || null;
}

/**
 * Origin buyers and Shopify load uploaded files from. Set PUBLIC_API_URL in
 * production (e.g. https://api.shop.mechitrakar.com). Without it the URL stays
 * relative, which is what the Vite dev proxy and a same-origin deployment want.
 */
export function publicOrigin() {
  const origin = String(process.env.PUBLIC_API_URL || '')
    .trim()
    .replace(/\/+$/, '');
  // A value without a scheme (e.g. "localhost:4000") would produce a URL the
  // browser resolves against the page and the product validator rejects. Fall
  // back to the relative path, which works through the dev proxy and on a
  // same-origin deployment.
  return /^https?:\/\/[^/]/i.test(origin) ? origin : '';
}

/**
 * Save a base64 (or data URL) image and return its public https URL.
 * The declared MIME type is ignored: the bytes decide the format.
 */
export async function saveUploadedImage({ data, folder = 'products' }) {
  if (typeof data !== 'string' || !data.trim()) {
    throw new ApiError(400, 'Choose an image file to upload.', 'NO_IMAGE');
  }
  const base64 = data.includes(',') ? data.slice(data.indexOf(',') + 1) : data;
  if (!/^[A-Za-z0-9+/=\s]+$/.test(base64)) {
    throw new ApiError(400, 'That image could not be read. Please try another file.', 'BAD_IMAGE');
  }
  const buffer = Buffer.from(base64, 'base64');
  if (!buffer.length) {
    throw new ApiError(400, 'That image could not be read. Please try another file.', 'BAD_IMAGE');
  }
  if (buffer.length > MAX_BYTES) {
    throw new ApiError(
      413,
      `That image is ${(buffer.length / 1024 / 1024).toFixed(1)} MB. Please use one of 2 MB or less.`,
      'IMAGE_TOO_LARGE',
    );
  }

  const type = detectImageType(buffer);
  if (!type) {
    throw new ApiError(415, 'Upload a JPG, PNG or WebP image.', 'UNSUPPORTED_IMAGE');
  }

  const dir = path.join(uploadDir, folder);
  await mkdir(dir, { recursive: true });
  const name = `${folder}-${Date.now().toString(36)}-${randomBytes(6).toString('hex')}.${type.ext}`;
  await writeFile(path.join(dir, name), buffer);

  return {
    url: publicUploadUrl(`/uploads/${folder}/${name}`),
    path: `/uploads/${folder}/${name}`,
    bytes: buffer.length,
    mime: type.mime,
  };
}

// --- Product video ------------------------------------------------------------

const VIDEO_SIGNATURES = [
  // MP4 / MOV: an "ftyp" box at byte 4. QuickTime files say "qt  ".
  {
    test: (b) => b.length > 12 && b.toString('ascii', 4, 8) === 'ftyp',
    pick: (b) =>
      b.toString('ascii', 8, 12) === 'qt  '
        ? { mime: 'video/quicktime', ext: 'mov' }
        : { mime: 'video/mp4', ext: 'mp4' },
  },
  // WebM (Matroska EBML header)
  {
    test: (b) => b.length > 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3,
    pick: () => ({ mime: 'video/webm', ext: 'webm' }),
  },
];

export function detectVideoType(buffer) {
  const sig = VIDEO_SIGNATURES.find((s) => s.test(buffer));
  return sig ? sig.pick(buffer) : null;
}

/** Save a base64 (or data URL) product video: MP4, MOV or WebM, at most 5 MB. */
export async function saveUploadedVideo({ data }) {
  if (typeof data !== 'string' || !data.trim()) {
    throw new ApiError(400, 'Choose a video file to upload.', 'NO_VIDEO');
  }
  const base64 = data.includes(',') ? data.slice(data.indexOf(',') + 1) : data;
  if (!/^[A-Za-z0-9+/=\s]+$/.test(base64)) {
    throw new ApiError(400, 'That video could not be read. Please try another file.', 'BAD_VIDEO');
  }
  const buffer = Buffer.from(base64, 'base64');
  if (!buffer.length) throw new ApiError(400, 'That video could not be read. Please try another file.', 'BAD_VIDEO');
  if (buffer.length > MAX_VIDEO_BYTES) {
    throw new ApiError(
      413,
      `That video is ${(buffer.length / 1024 / 1024).toFixed(1)} MB. Please use one of 5 MB or less.`,
      'VIDEO_TOO_LARGE',
    );
  }
  const type = detectVideoType(buffer);
  if (!type) throw new ApiError(415, 'Upload an MP4, MOV or WebM video.', 'UNSUPPORTED_VIDEO');

  const dir = path.join(uploadDir, 'videos');
  await mkdir(dir, { recursive: true });
  const name = `video-${Date.now().toString(36)}-${randomBytes(6).toString('hex')}.${type.ext}`;
  await writeFile(path.join(dir, name), buffer);
  return {
    url: publicUploadUrl(`/uploads/videos/${name}`),
    path: `/uploads/videos/${name}`,
    bytes: buffer.length,
    mime: type.mime,
  };
}

/**
 * Public address of one of our uploaded files. Files are stored and saved in
 * the database as "/uploads/...", but served to browsers under "/api/uploads/..."
 * so they reach the API on any hosting that only forwards /api to it
 * (the plain "/uploads/..." address keeps working where it reaches the API).
 */
export function publicUploadUrl(p) {
  if (!p) return null;
  const value = String(p);
  if (!value.startsWith('/uploads/')) return value;
  return `${publicOrigin()}/api${value}`;
}

/** Our own uploaded video, as a path under /uploads/videos/, or null. */
export function ownVideoPath(url) {
  const value = String(url || '').trim();
  if (!value) return null;
  const origin = publicOrigin();
  let rel = origin && value.startsWith(origin) ? value.slice(origin.length) : value;
  if (rel.startsWith('/api/uploads/')) rel = rel.slice(4);
  return /^\/uploads\/videos\/video-[a-z0-9]+-[a-f0-9]{12}\.(mp4|mov|webm)$/.test(rel) ? rel : null;
}