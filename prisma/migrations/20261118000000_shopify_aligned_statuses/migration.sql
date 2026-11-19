-- Order statuses now follow Shopify: pending, processing, on_hold, packed,
-- shipped, delivered, cancelled, returned. "confirmed" (not a Shopify state)
-- is folded into "processing".
UPDATE "orders"      SET "status" = 'processing' WHERE "status" = 'confirmed';
UPDATE "order_items" SET "status" = 'processing' WHERE "status" = 'confirmed';

-- Line statuses were only kept in step with the order for some statuses.
-- Bring every line in line with its order so per-seller tracking starts clean.
UPDATE "order_items" oi
SET "status" = o."status"
FROM "orders" o
WHERE oi."order_id" = o."id" AND oi."status" <> o."status";

-- Payment statuses follow Shopify's financial statuses.
UPDATE "orders" SET "payment_status" = 'refunded' WHERE "payment_status" = 'void';

-- Idempotent imports. If this fails, you already have duplicate Shopify
-- orders: find them with
--   SELECT source, external_id, count(*) FROM orders
--   WHERE external_id IS NOT NULL GROUP BY 1,2 HAVING count(*) > 1;
-- merge or delete the extras, then re-run the migration.
CREATE UNIQUE INDEX "orders_source_external_id_key" ON "orders"("source", "external_id");

CREATE INDEX "products_sku_idx" ON "products"("sku");
CREATE INDEX "products_shopify_variant_id_idx" ON "products"("shopify_variant_id");
CREATE INDEX "order_items_product_id_idx" ON "order_items"("product_id");
