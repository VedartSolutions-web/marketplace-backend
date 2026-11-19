-- Courier tracking number and carrier, saved when lines are marked shipped.
ALTER TABLE "order_items" ADD COLUMN "tracking_number" TEXT;
ALTER TABLE "order_items" ADD COLUMN "tracking_carrier" TEXT;
