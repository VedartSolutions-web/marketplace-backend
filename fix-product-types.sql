-- One-off fix: brings the database up to date for HSN codes, shipping partners and product types.
-- Safe to run more than once. Run from the backend folder:
--   npx prisma db execute --file fix-product-types.sql --schema prisma/schema.prisma

-- From 20261221072826_hsn_flow (HSN codes)
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "hsn_code" TEXT;
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "hsn_description" TEXT;
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "hsn_defaults" JSONB NOT NULL DEFAULT '{}';
CREATE TABLE IF NOT EXISTS "hsn_codes" (
    "id" SERIAL NOT NULL,
    "code" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "gst_rate" DECIMAL(5,2) NOT NULL,
    "seller_id" INTEGER,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "hsn_codes_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "hsn_codes_code_idx" ON "hsn_codes"("code");
CREATE INDEX IF NOT EXISTS "hsn_codes_seller_id_idx" ON "hsn_codes"("seller_id");
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'hsn_codes_seller_id_fkey') THEN
    ALTER TABLE "hsn_codes" ADD CONSTRAINT "hsn_codes_seller_id_fkey" FOREIGN KEY ("seller_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- Seller shipping partner + tracking API credentials (secret is encrypted by the app).
-- IF NOT EXISTS: safe on databases where some columns were already added (e.g. by db push).
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "shipping_partner" TEXT;
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "shipping_partner_name" TEXT;
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "shipping_api_email" TEXT;
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "shipping_api_secret" TEXT;
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "shipping_api_verified_at" TIMESTAMP(3);
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "shipping_api_error" TEXT;

-- Product types: each carries an HSN code and GST rate for products in a category.
-- Safe to re-run: skips tables, columns and rows that already exist.
CREATE TABLE IF NOT EXISTS "product_types" (
    "id" SERIAL NOT NULL,
    "category_id" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "hsn_code" TEXT NOT NULL,
    "gst_rate" DECIMAL(5,2) NOT NULL,
    "price_limit" DECIMAL(12,2),
    "gst_rate_above" DECIMAL(5,2),
    "note" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_types_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "product_types_category_id_name_key" ON "product_types"("category_id", "name");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'product_types_category_id_fkey') THEN
    ALTER TABLE "product_types" ADD CONSTRAINT "product_types_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- Products remember which type they were listed as.
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "product_type_id" INTEGER;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'products_product_type_id_fkey') THEN
    ALTER TABLE "products" ADD CONSTRAINT "products_product_type_id_fkey" FOREIGN KEY ("product_type_id") REFERENCES "product_types"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- Product types a seller has said they sell (shown first when adding products).
ALTER TABLE "seller_profiles" ADD COLUMN IF NOT EXISTS "product_type_ids" JSONB NOT NULL DEFAULT '[]';

