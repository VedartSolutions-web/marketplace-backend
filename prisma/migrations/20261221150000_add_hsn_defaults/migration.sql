-- Add seller default HSN mapping safely.
ALTER TABLE "seller_profiles"
ADD COLUMN IF NOT EXISTS "hsn_defaults"
JSONB NOT NULL DEFAULT '{}'::jsonb;