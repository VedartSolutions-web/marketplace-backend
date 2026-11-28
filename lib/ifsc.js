import { ApiError } from './http.js';

// Free public IFSC directory (maintained by Razorpay from the RBI list).
const DIRECTORY = process.env.IFSC_API_URL || 'https://ifsc.razorpay.com';
const DAY = 24 * 60 * 60 * 1000;
const cache = new Map();

const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

/** Bank name and branch address for an IFSC code. */
export async function lookupIfsc(raw) {
  const code = String(raw || '').trim().toUpperCase();
  if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(code)) {
    throw new ApiError(400, 'IFSC must be 11 characters, e.g. HDFC0001234.', 'INVALID_IFSC');
  }
  const hit = cache.get(code);
  if (hit && Date.now() - hit.at < DAY) return hit.value;

  let response;
  try {
    response = await fetch(`${DIRECTORY}/${code}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(7000),
    });
  } catch {
    throw new ApiError(502, 'Could not reach the bank directory. Please try again in a moment.', 'IFSC_UNAVAILABLE');
  }
  if (response.status === 404) {
    throw new ApiError(404, 'This IFSC code was not found. Check it against your cheque book.', 'IFSC_NOT_FOUND');
  }
  if (!response.ok) {
    throw new ApiError(502, 'The bank directory is not responding. Please try again shortly.', 'IFSC_UNAVAILABLE');
  }
  const data = await response.json().catch(() => null);
  if (!data?.BANK) {
    throw new ApiError(502, 'The bank directory returned an unexpected answer.', 'IFSC_UNAVAILABLE');
  }

  const address = clean(data.ADDRESS) || [data.BRANCH, data.CITY, data.STATE].map(clean).filter(Boolean).join(', ');
  const value = {
    ifsc: code,
    bank: clean(data.BANK),
    branch: clean(data.BRANCH),
    address,
    city: clean(data.CITY),
    state: clean(data.STATE),
  };
  cache.set(code, { at: Date.now(), value });
  return value;
}