-- Admin > Customers. Creates the customers table, links orders to it and
-- fills it from existing orders (one customer per email, else per phone).
-- Safe to run again.

CREATE TABLE IF NOT EXISTS "customers" (
    "id" SERIAL NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT,
    "phone" TEXT,
    "company_name" TEXT,
    "tax_number" TEXT,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "shipping_address" JSONB NOT NULL DEFAULT '{}',
    "billing_address" JSONB NOT NULL DEFAULT '{}',
    "billing_same_as_shipping" BOOLEAN NOT NULL DEFAULT true,
    "notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "customers_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "customers_key_key" ON "customers"("key");
CREATE INDEX IF NOT EXISTS "customers_name_idx" ON "customers"("name");

ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "customer_id" INTEGER;
CREATE INDEX IF NOT EXISTS "orders_customer_id_idx" ON "orders"("customer_id");
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_customer_id_fkey') THEN
    ALTER TABLE "orders" ADD CONSTRAINT "orders_customer_id_fkey"
      FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- Existing orders -> customers. Latest order gives name, phone and address;
-- the first order gives "customer since".
WITH keyed AS (
  SELECT o.*,
    CASE
      WHEN position('@' in coalesce(o.customer_email, '')) > 0 THEN lower(trim(o.customer_email))
      WHEN length(regexp_replace(coalesce(o.customer_phone, ''), '\D', '', 'g')) >= 6
        THEN 'phone:' || right(regexp_replace(o.customer_phone, '\D', '', 'g'), 10)
    END AS ckey
  FROM "orders" o
),
latest AS (
  SELECT DISTINCT ON (ckey) ckey, customer_name, customer_email, customer_phone, shipping_address
  FROM keyed WHERE ckey IS NOT NULL
  ORDER BY ckey, placed_at DESC
),
first_order AS (
  SELECT ckey, min(placed_at) AS since FROM keyed WHERE ckey IS NOT NULL GROUP BY ckey
)
INSERT INTO "customers" ("key", "name", "email", "phone", "shipping_address", "created_at", "updated_at")
SELECT l.ckey, l.customer_name, nullif(trim(l.customer_email), ''), l.customer_phone,
  jsonb_build_object(
    'line1', coalesce(l.shipping_address->>'line1', l.shipping_address->>'address1', ''),
    'line2', coalesce(l.shipping_address->>'line2', l.shipping_address->>'address2', ''),
    'city', coalesce(l.shipping_address->>'city', ''),
    'state', coalesce(l.shipping_address->>'state', l.shipping_address->>'province', ''),
    'pincode', coalesce(l.shipping_address->>'pincode', l.shipping_address->>'zip', ''),
    'country', coalesce(nullif(l.shipping_address->>'country', ''), 'India')
  ),
  f.since, CURRENT_TIMESTAMP
FROM latest l JOIN first_order f USING (ckey)
ON CONFLICT ("key") DO NOTHING;

UPDATE "orders" o SET "customer_id" = c."id"
FROM "customers" c
WHERE o."customer_id" IS NULL
  AND c."key" = CASE
    WHEN position('@' in coalesce(o.customer_email, '')) > 0 THEN lower(trim(o.customer_email))
    WHEN length(regexp_replace(coalesce(o.customer_phone, ''), '\D', '', 'g')) >= 6
      THEN 'phone:' || right(regexp_replace(o.customer_phone, '\D', '', 'g'), 10)
  END;