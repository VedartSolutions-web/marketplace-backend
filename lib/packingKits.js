import { prisma } from '../db.js';
import { ApiError } from './http.js';

/** Used when the admin has not set the kit contents. */
export const DEFAULT_KIT_ITEMS = ['Branded packing tape', 'Shipping mailers', 'Thank-you cards'];

/** Open = still on its way to the seller (or waiting for the admin). */
export const OPEN_STATUSES = ['requested', 'approved', 'packed', 'shipped'];

/** What each step means, for emails and screens. */
export const STATUS_LABELS = {
  requested: 'Waiting for approval',
  approved: 'Approved, being packed',
  packed: 'Packed, ready to ship',
  shipped: 'On the way',
  delivered: 'Delivered',
  declined: 'Declined',
};

/** Admin actions and the status each one moves a request to. */
export const TRANSITIONS = {
  approve: { from: ['requested'], to: 'approved' },
  decline: { from: ['requested', 'approved', 'packed'], to: 'declined' },
  pack: { from: ['approved'], to: 'packed' },
  ship: { from: ['approved', 'packed'], to: 'shipped' },
  deliver: { from: ['shipped'], to: 'delivered' },
};

/** Kit contents from the settings text (one item per line). */
export function parseKitItems(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^[-•*\s]+/, '').trim())
    .filter(Boolean)
    .slice(0, 20)
    .map((l) => l.slice(0, 120));
  return lines.length ? lines : DEFAULT_KIT_ITEMS;
}

export async function currentKitItems(db = prisma) {
  const settings = await db.platformSetting.findUnique({ where: { id: 1 } });
  return parseKitItems(settings?.packingKitItems);
}

/** The seller's pickup address, copied onto the request when it is made. */
export function shipToFromProfile(profile) {
  return {
    shipName: profile.sellerName || profile.businessName || profile.pickupContactName || null,
    shipPhone: profile.sellerPhone || profile.pickupPhone || null,
    shipAddress: profile.businessAddress || profile.pickupAddress || null,
    shipCity: profile.businessCity || profile.pickupCity || null,
    shipState: profile.businessState || profile.pickupState || null,
    shipPincode: profile.businessPincode || profile.pickupPincode || null,
  };
}

export function assertShipTo(ship) {
  if (!ship.shipAddress || !ship.shipPincode || !ship.shipPhone) {
    throw new ApiError(
      400,
      'Add your pickup address, pincode and phone in your profile first. The kit is sent there.',
      'NO_ADDRESS',
    );
  }
}

/** Tracking link: the one the admin entered, else a search for the number. */
export function trackingLink(kit) {
  if (kit.trackingUrl) return kit.trackingUrl;
  if (!kit.trackingNumber) return null;
  return `https://www.google.com/search?q=${encodeURIComponent(`${kit.courier || ''} ${kit.trackingNumber} tracking`.trim())}`;
}

export function mapKit(kit) {
  return {
    id: kit.id,
    kind: kit.kind,
    status: kit.status,
    status_label: STATUS_LABELS[kit.status] || kit.status,
    items: Array.isArray(kit.items) ? kit.items : [],
    note: kit.note || '',
    ship_to: {
      name: kit.shipName || '',
      phone: kit.shipPhone || '',
      address: kit.shipAddress || '',
      city: kit.shipCity || '',
      state: kit.shipState || '',
      pincode: kit.shipPincode || '',
    },
    courier: kit.courier || '',
    tracking_number: kit.trackingNumber || '',
    tracking_url: trackingLink(kit),
    decline_reason: kit.declineReason || '',
    requested_at: kit.createdAt,
    approved_at: kit.approvedAt || null,
    packed_at: kit.packedAt || null,
    shipped_at: kit.shippedAt || null,
    delivered_at: kit.deliveredAt || null,
    ...(kit.seller
      ? {
          seller: {
            id: kit.seller.id,
            name: kit.seller.name,
            email: kit.seller.email,
            business_name: kit.seller.profile?.businessName || '',
          },
        }
      : {}),
  };
}

/**
 * What the seller can do now: claim the free starter kit (once, after
 * approval) or ask for a refill (after the starter kit, with nothing open).
 */
export function sellerKitState(profile, kits) {
  const approved = profile?.status === 'complete';
  const starter = kits.find((k) => k.kind === 'starter' && k.status !== 'declined');
  const open = kits.find((k) => OPEN_STATUSES.includes(k.status));
  return {
    can_claim: approved && !starter,
    can_request_refill: approved && Boolean(starter) && !open,
    open_request_id: open?.id || null,
  };
}