-- GSTIN verification result on the seller profile (safe to run twice).
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "gst_verified_gstin" TEXT;
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "gst_verified_at" TIMESTAMP(3);
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "gst_legal_name" TEXT;
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "gst_trade_name" TEXT;
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "gst_status" TEXT;
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "gst_registered_address" TEXT;