-- Variant photos, stock sync and Shopify status (safe to run twice).
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "variant_image" TEXT;
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "shopify_stock" INTEGER;
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "shopify_status" TEXT;