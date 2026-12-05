CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS "idx_songs_title_trgm" ON "songs" USING gin ("title" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_songs_slug_trgm" ON "songs" USING gin ("slug" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_albums_title_trgm" ON "albums" USING gin ("title" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_artist_profiles_stage_name_trgm" ON "artist_profiles" USING gin ("stage_name" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_artist_profiles_slug_trgm" ON "artist_profiles" USING gin ("slug" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_playlists_title_trgm" ON "playlists" USING gin ("title" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_users_display_name_trgm" ON "users" USING gin ("display_name" gin_trgm_ops);
