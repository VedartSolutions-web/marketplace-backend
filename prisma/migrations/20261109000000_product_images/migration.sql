-- Products carry an ordered gallery now (Shopify-style: a featured image plus
-- extras). image_url stays as the featured image so older code and the
-- storefront keep working, and existing products are backfilled with their
-- single image as the first gallery entry.

ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "images" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

UPDATE "products"
SET "images" = ARRAY["image_url"]
WHERE "image_url" IS NOT NULL
  AND btrim("image_url") <> ''
  AND cardinality("images") = 0;
