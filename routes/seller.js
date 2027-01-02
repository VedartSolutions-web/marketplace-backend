import express from 'express';
import { prisma, num, round2, withTransaction } from '../db.js';
import { asyncHandler, ApiError } from '../lib/http.js';
import { requireAuth, requireCompleteProfile } from '../lib/auth.js';
import { validators, str, checkPanConsistency } from '../lib/validate.js';
import { loadSettings } from '../lib/orders.js';
import { OPEN_STATUSES } from '../lib/orderStatus.js';
import { mapProfile, PROFILE_FIELD_MAP, PROFILE_REVERSE_MAP } from '../lib/profile.js';
import { fetchOrders } from '../lib/orderQueries.js';
import { adminDashboard } from '../lib/dashboard.js';
import { sendProfileCompleteEmail, sendInBackground } from '../lib/mailer.js';
import { lookupIfsc } from '../lib/ifsc.js';
import rateLimit from 'express-rate-limit';
import {
  assertGstinFormat,
  gstVerificationEnabled,
  isActiveGstStatus,
  lookupGstin,
  verificationColumns,
  CLEAR_VERIFICATION,
} from '../lib/gstin.js';
import { findUsableHsn, hsnSnapshot } from '../lib/hsn.js';
import { saveSellerDocument, deleteSellerDocument, sendSellerDocument, DOCUMENT_KINDS } from '../lib/documents.js';
import {
  PARTNER_KEYS,
  getPartner,
  partnerOptions,
  testCredentials,
  forgetSellerToken,
} from '../lib/couriers.js';
import { encryptSecret, decryptSecret } from '../lib/secrets.js';
import { GST_RATES, CURRENT_GST_RATES } from '../lib/productTypes.js';
import { slugify } from '../lib/products.js';
import { saveUploadedImage } from '../lib/uploads.js';
import { syncSellerCollectionInBackground } from '../lib/sellerCollection.js';
import {
  assertShipTo,
  currentKitItems,
  mapKit,
  sellerKitState,
  shipToFromProfile,
} from '../lib/packingKits.js';

const router = express.Router();
router.use(requireAuth);

const TEXT_FIELDS = Object.keys(PROFILE_FIELD_MAP);

const FORMATTED_FIELDS = {
  gstin: 'gstin',
  pan: 'pan',
  business_pincode: 'pincode',
  pickup_pincode: 'pincode',
  seller_phone: 'phone',
  pickup_phone: 'phone',
  bank_ifsc: 'ifsc',
};

const COMPLETION_REQUIRED = [
  'business_name', 'business_type', 'pan',
  'business_address', 'business_city', 'business_state', 'business_pincode',
  'seller_name', 'seller_phone',
  'shipping_partner',
  'bank_account_name', 'bank_account_number', 'bank_ifsc',
];

const FIELD_LABELS = {
  business_name: 'Business name',
  business_type: 'Business type',
  gstin: 'GSTIN',
  pan: 'PAN',
  pan_document: 'PAN card document',
  gst_document: 'GST certificate',
  business_address: 'Registered address',
  business_city: 'City',
  business_state: 'State',
  business_pincode: 'PIN code',
  seller_name: 'Seller name',
  seller_phone: 'Seller phone',
  pickup_address: 'Pickup address',
  pickup_city: 'Pickup city',
  pickup_state: 'Pickup state',
  pickup_pincode: 'Pickup PIN code',
  pickup_phone: 'Pickup phone',
  shipping_partner: 'Shipping partner',
  bank_account_name: 'Account holder name',
  bank_account_number: 'Account number',
  bank_ifsc: 'IFSC code',
};

const isEmpty = (value) => value === null || value === undefined || String(value).trim() === '';

async function getOrCreateProfile(userId) {
  const existing = await prisma.sellerProfile.findUnique({ where: { userId } });
  if (existing) return existing;
  return prisma.sellerProfile.create({ data: { userId } });
}

async function profileWithDefaults(userId) {
  const profile = await getOrCreateProfile(userId);
  const categories = await prisma.category.findMany({
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    select: { id: true, gstRate: true },
  });
  const defaults = profile.gstDefaults || {};
  const gstDefaults = {};
  for (const category of categories) {
    const existing = defaults[String(category.id)];
    gstDefaults[String(category.id)] =
      existing !== undefined ? Number(existing) : num(category.gstRate);
  }
  return {
    profile: { ...mapProfile(profile), gst_defaults: gstDefaults, hsn_defaults: profile.hsnDefaults || {} },
    profileComplete: profile.status === 'complete',
  };
}

/**
 * Reads the shipping partner fields of a profile update. Credentials are
 * checked with the courier before they are stored (encrypted). A courier that
 * is down does not block the save: the error is kept and shown to the seller.
 */
