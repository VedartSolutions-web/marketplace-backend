import { ApiError } from './http.js';

/**
 * GSTIN verification through gstinapi.in (live data from the GST network).
 *
 *   GSTIN_API_KEY  = your gstinapi.in key ("gak_..."). Leave empty to turn
 *                    verification off; sellers can then save a GSTIN unchecked.
 *
 * Each lookup costs 1 credit (also for a GSTIN that is not registered), so the
 * format and check digit are tested here first (free), and results are kept
 * on the seller's profile so the same number is never looked up twice.
 */
const BASE = (process.env.GSTIN_API_URL || 'https://www.gstinapi.in/v1').replace(/\/+$/, '');

export const gstVerificationEnabled = () => Boolean(String(process.env.GSTIN_API_KEY || '').trim());

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** The official GSTIN check digit (15th character), worked out locally. */
export function gstinChecksumOk(gstin) {
  const g = String(gstin || '').toUpperCase();
  if (!GSTIN_RE.test(g)) return false;
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const product = CHARS.indexOf(g[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return CHARS[(36 - (sum % 36)) % 36] === g[14];
}

/** Throws a 400 for a GSTIN that cannot be real. */
export function assertGstinFormat(raw) {
  const gstin = String(raw || '').trim().toUpperCase();
  if (!GSTIN_RE.test(gstin)) {
    throw new ApiError(400, 'GSTIN must be 15 characters, e.g. 27ABCDE1234F1Z5.', 'INVALID_GSTIN');
  }
  if (!gstinChecksumOk(gstin)) {
    throw new ApiError(400, 'This GSTIN is not valid (its last character does not match). Check it against your GST certificate.', 'INVALID_GSTIN');
  }
  return gstin;
}

const clean = (v) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return s || null;
};

export const isActiveGstStatus = (status) => /^active/i.test(String(status || '').trim());

/**
 * Looks a GSTIN up. Returns
 *   { found: true, gstin, legal_name, trade_name, status, active, ... }
 *   { found: false }                       not registered (credit used)
 *   { unavailable: true, reason }          service down / key or credit problem
 * Throws ApiError 400 only for a malformed GSTIN.
 */
export async function lookupGstin(raw) {
  const gstin = assertGstinFormat(raw);
  if (!gstVerificationEnabled()) return { unavailable: true, reason: 'disabled' };

  let response;
  let body = null;
  try {
    response = await fetch(`${BASE}/gstin/${gstin}?include=profile`, {
      headers: { 'x-api-key': String(process.env.GSTIN_API_KEY).trim(), Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
    body = await response.json().catch(() => null);
  } catch (err) {
    console.warn(`[gstin] lookup failed: ${err.message}`);
    return { unavailable: true, reason: 'network' };
  }

  if (response.status === 404) return { found: false };
  if (response.status === 400) {
    throw new ApiError(400, 'This GSTIN is not valid. Check it against your GST certificate.', 'INVALID_GSTIN');
  }
  if (!response.ok || !body?.success || !body?.data) {
    const reason =
      { 401: 'bad_key', 402: 'no_credits', 403: 'account_deactivated', 429: 'rate_limited' }[response.status] || 'provider';
    if (['bad_key', 'no_credits', 'account_deactivated'].includes(reason)) {
      console.warn(`[gstin] gstinapi.in refused the lookup (${reason}). Check GSTIN_API_KEY and your credits.`);
    }
    return { unavailable: true, reason };
  }

  const d = body.data;
  const ad = d.address_details || {};
  return {
    found: true,
    gstin,
    legal_name: clean(d.legal_name),
    trade_name: clean(d.trade_name),
    status: clean(d.status),
    active: isActiveGstStatus(d.status),
    taxpayer_type: clean(d.taxpayer_type),
    constitution: clean(d.business_constitution),
    registration_date: clean(d.registration_date),
    cancellation_date: clean(d.cancellation_date),
    address: clean(d.address),
    city: clean(ad.city || d.city || ad.district),
    state: clean(ad.state),
    pincode: clean(d.pincode || ad.pincode),
  };
}

/** Profile columns that store a successful lookup. */
export function verificationColumns(result) {
  return {
    gstVerifiedGstin: result.gstin,
    gstVerifiedAt: new Date(),
    gstLegalName: result.legal_name,
    gstTradeName: result.trade_name,
    gstStatus: result.status,
    gstRegisteredAddress: result.address,
  };
}

export const CLEAR_VERIFICATION = {
  gstVerifiedGstin: null,
  gstVerifiedAt: null,
  gstLegalName: null,
  gstTradeName: null,
  gstStatus: null,
  gstRegisteredAddress: null,
};

/** What the panel shows about the stored verification (null when none applies). */
export function verificationInfo(profile) {
  if (!profile?.gstin || !profile.gstVerifiedGstin || profile.gstVerifiedGstin !== profile.gstin) return null;
  return {
    gstin: profile.gstVerifiedGstin,
    verified_at: profile.gstVerifiedAt,
    legal_name: profile.gstLegalName,
    trade_name: profile.gstTradeName,
    status: profile.gstStatus,
    active: isActiveGstStatus(profile.gstStatus),
    address: profile.gstRegisteredAddress,
  };
}