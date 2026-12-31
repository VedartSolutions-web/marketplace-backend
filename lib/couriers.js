import { ApiError } from './http.js';
import { decryptSecret } from './secrets.js';

/**
 * Shipping partners a seller can pick in profile step 3.
 *
 *  api: 'shiprocket' | 'delhivery' | null
 *    Partners with an api get live tracking on the public Track Order page
 *    when the seller saves working credentials. The rest show the AWB number
 *    and a link to the courier's own tracking site.
 *  credentials: what the seller has to enter for the api.
 */
export const SHIPPING_PARTNERS = [
  {
    key: 'shiprocket',
    label: 'Shiprocket',
    api: 'shiprocket',
    credentials: ['email', 'secret'],
    aggregator: true,
    site: 'https://www.shiprocket.in/shipment-tracking/',
    trackUrl: (awb) => `https://shiprocket.co/tracking/${encodeURIComponent(awb)}`,
  },
  {
    key: 'delhivery',
    label: 'Delhivery',
    api: 'delhivery',
    credentials: ['secret'],
    site: 'https://www.delhivery.com/tracking',
  },
  { key: 'bluedart', label: 'Blue Dart', api: null, site: 'https://www.bluedart.com/tracking' },
  { key: 'dtdc', label: 'DTDC', api: null, site: 'https://www.dtdc.in' },
  { key: 'xpressbees', label: 'Xpressbees', api: null, site: 'https://www.xpressbees.com' },
  { key: 'ecom', label: 'Ecom Express', api: null, site: 'https://www.ecomexpress.in' },
  { key: 'shadowfax', label: 'Shadowfax', api: null, site: 'https://www.shadowfax.in' },
  { key: 'ekart', label: 'Ekart', api: null, site: 'https://ekartlogistics.com' },
  { key: 'indiapost', label: 'India Post', api: null, site: 'https://www.indiapost.gov.in' },
  { key: 'amazon', label: 'Amazon Shipping', api: null, site: 'https://track.amazon.in' },
  {
    key: 'fedex',
    label: 'FedEx',
    api: null,
    site: 'https://www.fedex.com/en-in/tracking.html',
    trackUrl: (awb) => `https://www.fedex.com/fedextrack/?trknbr=${encodeURIComponent(awb)}`,
  },
  {
    key: 'dhl',
    label: 'DHL',
    api: null,
    site: 'https://www.dhl.com/in-en/home/tracking.html',
    trackUrl: (awb) => `https://www.dhl.com/in-en/home/tracking.html?tracking-id=${encodeURIComponent(awb)}`,
  },
  { key: 'other', label: 'Other courier', api: null, site: null },
];

const BY_KEY = new Map(SHIPPING_PARTNERS.map((p) => [p.key, p]));
export const PARTNER_KEYS = SHIPPING_PARTNERS.map((p) => p.key);
export const getPartner = (key) => BY_KEY.get(key) || null;

/** Public list for the profile form (no functions). */
export function partnerOptions() {
  const live = liveTrackingEnabled();
  const service = trackingServiceEnabled();
  return SHIPPING_PARTNERS.map(({ key, label, api, credentials = [], aggregator = false, site = null }) => ({
    key,
    label,
    // Automatic tracking: every listed courier through the marketplace
    // tracking service, else only couriers whose account a seller connects.
    auto_tracking: service ? key !== 'other' : false,
    live_tracking: live && (service ? key !== 'other' : Boolean(api)),
    credentials,
    aggregator,
    site,
  }));
}

const squash = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** Maps a free-text carrier name from an order ("Blue Dart", "bluedart") to a partner. */
export function matchCarrier(name) {
  const n = squash(name);
  if (!n) return null;
  return (
    SHIPPING_PARTNERS.find((p) => p.key !== 'other' && (squash(p.label) === n || p.key === n)) ||
    SHIPPING_PARTNERS.find((p) => p.key !== 'other' && n.includes(squash(p.label))) ||
    null
  );
}