async function shippingPartnerUpdates(body, existing, userId) {
  const touched = ['shipping_partner', 'shipping_partner_name', 'shipping_api_email', 'shipping_api_secret'].some(
    (k) => k in body,
  );
  if (!touched) return {};

  const updates = {};
  const key = 'shipping_partner' in body ? str(body.shipping_partner, 30) : existing.shippingPartner;
  if (key && !PARTNER_KEYS.includes(key)) {
    throw new ApiError(400, 'Choose a shipping partner from the list.', 'INVALID_SHIPPING_PARTNER');
  }
  const partner = getPartner(key);
  const changedPartner = (key || null) !== (existing.shippingPartner || null);
  updates.shippingPartner = key || null;

  if (key === 'other') {
    const name = 'shipping_partner_name' in body ? str(body.shipping_partner_name, 80) : existing.shippingPartnerName;
    if (!name) throw new ApiError(400, 'Enter the name of your courier.', 'SHIPPING_PARTNER_NAME_REQUIRED');
    updates.shippingPartnerName = name;
  } else {
    updates.shippingPartnerName = null;
  }

  if (!partner?.api) {
    // No tracking API for this courier: nothing to keep.
    Object.assign(updates, {
      shippingApiEmail: null,
      shippingApiSecret: null,
      shippingApiVerifiedAt: null,
      shippingApiError: null,
    });
    forgetSellerToken(userId);
    return updates;
  }

  const needsEmail = partner.credentials.includes('email');
  const email = needsEmail
    ? 'shipping_api_email' in body
      ? isEmpty(body.shipping_api_email) ? null : validators.email(body.shipping_api_email)
      : changedPartner ? null : existing.shippingApiEmail
    : null;
  const newSecret = isEmpty(body.shipping_api_secret) ? null : String(body.shipping_api_secret).trim().slice(0, 500);
  // Keep the saved secret when the field is left blank, unless the courier changed.
  const secret = newSecret || (changedPartner ? null : decryptSecret(existing.shippingApiSecret));

  updates.shippingApiEmail = email;
  if (!secret || (needsEmail && !email)) {
    // Credentials are optional: without them customers get the courier link.
    if (newSecret && needsEmail && !email) {
      throw new ApiError(400, 'Enter the Shiprocket API user email too.', 'SHIPPING_API_EMAIL_REQUIRED');
    }
    Object.assign(updates, { shippingApiSecret: null, shippingApiVerifiedAt: null, shippingApiError: null });
    forgetSellerToken(userId);
    return updates;
  }

  const credsChanged =
    Boolean(newSecret) || changedPartner || (email || null) !== (existing.shippingApiEmail || null);
  if (!credsChanged) return updates;

  forgetSellerToken(userId);
  updates.shippingApiSecret = encryptSecret(secret);
  try {
    await testCredentials({ partnerKey: key, email, secret });
    updates.shippingApiVerifiedAt = new Date();
    updates.shippingApiError = null;
  } catch (err) {
    if (err?.code === 'COURIER_AUTH_FAILED') throw err; // wrong credentials: don't save them
    updates.shippingApiVerifiedAt = null;
    updates.shippingApiError = String(err.message || 'Could not check the credentials.').slice(0, 300);
  }
  return updates;
}

router.get(
  '/profile',
  asyncHandler(async (req, res) => {
    res.json(await profileWithDefaults(req.user.id));
  }),
);

