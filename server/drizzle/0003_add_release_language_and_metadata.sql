ALTER TABLE "albums" ADD COLUMN IF NOT EXISTS "language" varchar(10);
ALTER TABLE "albums" ADD COLUMN IF NOT EXISTS "is_instrumental" boolean DEFAULT false NOT NULL;
ALTER TABLE "albums" ADD COLUMN IF NOT EXISTS "is_explicit" boolean DEFAULT false NOT NULL;
ALTER TABLE "albums" ADD COLUMN IF NOT EXISTS "record_label" varchar(150);
ALTER TABLE "albums" ADD COLUMN IF NOT EXISTS "copyright_line" varchar(255);
ALTER TABLE "albums" ADD COLUMN IF NOT EXISTS "upc" varchar(30);

ALTER TABLE "songs" ADD COLUMN IF NOT EXISTS "language" varchar(10);
ALTER TABLE "songs" ADD COLUMN IF NOT EXISTS "is_instrumental" boolean DEFAULT false NOT NULL;
ALTER TABLE "songs" ADD COLUMN IF NOT EXISTS "isrc" varchar(20);

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "preferred_languages" jsonb DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS "idx_albums_language" ON "albums" ("language");
CREATE INDEX IF NOT EXISTS "idx_albums_is_explicit" ON "albums" ("is_explicit");
CREATE INDEX IF NOT EXISTS "idx_songs_language" ON "songs" ("language");