-- Starter list (GST 2.0 rates, from 22 Sep 2025), added to the categories whose
-- names match: Home Decor, Jewellery, Art & Collectibles, Baby & Kids Decor,
-- Kitchen & Dining. Edit it in Admin -> HSN & product types.
INSERT INTO "product_types" ("category_id", "name", "hsn_code", "gst_rate", "price_limit", "gst_rate_above", "note", "sort_order")
SELECT c."id", v.name, v.hsn, v.rate, v.price_limit, v.rate_above, v.note, v.sort_order
FROM (VALUES
  ('homedecor', 'Handcrafted candles', '3406', 5, NULL, NULL, NULL, 1),
  ('homedecor', 'Agarbatti, dhoop & incense', '3307', 5, NULL, NULL, NULL, 2),
  ('homedecor', 'Wooden carved decor & showpieces', '4420', 5, NULL, NULL, 'Handcrafted items', 3),
  ('homedecor', 'Wooden photo frames', '4414', 5, NULL, NULL, NULL, 4),
  ('homedecor', 'Ornamental framed mirrors', '7009', 5, NULL, NULL, 'Handcrafted items', 5),
  ('homedecor', 'Ceramic & terracotta showpieces', '6913', 5, NULL, NULL, NULL, 6),
  ('homedecor', 'Brass & metal decor / showpieces', '8306', 5, NULL, NULL, 'Handcrafted items', 7),
  ('homedecor', 'Handcrafted lamps & lanterns', '9405', 5, NULL, NULL, 'Handcrafted items', 8),
  ('homedecor', 'Electric lamps & light fittings', '9405', 18, NULL, NULL, NULL, 9),
  ('homedecor', 'Wall clocks', '9105', 18, NULL, NULL, NULL, 10),
  ('homedecor', 'Glass vases & glass decor', '7013', 18, NULL, NULL, NULL, 11),
  ('homedecor', 'Cushion covers & soft furnishings', '6304', 5, 2500, 18, '5% up to ₹2,500 per piece, 18% above', 12),
  ('homedecor', 'Curtains', '6303', 5, 2500, 18, '5% up to ₹2,500 per piece, 18% above', 13),
  ('homedecor', 'Carpets, rugs & dhurries', '5702', 5, NULL, NULL, NULL, 14),
  ('jewellery', 'Gold jewellery', '7113', 3, NULL, NULL, NULL, 1),
  ('jewellery', 'Silver jewellery', '7113', 3, NULL, NULL, NULL, 2),
  ('jewellery', 'Imitation / artificial jewellery', '7117', 3, NULL, NULL, NULL, 3),
  ('jewellery', 'Jewellery boxes & pouches', '4202', 5, NULL, NULL, 'Handcrafted items', 4),
  ('artcollectibles', 'Hand paintings', '9701', 5, NULL, NULL, NULL, 1),
  ('artcollectibles', 'Original sculptures', '9703', 5, NULL, NULL, NULL, 2),
  ('artcollectibles', 'Metal idols & statues', '8306', 5, NULL, NULL, 'Handcrafted items', 3),
  ('artcollectibles', 'Stone carved idols & art', '6802', 5, NULL, NULL, 'Handcrafted items', 4),
  ('artcollectibles', 'Handmade paper art', '4802', 5, NULL, NULL, NULL, 5),
  ('artcollectibles', 'Collectors'' pieces & antiques', '9705', 5, NULL, NULL, NULL, 6),
  ('babykidsdecor', 'Wooden, metal & fabric toys / dolls', '9503', 5, NULL, NULL, NULL, 1),
  ('babykidsdecor', 'Soft toys & plush', '9503', 5, NULL, NULL, 'Non-electronic toys', 2),
  ('babykidsdecor', 'Baby bedding & quilts', '6302', 5, 2500, 18, '5% up to ₹2,500 per piece, 18% above', 3),
  ('babykidsdecor', 'Kids furniture (wood / metal)', '9403', 18, NULL, NULL, NULL, 4),
  ('babykidsdecor', 'Bamboo & cane furniture', '9403', 5, NULL, NULL, 'Wholly bamboo, cane or rattan', 5),
  ('kitchendining', 'Steel utensils & cookware', '7323', 5, NULL, NULL, NULL, 1),
  ('kitchendining', 'Copper & brass utensils', '7418', 5, NULL, NULL, NULL, 2),
  ('kitchendining', 'Aluminium cookware', '7615', 5, NULL, NULL, NULL, 3),
  ('kitchendining', 'Porcelain & bone china dinnerware', '6911', 5, NULL, NULL, NULL, 4),
  ('kitchendining', 'Ceramic & stoneware dinnerware', '6912', 5, NULL, NULL, NULL, 5),
  ('kitchendining', 'Clay & terracotta kitchenware', '6912', 5, NULL, NULL, NULL, 6),
  ('kitchendining', 'Wooden kitchenware & serveware', '4419', 5, NULL, NULL, NULL, 7),
  ('kitchendining', 'Glassware', '7013', 18, NULL, NULL, NULL, 8),
  ('kitchendining', 'Plastic & melamine kitchenware', '3924', 18, NULL, NULL, NULL, 9),
  ('kitchendining', 'Table & kitchen linen', '6302', 5, 2500, 18, '5% up to ₹2,500 per piece, 18% above', 10)
) AS v(category_key, name, hsn, rate, price_limit, rate_above, note, sort_order)
JOIN "categories" c
  ON replace(regexp_replace(translate(lower(c."name"), 'éèêëáàâä', 'eeeeaaaa'), '[^a-z]', '', 'g'), 'jewelry', 'jewellery') = v.category_key
ON CONFLICT ("category_id", "name") DO NOTHING;