-- Package size on products + sellers' saved dimensions. Safe to run again.
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "length_cm" DECIMAL(8,1);
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "width_cm" DECIMAL(8,1);
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "height_cm" DECIMAL(8,1);

CREATE TABLE IF NOT EXISTS "package_presets" (
    "id" SERIAL NOT NULL,
    "seller_id" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "length_cm" DECIMAL(8,1) NOT NULL,
    "width_cm" DECIMAL(8,1) NOT NULL,
    "height_cm" DECIMAL(8,1) NOT NULL,
    "weight_grams" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "package_presets_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "package_presets_seller_id_name_key" ON "package_presets"("seller_id", "name");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'package_presets_seller_id_fkey') THEN
    ALTER TABLE "package_presets" ADD CONSTRAINT "package_presets_seller_id_fkey"
      FOREIGN KEY ("seller_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;