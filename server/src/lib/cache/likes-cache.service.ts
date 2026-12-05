import { eq, and, sql, inArray } from "drizzle-orm";
import { db } from "../../db";
import { redis } from "../../db/redis";
import { songs, albums, songLikes, albumLikes, artistProfiles } from "../../db/schema";
import { cacheKeys } from "./keys";
import { cacheManager } from "./cache-manager";
import { presavesCacheService } from "./presaves-cache.service";
import { removePinForUser } from "../library-pins";

const EMPTY_SENTINEL = "__EMPTY__";
const USER_LIKES_TTL_SEC = 86400; // 24 hours

export class LikesCacheService {
  /**
   * Retrieves a user's full set of liked song IDs.
   * If not cached in Redis, hydrates from PostgreSQL and seeds Redis with a 24-hour TTL.
   */
  async getUserLikedSongIds(userId: string): Promise<Set<string>> {
    const key = cacheKeys.social.userLikedSongs(userId);

    try {
      const exists = await redis.exists(key);
      if (exists) {
        const members = await redis.smembers(key);
        return new Set(members.filter((id) => id !== EMPTY_SENTINEL));
      }
    } catch (err) {
      console.warn(`[LikesCacheService] Redis read failed for ${key}:`, err);
    }

    // Cache miss: Load from PostgreSQL
    const rows = await db
      .select({ songId: songLikes.songId })
      .from(songLikes)
      .where(eq(songLikes.userId, userId));

    const songIds = rows.map((r) => r.songId);

    try {
      if (songIds.length > 0) {
        await redis.sadd(key, ...songIds);
      } else {
        await redis.sadd(key, EMPTY_SENTINEL);
      }
      await redis.expire(key, USER_LIKES_TTL_SEC);
    } catch (err) {
      console.warn(`[LikesCacheService] Redis hydration failed for ${key}:`, err);
    }

    return new Set(songIds);
  }

  /**
   * Fast 0.2ms membership check using Redis SISMEMBER.
   */
  async isSongLiked(userId: string | null | undefined, songId: string): Promise<boolean> {
    if (!userId || !songId) return false;
    const likedSet = await this.getUserLikedSongIds(userId);
    return likedSet.has(songId);
  }

  /**
   * High-Performance Song List Enrichment using Redis SMISMEMBER.
   * Attaches `isLiked: true/false` to each song in O(1) time without SQL joins.
   */
  async enrichSongsWithLikes<T extends { id: string }>(
    userId: string | null | undefined,
    songsList: T[]
  ): Promise<(T & { isLiked: boolean })[]> {
    if (!userId || songsList.length === 0) {
      return songsList.map((s) => ({ ...s, isLiked: false }));
    }

    const key = cacheKeys.social.userLikedSongs(userId);

    try {
      // Ensure Redis set is populated
      const exists = await redis.exists(key);
      if (!exists) {
        await this.getUserLikedSongIds(userId);
      }

      const songIds = songsList.map((s) => s.id);
      const results = await redis.smismember(key, ...songIds);

      return songsList.map((song, idx) => ({
        ...song,
        isLiked: Boolean(results[idx]),
      }));
    } catch (err) {
      // Fallback in case of Redis connection hiccup: query DB directly
      console.warn(`[LikesCacheService] Falling back to DB for enrichSongsWithLikes:`, err);
      const rows = await db
        .select({ songId: songLikes.songId })
        .from(songLikes)
        .where(
          and(
            eq(songLikes.userId, userId),
            inArray(songLikes.songId, songsList.map((s) => s.id))
          )
        );
      const dbLikedIds = new Set(rows.map((r) => r.songId));
      return songsList.map((s) => ({ ...s, isLiked: dbLikedIds.has(s.id) }));
    }
  }

  /**
   * Retrieves a user's full set of liked album IDs.
   */
  async getUserLikedAlbumIds(userId: string): Promise<Set<string>> {
    const key = cacheKeys.social.userLikedAlbums(userId);

    try {
      const exists = await redis.exists(key);
      if (exists) {
        const members = await redis.smembers(key);
        return new Set(members.filter((id) => id !== EMPTY_SENTINEL));
      }
    } catch (err) {
      console.warn(`[LikesCacheService] Redis read failed for ${key}:`, err);
    }

    const rows = await db
      .select({ albumId: albumLikes.albumId })
      .from(albumLikes)
      .where(eq(albumLikes.userId, userId));

    const albumIds = rows.map((r) => r.albumId);

    try {
      if (albumIds.length > 0) {
        await redis.sadd(key, ...albumIds);
      } else {
        await redis.sadd(key, EMPTY_SENTINEL);
      }
      await redis.expire(key, USER_LIKES_TTL_SEC);
    } catch (err) {
      console.warn(`[LikesCacheService] Redis hydration failed for ${key}:`, err);
    }

    return new Set(albumIds);
  }