router.put(
  '/profile',
  asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const body = req.body || {};
    if (req.user.role === 'admin') {
      throw new ApiError(400, 'Administrator accounts do not have a seller profile.', 'NOT_SELLER');
    }

    const existing = await getOrCreateProfile(userId);
    const updates = {};

    for (const field of TEXT_FIELDS) {
      if (!(field in body)) continue;
      // GSTIN is optional: leaving it blank just clears it. PAN is checked
      // below (it is required), so a blank PAN is also reported there.
      if ((field === 'gstin' || field === 'pan') && isEmpty(body[field])) {
        updates[PROFILE_FIELD_MAP[field]] = null;
        continue;
      }
      const validatorKey = FORMATTED_FIELDS[field];
      updates[PROFILE_FIELD_MAP[field]] = validatorKey
        ? validators[validatorKey](body[field])
        : str(body[field], 400);
    }

    // An admin signed in as the seller may not change where the money goes.
    if (req.user.impersonatedBy) {
      const bankChanged = ['bank_account_name', 'bank_account_number', 'bank_ifsc', 'bank_upi'].some((field) => {
        const key = PROFILE_FIELD_MAP[field];
        return key in updates && String(updates[key] ?? '') !== String(existing[key] ?? '');
      });
      if (bankChanged) {
        throw new ApiError(
          403,
          'Bank details can only be changed by the seller from their own login, not from an admin session.',
          'ADMIN_SESSION',
        );
      }
    }

    // Sellers always ship their own orders, from their registered business
    // address: the pickup address is kept as a copy of it for couriers,
    // packing kits and order documents.
    updates.shippingMode = 'seller';
    const pick = (camel) => (camel in updates ? updates[camel] : existing[camel]);
    updates.pickupContactName = pick('sellerName') || pick('businessName') || null;
    updates.pickupAddress = pick('businessAddress');
    updates.pickupCity = pick('businessCity');
    updates.pickupState = pick('businessState');
    updates.pickupPincode = pick('businessPincode');
    updates.pickupPhone = pick('sellerPhone');

    Object.assign(updates, await shippingPartnerUpdates(body, existing, userId));

    if (body.gst_defaults && typeof body.gst_defaults === 'object') {
      const cleaned = {};
      const categories = await prisma.category.findMany({ select: { id: true, gstRate: true } });
      const allowedRates = GST_RATES;
      for (const category of categories) {
        const raw = body.gst_defaults[String(category.id)];
        if (raw === undefined || raw === null || raw === '') continue;
        const rate = Number(raw);
        if (!allowedRates.includes(rate)) {
          throw new ApiError(400, `GST rate ${raw} is not allowed. Use ${CURRENT_GST_RATES.join(', ')}%.`, 'INVALID_GST');
        }
        cleaned[String(category.id)] = rate;
      }
      updates.gstDefaults = cleaned;
    }

    // HSN chosen per category ({ categoryId: hsnId | '' }). The profile keeps a
    // copy of the code, description and rate, and the category's default GST
    // rate follows the HSN rate so the two can never disagree.
    if (body.hsn_defaults && typeof body.hsn_defaults === 'object') {
      const cleaned = {};
      const rates = { ...(updates.gstDefaults || existing.gstDefaults || {}) };
      const categories = await prisma.category.findMany({ select: { id: true } });
      for (const category of categories) {
        const raw = body.hsn_defaults[String(category.id)];
        if (raw === undefined || raw === null || raw === '') continue;
        const row = await findUsableHsn(req.user.id, raw);
        if (!row) {
          throw new ApiError(400, 'One of the selected HSN codes is no longer available. Please choose again.', 'INVALID_HSN');
        }
        const snapshot = hsnSnapshot(row);
        cleaned[String(category.id)] = snapshot;
        rates[String(category.id)] = snapshot.rate;
      }
      updates.hsnDefaults = cleaned;
      updates.gstDefaults = rates;
    }

    // Default product type per category (Default GST step): one type per
    // category. Its HSN code and GST rate become that category's defaults, so
    // new products, bulk uploads and products with no type all use them.
    if (Array.isArray(body.product_type_ids)) {
      const ids = [...new Set(body.product_type_ids.map(Number).filter(Number.isInteger))].slice(0, 500);
      const found = ids.length
        ? await prisma.productType.findMany({ where: { id: { in: ids }, active: true } })
        : [];
      const byCategory = new Map();
      for (const id of ids) {
        const type = found.find((t) => t.id === id);
        if (type) byCategory.set(type.categoryId, type); // last one per category wins
      }
      const rates = { ...(existing.gstDefaults || {}), ...(updates.gstDefaults || {}) };
      const hsns = { ...(updates.hsnDefaults || existing.hsnDefaults || {}) };
      // A category whose type was taken away loses the type's HSN copy too.
      for (const [cat, snap] of Object.entries(hsns)) {
        if (snap?.product_type_id && !byCategory.has(Number(cat))) delete hsns[cat];
      }
      for (const [categoryId, type] of byCategory) {
        const rate = num(type.gstRate);
        rates[String(categoryId)] = rate;
        hsns[String(categoryId)] = {
          id: null,
          product_type_id: type.id,
          code: type.hsnCode,
          description: type.name,
          rate,
        };
      }
      updates.productTypeIds = [...byCategory.values()].map((t) => t.id).sort((a, b) => a - b);
      updates.gstDefaults = rates;
      updates.hsnDefaults = hsns;
    }

    // ---- KYC rules: PAN + PAN card are compulsory; GSTIN is optional, but if
    // one is given the GST certificate must be uploaded too.
    const markingComplete = body.complete === true;
    const mergedPan = 'pan' in updates ? updates.pan : existing.pan;
    const mergedGstin = 'gstin' in updates ? updates.gstin : existing.gstin;
    const gstinCleared = 'gstin' in updates && updates.gstin === null;
    const hasGstDoc = Boolean(existing.gstDocPath) && !gstinCleared;
    if (markingComplete || 'pan' in body || 'gstin' in body) {
      if (!mergedPan) {
        throw new ApiError(400, 'Enter your PAN. It is required.', 'PAN_REQUIRED');
      }
      if (!existing.panDocPath) {
        throw new ApiError(400, 'Upload a copy of your PAN card. It is required.', 'PAN_DOCUMENT_REQUIRED');
      }
      checkPanConsistency({
        pan: mergedPan,
        businessType: 'businessType' in updates ? updates.businessType : existing.businessType,
        gstin: mergedGstin,
      });
      if (mergedGstin && !hasGstDoc) {
        throw new ApiError(
          400,
          'You entered a GSTIN, so please upload your GST certificate too.',
          'GST_DOCUMENT_REQUIRED',
        );
      }
    }
    // ---- GSTIN must be registered and active on the GST network. A number
    // already checked is not looked up again (each lookup costs a credit). If
    // the GST service is down the GSTIN is saved unchecked.
    if (mergedGstin && gstVerificationEnabled() && (markingComplete || 'gstin' in body)) {
      let check = null;
      if (existing.gstVerifiedGstin === mergedGstin) {
        check = { found: true, status: existing.gstStatus, active: isActiveGstStatus(existing.gstStatus) };
      } else {
        check = await lookupGstin(mergedGstin);
        if (check.found) Object.assign(updates, verificationColumns(check));
      }
      if (check.found === false) {
        throw new ApiError(400, 'This GSTIN is not registered on the GST portal. Check it against your GST certificate.', 'GSTIN_NOT_FOUND', { field: 'gstin' });
      }
      if (check.found && !check.active) {
        throw new ApiError(
          400,
          `This GSTIN is ${String(check.status || 'not active').toLowerCase()} on the GST portal. Only an active GSTIN can be used. Remove it if you are no longer GST registered.`,
          'GSTIN_NOT_ACTIVE',
          { field: 'gstin' },
        );
      }
    }
    if (gstinCleared) {
      Object.assign(updates, CLEAR_VERIFICATION);
    }
    if (gstinCleared) {
      // No GSTIN any more: the old certificate no longer applies.
      updates.gstDocPath = null;
      updates.gstDocName = null;
      updates.gstDocUploadedAt = null;
    }

    if (markingComplete) {
      const merged = { ...mapProfile(existing) };
      for (const [camel, value] of Object.entries(updates)) {
        merged[PROFILE_REVERSE_MAP[camel] || camel] = value;
      }
      if ('shippingPartner' in updates) merged.shipping_partner = updates.shippingPartner;
      const missing = COMPLETION_REQUIRED.filter((field) => isEmpty(merged[field]));
      const partnerKey = 'shippingPartner' in updates ? updates.shippingPartner : existing.shippingPartner;
      const partnerName = 'shippingPartnerName' in updates ? updates.shippingPartnerName : existing.shippingPartnerName;
      if (partnerKey === 'other' && isEmpty(partnerName)) missing.push('shipping_partner');
      if (missing.length) {
        throw new ApiError(
          400,
          'Please finish the required fields before completing your profile.',
          'PROFILE_INCOMPLETE',
          { missing, labels: missing.map((m) => FIELD_LABELS[m] || m) },
        );
      }
      // Fill any category without a default with the category's GST rate.
      const categories = await prisma.category.findMany({ select: { id: true, gstRate: true } });
      const defaults = { ...(existing.gstDefaults || {}), ...(updates.gstDefaults || {}) };
      for (const category of categories) {
        if (defaults[String(category.id)] === undefined) {
          defaults[String(category.id)] = num(category.gstRate);
        }
      }
      updates.gstDefaults = defaults;
      updates.status = 'complete';
      updates.completedAt = new Date();
    }

    if (!Object.keys(updates).length) {
      return res.json(await profileWithDefaults(userId));
    }

    const profile = await prisma.sellerProfile.update({ where: { userId }, data: updates });
    if (gstinCleared && existing.gstDocPath) await deleteSellerDocument(existing.gstDocPath);
    const justCompleted = markingComplete && existing.status !== 'complete';

    const result = await profileWithDefaults(userId);
    if (justCompleted) {
      // Approved: make the seller's collection on mechitrakar.com.
      syncSellerCollectionInBackground(userId, 'approved');
      sendInBackground(
        sendProfileCompleteEmail({
          to: req.user.email,
          name: req.user.name,
          businessName: profile.businessName,
        }),
      );
    }
    res.json({ ...result, justCompleted, shipping_mode: profile.shippingMode });
  }),
);

