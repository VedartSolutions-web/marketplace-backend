import express from 'express';
import { prisma } from '../db.js';
import { ApiError, asyncHandler } from '../lib/http.js';
import { requireAuth, requireAdmin } from '../lib/auth.js';
import { customerKey, customerStats, mapCustomer, parseCustomerUpdate } from '../lib/customers.js';

// Admin > Customers. Customers are created from orders (lib/customers.js).
const router = express.Router();
router.use(requireAuth, requireAdmin);

const PER_PAGE = [10, 25, 50, 100];

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const perPage = PER_PAGE.includes(Number(req.query.per_page)) ? Number(req.query.per_page) : 10;
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const term = String(req.query.search || '').trim().slice(0, 100);
    const where = term
      ? {
          OR: [
            { name: { contains: term, mode: 'insensitive' } },
            { email: { contains: term, mode: 'insensitive' } },
            { phone: { contains: term } },
            { companyName: { contains: term, mode: 'insensitive' } },
            { tags: { has: term } },
          ],
        }
      : {};
    const [total, rows] = await Promise.all([
      prisma.customer.count({ where }),
      prisma.customer.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * perPage,
        take: perPage,
      }),
    ]);
    const stats = await customerStats(rows.map((r) => r.id));
    res.json({
      customers: rows.map((r) => mapCustomer(r, stats.get(r.id))),
      total,
      page,
      per_page: perPage,
      pages: Math.max(1, Math.ceil(total / perPage)),
    });
  }),
);

const findCustomer = async (id) => {
  const n = Number(id);
  const row = Number.isInteger(n) ? await prisma.customer.findUnique({ where: { id: n } }) : null;
  if (!row) throw new ApiError(404, 'Customer not found.', 'NOT_FOUND');
  return row;
};

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const row = await findCustomer(req.params.id);
    const stats = await customerStats([row.id]);
    res.json({ customer: mapCustomer(row, stats.get(row.id)) });
  }),
);

router.put(
  '/:id',
  asyncHandler(async (req, res) => {
    const row = await findCustomer(req.params.id);
    const data = parseCustomerUpdate(req.body);
    // The email is how future orders find this customer, so it must stay unique.
    const key = customerKey({ email: data.email, phone: data.phone });
    if (key !== row.key) {
      const clash = await prisma.customer.findUnique({ where: { key } });
      if (clash && clash.id !== row.id) {
        throw new ApiError(409, `Another customer (${clash.name}) already uses ${data.email}.`, 'DUPLICATE_EMAIL');
      }
    }
    const saved = await prisma.customer.update({ where: { id: row.id }, data: { ...data, key } });
    const stats = await customerStats([saved.id]);
    res.json({ customer: mapCustomer(saved, stats.get(saved.id)) });
  }),
);

router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const row = await findCustomer(req.params.id);
    // Orders keep their own name and address; they are only unlinked.
    await prisma.customer.delete({ where: { id: row.id } });
    res.json({ deleted: true });
  }),
);

export default router;