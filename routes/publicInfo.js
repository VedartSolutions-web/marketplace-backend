import express from 'express';
import { prisma } from '../db.js';
import { asyncHandler } from '../lib/http.js';
import { currentKitItems } from '../lib/packingKits.js';
import { PAYOUT_EXTRA_WORKING_DAYS } from '../lib/orders.js';

/**
 * GET /api/public/marketplace — the numbers the public landing and policy
 * pages show (fees, shipping, return period, payout timing, packing kit), so
 * they always match Marketplace settings. No login; nothing private.
 */
const router = express.Router();

router.get(
  '/',
  asyncHandler(async (_req, res) => {
    const s = await prisma.platformSetting.findUnique({ where: { id: 1 } });
    const n = (v, fallback) => (v === null || v === undefined ? fallback : Number(v));
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cache-Control', 'public, max-age=300');
    res.json({
      platform_fee_percent: n(s?.platformFeePercent, 5),
      shipping_fee: n(s?.mechitrakarShippingFee, 79),
      free_shipping_above: n(s?.freeShippingThreshold, 999),
      return_period_days: n(s?.returnPeriodDays, 7),
      payout_extra_working_days: PAYOUT_EXTRA_WORKING_DAYS,
      packing_kit_items: await currentKitItems(),
    });
  }),
);

export default router;