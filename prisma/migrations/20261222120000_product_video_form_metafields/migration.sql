-- Product video + the admin's choice of metafields in the seller product form.
-- IF NOT EXISTS: safe to run again.
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "video_url" TEXT;
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "shopify_video_source" TEXT;
ALTER TABLE "shopify_connections" ADD COLUMN IF NOT EXISTS "form_metafields" JSONB;