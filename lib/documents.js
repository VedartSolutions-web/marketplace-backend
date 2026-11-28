import { mkdir, writeFile, unlink, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { ApiError } from './http.js';

const here = path.dirname(fileURLToPath(import.meta.url));

// KYC documents (PAN card, GST certificate) are private. They live OUTSIDE the
// public /uploads folder and are only returned by authenticated routes. Point
// DOCUMENT_DIR at a persistent, backed-up volume in production.
export const documentDir = path.resolve(process.env.DOCUMENT_DIR || path.join(here, '..', 'private-documents'));

const MAX_BYTES = 3_000_000;

const TYPES = [
  { mime: 'application/pdf', ext: 'pdf', test: (b) => b.length > 5 && b.toString('ascii', 0, 5) === '%PDF-' },
  { mime: 'image/jpeg', ext: 'jpg', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    mime: 'image/png',
    ext: 'png',
    test: (b) => b.length > 8 && b[0] === 0x89 && b.toString('ascii', 1, 4) === 'PNG',
  },
  {
    mime: 'image/webp',
    ext: 'webp',
    test: (b) => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP',
  },
];

export const DOCUMENT_KINDS = ['pan', 'gst'];

const MIME_BY_EXT = Object.fromEntries(TYPES.map((t) => [t.ext, t.mime]));

/** Saves a base64 / data URL document and returns where it was stored. */
export async function saveSellerDocument({ userId, kind, data, filename }) {
  if (!DOCUMENT_KINDS.includes(kind)) throw new ApiError(400, 'Unknown document type.', 'BAD_DOCUMENT');
  if (typeof data !== 'string' || !data.trim()) {
    throw new ApiError(400, 'Choose a file to upload.', 'NO_DOCUMENT');
  }
  const base64 = data.includes(',') ? data.slice(data.indexOf(',') + 1) : data;
  if (!/^[A-Za-z0-9+/=\s]+$/.test(base64)) {
    throw new ApiError(400, 'That file could not be read. Please try another one.', 'BAD_DOCUMENT');
  }
  const buffer = Buffer.from(base64, 'base64');
  if (!buffer.length) throw new ApiError(400, 'That file is empty.', 'BAD_DOCUMENT');
  if (buffer.length > MAX_BYTES) {
    throw new ApiError(
      413,
      `That file is ${(buffer.length / 1_000_000).toFixed(1)} MB. Please upload one under 3 MB.`,
      'DOCUMENT_TOO_LARGE',
    );
  }
  // The bytes decide the format, not the file name the browser reports.
  const type = TYPES.find((t) => t.test(buffer));
  if (!type) throw new ApiError(415, 'Upload a PDF, JPG, PNG or WebP file.', 'UNSUPPORTED_DOCUMENT');

  const dir = path.join(documentDir, String(userId));
  await mkdir(dir, { recursive: true });
  const stored = `${kind}-${Date.now().toString(36)}-${randomBytes(6).toString('hex')}.${type.ext}`;
  await writeFile(path.join(dir, stored), buffer);

  const safeName = String(filename || `${kind}-document.${type.ext}`)
    .replace(/[^\w.\- ()]+/g, '_')
    .slice(0, 120);
  return { path: path.posix.join(String(userId), stored), name: safeName, bytes: buffer.length, mime: type.mime };
}

/** Resolves a stored relative path, refusing anything outside the document folder. */
function resolveInside(relative) {
  const full = path.resolve(documentDir, String(relative || ''));
  if (!full.startsWith(documentDir + path.sep)) return null;
  return full;
}

export async function deleteSellerDocument(relative) {
  const full = resolveInside(relative);
  if (!full) return;
  await unlink(full).catch(() => {});
}

/** Sends a stored document to an already-authorised client. */
export async function sendSellerDocument(res, { relative, name }) {
  const full = resolveInside(relative);
  if (!full) throw new ApiError(404, 'Document not found.', 'NOT_FOUND');
  let buffer;
  try {
    buffer = await readFile(full);
  } catch {
    throw new ApiError(404, 'Document not found.', 'NOT_FOUND');
  }
  const ext = path.extname(full).slice(1).toLowerCase();
  res.setHeader('Content-Type', MIME_BY_EXT[ext] || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename="${String(name || 'document').replace(/"/g, '')}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(buffer);
}