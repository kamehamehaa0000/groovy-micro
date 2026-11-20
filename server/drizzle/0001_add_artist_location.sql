ALTER TABLE "artist_profiles" ADD COLUMN IF NOT EXISTS "country" varchar(100);--> statement-breakpoint
ALTER TABLE "artist_profiles" ADD COLUMN IF NOT EXISTS "state" varchar(100);--> statement-breakpoint
ALTER TABLE "artist_profiles" ADD COLUMN IF NOT EXISTS "city" varchar(100);
