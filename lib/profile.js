/**
 * API serializers. Prisma models are camelCase; the JSON contract (and the
 * React app) use snake_case, so every response passes through here.
 */
import { publicUploadUrl } from './uploads.js';
import { gstVerificationEnabled, verificationInfo } from './gstin.js';

/** The seller's Shopify collection, for API responses. */
export function collectionInfo(profile) {
  if (!profile) return null;
  const storefront = String(process.env.STOREFRONT_URL || 'https://www.mechitrakar.com').replace(/\/+$/, '');
  return {
    id: profile.shopifyCollectionId || null,
    handle: profile.shopifyCollectionHandle || null,
    vendor: profile.shopifyVendor || null,
    url: profile.shopifyCollectionHandle ? `${storefront}/collections/${profile.shopifyCollectionHandle}` : null,
    admin_id: profile.shopifyCollectionId ? profile.shopifyCollectionId.split('/').pop() : null,
    synced_at: profile.shopifyCollectionSyncedAt || null,
    error: profile.shopifyCollectionError || null,
  };
}

export const PROFILE_FIELD_MAP = {
  business_name: 'businessName',
  business_type: 'businessType',
  gstin: 'gstin',
  pan: 'pan',
  business_address: 'businessAddress',
  business_city: 'businessCity',
  business_state: 'businessState',
  business_pincode: 'businessPincode',
  seller_name: 'sellerName',
  seller_phone: 'sellerPhone',
  seller_alt_phone: 'sellerAltPhone',
  seller_designation: 'sellerDesignation',
  shipping_mode: 'shippingMode',
  pickup_contact_name: 'pickupContactName',
  pickup_address: 'pickupAddress',
  pickup_city: 'pickupCity',
  pickup_state: 'pickupState',
  pickup_pincode: 'pickupPincode',
  pickup_phone: 'pickupPhone',
  bank_account_name: 'bankAccountName',
  bank_account_number: 'bankAccountNumber',
  bank_ifsc: 'bankIfsc',
  bank_name: 'bankName',
  bank_address: 'bankAddress',
  bank_upi: 'bankUpi',
};

export const PROFILE_REVERSE_MAP = Object.fromEntries(
  Object.entries(PROFILE_FIELD_MAP).map(([snake, camel]) => [camel, snake]),
);

export function mapProfile(profile) {
  if (!profile) return null;
  return {
    user_id: profile.userId,
    status: profile.status,
    business_name: profile.businessName,
    business_type: profile.businessType,
    gstin: profile.gstin,
    pan: profile.pan,
    business_address: profile.businessAddress,
    business_city: profile.businessCity,
    business_state: profile.businessState,
    business_pincode: profile.businessPincode,
    seller_name: profile.sellerName,
    seller_phone: profile.sellerPhone,
    seller_alt_phone: profile.sellerAltPhone,
    seller_designation: profile.sellerDesignation,
    shipping_mode: profile.shippingMode,
    pickup_contact_name: profile.pickupContactName,
    pickup_address: profile.pickupAddress,
    pickup_city: profile.pickupCity,
    pickup_state: profile.pickupState,
    pickup_pincode: profile.pickupPincode,
    pickup_phone: profile.pickupPhone,
    bank_account_name: profile.bankAccountName,
    bank_account_number: profile.bankAccountNumber,
    bank_ifsc: profile.bankIfsc,
    bank_name: profile.bankName,
    bank_address: profile.bankAddress,
    bank_upi: profile.bankUpi,
    // Courier used for tracking. The API secret is never sent back.
    shipping_partner: profile.shippingPartner || null,
    shipping_partner_name: profile.shippingPartnerName || null,
    shipping_api_email: profile.shippingApiEmail || null,
    has_shipping_api_secret: Boolean(profile.shippingApiSecret),
    shipping_api_verified_at: profile.shippingApiVerifiedAt || null,
    shipping_api_error: profile.shippingApiError || null,
    // KYC documents: only whether they exist, never the file path.
    has_pan_document: Boolean(profile.panDocPath),
    pan_document_name: profile.panDocName || null,
    pan_document_uploaded_at: profile.panDocUploadedAt || null,
    has_gst_document: Boolean(profile.gstDocPath),
    gst_document_name: profile.gstDocName || null,
    gst_document_uploaded_at: profile.gstDocUploadedAt || null,
    // GSTIN checked on the GST network (null when not checked or changed since).
    gst_verification: verificationInfo(profile),
    gst_verification_enabled: gstVerificationEnabled(),
    gst_defaults: profile.gstDefaults || {},
    hsn_defaults: profile.hsnDefaults || {},
    product_type_ids: Array.isArray(profile.productTypeIds) ? profile.productTypeIds : [],
    store_logo_path: profile.storeLogoPath || null,
    store_logo_url: profile.storeLogoPath ? publicUploadUrl(profile.storeLogoPath) : null,
    store_description: profile.storeDescription || '',
    shopify_collection: collectionInfo(profile),
    packing_kit_requested: profile.packingKitRequested,
    packing_kit_requested_at: profile.packingKitRequestedAt,
    completed_at: profile.completedAt,
    created_at: profile.createdAt,
    updated_at: profile.updatedAt,
  };
}