/** Link the customer can open for a shipment, when we know one. */
export function trackingLink(carrierName, awb) {
  const partner = matchCarrier(carrierName);
  if (!partner) return null;
  if (partner.trackUrl && awb) return partner.trackUrl(awb);
  return partner.site || null;
}

// ---------------------------------------------------------------------------
// Normalised tracking result
//   { status: 'booked'|'picked_up'|'in_transit'|'out_for_delivery'|'delivered'|'exception'|'returned',
//     status_text, location, updated_at, expected_delivery, delivered_at, events: [{ time, status, location }] }

export function classify(text) {
  const t = String(text || '').toLowerCase();
  if (!t) return 'in_transit';
  if (/\brto\b|return(ed)? to origin|returned/.test(t)) return 'returned';
  if (/undeliver|fail|cancel|lost|damage|not delivered|exception|ndr/.test(t)) return 'exception';
  if (/out for delivery|ofd|dispatched for delivery/.test(t)) return 'out_for_delivery';
  if (/delivered/.test(t)) return 'delivered';
  if (/picked|pickup done|in scan|manifested.*picked/.test(t)) return 'picked_up';
  if (/manifest|pickup (scheduled|generated|pending)|awb assigned|booked|label generated|ready to ship|not picked/.test(t)) {
    return 'booked';
  }
  return 'in_transit';
}

const toDate = (value) => {
  if (!value) return null;
  const d = new Date(String(value).replace(' ', 'T'));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const FETCH_TIMEOUT = 10000;

async function getJson(url, options = {}) {
  let res;
  try {
    res = await fetch(url, { ...options, signal: AbortSignal.timeout(FETCH_TIMEOUT) });
  } catch {
    throw new ApiError(502, 'The courier could not be reached. Please try again shortly.', 'COURIER_UNREACHABLE');
  }
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: res.status, ok: res.ok, body, text };
}

// ---------------------------------------------------------------------------
// Shiprocket: API user email + password -> token (valid 10 days) -> track by AWB.
// Docs: https://apidocs.shiprocket.in
const SHIPROCKET = 'https://apiv2.shiprocket.in/v1/external';
const shiprocketTokens = new Map(); // sellerId -> { token, expires }