  /**
   * Fast check if an album is liked by a user.
   */
  async isAlbumLiked(userId: string | null | undefined, albumId: string): Promise<boolean> {
    if (!userId || !albumId) return false;
    const likedSet = await this.getUserLikedAlbumIds(userId);
    if (likedSet.has(albumId)) return true;
    return await presavesCacheService.isAlbumPreSaved(userId, albumId);
  }

  /**
   * High-Performance Album List Enrichment using Redis SMISMEMBER.
   */
  async enrichAlbumsWithLikes<T extends { id: string }>(
    userId: string | null | undefined,
    albumsList: T[]
  ): Promise<(T & { isLiked: boolean })[]> {
    if (!userId || albumsList.length === 0) {
      return albumsList.map((a) => ({ ...a, isLiked: false }));
    }

    const key = cacheKeys.social.userLikedAlbums(userId);

    try {
      const exists = await redis.exists(key);
      if (!exists) {
        await this.getUserLikedAlbumIds(userId);
      }

      const albumIds = albumsList.map((a) => a.id);
      const results = await redis.smismember(key, ...albumIds);

      return albumsList.map((album, idx) => ({
        ...album,
        isLiked: Boolean(results[idx]),
      }));
    } catch {
      const likedSet = await this.getUserLikedAlbumIds(userId);
      return albumsList.map((a) => ({ ...a, isLiked: likedSet.has(a.id) }));
    }
  }