// ---- Store page (logo + short description) ---------------------------------
// Shown on the seller's collection on mechitrakar.com; saving refreshes it.
const refreshCollection = (profile, reason) => {
  if (profile.status === 'complete') syncSellerCollectionInBackground(profile.userId, reason);
};

router.post(
  '/store/logo',
  asyncHandler(async (req, res) => {
    if (req.user.role === 'admin') throw new ApiError(400, 'Administrator accounts do not have a store.', 'NOT_SELLER');
    await getOrCreateProfile(req.user.id);
    const saved = await saveUploadedImage({ data: req.body?.data, folder: 'logos' });
    const profile = await prisma.sellerProfile.update({
      where: { userId: req.user.id },
      data: { storeLogoPath: saved.path },
    });
    refreshCollection(profile, 'logo');
    res.status(201).json(await profileWithDefaults(req.user.id));
  }),
);

router.delete(
  '/store/logo',
  asyncHandler(async (req, res) => {
    const existing = await getOrCreateProfile(req.user.id);
    if (existing.storeLogoPath) {
      const profile = await prisma.sellerProfile.update({ where: { userId: req.user.id }, data: { storeLogoPath: null } });
      refreshCollection(profile, 'logo removed');
    }
    res.json(await profileWithDefaults(req.user.id));
  }),
);