async function shiprocketLogin(email, password) {
  const r = await getJson(`${SHIPROCKET}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!r.ok || !r.body?.token) {
    throw new ApiError(
      400,
      'Shiprocket did not accept this API user email and password. Use the API user from Shiprocket → Settings → API, not your normal login.',
      'COURIER_AUTH_FAILED',
    );
  }
  return r.body.token;
}

async function shiprocketToken(cacheKey, creds, { fresh = false } = {}) {
  const cached = shiprocketTokens.get(cacheKey);
  if (!fresh && cached && cached.expires > Date.now()) return cached.token;
  const token = await shiprocketLogin(creds.email, creds.secret);
  // Tokens last 10 days; refresh well before that.
  shiprocketTokens.set(cacheKey, { token, expires: Date.now() + 8 * 24 * 3600 * 1000 });
  return token;
}

async function shiprocketTrack(cacheKey, creds, awb) {
  const call = async (token) =>
    getJson(`${SHIPROCKET}/courier/track/awb/${encodeURIComponent(awb)}`, {
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });
  let r = await call(await shiprocketToken(cacheKey, creds));
  if (r.status === 401) r = await call(await shiprocketToken(cacheKey, creds, { fresh: true }));
  if (!r.ok) return null;

  const data = r.body?.tracking_data || {};
  const track = Array.isArray(data.shipment_track) ? data.shipment_track[0] || {} : {};
  const activities = Array.isArray(data.shipment_track_activities) ? data.shipment_track_activities : [];
  if (data.error && !activities.length && !track.current_status) return null;

  const events = activities.map((a) => ({
    time: toDate(a.date),
    status: a.activity || a['sr-status-label'] || a.status || '',
    location: a.location || '',
  }));
  const statusText = track.current_status || events[0]?.status || '';
  return {
    source: 'shiprocket',
    courier: track.courier_name || null,
    status: classify(statusText),
    status_text: statusText,
    location: events[0]?.location || track.destination || '',
    updated_at: events[0]?.time || toDate(track.updated_time) || null,
    expected_delivery: toDate(track.edd || data.etd),
    delivered_at: toDate(track.delivered_date),
    track_url: data.track_url || null,
    events,
  };
}

// ---------------------------------------------------------------------------
// Delhivery: account API token, "Authorization: Token <token>".
const DELHIVERY = 'https://track.delhivery.com/api/v1/packages/json/';

async function delhiveryTrack(creds, awb) {
  const r = await getJson(`${DELHIVERY}?waybill=${encodeURIComponent(awb)}`, {
    headers: { Authorization: `Token ${creds.secret}`, Accept: 'application/json' },
  });
  if (r.status === 401 || r.status === 403) {
    throw new ApiError(400, 'Delhivery did not accept this API token.', 'COURIER_AUTH_FAILED');
  }
  if (!r.ok) return null;
  const shipment = r.body?.ShipmentData?.[0]?.Shipment;
  if (!shipment) return null;

  const scans = Array.isArray(shipment.Scans) ? shipment.Scans : [];
  const events = scans
    .map((s) => s.ScanDetail || s)
    .map((s) => ({
      time: toDate(s.ScanDateTime || s.StatusDateTime),
      status: s.Instructions || s.Scan || '',
      location: s.ScannedLocation || '',
    }))
    .reverse(); // newest first, like Shiprocket
  const st = shipment.Status || {};
  const statusText = [st.Status, st.Instructions].filter(Boolean).join(' — ');
  return {
    source: 'delhivery',
    courier: 'Delhivery',
    // Delhivery says "Dispatched" when the parcel is out for delivery.
    status: /^dispatched$/i.test(st.Status || '')
      ? 'out_for_delivery'
      : classify(`${st.Status || ''} ${st.StatusType === 'RT' ? 'returned' : ''}`),
    status_text: statusText,
    location: st.StatusLocation || events[0]?.location || '',
    updated_at: toDate(st.StatusDateTime) || events[0]?.time || null,
    expected_delivery: toDate(shipment.ExpectedDeliveryDate || shipment.PromisedDeliveryDate),
    delivered_at: classify(st.Status) === 'delivered' ? toDate(st.StatusDateTime) : null,
    track_url: null,
    events,
  };
}

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Marketplace tracking service. One MeChitrakar account tracks every courier
// by AWB number, so sellers never share courier logins.
//   TRACKING_PROVIDER = ship24 (default) | aftership
//   TRACKING_API_KEY  = that service's API key
// Ship24's free plan includes API access (a small monthly quota);
// AfterShip gives API access only on its paid Pro plan.
const AFTERSHIP = 'https://api.aftership.com/tracking/2024-04';
const AFTERSHIP_SLUGS = {"shiprocket": "shiprocket", "delhivery": "delhivery", "bluedart": "bluedart", "dtdc": "dtdc", "xpressbees": "xpressbees", "ecom": "ecom-express", "shadowfax": "shadowfax", "ekart": "ekart", "indiapost": "india-post", "amazon": "amazon-in", "fedex": "fedex", "dhl": "dhl"};
const AFTERSHIP_STATUS = {
  Pending: 'booked',
  InfoReceived: 'booked',
  InTransit: 'in_transit',
  OutForDelivery: 'out_for_delivery',
  AvailableForPickup: 'out_for_delivery',
  AttemptFail: 'exception',
  Exception: 'exception',
  Delivered: 'delivered',
  Expired: 'exception',
};

// Live courier tracking is switched off until LIVE_TRACKING=on is set in .env.
// While off, sellers update each order's status by hand (Shipped, Delivered)
// and customers see that status plus the AWB and a link to the courier's site.
export const liveTrackingEnabled = () => String(process.env.LIVE_TRACKING || '').trim().toLowerCase() === 'on';
export const trackingServiceEnabled = () => liveTrackingEnabled() && Boolean(String(process.env.TRACKING_API_KEY || '').trim());
const trackingProvider = () => (String(process.env.TRACKING_PROVIDER || 'ship24').trim().toLowerCase() === 'aftership' ? 'aftership' : 'ship24');

// ---- Ship24 ----------------------------------------------------------------
// POST /public/v1/trackers/track creates the tracker (once) and returns its
// results. The courier is detected from the tracking number automatically.
const SHIP24 = 'https://api.ship24.com/public/v1';
const SHIP24_STATUS = {
  pending: 'booked',
  info_received: 'booked',
  in_transit: 'in_transit',
  out_for_delivery: 'out_for_delivery',
  available_for_pickup: 'out_for_delivery',
  failed_attempt: 'exception',
  exception: 'exception',
  delivered: 'delivered',
};

async function ship24Track(carrier, awb) {
  const r = await getJson(`${SHIP24}/trackers/track`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${String(process.env.TRACKING_API_KEY).trim()}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({ trackingNumber: awb, destinationCountryCode: 'IN' }),
  });
  if (!r.ok) {
    if (r.status === 401 || r.status === 403) console.warn('[tracking] Ship24 refused the API key (check TRACKING_API_KEY).');
    return null;
  }
  const t = r.body?.data?.trackings?.[0];
  if (!t) return null;
  const list = Array.isArray(t.events) ? [...t.events] : [];
  list.sort((a, b) => String(b.occurrenceDatetime).localeCompare(String(a.occurrenceDatetime)));
  const events = list.map((e) => ({ time: toDate(e.occurrenceDatetime), status: e.status || '', location: e.location || '' }));
  const milestone = t.shipment?.statusMilestone || list[0]?.statusMilestone || '';
  if (!events.length && (!milestone || milestone === 'pending')) return null;
  const status = SHIP24_STATUS[milestone] || classify(events[0]?.status);
  const partner = matchCarrier(carrier);
  return {
    source: 'tracking-service',
    courier: partner?.label || list[0]?.courierCode || null,
    status,
    status_text: events[0]?.status || milestone.replace(/_/g, ' '),
    location: events[0]?.location || '',
    updated_at: events[0]?.time || null,
    expected_delivery: toDate(t.shipment?.delivery?.estimatedDeliveryDate || t.shipment?.delivery?.courierEstimatedDeliveryDate?.from),
    delivered_at: status === 'delivered' ? events[0]?.time || null : null,
    track_url: null,
    events,
  };
}

async function aftership(method, path, body) {
  return getJson(`${AFTERSHIP}${path}`, {
    method,
    headers: { 'as-api-key': String(process.env.TRACKING_API_KEY).trim(), 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

/** Track any AWB through the marketplace tracking service. Returns null when nothing is known yet. */
async function serviceTrack(carrier, awb) {
  if (trackingProvider() === 'ship24') return ship24Track(carrier, awb);
  const partner = matchCarrier(carrier);
  const slug = partner ? AFTERSHIP_SLUGS[partner.key] : undefined;
  const qs = new URLSearchParams({ tracking_numbers: awb, ...(slug ? { slug } : {}) });
  let r = await aftership('GET', `/trackings?${qs}`);
  let t = r.ok ? r.body?.data?.trackings?.[0] : null;
  if (!t) {
    // First time we see this AWB: register it (the service then follows it).
    r = await aftership('POST', '/trackings', { tracking: { tracking_number: awb, ...(slug ? { slug } : {}) } });
    if (!r.ok && slug) r = await aftership('POST', '/trackings', { tracking: { tracking_number: awb } }); // let it detect the courier
    t = r.ok ? r.body?.data?.tracking || r.body?.data : null;
  }
  if (!t) return null;
  const checkpoints = Array.isArray(t.checkpoints) ? [...t.checkpoints] : [];
  checkpoints.sort((a, b) => String(b.checkpoint_time).localeCompare(String(a.checkpoint_time)));
  const events = checkpoints.map((c) => ({
    time: toDate(c.checkpoint_time),
    status: c.message || c.subtag_message || c.tag || '',
    location: c.location || [c.city, c.state].filter(Boolean).join(', '),
  }));
  if (!events.length && (!t.tag || t.tag === 'Pending')) return null; // not picked up by the courier yet
  const status = AFTERSHIP_STATUS[t.tag] || classify(events[0]?.status);
  return {
    source: 'tracking-service',
    courier: partner?.label || t.slug || null,
    status,
    status_text: t.subtag_message || events[0]?.status || t.tag || '',
    location: events[0]?.location || '',
    updated_at: events[0]?.time || toDate(t.updated_at),
    expected_delivery: toDate(
      t.courier_estimated_delivery_date?.estimated_delivery_date ||
        t.aftership_estimated_delivery_date?.estimated_delivery_date ||
        t.expected_delivery,
    ),
    delivered_at: status === 'delivered' ? events[0]?.time || null : null,
    track_url: null,
    events,
  };
}

/** Decrypted credentials for a seller profile row, or null. */
export function profileCredentials(profile) {
  const partner = getPartner(profile?.shippingPartner);
  if (!partner?.api) return null;
  const secret = decryptSecret(profile.shippingApiSecret);
  if (!secret) return null;
  if (partner.credentials.includes('email') && !profile.shippingApiEmail) return null;
  return { partner, email: profile.shippingApiEmail, secret };
}

/** Checks credentials against the courier. Throws a 400 ApiError when they are rejected. */
export async function testCredentials({ partnerKey, email, secret }) {
  const partner = getPartner(partnerKey);
  if (!partner?.api) throw new ApiError(400, 'This courier has no tracking API to connect.', 'NO_COURIER_API');
  if (partner.api === 'shiprocket') {
    await shiprocketLogin(email, secret);
    return { ok: true, message: 'Connected to Shiprocket.' };
  }
  if (partner.api === 'delhivery') {
    // A made-up waybill: a valid token gets "not found", a bad one a 401/403.
    await delhiveryTrack({ secret }, '0000000000000');
    return { ok: true, message: 'Delhivery accepted the API token.' };
  }
  throw new ApiError(400, 'Unsupported courier.', 'NO_COURIER_API');
}

// Customers refresh the page; don't hit the courier every time.
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map();

/**
 * Live tracking for one shipment, using the seller's credentials when the
 * shipment can be tracked through their partner. Returns null when there is
 * no live data (no credentials, unknown AWB, courier error) — the caller then
 * shows the AWB with a link instead. Never throws.
 */
export async function liveTracking({ sellerId, profile, carrier, awb }) {
  if (!awb || !liveTrackingEnabled()) return null;

  // 1. Marketplace tracking service: any courier, no seller login needed.
  if (trackingServiceEnabled()) {
    const key = `svc:${carrier || ''}:${awb}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
    let data = null;
    try {
      data = await serviceTrack(carrier || profile?.shippingPartner, awb);
    } catch (err) {
      console.warn(`[tracking] service ${awb}: ${err.message}`);
    }
    if (cache.size > 1000) cache.clear();
    cache.set(key, { at: Date.now(), data });
    if (data) return data;
  }

  // 2. Older sellers who connected their own Shiprocket / Delhivery account.
  const creds = profileCredentials(profile);
  if (!creds) return null;
  const { partner } = creds;
  const carrierPartner = matchCarrier(carrier);
  if (!partner.aggregator && carrierPartner && carrierPartner.key !== partner.key) return null;

  const key = `${sellerId}:${partner.key}:${awb}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;

  let data = null;
  try {
    data =
      partner.api === 'shiprocket'
        ? await shiprocketTrack(String(sellerId), creds, awb)
        : await delhiveryTrack(creds, awb);
  } catch (err) {
    console.warn(`[tracking] ${partner.key} ${awb}: ${err.message}`);
    data = null;
  }
  if (cache.size > 1000) cache.clear();
  cache.set(key, { at: Date.now(), data });
  return data;
}

/** Forget a seller's cached Shiprocket token (after they change credentials). */
export function forgetSellerToken(sellerId) {
  shiprocketTokens.delete(String(sellerId));
}