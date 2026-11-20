-- AlterTable
ALTER TABLE "products" ADD COLUMN     "metafields" JSONB,
ADD COLUMN     "option_names" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "option_values" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- CreateIndex
CREATE INDEX "products_seller_id_handle_idx" ON "products"("seller_id", "handle");
