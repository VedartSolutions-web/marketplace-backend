-- Admin can reject a seller product with a reason. Safe to run again.
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "rejected_at" TIMESTAMP(3);
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "rejection_reason" TEXT;