import { randomUUID } from "crypto";
import { redis } from "../../db/redis";
import { cacheKeys } from "./keys";

const NOT_FOUND_SENTINEL = "__GROOVY_NOT_FOUND__";
const DEFAULT_TTL_SECONDS = 600; // 10 minutes
const USER_REC_VERSION_TTL_SEC = 7 * 24 * 60 * 60;
const STAMPEDE_BACKOFF_MS = [50, 75, 100, 150, 200, 250, 300, 375];

const RELEASE_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

export class CacheManager {
  /**
   * Retrieves an item from Redis and deserializes it from JSON.
   */
  async get<T>(key: string): Promise<T | null> {
    try {
      const raw = await redis.get(key);
      if (!raw) return null;
      if (raw === NOT_FOUND_SENTINEL) return null;
      return JSON.parse(raw) as T;
    } catch (err) {
      console.warn(`[CacheManager] Failed to get key "${key}":`, err);
      return null;
    }
  }

  /**
   * Serializes an item to JSON and stores it in Redis with a TTL.
   */
  async set<T>(key: string, value: T, ttlSeconds = DEFAULT_TTL_SECONDS): Promise<void> {
    try {
      const serialized = JSON.stringify(value);
      if (ttlSeconds > 0) {
        await redis.set(key, serialized, "EX", ttlSeconds);
      } else {
        await redis.set(key, serialized);
      }
    } catch (err) {
      console.warn(`[CacheManager] Failed to set key "${key}":`, err);
    }
  }

  /**
   * Standard Cache-Aside pattern with Single-Flight Stampede (Mutex Lock) Protection.
   *
   * If the key is cached, returns immediately.
   * If cache misses:
   * 1. Attempts to acquire a 5-second distributed mutex lock in Redis.
   * 2. If acquired, invokes fetcher(), stores in Redis, and unlocks.
   * 3. If lock was already held by a concurrent request, waits 50ms and re-reads from Redis.
   */
  async getOrSet<T>(
    key: string,
    fetcher: () => Promise<T | null>,
    ttlSeconds = DEFAULT_TTL_SECONDS
  ): Promise<T | null> {
    // 1. Check existing cache (or negative sentinel)
    try {
      const raw = await redis.get(key);
      if (raw === NOT_FOUND_SENTINEL) return null;
      if (raw !== null) return JSON.parse(raw) as T;
    } catch (err) {
      console.warn(`[CacheManager] Failed to get key "${key}":`, err);
    }

    // 2. Single-Flight Mutex Lock with unique ownership token
    const lockKey = `lock:${key}`;
    const lockToken = randomUUID();
    let lockAcquired = false;

    try {
      const lockRes = await redis.set(lockKey, lockToken, "EX", 10, "NX");
      lockAcquired = lockRes === "OK";
    } catch {
      // If Redis lock fails, continue and execute fetcher directly
    }

    if (!lockAcquired) {
      // Poll Redis with backoff until the lock holder finishes populating the cache
      for (const waitMs of STAMPEDE_BACKOFF_MS) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        try {
          const raw = await redis.get(key);
          if (raw === NOT_FOUND_SENTINEL) return null;
          if (raw !== null) return JSON.parse(raw) as T;
        } catch {
          break;
        }
      }
    }

