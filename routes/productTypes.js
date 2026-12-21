import express from 'express';
import { prisma } from '../db.js';
import { asyncHandler } from '../lib/http.js';
import { requireAuth } from '../lib/auth.js';
import { mapProductType, CURRENT_GST_RATES } from '../lib/productTypes.js';

/**
 * GET /api/product-types[?category_id=3]
 * The active product types sellers choose from (Default GST step, Add product).
 */
const router = express.Router();
router.use(requireAuth);

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const categoryId = Number(req.query.category_id);
    const rows = await prisma.productType.findMany({
      where: { active: true, ...(Number.isInteger(categoryId) && categoryId > 0 ? { categoryId } : {}) },
      orderBy: [{ categoryId: 'asc' }, { sortOrder: 'asc' }, { name: 'asc' }],
    });
    res.json({ product_types: rows.map(mapProductType), gst_rates: CURRENT_GST_RATES });
  }),
);

export default router;
