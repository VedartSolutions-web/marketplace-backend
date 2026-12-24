-- Seller banners for mechitrakar.com (admin approves). Safe to run again.
CREATE TABLE IF NOT EXISTS "banners" (
    "id" SERIAL NOT NULL,
    "seller_id" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "subtitle" TEXT,
    "image_path" TEXT NOT NULL,
    "mobile_image_path" TEXT,
    "link_url" TEXT,
    "placement" TEXT NOT NULL DEFAULT 'store',
    "collection_handle" TEXT,
    "collection_title" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "rejection_reason" TEXT,
    "starts_at" TIMESTAMP(3),
    "ends_at" TIMESTAMP(3),
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "reviewed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "banners_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "banners_status_placement_idx" ON "banners"("status", "placement");
CREATE INDEX IF NOT EXISTS "banners_seller_id_idx" ON "banners"("seller_id");
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'banners_seller_id_fkey') THEN
    ALTER TABLE "banners" ADD CONSTRAINT "banners_seller_id_fkey"
      FOREIGN KEY ("seller_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;