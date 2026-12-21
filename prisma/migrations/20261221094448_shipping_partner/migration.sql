-- AlterTable
ALTER TABLE "seller_profiles" ADD COLUMN     "shipping_api_email" TEXT,
ADD COLUMN     "shipping_api_error" TEXT,
ADD COLUMN     "shipping_api_secret" TEXT,
ADD COLUMN     "shipping_api_verified_at" TIMESTAMP(3),
ADD COLUMN     "shipping_partner" TEXT,
ADD COLUMN     "shipping_partner_name" TEXT;
