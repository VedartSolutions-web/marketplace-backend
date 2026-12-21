import { prisma, num } from '../db.js';
import { ApiError } from './http.js';
import { GST_RATES, CURRENT_GST_RATES } from './productTypes.js';

// Same rates the rest of the app accepts (lib/productTypes.js).
export const HSN_RATES = GST_RATES;

export const mapHsn = (row) => ({
  id: row.id,
  code: row.code,
  description: row.description,
  gst_rate: num(row.gstRate),
  active: row.active,
  custom: row.sellerId !== null,
  seller_id: row.sellerId,
  seller_name: row.seller?.name || null,
  created_at: row.createdAt,
});

/** Validates one HSN entry: { code, description, gst_rate }. */
export function parseHsn(input = {}) {
  const code = String(input.code ?? '').replace(/\s+/g, '');
  if (!/^\d{4}(\d{2}|\d{4})?$/.test(code)) {
    throw new ApiError(400, 'HSN code must be 4, 6 or 8 digits, e.g. 6109.', 'INVALID_HSN');
  }
  const description = String(input.description ?? '').replace(/\s+/g, ' ').trim();
  if (description.length < 3) throw new ApiError(400, 'Add a short HSN description.', 'INVALID_HSN');
  if (description.length > 200) throw new ApiError(400, 'HSN description is too long (200 characters max).', 'INVALID_HSN');
  const rate = Number(input.gst_rate);
  if (!HSN_RATES.includes(rate)) {
    throw new ApiError(400, `GST rate must be one of ${CURRENT_GST_RATES.join(', ')}%.`, 'INVALID_HSN');
  }
  return { code, description, gstRate: rate };
}

/** The HSN a seller may use: the platform list, or one of their own entries. */
export async function findUsableHsn(sellerId, id) {
  const hsnId = Number(id);
  if (!Number.isInteger(hsnId)) return null;
  return prisma.hsnCode.findFirst({
    where: { id: hsnId, active: true, OR: [{ sellerId: null }, { sellerId }] },
  });
}

/** What is stored in the profile: a copy, so later edits to the list do not change old defaults. */
export const hsnSnapshot = (row) => ({
  id: row.id,
  code: row.code,
  description: row.description,
  rate: num(row.gstRate),
});