    try {
      const fresh = await fetcher();

      if (fresh !== null && fresh !== undefined) {
        await this.set(key, fresh, ttlSeconds);
      } else {
        // Negative Caching: Cache missing values for 30s to prevent penetration attacks
        await redis.set(key, NOT_FOUND_SENTINEL, "EX", 30).catch(() => {});
      }

      return fresh;
    } finally {
      if (lockAcquired) {
        await redis.eval(RELEASE_LOCK_LUA, 1, lockKey, lockToken).catch(() => {});
      }
    }
  }

  /**
   * Deletes one or more cache keys from Redis safely.
   */
  async invalidate(...keys: (string | null | undefined)[]): Promise<number> {
    const validKeys = keys.filter((k): k is string => Boolean(k && k.trim()));
    if (validKeys.length === 0) return 0;

    try {
      return await redis.del(...validKeys);
    } catch (err) {
      console.warn(`[CacheManager] Invalidation error on keys:`, validKeys, err);
      return 0;
    }
  }

  // =========================================================================
  // COMPOUND ENTITY INVALIDATORS (Eliminates dual-slug / orphan cache bugs)
  // =========================================================================

  /**
   * Atomically invalidates an album by ID, vanity slug, and clears parent artist album tags.
   */
  async invalidateAlbum(input: {
    id: string;
    slug?: string | null;
    artistId?: string | null;
  }): Promise<void> {
    const keysToDelete: string[] = [cacheKeys.catalog.album(input.id)];

    if (input.slug) {
      keysToDelete.push(cacheKeys.catalog.albumSlug(input.slug));
    }

    if (input.artistId) {
      keysToDelete.push(
        cacheKeys.catalog.artist(input.artistId),
        cacheKeys.catalog.artistAlbumsTag(input.artistId),
        cacheKeys.catalog.artistOverview(input.artistId)
      );
    }

    await this.invalidate(...keysToDelete);
    await this.invalidateVisitorRecommendations();
  }

  /**
   * Atomically invalidates a song and its parent album.
   */
  async invalidateSong(input: {
    id: string;
    albumId?: string | null;
    albumSlug?: string | null;
    artistId?: string | null;
  }): Promise<void> {
    const keysToDelete: string[] = [cacheKeys.catalog.song(input.id)];

    if (input.albumId) {
      keysToDelete.push(cacheKeys.catalog.album(input.albumId));
    }
    if (input.albumSlug) {
      keysToDelete.push(cacheKeys.catalog.albumSlug(input.albumSlug));
    }
    if (input.artistId) {
      keysToDelete.push(
        cacheKeys.catalog.artist(input.artistId),
        cacheKeys.catalog.artistOverview(input.artistId)
      );
    }

    await this.invalidate(...keysToDelete);
  }

  /**
   * Atomically invalidates an artist by ID and vanity slug.
   */
  async invalidateArtist(input: {
    id: string;
    slug?: string | null;
  }): Promise<void> {
    const keysToDelete: string[] = [
      cacheKeys.catalog.artist(input.id),
      cacheKeys.catalog.artistOverview(input.id),
    ];

    if (input.slug) {
      keysToDelete.push(
        cacheKeys.catalog.artistSlug(input.slug),
        cacheKeys.catalog.artistOverviewSlug(input.slug)
      );
    }

    await this.invalidate(...keysToDelete);
  }

  /**
   * Invalidates the authenticated user's own composite profile (GET /auth/me).
   * Call after any write that changes the identity, preferences, subscription or
   * artist pointer that endpoint reports.
   */
  async invalidateSelfProfile(userId: string): Promise<void> {
    await this.invalidate(cacheKeys.profile.self(userId));
  }

  /**
   * Invalidates the owner's own artist view (GET /artists/me). The composite
   * profile is dropped too, because it embeds stageName, slug and verified.
   */
  async invalidateSelfArtist(userId: string): Promise<void> {
    await this.invalidate(
      cacheKeys.profile.selfArtist(userId),
      cacheKeys.profile.self(userId)
    );
  }

  /**
   * Invalidates consolidated `/library/me` caches for one or more users.
   */
  async invalidateUserLibrary(
    ...userIds: Array<string | null | undefined>
  ): Promise<void> {
    const uniqueIds = Array.from(
      new Set(userIds.filter((id): id is string => Boolean(id && id.trim())))
    );
    if (uniqueIds.length === 0) return;

    await this.invalidate(...uniqueIds.map((id) => cacheKeys.library.me(id)));
  }

  /**
   * Clears a user's cached liked songs and albums sets.
   */
  async invalidateUserLikes(userId: string): Promise<void> {
    await this.invalidate(
      cacheKeys.social.userLikedSongs(userId),
      cacheKeys.social.userLikedAlbums(userId)
    );
  }

  /**
   * Scans and non-blockingly unlinks all keys matching a specific pattern.
   */
  async invalidatePattern(pattern: string): Promise<void> {
    try {
      let cursor = "0";
      do {
        const [nextCursor, keys] = await redis.scan(
          cursor,
          "MATCH",
          pattern,
          "COUNT",
          100
        );
        cursor = nextCursor;
        if (keys.length > 0) {
          await redis.unlink(...keys);
        }
      } while (cursor !== "0");
    } catch (err) {
      console.warn(
        `[CacheManager] Failed to scan & unlink pattern "${pattern}":`,
        err
      );
    }
  }

  /**
   * Returns current global discovery feed cache version (O(1) key versioning).
   */
  async getGlobalFeedVersion(): Promise<string> {
    try {
      const v = await redis.get(cacheKeys.recommendations.globalVersion());
      return v ?? "0";
    } catch {
      return "0";
    }
  }

  /**
   * Returns composite recommendation version tag ("<globalVer>" or "<globalVer>_<userVer>").
   */
  async getRecVersionTag(userId?: string | null): Promise<string> {
    try {
      if (!userId) {
        return await this.getGlobalFeedVersion();
      }
      const [globalVer, userVer] = await redis.mget(
        cacheKeys.recommendations.globalVersion(),
        cacheKeys.recommendations.userVersion(userId)
      );
      return `${globalVer ?? "0"}_${userVer ?? "0"}`;
    } catch {
      return userId ? "0_0" : "0";
    }
  }

  /**
   * Invalidates visitor recommendations and unauthenticated discovery shelves in O(1).
   */
  async invalidateVisitorRecommendations(): Promise<void> {
    await this.invalidateGlobalDiscoveryFeeds();
  }

  /**
   * Invalidates personalized recommendation and home feed shelves for a specific user in O(1).
   */
  async invalidateRecommendationsForUser(userId: string): Promise<void> {
    try {
      const key = cacheKeys.recommendations.userVersion(userId);
      await redis.incr(key);
      await redis.expire(key, USER_REC_VERSION_TTL_SEC);
    } catch (err) {
      console.warn(`[CacheManager] Failed to bump user rec version for ${userId}:`, err);
    }
  }

  /**
   * Invalidates global discovery & feed caches across the platform in O(1) without SCAN loops
   * (covering home, new_rel, radar, hits, for_you, heavy_rot, mixes, similar artists, etc.).
   */
  async invalidateGlobalDiscoveryFeeds(): Promise<void> {
    try {
      await redis.incr(cacheKeys.recommendations.globalVersion());
    } catch (err) {
      console.warn("[CacheManager] Failed to bump global discovery feed version:", err);
    }
  }
}

export const cacheManager = new CacheManager();