router.put(
  '/store',
  asyncHandler(async (req, res) => {
    if (req.user.role === 'admin') throw new ApiError(400, 'Administrator accounts do not have a store.', 'NOT_SELLER');
    const existing = await getOrCreateProfile(req.user.id);
    const description = String(req.body?.description ?? '').replace(/\r\n/g, '\n').trim();
    if (description.length > 600) {
      throw new ApiError(400, 'Keep the store description to 600 characters or less.', 'VALIDATION');
    }
    const value = description || null;
    if (value !== (existing.storeDescription || null)) {
      const profile = await prisma.sellerProfile.update({ where: { userId: req.user.id }, data: { storeDescription: value } });
      refreshCollection(profile, 'description');
    }
    res.json(await profileWithDefaults(req.user.id));
  }),
);

// ---- Prefill from mechitrakar.com ---------------------------------------------
// If the seller already shops on mechitrakar.com with the same email, offer
// the name, phone and address from that customer account. Only the signed-in
// seller's own email is looked up, and nothing is saved until they save.
router.get(
  '/shopify-prefill',
  asyncHandler(async (req, res) => {
    const none = { found: false };
    if (req.user.role === 'admin') return res.json(none);
    const user = await prisma.user.findUnique({ where: { id: req.user.id }, select: { email: true } });
    const email = String(user?.email || '').trim().toLowerCase();
    if (!email || /['"\\]/.test(email)) return res.json(none);
    try {
      const { getConnection, shopifyRequest } = await import('../lib/shopify.js');
      const connection = await getConnection();
      if (!connection) return res.json(none);
      const data = await shopifyRequest(
        connection,
        `query SellerPrefill($query: String!) {
          customers(first: 1, query: $query) {
            nodes {
              firstName lastName
              defaultEmailAddress { emailAddress }
              defaultPhoneNumber { phoneNumber }
              defaultAddress { address1 address2 city province zip phone company }
            }
          }
        }`,
        { query: `email:'${email}'` },
      );
      const c = data?.customers?.nodes?.[0];
      // Double-check the email really matches before sharing anything.
      if (!c || String(c.defaultEmailAddress?.emailAddress || '').toLowerCase() !== email) return res.json(none);
      const a = c.defaultAddress || {};
      const digits = (v) => String(v || '').replace(/\D/g, '').slice(-10);
      const phone = digits(c.defaultPhoneNumber?.phoneNumber) || digits(a.phone);
      const zip = String(a.zip || '').replace(/\s/g, '');
      res.json({
        found: true,
        seller_name: [c.firstName, c.lastName].filter(Boolean).join(' ').trim(),
        seller_phone: /^[6-9][0-9]{9}$/.test(phone) ? phone : '',
        business_name: a.company || '',
        business_address: [a.address1, a.address2].filter(Boolean).join(', '),
        business_city: a.city || '',
        business_state: a.province || '',
        business_pincode: /^[1-9][0-9]{5}$/.test(zip) ? zip : '',
      });
    } catch (err) {
      console.warn('[prefill] Shopify customer lookup failed:', err.message);
      res.json(none);
    }
  }),
);

// Verifies an IFSC code against the public bank directory and returns the bank
// name and branch address, so the form can fill them in.
router.get(
  '/ifsc/:code',
  asyncHandler(async (req, res) => {
    res.json({ ifsc: await lookupIfsc(req.params.code) });
  }),
);

// Checks a GSTIN on the GST network (gstinapi.in) and returns the registered
// name, status and address. The result is kept on the profile, so checking the
// same number again is free. Limited per seller, since each lookup costs a credit.
const gstVerifyLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 15,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `gst-verify:${req.user.id}`,
  validate: false,
  message: { error: 'Too many GSTIN checks. Please try again in an hour.', code: 'RATE_LIMITED' },
});

