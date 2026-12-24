-- Seller store logo/description and the seller's Shopify collection.
-- Safe to run more than once.
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "store_logo_path" TEXT;
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "store_description" TEXT;
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "shopify_collection_id" TEXT;
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "shopify_collection_handle" TEXT;
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "shopify_vendor" TEXT;
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "shopify_collection_synced_at" TIMESTAMP(3);
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "shopify_collection_error" TEXT;
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "shopify_files" JSONB NOT NULL DEFAULT '{}';