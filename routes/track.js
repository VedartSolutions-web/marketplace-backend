import express from 'express';
import { prisma } from '../db.js';
import { asyncHandler, ApiError } from '../lib/http.js';
import { str } from '../lib/validate.js';
import { getPartner, liveTracking, matchCarrier, trackingLink } from '../lib/couriers.js';

/**
 * Public order tracking for buyers (no login).
 *
 * POST /api/track  { order_number: "#1042" | "1042", contact: "<email or phone on the order>" }
 *
 * The order number alone is guessable, so the buyer must also give the email
 * or phone number used on the order. Every failure returns the same message,
 * so the endpoint can't be used to find out which order numbers exist. The
 * response holds no address, price or seller details.
 */
const router = express.Router();

const NOT_FOUND = 'We could not find an order with that order number and email / phone. Please check both and try again.';

const STATUS_LABELS = {
  pending: 'Order placed',
  processing: 'Being prepared',
  on_hold: 'On hold',
  packed: 'Packed',
  shipped: 'Shipped',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
  returned: 'Returned',
};

const digits = (v) => String(v || '').replace(/\D/g, '');
const last10 = (v) => digits(v).slice(-10);

function contactMatches(order, contact) {
  const c = String(contact || '').trim().toLowerCase();
  if (!c) return false;
  if (c.includes('@')) return Boolean(order.customerEmail) && order.customerEmail.trim().toLowerCase() === c;
  const want = last10(c);
  if (want.length !== 10) return false;
  const phones = [order.customerPhone, order.shippingAddress?.phone].filter(Boolean);
  return phones.some((p) => last10(p) === want);
}

function orderNumberCandidates(raw) {
  const clean = String(raw || '').trim().replace(/\s+/g, '');
  if (!clean) return [];
  const bare = clean.replace(/^#+/, '');
  return [...new Set([clean, bare, `#${bare}`])];
}

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const candidates = orderNumberCandidates(str(req.body?.order_number, 40));
    const contact = str(req.body?.contact, 200);
    if (!candidates.length || !contact) {
      throw new ApiError(400, 'Enter your order number and the email or phone number used on the order.', 'MISSING_FIELDS');
    }

    const order = await prisma.order.findFirst({
      where: { OR: candidates.map((n) => ({ orderNumber: { equals: n, mode: 'insensitive' } })) },
      include: {
        items: {
          select: {
            id: true,
            sellerId: true,
            title: true,
            quantity: true,
            status: true,
            trackingNumber: true,
            trackingCarrier: true,
          },
          orderBy: { id: 'asc' },
        },
        events: { select: { status: true, createdAt: true }, orderBy: { createdAt: 'asc' } },
      },
    });
    if (!order || !contactMatches(order, contact)) throw new ApiError(404, NOT_FOUND, 'ORDER_NOT_FOUND');

    // One shipment per seller + AWB. Lines not shipped yet are grouped per seller.
    const groups = new Map();
    for (const item of order.items) {
      const key = `${item.sellerId}:${item.trackingNumber || 'pending'}`;
      const g = groups.get(key) || {
        sellerId: item.sellerId,
        awb: item.trackingNumber || null,
        carrier: item.trackingCarrier || null,
        statuses: [],
        items: [],
      };
      g.statuses.push(item.status);
      g.items.push({ title: item.title, quantity: item.quantity });
      groups.set(key, g);
    }

    const sellerIds = [...new Set(order.items.map((i) => i.sellerId))];
    const profiles = await prisma.sellerProfile.findMany({
      where: { userId: { in: sellerIds } },
      select: {
        userId: true,
        shippingPartner: true,
        shippingPartnerName: true,
        shippingApiEmail: true,
        shippingApiSecret: true,
      },
    });
    const profileBy = new Map(profiles.map((p) => [p.userId, p]));

    const shipments = await Promise.all(
      [...groups.values()].map(async (g) => {
        const profile = profileBy.get(g.sellerId);
        // Least advanced line decides the shipment's own status.
        const rank = ['cancelled', 'returned', 'pending', 'processing', 'on_hold', 'packed', 'shipped', 'delivered'];
        const own = g.statuses.reduce((a, b) => (rank.indexOf(a) <= rank.indexOf(b) ? a : b));
        const live =
          g.awb && order.fulfillmentBy !== 'mechitrakar'
            ? await liveTracking({ sellerId: g.sellerId, profile, carrier: g.carrier, awb: g.awb })
            : null;
        const partner = matchCarrier(g.carrier) || getPartner(profile?.shippingPartner);
        return {
          carrier: g.carrier || live?.courier || null,
          awb: g.awb,
          status: own,
          status_label: STATUS_LABELS[own] || own,
          items: g.items,
          tracking_url: live?.track_url || (g.awb ? trackingLink(g.carrier, g.awb) : null),
          carrier_site_label: partner && partner.key !== 'other' ? partner.label : null,
          live: live
            ? {
                status: live.status,
                status_text: live.status_text,
                location: live.location,
                updated_at: live.updated_at,
                expected_delivery: live.expected_delivery,
                delivered_at: live.delivered_at,
                events: live.events.slice(0, 40),
              }
            : null,
        };
      }),
    );

    // The order's own timeline: status changes only (notes can be internal).
    const seen = new Set();
    const timeline = [];
    for (const e of order.events) {
      if (!STATUS_LABELS[e.status] || seen.has(e.status)) continue;
      seen.add(e.status);
      timeline.push({ status: e.status, label: STATUS_LABELS[e.status], at: e.createdAt });
    }
    if (!seen.has('pending')) timeline.unshift({ status: 'pending', label: STATUS_LABELS.pending, at: order.placedAt });

    res.set('Cache-Control', 'no-store');
    res.json({
      order: {
        number: order.orderNumber,
        placed_at: order.placedAt,
        status: order.status,
        status_label: STATUS_LABELS[order.status] || order.status,
        item_count: order.items.reduce((sum, i) => sum + i.quantity, 0),
      },
      timeline,
      shipments,
    });
  }),
);

export default router;
