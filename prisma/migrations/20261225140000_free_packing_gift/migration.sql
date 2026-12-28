-- Packing kit orders (free starter kit + approved refills). Safe to run more than once.
ALTER TABLE "platform_settings" ADD COLUMN IF NOT EXISTS "packing_kit_items" TEXT;

CREATE TABLE IF NOT EXISTS "packing_kit_requests" (
    "id" SERIAL NOT NULL,
    "seller_id" INTEGER NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'starter',
    "status" TEXT NOT NULL DEFAULT 'approved',
    "items" JSONB NOT NULL DEFAULT '[]',
    "note" TEXT,
    "ship_name" TEXT,
    "ship_phone" TEXT,
    "ship_address" TEXT,
    "ship_city" TEXT,
    "ship_state" TEXT,
    "ship_pincode" TEXT,
    "courier" TEXT,
    "tracking_number" TEXT,
    "tracking_url" TEXT,
    "decline_reason" TEXT,
    "approved_at" TIMESTAMP(3),
    "packed_at" TIMESTAMP(3),
    "shipped_at" TIMESTAMP(3),
    "delivered_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "packing_kit_requests_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "packing_kit_requests_seller_id_idx" ON "packing_kit_requests"("seller_id");
CREATE INDEX IF NOT EXISTS "packing_kit_requests_status_idx" ON "packing_kit_requests"("status");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'packing_kit_requests_seller_id_fkey') THEN
    ALTER TABLE "packing_kit_requests" ADD CONSTRAINT "packing_kit_requests_seller_id_fkey"
      FOREIGN KEY ("seller_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- Sellers who already pressed "Claim packing kit" become starter-kit orders
-- waiting to be shipped, sent to their pickup address.
INSERT INTO "packing_kit_requests"
  ("seller_id", "kind", "status", "items", "ship_name", "ship_phone", "ship_address",
   "ship_city", "ship_state", "ship_pincode", "approved_at", "created_at", "updated_at")
SELECT sp."user_id", 'starter', 'approved',
       '["Branded packing tape","Shipping mailers","Thank-you cards"]'::jsonb,
       COALESCE(sp."pickup_contact_name", sp."seller_name", sp."business_name"),
       COALESCE(sp."pickup_phone", sp."seller_phone"),
       sp."pickup_address", sp."pickup_city", sp."pickup_state", sp."pickup_pincode",
       COALESCE(sp."packing_kit_requested_at", CURRENT_TIMESTAMP),
       COALESCE(sp."packing_kit_requested_at", CURRENT_TIMESTAMP),
       CURRENT_TIMESTAMP
FROM "seller_profiles" sp
WHERE sp."packing_kit_requested" = true
  AND NOT EXISTS (
    SELECT 1 FROM "packing_kit_requests" k WHERE k."seller_id" = sp."user_id" AND k."kind" = 'starter'
  );