router.post(
  '/gst/verify',
  gstVerifyLimiter,
  asyncHandler(async (req, res) => {
    if (req.user.role === 'admin') {
      throw new ApiError(400, 'Administrator accounts do not have a seller profile.', 'NOT_SELLER');
    }
    const gstin = assertGstinFormat(req.body?.gstin);
    if (!gstVerificationEnabled()) return res.json({ enabled: false });

    const existing = await getOrCreateProfile(req.user.id);
    const pan = String(req.body?.pan || existing.pan || '').trim().toUpperCase();
    if (/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan) && gstin.slice(2, 12) !== pan) {
      throw new ApiError(400, 'Your GSTIN must contain your PAN (characters 3 to 12). Check both numbers.', 'GSTIN_PAN_MISMATCH');
    }

    if (existing.gstVerifiedGstin === gstin) {
      return res.json({
        enabled: true,
        found: true,
        cached: true,
        gstin,
        legal_name: existing.gstLegalName,
        trade_name: existing.gstTradeName,
        status: existing.gstStatus,
        active: isActiveGstStatus(existing.gstStatus),
        address: existing.gstRegisteredAddress,
        verified_at: existing.gstVerifiedAt,
      });
    }

    const result = await lookupGstin(gstin);
    if (result.unavailable) {
      throw new ApiError(
        503,
        'GSTIN check is not available right now. You can still save your profile; the number will be checked later.',
        'GST_CHECK_UNAVAILABLE',
      );
    }
    if (!result.found) {
      throw new ApiError(404, 'This GSTIN is not registered on the GST portal. Check it against your GST certificate.', 'GSTIN_NOT_FOUND');
    }
    const saved = verificationColumns(result);
    await prisma.sellerProfile.update({ where: { userId: req.user.id }, data: saved });
    res.json({ enabled: true, ...result, verified_at: saved.gstVerifiedAt });
  }),
);

// ---- Shipping partner --------------------------------------------------------
router.get(
  '/shipping-partners',
  asyncHandler(async (_req, res) => {
    res.json({ partners: partnerOptions() });
  }),
);

// Re-checks the saved courier credentials (e.g. after fixing them on the
// courier's side) and records the result.
router.post(
  '/shipping-partner/test',
  asyncHandler(async (req, res) => {
    const profile = await getOrCreateProfile(req.user.id);
    const partner = getPartner(profile.shippingPartner);
    const secret = decryptSecret(profile.shippingApiSecret);
    if (!partner?.api || !secret) {
      throw new ApiError(400, 'Save your courier API details first.', 'NO_COURIER_CREDENTIALS');
    }
    forgetSellerToken(req.user.id);
    let result;
    try {
      result = await testCredentials({ partnerKey: partner.key, email: profile.shippingApiEmail, secret });
      await prisma.sellerProfile.update({
        where: { userId: req.user.id },
        data: { shippingApiVerifiedAt: new Date(), shippingApiError: null },
      });
    } catch (err) {
      await prisma.sellerProfile.update({
        where: { userId: req.user.id },
        data: { shippingApiVerifiedAt: null, shippingApiError: String(err.message).slice(0, 300) },
      });
      throw err;
    }
    res.json({ ...result, ...(await profileWithDefaults(req.user.id)) });
  }),
);

// ---- KYC documents --------------------------------------------------------
// Uploaded as { kind: 'pan' | 'gst', data: <base64 / data URL>, filename }.
router.post(
  '/documents',
  asyncHandler(async (req, res) => {
    if (req.user.role === 'admin') {
      throw new ApiError(400, 'Administrator accounts do not have a seller profile.', 'NOT_SELLER');
    }
    const kind = String(req.body?.kind || '');
    if (!DOCUMENT_KINDS.includes(kind)) throw new ApiError(400, 'Choose PAN or GST for the document type.', 'BAD_DOCUMENT');
    const existing = await getOrCreateProfile(req.user.id);
    const saved = await saveSellerDocument({
      userId: req.user.id,
      kind,
      data: req.body?.data,
      filename: req.body?.filename,
    });
    const previous = kind === 'pan' ? existing.panDocPath : existing.gstDocPath;
    await prisma.sellerProfile.update({
      where: { userId: req.user.id },
      data:
        kind === 'pan'
          ? { panDocPath: saved.path, panDocName: saved.name, panDocUploadedAt: new Date() }
          : { gstDocPath: saved.path, gstDocName: saved.name, gstDocUploadedAt: new Date() },
    });
    if (previous) await deleteSellerDocument(previous);
    res.status(201).json(await profileWithDefaults(req.user.id));
  }),
);

// A seller can open their own documents. Needs the login token, so the browser
// fetches it as a file and shows it (the path is never exposed).
router.get(
  '/documents/:kind',
  asyncHandler(async (req, res) => {
    const kind = req.params.kind;
    if (!DOCUMENT_KINDS.includes(kind)) throw new ApiError(404, 'Document not found.', 'NOT_FOUND');
    const profile = await getOrCreateProfile(req.user.id);
    const relative = kind === 'pan' ? profile.panDocPath : profile.gstDocPath;
    if (!relative) throw new ApiError(404, 'No document uploaded yet.', 'NOT_FOUND');
    await sendSellerDocument(res, { relative, name: kind === 'pan' ? profile.panDocName : profile.gstDocName });
  }),
);

// ---- Packing kit ------------------------------------------------------------
// One free starter kit per approved seller, sent to their pickup address.
// After it, the seller can ask for a refill, which an admin approves.
async function kitPayload(userId) {
  const [profile, kits, items] = await Promise.all([
    getOrCreateProfile(userId),
    prisma.packingKitRequest.findMany({ where: { sellerId: userId }, orderBy: { createdAt: 'desc' } }),
    currentKitItems(),
  ]);
  return { kits: kits.map(mapKit), kit_items: items, ...sellerKitState(profile, kits) };
}

