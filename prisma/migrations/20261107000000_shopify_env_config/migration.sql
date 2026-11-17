-- Shopify credentials move to backend/.env (SHOPIFY_SHOP_DOMAIN,
-- SHOPIFY_ACCESS_TOKEN, SHOPIFY_API_VERSION, SHOPIFY_WEBHOOK_SECRET), so the
-- database keeps only the admin-editable options. Secrets are dropped.

ALTER TABLE "shopify_connections" DROP COLUMN IF EXISTS "shop_domain";
ALTER TABLE "shopify_connections" DROP COLUMN IF EXISTS "access_token";
ALTER TABLE "shopify_connections" DROP COLUMN IF EXISTS "webhook_secret";
ALTER TABLE "shopify_connections" DROP COLUMN IF EXISTS "api_version";
ALTER TABLE "shopify_connections" DROP COLUMN IF EXISTS "connected_at";

ALTER TABLE "shopify_connections" ADD COLUMN IF NOT EXISTS "publish_seller_products" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "shopify_connections" ADD COLUMN IF NOT EXISTS "sales_channel" TEXT;
