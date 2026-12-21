import { prisma, num } from '../db.js';
import { ApiError } from './http.js';
import { str } from './validate.js';

/**
 * GST rates the app accepts. GST 2.0 (22 Sep 2025) uses 5%, 18% and 40%,
 * plus 0% and the 3% jewellery rate. 12% and 28% are still accepted so
 * products saved before the change can be opened and fixed.
 */
export const GST_RATES = [0, 3, 5, 12, 18, 28, 40];
export const CURRENT_GST_RATES = [0, 3, 5, 18, 40];
export const LEGACY_GST_RATES = [12, 28];

export function parseRate(value, label = 'GST rate') {
  const rate = Number(value);
  if (!GST_RATES.includes(rate)) {
    throw new ApiError(400, `${label} must be one of ${CURRENT_GST_RATES.join(', ')}%.`, 'INVALID_GST');
  }
  return rate;
}

export const mapProductType = (row) => ({
  id: row.id,
  category_id: row.categoryId,
  category_name: row.category?.name || null,
  name: row.name,
  hsn_code: row.hsnCode,
  gst_rate: num(row.gstRate),
  price_limit: row.priceLimit === null || row.priceLimit === undefined ? null : num(row.priceLimit),
  gst_rate_above: row.gstRateAbove === null || row.gstRateAbove === undefined ? null : num(row.gstRateAbove),
  note: row.note || null,
  active: row.active,
  sort_order: row.sortOrder,
  product_count: row._count?.products ?? undefined,
});

/**
 * GST rate of a product type at a given selling price (per piece, excl. GST).
 * Textile made-ups, for example, are 5% up to ₹2,500 and 18% above.
 */
export function rateFor(type, price) {
  const base = num(type.gstRate ?? type.gst_rate);
  const limit = type.priceLimit ?? type.price_limit;
  const above = type.gstRateAbove ?? type.gst_rate_above;
  if (limit === null || limit === undefined || above === null || above === undefined) return base;
  return Number(price) > num(limit) ? num(above) : base;
}

/** Validates an admin's product type form. */
export async function parseProductType(input = {}, existing = null) {
  const categoryId = Number(input.category_id ?? existing?.categoryId);
  if (!Number.isInteger(categoryId)) throw new ApiError(400, 'Choose a category.', 'INVALID_CATEGORY');
  const category = await prisma.category.findUnique({ where: { id: categoryId }, select: { id: true } });
  if (!category) throw new ApiError(400, 'Choose a valid category.', 'INVALID_CATEGORY');

  const name = str(input.name ?? existing?.name, 120);
  if (!name || name.length < 2) throw new ApiError(400, 'Enter the product type name.', 'INVALID_PRODUCT_TYPE');

  const hsnCode = String(input.hsn_code ?? existing?.hsnCode ?? '').replace(/\s+/g, '');
  if (!/^\d{4}(\d{2}|\d{4})?$/.test(hsnCode)) {
    throw new ApiError(400, 'HSN code must be 4, 6 or 8 digits, e.g. 3406.', 'INVALID_HSN');
  }
  const gstRate = parseRate(input.gst_rate ?? existing?.gstRate);

  const limitRaw = 'price_limit' in input ? input.price_limit : existing?.priceLimit;
  const aboveRaw = 'gst_rate_above' in input ? input.gst_rate_above : existing?.gstRateAbove;
  const hasLimit = !(limitRaw === null || limitRaw === undefined || limitRaw === '');
  const hasAbove = !(aboveRaw === null || aboveRaw === undefined || aboveRaw === '');
  if (hasLimit !== hasAbove) {
    throw new ApiError(400, 'Enter both the price limit and the GST rate above it, or neither.', 'INVALID_PRICE_LIMIT');
  }
  let priceLimit = null;
  let gstRateAbove = null;
  if (hasLimit) {
    priceLimit = Number(limitRaw);
    if (!Number.isFinite(priceLimit) || priceLimit <= 0) {
      throw new ApiError(400, 'The price limit must be an amount above 0.', 'INVALID_PRICE_LIMIT');
    }
    gstRateAbove = parseRate(aboveRaw, 'GST rate above the limit');
  }

  return {
    categoryId,
    name,
    hsnCode,
    gstRate,
    priceLimit,
    gstRateAbove,
    note: 'note' in input ? str(input.note, 160) : existing?.note ?? null,
    ...(typeof input.active === 'boolean' ? { active: input.active } : {}),
    ...(input.sort_order !== undefined ? { sortOrder: Math.max(0, Math.floor(Number(input.sort_order)) || 0) } : {}),
  };
}

/** An active product type of this category, or a 400. */
export async function findUsableType(typeId, categoryId) {
  const id = Number(typeId);
  const type = Number.isInteger(id)
    ? await prisma.productType.findFirst({ where: { id, active: true } })
    : null;
  if (!type) throw new ApiError(400, 'That product type is no longer available. Please choose again.', 'INVALID_PRODUCT_TYPE');
  if (type.categoryId !== categoryId) {
    throw new ApiError(400, `“${type.name}” belongs to another category. Choose a type from this category.`, 'INVALID_PRODUCT_TYPE');
  }
  return type;
}
