import { ApiError } from './http.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const PIN_RE = /^[1-9][0-9]{5}$/;
const PHONE_RE = /^(\+?91[-\s]?)?[6-9][0-9]{9}$/;

export const PAN_HOLDER_FOR_BUSINESS = {
  Proprietorship: { letters: ['P'], name: 'an individual (4th letter P)' },
  Partnership: { letters: ['F'], name: 'a firm (4th letter F)' },
  LLP: { letters: ['F'], name: 'a firm or LLP (4th letter F)' },
  'Private Limited': { letters: ['C'], name: 'a company (4th letter C)' },
  'Public Limited': { letters: ['C'], name: 'a company (4th letter C)' },
};

export function checkPanConsistency({ pan, businessType, gstin }) {
  if (pan && businessType && PAN_HOLDER_FOR_BUSINESS[businessType]) {
    const rule = PAN_HOLDER_FOR_BUSINESS[businessType];
    if (!rule.letters.includes(pan[3])) {
      throw new ApiError(400, `For a ${businessType}, use the PAN of ${rule.name}. This PAN's 4th letter is ${pan[3]}.`, 'PAN_TYPE_MISMATCH');
    }
  }
  if (pan && gstin && gstin.slice(2, 12) !== pan) {
    throw new ApiError(400, 'Your GSTIN must contain your PAN (characters 3 to 12). Check both numbers.', 'GSTIN_PAN_MISMATCH');
  }
}

export function str(value, max = 500) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (!s) return null;
  return s.slice(0, max);
}

export function requireFields(payload, fields) {
  const missing = [];
  for (const f of fields) {
    const v = payload?.[f];
    if (v === null || v === undefined || String(v).trim() === '') missing.push(f);
  }
  if (missing.length) {
    throw new ApiError(400, `Missing required fields: ${missing.join(', ')}`, 'MISSING_FIELDS', { missing });
  }
}

export const validators = {
  email(value) {
    const v = str(value, 200)?.toLowerCase();
    if (!v || !EMAIL_RE.test(v)) throw new ApiError(400, 'Enter a valid email address.', 'INVALID_EMAIL');
    return v;
  },
  password(value) {
    const v = String(value ?? '');
    if (v.length < 8) throw new ApiError(400, 'Password must be at least 8 characters.', 'WEAK_PASSWORD');
    if (!/[A-Za-z]/.test(v) || !/[0-9]/.test(v)) {
      throw new ApiError(400, 'Password must include at least one letter and one number.', 'WEAK_PASSWORD');
    }
    return v;
  },
  otp(value) {
    const v = String(value ?? '').replace(/\s/g, '');
    if (!/^[0-9]{6}$/.test(v)) throw new ApiError(400, 'Enter the 6 digit code.', 'INVALID_OTP');
    return v;
  },
  money(value, field) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) {
      throw new ApiError(400, `${field} must be a number of 0 or more.`, 'INVALID_AMOUNT');
    }
    return Math.round(n * 100) / 100;
  },
  int(value, field, { min = 0, max = 1000000 } = {}) {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) {
      throw new ApiError(400, `${field} must be a whole number between ${min} and ${max}.`, 'INVALID_NUMBER');
    }
    return n;
  },
  gstin(value) {
    const v = str(value, 20)?.toUpperCase();
    if (!v || !GSTIN_RE.test(v)) throw new ApiError(400, 'Enter a valid 15 character GSTIN.', 'INVALID_GSTIN');
    return v;
  },
  pan(value) {
    const v = str(value, 10)?.toUpperCase();
    if (!v || !PAN_RE.test(v)) throw new ApiError(400, 'Enter a valid 10 character PAN.', 'INVALID_PAN');
    return v;
  },
  ifsc(value) {
    const v = str(value, 11)?.toUpperCase();
    if (!v || !IFSC_RE.test(v)) throw new ApiError(400, 'Enter a valid 11 character IFSC code.', 'INVALID_IFSC');
    return v;
  },
  pincode(value) {
    const v = str(value, 6);
    if (!v || !PIN_RE.test(v)) throw new ApiError(400, 'Enter a valid 6 digit PIN code.', 'INVALID_PINCODE');
    return v;
  },
  phone(value) {
    const v = str(value, 20)?.replace(/[\s-]/g, '');
    if (!v || !PHONE_RE.test(v)) throw new ApiError(400, 'Enter a valid 10 digit Indian mobile number.', 'INVALID_PHONE');
    return v;
  },
  oneOf(value, allowed, field) {
    if (!allowed.includes(value)) {
      throw new ApiError(400, `${field} must be one of: ${allowed.join(', ')}`, 'INVALID_VALUE');
    }
    return value;
  },
};
