import express from 'express';
import { prisma } from '../db.js';
import { asyncHandler, ApiError } from '../lib/http.js';
import { requireAuth, requireAdmin } from '../lib/auth.js';
import { str } from '../lib/validate.js';
import { sendInBackground, sendPackingKitEmail } from '../lib/mailer.js';
import { TRANSITIONS, currentKitItems, mapKit, parseKitItems } from '../lib/packingKits.js';

/**
 * Admin → Packing kits.
 *   GET  /api/admin/packing-kits                 all requests + counts
 *   GET  /api/admin/packing-kits/contents        what the free kit contains
 *   PUT  /api/admin/packing-kits/contents        { items: "one per line" }
 *   POST /api/admin/packing-kits/:id/approve     refill → approved
 *   POST /api/admin/packing-kits/:id/decline     { reason }
 *   POST /api/admin/packing-kits/:id/pack
 *   POST /api/admin/packing-kits/:id/ship        { courier, tracking_number, tracking_url? }
 *   POST /api/admin/packing-kits/:id/deliver
 */
const router = express.Router();
router.use(requireAuth, requireAdmin);

const include = { seller: { select: { id: true, name: true, email: true, profile: { select: { businessName: true } } } } };

router.get(
  '/',
  asyncHandler(async (_req, res) => {
    const rows = await prisma.packingKitRequest.findMany({ include, orderBy: { createdAt: 'desc' }, take: 1000 });
    const kits = rows.map(mapKit);
    const counts = { requested: 0, to_ship: 0, shipped: 0, done: 0 };
    for (const k of kits) {
      if (k.status === 'requested') counts.requested += 1;
      else if (k.status === 'approved' || k.status === 'packed') counts.to_ship += 1;
      else if (k.status === 'shipped') counts.shipped += 1;
      else counts.done += 1;
    }
    res.json({ kits, counts });
  }),
);

router.get(
  '/contents',
  asyncHandler(async (_req, res) => {
    res.json({ items: await currentKitItems() });
  }),
);

router.put(
  '/contents',
  asyncHandler(async (req, res) => {
    const raw = Array.isArray(req.body?.items) ? req.body.items.join('\n') : String(req.body?.items ?? '');
    if (raw.length > 3000) throw new ApiError(400, 'Keep the kit list shorter.', 'VALIDATION');
    const items = parseKitItems(raw);
    const text = raw.trim() ? items.join('\n') : null;
    await prisma.platformSetting.upsert({
      where: { id: 1 },
      update: { packingKitItems: text },
      create: { id: 1, packingKitItems: text },
    });
    res.json({ items });
  }),
);

function httpsUrl(value) {
  const v = str(value, 500);
  if (!v) return null;
  try {
    const u = new URL(v);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('bad');
    return u.toString();
  } catch {
    throw new ApiError(400, 'Enter the full tracking link, starting with https://', 'VALIDATION');
  }
}

router.post(
  '/:id/:action',
  asyncHandler(async (req, res) => {
    const rule = TRANSITIONS[req.params.action];
    const id = Number(req.params.id);
    if (!rule || !Number.isInteger(id)) throw new ApiError(404, 'Not found.', 'NOT_FOUND');
    const kit = await prisma.packingKitRequest.findUnique({ where: { id }, include });
    if (!kit) throw new ApiError(404, 'Packing kit request not found.', 'NOT_FOUND');
    if (!rule.from.includes(kit.status)) {
      throw new ApiError(409, `This request is already ${kit.status}, so it cannot be changed that way.`, 'BAD_STATUS');
    }

    const now = new Date();
    const data = { status: rule.to };
    const body = req.body || {};
    switch (req.params.action) {
      case 'approve': {
        data.approvedAt = now;
        // A refill's contents are what the seller asked for, unless the admin writes them.
        const items = str(body.items, 1000);
        if (items) data.items = parseKitItems(items);
        break;
      }
      case 'decline': {
        const reason = str(body.reason, 300);
        if (!reason || reason.length < 5) throw new ApiError(400, 'Give the seller a short reason.', 'VALIDATION');
        data.declineReason = reason;
        break;
      }
      case 'pack':
        data.packedAt = now;
        break;
      case 'ship': {
        const courier = str(body.courier, 80);
        const tracking = str(body.tracking_number, 80);
        if (!courier) throw new ApiError(400, 'Enter the courier name.', 'VALIDATION');
        if (!tracking) throw new ApiError(400, 'Enter the tracking number.', 'VALIDATION');
        data.courier = courier;
        data.trackingNumber = tracking;
        data.trackingUrl = httpsUrl(body.tracking_url);
        data.shippedAt = now;
        if (!kit.packedAt) data.packedAt = now;
        break;
      }
      case 'deliver':
        data.deliveredAt = now;
        break;
      default:
        break;
    }

    const updated = await prisma.packingKitRequest.update({ where: { id }, data, include });
    const mapped = mapKit(updated);
    if (['approved', 'shipped', 'delivered', 'declined'].includes(mapped.status) && updated.seller?.email) {
      // A starter kit is approved the moment it is claimed, so only refills get an "approved" email.
      if (!(mapped.status === 'approved' && updated.kind === 'starter')) {
        sendInBackground(sendPackingKitEmail({ to: updated.seller.email, name: updated.seller.name, kit: mapped }));
      }
    }
    res.json({ kit: mapped });
  }),
);

export default router;