  /**
   * Toggles a song like using the Hybrid Durability Pattern:
   * 1. 100% ACID Durable Write to PostgreSQL `song_likes` table.
   * 2. Instant in-memory update to Redis user liked set (`SADD` / `SREM`).
   * 3. Invalidates cached public song JSON.
   */
  async toggleSongLike(
    userId: string,
    songId: string
  ): Promise<{ liked: boolean; likesCount: number }> {
    const [song] = await db
      .select({
        id: songs.id,
        albumId: songs.albumId,
        albumStatus: albums.status,
        scheduledReleaseAt: albums.scheduledReleaseAt,
        artistUserId: artistProfiles.userId,
      })
      .from(songs)
      .leftJoin(albums, eq(songs.albumId, albums.id))
      .leftJoin(artistProfiles, eq(albums.artistId, artistProfiles.id))
      .where(and(eq(songs.id, songId), sql`${songs.deletedAt} IS NULL`))
      .limit(1);

    if (!song) {
      throw new Error("Song not found");
    }

    const isSongUnreleased =
      song.albumStatus === "SCHEDULED" &&
      song.scheduledReleaseAt &&
      new Date(song.scheduledReleaseAt).getTime() > Date.now();

    if (isSongUnreleased) {
      if (song.albumId) {
        const isPreSaved = await presavesCacheService.isAlbumPreSaved(userId, song.albumId);
        if (isPreSaved) {
          const res = await presavesCacheService.removePreSave(userId, song.albumId);
          return {
            liked: false,
            likesCount: res.preSavesCount,
          };
        } else {
          const res = await presavesCacheService.preSaveAlbum(userId, song.albumId);
          return {
            liked: true,
            likesCount: res.preSavesCount,
          };
        }
      }
    }

    const { liked, finalLikesCount } = await db.transaction(async (tx) => {
      // Serialize concurrent toggles for the same (userId, songId)
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`like_song:${userId}:${songId}`}, 0))`
      );

      const deleted = await tx
        .delete(songLikes)
        .where(and(eq(songLikes.userId, userId), eq(songLikes.songId, songId)))
        .returning({ songId: songLikes.songId });

      if (deleted.length > 0) {
        const [updated] = await tx
          .update(songs)
          .set({ likesCount: sql`GREATEST(0, ${songs.likesCount} - 1)` })
          .where(eq(songs.id, songId))
          .returning({ likesCount: songs.likesCount });

        return {
          liked: false,
          finalLikesCount: updated?.likesCount ?? 0,
        };
      }

      const inserted = await tx
        .insert(songLikes)
        .values({ userId, songId })
        .onConflictDoNothing()
        .returning({ songId: songLikes.songId });

      if (inserted.length > 0) {
        const [updated] = await tx
          .update(songs)
          .set({ likesCount: sql`${songs.likesCount} + 1` })
          .where(eq(songs.id, songId))
          .returning({ likesCount: songs.likesCount });

        return {
          liked: true,
          finalLikesCount: updated?.likesCount ?? 1,
        };
      }

      const [existingSong] = await tx
        .select({ likesCount: songs.likesCount })
        .from(songs)
        .where(eq(songs.id, songId))
        .limit(1);

      return {
        liked: true,
        finalLikesCount: existingSong?.likesCount ?? 1,
      };
    });

    // Update Redis set & invalidate caches strictly AFTER DB commit
    const key = cacheKeys.social.userLikedSongs(userId);
    try {
      const exists = await redis.exists(key);
      if (exists) {
        if (liked) {
          await redis.srem(key, EMPTY_SENTINEL);
          await redis.sadd(key, songId);
        } else {
          await redis.srem(key, songId);
        }
        await redis.expire(key, USER_LIKES_TTL_SEC);
      } else {
        await this.getUserLikedSongIds(userId);
      }
    } catch (err) {
      console.warn(`[LikesCacheService] Redis set update failed for ${key}:`, err);
    }

    await cacheManager.invalidateSong({
      id: songId,
      albumId: song.albumId,
    });
    await cacheManager.invalidateUserLibrary(userId);

    return {
      liked,
      likesCount: finalLikesCount,
    };
  }

  /**
   * Toggles an album like using the Hybrid Durability Pattern.
   */
  async toggleAlbumLike(
    userId: string,
    albumId: string
  ): Promise<{ liked: boolean; likesCount: number }> {
    const [album] = await db
      .select({
        id: albums.id,
        slug: albums.slug,
        artistId: albums.artistId,
        status: albums.status,
        scheduledReleaseAt: albums.scheduledReleaseAt,
        artistUserId: artistProfiles.userId,
      })
      .from(albums)
      .leftJoin(artistProfiles, eq(albums.artistId, artistProfiles.id))
      .where(and(eq(albums.id, albumId), sql`${albums.deletedAt} IS NULL`))
      .limit(1);

    if (!album) {
      throw new Error("Album not found");
    }

    const isAlbumUnreleased =
      album.status === "SCHEDULED" &&
      album.scheduledReleaseAt &&
      new Date(album.scheduledReleaseAt).getTime() > Date.now();

    if (isAlbumUnreleased) {
      const isPreSaved = await presavesCacheService.isAlbumPreSaved(userId, albumId);
      if (isPreSaved) {
        const res = await presavesCacheService.removePreSave(userId, albumId);
        return {
          liked: false,
          likesCount: res.preSavesCount,
        };
      } else {
        const res = await presavesCacheService.preSaveAlbum(userId, albumId);
        return {
          liked: true,
          likesCount: res.preSavesCount,
        };
      }
    }

    const result = await db.transaction(async (tx) => {
      // Serialize concurrent toggles for the same (userId, albumId)
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`like_album:${userId}:${albumId}`}, 0))`
      );

      const deleted = await tx
        .delete(albumLikes)
        .where(and(eq(albumLikes.userId, userId), eq(albumLikes.albumId, albumId)))
        .returning({ albumId: albumLikes.albumId });

      if (deleted.length > 0) {
        const [updated] = await tx
          .update(albums)
          .set({ likesCount: sql`GREATEST(0, ${albums.likesCount} - 1)` })
          .where(eq(albums.id, albumId))
          .returning({ likesCount: albums.likesCount });

        return {
          liked: false,
          likesCount: updated?.likesCount ?? 0,
        };
      }

      const inserted = await tx
        .insert(albumLikes)
        .values({ userId, albumId })
        .onConflictDoNothing()
        .returning({ albumId: albumLikes.albumId });

      if (inserted.length > 0) {
        const [updated] = await tx
          .update(albums)
          .set({ likesCount: sql`${albums.likesCount} + 1` })
          .where(eq(albums.id, albumId))
          .returning({ likesCount: albums.likesCount });

        return {
          liked: true,
          likesCount: updated?.likesCount ?? 1,
        };
      }

      const [existingAlbum] = await tx
        .select({ likesCount: albums.likesCount })
        .from(albums)
        .where(eq(albums.id, albumId))
        .limit(1);

      return {
        liked: true,
        likesCount: existingAlbum?.likesCount ?? 1,
      };
    });

    // Update Redis Set & invalidate album cache strictly AFTER DB commit
    const key = cacheKeys.social.userLikedAlbums(userId);
    try {
      const exists = await redis.exists(key);
      if (exists) {
        if (result.liked) {
          await redis.srem(key, EMPTY_SENTINEL);
          await redis.sadd(key, albumId);
        } else {
          await redis.srem(key, albumId);
        }
        await redis.expire(key, USER_LIKES_TTL_SEC);
      } else {
        await this.getUserLikedAlbumIds(userId);
      }
    } catch (err) {
      console.warn(`[LikesCacheService] Redis set update failed for ${key}:`, err);
    }

    await cacheManager.invalidateAlbum({
      id: album.id,
      slug: album.slug,
      artistId: album.artistId,
    });

    if (!result.liked) {
      await removePinForUser(userId, "ALBUM", albumId);
    }
    await cacheManager.invalidateUserLibrary(userId);

    return result;
  }
}

export const likesCacheService = new LikesCacheService();