router.get(
  '/packing-kit',
  asyncHandler(async (req, res) => {
    res.json(await kitPayload(req.user.id));
  }),
);

router.post(
  '/packing-kit',
  asyncHandler(async (req, res) => {
    if (req.user.role === 'admin') throw new ApiError(400, 'Administrator accounts do not get packing kits.', 'NOT_SELLER');
    const profile = await getOrCreateProfile(req.user.id);
    if (profile.status !== 'complete') {
      throw new ApiError(403, 'Complete your profile to claim the free packing kit.', 'PROFILE_INCOMPLETE');
    }
    const ship = shipToFromProfile(profile);
    assertShipTo(ship);
    const now = new Date();
    await withTransaction(async (tx) => {
      const existing = await tx.packingKitRequest.findFirst({
        where: { sellerId: req.user.id, kind: 'starter', status: { not: 'declined' } },
      });
      if (existing) return; // already claimed: claiming again changes nothing
      await tx.packingKitRequest.create({
        data: {
          sellerId: req.user.id,
          kind: 'starter',
          status: 'approved',
          items: await currentKitItems(tx),
          ...ship,
          approvedAt: now,
        },
      });
      await tx.sellerProfile.update({
        where: { userId: req.user.id },
        data: { packingKitRequested: true, packingKitRequestedAt: profile.packingKitRequestedAt || now },
      });
    });
    const { profile: mapped, profileComplete } = await profileWithDefaults(req.user.id);
    res.json({
      ok: true,
      profile: mapped,
      profileComplete,
      ...(await kitPayload(req.user.id)),
      message: 'Your free packing kit is confirmed. We will email you the tracking details when it ships.',
    });
  }),
);

router.post(
  '/packing-kit/refill',
  asyncHandler(async (req, res) => {
    if (req.user.role === 'admin') throw new ApiError(400, 'Administrator accounts do not get packing kits.', 'NOT_SELLER');
    const profile = await getOrCreateProfile(req.user.id);
    const kits = await prisma.packingKitRequest.findMany({ where: { sellerId: req.user.id } });
    const state = sellerKitState(profile, kits);
    if (!state.can_request_refill) {
      throw new ApiError(
        409,
        state.can_claim
          ? 'Claim your free starter kit first.'
          : state.open_request_id
            ? 'You already have a packing kit request in progress.'
            : 'Complete your profile to request packing material.',
        'REFILL_NOT_ALLOWED',
      );
    }
    const note = str(req.body?.note, 500);
    if (!note || note.length < 3) {
      throw new ApiError(400, 'Tell us what you need, for example "50 medium mailers and 2 rolls of tape".', 'VALIDATION');
    }
    const ship = shipToFromProfile(profile);
    assertShipTo(ship);
    await prisma.packingKitRequest.create({
      data: { sellerId: req.user.id, kind: 'refill', status: 'requested', items: [], note, ...ship },
    });
    res.status(201).json({
      ok: true,
      ...(await kitPayload(req.user.id)),
      message: 'Refill requested. We will email you once it is approved.',
    });
  }),
);

// --- Dashboard -------------------------------------------------------------
router.get(
  '/dashboard',
  asyncHandler(async (req, res) => {
    if (req.user.role === 'admin') return res.json(await adminDashboard());

    const sellerId = req.user.id;
    const liveOrder = { items: { some: { sellerId } } };

    const [sales, pendingOrders, productStats, payoutGroups, recentRaw] = await Promise.all([
      prisma.orderItem.aggregate({
        where: { sellerId, order: { status: { notIn: ['cancelled', 'returned'] } } },
        _sum: { lineSubtotal: true, taxAmount: true, platformFee: true, sellerPayout: true },
      }),
      prisma.order.count({
        where: {
          ...liveOrder,
          status: { in: OPEN_STATUSES },
        },
      }),
      // Every variant is its own row; the rows of one product share a handle.
      prisma.product.findMany({
        where: { sellerId },
        select: { id: true, status: true, handle: true, optionNames: true },
      }),
      prisma.payout.groupBy({ by: ['status'], where: { sellerId }, _sum: { amount: true } }),
      prisma.order.findMany({
        where: liveOrder,
        orderBy: [{ placedAt: 'desc' }],
        take: 5,
      }),
    ]);

    const ordersCount = await prisma.order.count({
      where: { ...liveOrder, status: { notIn: ['cancelled', 'returned'] } },
    });
    const recent = recentRaw.length
      ? await fetchOrders({ sellerId, limit: 5 })
      : [];

        // Count products, not variants: a product with 6 variants counts once. It is
    // active when any of its variants is; archived ones are left out, as in the
    // Products list.
    const groups = new Map();
    for (const row of productStats) {
      const key = row.optionNames?.length && row.handle ? `h:${row.handle}` : `p:${row.id}`;
      const statuses = groups.get(key) || new Set();
      statuses.add(row.status);
      groups.set(key, statuses);
    }
    const listed = [...groups.values()].filter((statuses) => [...statuses].some((st) => st !== 'archived'));
    const totalProducts = listed.length;
    const activeProducts = listed.filter((statuses) => statuses.has('active')).length;
    const payoutSum = (status) =>
      num(payoutGroups.find((group) => group.status === status)?._sum.amount);

    const { profile, profileComplete } = await profileWithDefaults(sellerId);

    res.json({
      stats: {
        orders: ordersCount,
        pending_orders: pendingOrders,
        sales: round2(num(sales._sum.lineSubtotal) + num(sales._sum.taxAmount)),
        platform_fees: num(sales._sum.platformFee),
        net_earnings: num(sales._sum.sellerPayout),
        products: totalProducts,
        active_products: activeProducts,
        available_payout: payoutSum('available'),
        paid_payout: payoutSum('paid'),
      },
      recent_orders: recent,
      profile,
      profileComplete,
    });
  }),
);

