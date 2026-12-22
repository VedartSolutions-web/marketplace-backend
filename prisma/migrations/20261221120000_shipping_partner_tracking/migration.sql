-- Seller shipping partner + tracking API credentials (secret is encrypted by the app).
-- IF NOT EXISTS: safe on databases where some columns were already added (e.g. by db push).
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "shipping_partner" TEXT;
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "shipping_partner_name" TEXT;
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "shipping_api_email" TEXT;
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "shipping_api_secret" TEXT;
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "shipping_api_verified_at" TIMESTAMP(3);
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "shipping_api_error" TEXT;