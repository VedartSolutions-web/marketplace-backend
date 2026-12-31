import { prisma } from '../db.js';
import { liveTracking, trackingServiceEnabled } from './couriers.js';
import { updateOrderStatus } from './orders.js';

/**
 * Every few hours, ask the tracking service about shipped parcels. When the
 * courier reports one as delivered, the seller's lines are marked delivered,
 * which also starts the payout clock (return period + 2 working days).
 * Runs only when TRACKING_API_KEY is set.
 */
const EVERY_MS = 3 * 60 * 60 * 1000;
const MAX_PER_RUN = 200;
let timer = null;
let running = false;

export async function syncDeliveredShipments() {
  if (!trackingServiceEnabled() || running) return { checked: 0, delivered: 0 };
  running = true;
  let checked = 0;
  let delivered = 0;
  try {
    const lines = await prisma.orderItem.findMany({
      where: { status: 'shipped', trackingNumber: { not: null } },
      select: { orderId: true, sellerId: true, trackingNumber: true, trackingCarrier: true },
      orderBy: { id: 'asc' },
      take: MAX_PER_RUN * 3,
    });
    // One check per parcel (order + seller + AWB).
    const parcels = new Map();
    for (const l of lines) {
      const key = `${l.orderId}:${l.sellerId}:${l.trackingNumber}`;
      if (!parcels.has(key)) parcels.set(key, l);
    }
    for (const p of [...parcels.values()].slice(0, MAX_PER_RUN)) {
      checked += 1;
      const live = await liveTracking({ sellerId: p.sellerId, profile: null, carrier: p.trackingCarrier, awb: p.trackingNumber });
      if (live?.status !== 'delivered') continue;
      try {
        const result = await updateOrderStatus({
          orderId: p.orderId,
          sellerId: p.sellerId,
          status: 'delivered',
          note: `Delivered (courier tracking ${p.trackingNumber})`,
          actor: 'tracking',
        });
        if (result?.changed) delivered += 1;
      } catch (err) {
        console.warn(`[tracking-sync] order ${p.orderId}: ${err.message}`);
      }
    }
  } finally {
    running = false;
  }
  if (delivered) console.log(`[tracking-sync] ${delivered} parcel(s) marked delivered (${checked} checked)`);
  return { checked, delivered };
}

export function startTrackingSync() {
  if (timer || !trackingServiceEnabled()) return;
  timer = setInterval(() => syncDeliveredShipments().catch((e) => console.warn('[tracking-sync]', e.message)), EVERY_MS);
  timer.unref?.();
  setTimeout(() => syncDeliveredShipments().catch(() => {}), 60 * 1000).unref?.();
}

export function stopTrackingSync() {
  if (timer) clearInterval(timer);
  timer = null;
}