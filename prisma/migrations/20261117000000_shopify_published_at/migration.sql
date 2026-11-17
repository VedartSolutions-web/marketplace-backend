-- Sellers create unpublished Shopify products; this column separates "exists in
-- the store" from "live on the sales channel" so admins can filter listings.
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "shopify_published_at" TIMESTAMP(3);
