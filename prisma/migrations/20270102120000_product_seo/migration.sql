-- Search engine title and description per product (safe to run twice).
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "seo_title" TEXT;
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "seo_description" TEXT;