// --- Payouts ---------------------------------------------------------------
router.get(
  '/payouts',
  asyncHandler(async (req, res) => {
    const sellerId = req.user.id;

    const [summaryGroups, inProgress, fees, ledger, settings] = await Promise.all([
      prisma.payout.groupBy({ by: ['status'], where: { sellerId }, _sum: { amount: true } }),
      prisma.orderItem.aggregate({
        where: {
          sellerId,
          order: { status: { in: OPEN_STATUSES } },
        },
        _sum: { sellerPayout: true, platformFee: true },
      }),
      prisma.orderItem.aggregate({
        where: { sellerId, order: { status: { notIn: ['cancelled', 'returned'] } } },
        _sum: { platformFee: true },
      }),
      prisma.payout.findMany({
        where: { sellerId },
        orderBy: [{ createdAt: 'desc' }],
        include: {
          order: { select: { orderNumber: true } },
          orderItem: { select: { title: true, sku: true, quantity: true } },
        },
      }),
      loadSettings(),
    ]);

    const payoutSum = (status) =>
      num(summaryGroups.find((group) => group.status === status)?._sum.amount);

    res.json({
      platform_fee_percent: settings.platform_fee_percent,
      summary: {
        available: payoutSum('available'),
        paid: payoutSum('paid'),
        processing: payoutSum('processing'),
        in_progress: num(inProgress._sum.sellerPayout),
        platform_fees: num(fees._sum.platformFee),
      },
      payouts: ledger.map((payout) => ({
        id: payout.id,
        seller_id: payout.sellerId,
        order_id: payout.orderId,
        order_item_id: payout.orderItemId,
        amount: num(payout.amount),
        status: payout.status,
        reference: payout.reference,
        paid_at: payout.paidAt,
        created_at: payout.createdAt,
        order_number: payout.order.orderNumber,
        title: payout.orderItem.title,
        sku: payout.orderItem.sku,
        quantity: payout.orderItem.quantity,
      })),
    });
  }),
);

// --- Categories ------------------------------------------------------------
export const categoriesRouter = express.Router();
categoriesRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const categories = await prisma.category.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true, slug: true, gstRate: true, sortOrder: true },
    });
    res.json({
      categories: categories.map((category) => ({
        id: category.id,
        name: category.name,
        slug: category.slug,
        gst_rate: num(category.gstRate),
        sort_order: category.sortOrder,
      })),
    });
  }),
);

// "Other" in the product form's category list: a seller names a category that
// is not listed. An existing category with the same name is reused; otherwise
// a new one is created with the standard 18% default GST (the product's own
// rate comes from its HSN code). Admins see it under Admin → Product types.
categoriesRouter.post(
  '/',
  requireAuth,
  requireCompleteProfile,
  asyncHandler(async (req, res) => {
    const name = String(req.body?.name ?? '').replace(/\s+/g, ' ').trim();
    if (name.length < 2 || name.length > 60 || !/[A-Za-z\u0900-\u097F]/.test(name)) {
      throw new ApiError(400, 'Enter a category name of 2 to 60 characters.', 'INVALID_CATEGORY');
    }
    const existing = await prisma.category.findFirst({ where: { name: { equals: name, mode: 'insensitive' } } });
    const row =
      existing ||
      (await (async () => {
        const base = slugify(name) || 'category';
        let slug = base;
        for (let i = 2; await prisma.category.findUnique({ where: { slug } }); i += 1) slug = `${base}-${i}`;
        const last = await prisma.category.findFirst({ orderBy: { sortOrder: 'desc' }, select: { sortOrder: true } });
        return prisma.category.create({ data: { name, slug, gstRate: 18, sortOrder: (last?.sortOrder ?? 0) + 1 } });
      })());
    res.status(existing ? 200 : 201).json({
      created: !existing,
      category: { id: row.id, name: row.name, slug: row.slug, gst_rate: num(row.gstRate), sort_order: row.sortOrder },
    });
  }),
);

export default router;