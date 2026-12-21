import express from 'express';
import { prisma } from '../db.js';
import { asyncHandler, ApiError } from '../lib/http.js';
import { requireAuth } from '../lib/auth.js';
import { mapHsn, parseHsn } from '../lib/hsn.js';

const router = express.Router();
router.use(requireAuth);

// The list a seller picks from: the platform list plus their own entries.
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const rows = await prisma.hsnCode.findMany({
      where: { active: true, OR: [{ sellerId: null }, { sellerId: req.user.id }] },
      orderBy: [{ code: 'asc' }],
    });
    res.json({ hsn: rows.map(mapHsn) });
  }),
);

// "Other" in the dropdown: the seller adds an HSN that is not in the list. It is
// only visible to that seller (an admin can promote it to the platform list).
router.post(
  '/',
  asyncHandler(async (req, res) => {
    if (req.user.role === 'admin') {
      throw new ApiError(400, 'Add platform HSN codes from the admin HSN page.', 'NOT_SELLER');
    }
    const data = parseHsn(req.body);
    const clash = await prisma.hsnCode.findFirst({
      where: { code: data.code, active: true, OR: [{ sellerId: null }, { sellerId: req.user.id }] },
    });
    if (clash) {
      throw new ApiError(
        409,
        `HSN ${data.code} is already in your list (${clash.description}). Pick it from the dropdown.`,
        'DUPLICATE_HSN',
      );
    }
    const row = await prisma.hsnCode.create({ data: { ...data, sellerId: req.user.id } });
    res.status(201).json({ hsn: mapHsn(row) });
  }),
);

export default router;