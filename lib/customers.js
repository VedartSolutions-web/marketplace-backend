import { prisma, num } from '../db.js';
import { ApiError } from './http.js';

/** One customer per email; without an email, per phone (last 10 digits). */
export function customerKey({ email, phone } = {}) {
  const mail = String(email || '').trim().toLowerCase();
  if (mail.includes('@')) return mail;
  const digits = String(phone || '').replace(/\D/g, '').slice(-10);
  return digits.length >= 6 ? `phone:${digits}` : null;
}

/** Order address (website or Shopify shape) -> the customer address shape. */
export function normaliseAddress(a = {}) {
  const src = a && typeof a === 'object' ? a : {};
  return {
    line1: String(src.line1 || src.address1 || '').trim(),
    line2: String(src.line2 || src.address2 || '').trim(),
    city: String(src.city || '').trim(),
    state: String(src.state || src.province || '').trim(),
    pincode: String(src.pincode || src.zip || '').trim(),
    country: String(src.country || 'India').trim() || 'India',
  };
}

const hasAddress = (a) => Boolean(a && typeof a === 'object' && (a.line1 || a.city || a.pincode));

/**
 * Find or create the customer for an order (inside the order's transaction).
 * Details an admin already filled in are kept; only blanks are filled.
 */
export async function upsertCustomerForOrder(tx, { name, email, phone, address }) {
  const key = customerKey({ email, phone });
  if (!key) return null;
  const shipping = normaliseAddress(address);
  const existing = await tx.customer.findUnique({ where: { key } });
  if (existing) {
    const fill = {};
    if (!existing.phone && phone) fill.phone = String(phone);
    if (!existing.email && email) fill.email = String(email).trim();
    if (!hasAddress(existing.shippingAddress) && hasAddress(shipping)) fill.shippingAddress = shipping;
    if ((!existing.name || existing.name === 'Guest customer') && name) fill.name = String(name);
    if (Object.keys(fill).length) await tx.customer.update({ where: { id: existing.id }, data: fill });
    return existing.id;
  }
  const created = await tx.customer.create({
    data: {
      key,
      name: String(name || 'Guest customer').slice(0, 120),
      email: email ? String(email).trim() : null,
      phone: phone ? String(phone) : null,
      shippingAddress: shipping,
      billingAddress: {},
      billingSameAsShipping: true,
    },
  });
  return created.id;
}

/** Orders that count towards "amount spent": not cancelled or returned. */
const COUNTED = { status: { notIn: ['cancelled', 'returned'] } };

export async function customerStats(ids) {
  if (!ids.length) return new Map();
  const [counted, all] = await Promise.all([
    prisma.order.groupBy({ by: ['customerId'], where: { customerId: { in: ids }, ...COUNTED }, _sum: { total: true } }),
    prisma.order.groupBy({ by: ['customerId'], where: { customerId: { in: ids } }, _count: { _all: true }, _max: { placedAt: true } }),
  ]);
  const map = new Map();
  for (const id of ids) map.set(id, { orders: 0, amount_spent: 0, last_order_at: null });
  for (const r of all) Object.assign(map.get(r.customerId), { orders: r._count._all, last_order_at: r._max.placedAt });
  for (const r of counted) map.get(r.customerId).amount_spent = Math.round(num(r._sum.total) * 100) / 100;
  return map;
}

export function mapCustomer(c, stats = {}) {
  return {
    id: c.id,
    name: c.name,
    email: c.email,
    phone: c.phone,
    company_name: c.companyName,
    tax_number: c.taxNumber,
    tags: c.tags || [],
    shipping_address: normaliseAddress(c.shippingAddress),
    billing_address: normaliseAddress(c.billingAddress),
    billing_same_as_shipping: c.billingSameAsShipping,
    notes: c.notes || '',
    created_at: c.createdAt,
    orders: stats.orders ?? 0,
    amount_spent: stats.amount_spent ?? 0,
    last_order_at: stats.last_order_at ?? null,
  };
}

const text = (v, max) => {
  const s = String(v ?? '').trim();
  return s ? s.slice(0, max) : null;
};

function parseAddress(raw, label) {
  const a = normaliseAddress(raw);
  const missing = [
    ['line1', 'address line 1'],
    ['country', 'country'],
    ['state', 'state'],
    ['city', 'city'],
    ['pincode', 'PIN code'],
  ].filter(([k]) => !a[k]);
  if (missing.length) {
    throw new ApiError(400, `${label}: enter the ${missing.map(([, n]) => n).join(', ')}.`, 'VALIDATION');
  }
  if (a.country.toLowerCase() === 'india' && !/^\d{6}$/.test(a.pincode)) {
    throw new ApiError(400, `${label}: the PIN code must be 6 digits.`, 'VALIDATION');
  }
  for (const k of Object.keys(a)) a[k] = a[k].slice(0, 200);
  return a;
}

/** Validated update data from the admin "Edit customer" form. */
export function parseCustomerUpdate(body = {}) {
  const name = text(body.name, 120);
  if (!name || name.length < 2) throw new ApiError(400, 'Enter the customer name.', 'VALIDATION');
  const phone = text(body.phone, 20);
  if (!phone || String(phone).replace(/\D/g, '').length < 10) {
    throw new ApiError(400, 'Enter a phone number with at least 10 digits.', 'VALIDATION');
  }
  const email = text(body.email, 160);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError(400, 'Enter a valid email address.', 'VALIDATION');
  const tags = (Array.isArray(body.tags) ? body.tags : String(body.tags || '').split(','))
    .map((t) => String(t).trim())
    .filter(Boolean)
    .slice(0, 20)
    .map((t) => t.slice(0, 40));
  const same = body.billing_same_as_shipping !== false;
  const shipping = parseAddress(body.shipping_address, 'Shipping address');
  return {
    name,
    phone,
    email,
    companyName: text(body.company_name, 120),
    taxNumber: text(body.tax_number, 30),
    tags: [...new Set(tags)],
    shippingAddress: shipping,
    billingSameAsShipping: same,
    billingAddress: same ? {} : parseAddress(body.billing_address, 'Billing address'),
    notes: text(body.notes, 2000),
  };
}