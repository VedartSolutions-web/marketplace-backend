-- Vendor invitations sent by admins. Safe to run more than once.
CREATE TABLE IF NOT EXISTS "vendor_invites" (
    "id" SERIAL NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT,
    "business_name" TEXT,
    "message" TEXT,
    "token_hash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "expires_at" TIMESTAMP(3) NOT NULL,
    "sent_count" INTEGER NOT NULL DEFAULT 1,
    "last_sent_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "invited_by_id" INTEGER,
    "accepted_user_id" INTEGER,
    "accepted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "vendor_invites_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "vendor_invites_token_hash_key" ON "vendor_invites"("token_hash");
CREATE INDEX IF NOT EXISTS "vendor_invites_email_idx" ON "vendor_invites"("email");
CREATE INDEX IF NOT EXISTS "vendor_invites_status_idx" ON "vendor_invites"("status");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'vendor_invites_invited_by_id_fkey') THEN
    ALTER TABLE "vendor_invites" ADD CONSTRAINT "vendor_invites_invited_by_id_fkey"
      FOREIGN KEY ("invited_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'vendor_invites_accepted_user_id_fkey') THEN
    ALTER TABLE "vendor_invites" ADD CONSTRAINT "vendor_invites_accepted_user_id_fkey"
      FOREIGN KEY ("accepted_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;