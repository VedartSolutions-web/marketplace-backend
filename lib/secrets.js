import crypto from 'node:crypto';

/**
 * Encryption for third-party credentials we must be able to read back (a
 * seller's courier API password or token). AES-256-GCM, key from
 * SECRETS_ENCRYPTION_KEY (64 hex characters = 32 bytes).
 *
 * Generate a key with:
 *   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
 *
 * Keep the key out of the database and back it up: if it is lost, sellers
 * have to enter their courier credentials again.
 */
const IS_PROD = process.env.NODE_ENV === 'production';

function loadKey() {
  const raw = String(process.env.SECRETS_ENCRYPTION_KEY || '').trim();
  if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, 'hex');
  if (IS_PROD) {
    throw new Error('SECRETS_ENCRYPTION_KEY must be 64 hex characters when NODE_ENV=production.');
  }
  // Development only: a fixed key so local data keeps working between restarts.
  return crypto.createHash('sha256').update('mechitrakar-dev-secrets-key').digest();
}

const KEY = loadKey();
const VERSION = 'v1';

export function encryptSecret(plain) {
  if (plain === null || plain === undefined || plain === '') return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const data = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64'), tag.toString('base64'), data.toString('base64')].join(':');
}

/** Returns the plain text, or null when the value is empty or can't be decrypted. */
export function decryptSecret(stored) {
  if (!stored) return null;
  try {
    const [version, iv, tag, data] = String(stored).split(':');
    if (version !== VERSION) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
