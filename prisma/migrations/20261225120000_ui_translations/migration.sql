-- Saved translations for the panel's language switcher. Safe to run again.
CREATE TABLE IF NOT EXISTS "ui_translations" (
    "id" SERIAL NOT NULL,
    "lang" TEXT NOT NULL,
    "source_hash" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ui_translations_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "ui_translations_lang_source_hash_key" ON "ui_translations"("lang", "source_hash");