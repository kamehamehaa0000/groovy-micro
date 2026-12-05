import { ilike, or, and, isNull, desc, count, sql, eq, lte } from "drizzle-orm";
import { db } from "../../db";
import { redis } from "../../db/redis";
import { cacheKeys } from "../../lib/cache/keys";
import { isPublicLiveAlbumCondition } from "../../lib/visibility";
import {
  songs,
  albums,
  artistProfiles,
  playlists,
  playlistSongs,
  users,
} from "../../db/schema";
import type {
  SearchQuery,
  GlobalSearchResponse,
  SearchSongItem,
  SearchAlbumItem,
  SearchArtistItem,
  SearchPlaylistItem,
  SearchUserItem,
  TopSearchResult,
} from "./search.schemas";

export class SearchService {
  async search(
    input: SearchQuery,
    _requesterId?: string
  ): Promise<GlobalSearchResponse> {
    const rawQuery = input.q.trim();
    const cleanQuery = rawQuery.replace(/^#+/, "").trim();
    if (!cleanQuery) {
      return {
        query: rawQuery,
        topResult: null,
        songs: [],
        albums: [],
        artists: [],
        playlists: [],
        users: [],
      };
    }
    const limit = input.limit || 5;
    const type = input.type || "all";
    const pattern = `%${cleanQuery}%`;
    const normalizedQuery = cleanQuery.toLowerCase().replace(/\s+/g, " ");
    const canUseGlobalCache =
      !_requesterId &&
      normalizedQuery.length >= 2 &&
      normalizedQuery.length <= 40 &&
      limit <= 10;
    const searchCacheKey = canUseGlobalCache
      ? cacheKeys.search.global(type, limit, normalizedQuery)
      : null;

    if (searchCacheKey) {
      const cachedRaw = await redis.get(searchCacheKey).catch(() => null);
      if (cachedRaw) {
        try {
          return JSON.parse(cachedRaw) as GlobalSearchResponse;
        } catch {
          // Fall through to DB on corrupt cache payload
        }
      }
    }

    const searchAll = type === "all";
    const shouldSearchSongs = searchAll || type === "songs";
    const shouldSearchAlbums = searchAll || type === "albums";
    const shouldSearchArtists = searchAll || type === "artists";
    const shouldSearchPlaylists = searchAll || type === "playlists";
    const shouldSearchUsers = searchAll || type === "users";

    let includePersonal = false;
    if (_requesterId) {
      const cacheKey = cacheKeys.users.lockerSearchPref(_requesterId);
      const cached = await redis.get(cacheKey).catch(() => null);
      if (cached !== null) {
        includePersonal = cached === "1";
      } else {
        const [userRecord] = await db
          .select({ lockerIncludeInSearch: users.lockerIncludeInSearch })
          .from(users)
          .where(eq(users.id, _requesterId))
          .limit(1);

        includePersonal = userRecord?.lockerIncludeInSearch ?? true;
        await redis
          .set(cacheKey, includePersonal ? "1" : "0", "EX", 3600)
          .catch(() => null);
      }
    }

    const [
      songsRows,
      albumsRows,
      artistsRows,
      playlistsRows,
      usersRows,
    ] = await Promise.all([
      // 1. Songs Query
      shouldSearchSongs
        ? db
            .select({
              id: songs.id,
              title: songs.title,
              slug: songs.slug,
              durationSeconds: songs.durationSeconds,
              audioUrl: songs.audioUrl,
              coverImageUrl: sql<string | null>`COALESCE(${songs.coverImageUrl}, ${albums.coverImageUrl})`,
              isExplicit: songs.isExplicit,
              artistId: songs.artistId,
              artistName: artistProfiles.stageName,
              artistSlug: artistProfiles.slug,
              albumId: songs.albumId,
              albumTitle: albums.title,
              playsCount: songs.playsCount,
              scope: songs.scope,
              primaryGenre: songs.primaryGenre,
              subGenre: songs.subGenre,
              tags: songs.tags,
            })
            .from(songs)
            .innerJoin(artistProfiles, eq(songs.artistId, artistProfiles.id))
            .leftJoin(albums, eq(songs.albumId, albums.id))
            .where(
              and(
                isNull(songs.deletedAt),
                includePersonal && _requesterId
                  ? or(
                      and(
                        eq(songs.scope, "GLOBAL"),
                        eq(songs.processingStatus, "READY"),
                        or(
                          isNull(songs.albumId),
                          isPublicLiveAlbumCondition(),
                          and(
                            isNull(albums.deletedAt),
                            eq(albums.scope, "GLOBAL"),
                            eq(artistProfiles.userId, _requesterId)
                          )
                        )
                      ),
                      and(
                        eq(songs.scope, "PERSONAL"),
                        eq(songs.uploaderUserId, _requesterId)
                      )
                    )
                  : and(
                      eq(songs.scope, "GLOBAL"),
                      eq(songs.processingStatus, "READY"),
                      or(
                        isNull(songs.albumId),
                        isPublicLiveAlbumCondition(),
                        _requesterId
                          ? and(
                              isNull(albums.deletedAt),
                              eq(albums.scope, "GLOBAL"),
                              eq(artistProfiles.userId, _requesterId)
                            )
                          : sql`FALSE`
                      )
                    ),
                or(
                  ilike(songs.title, pattern),
                  ilike(artistProfiles.stageName, pattern),
                  ilike(songs.slug, pattern),
                  ilike(songs.primaryGenre, pattern),
                  ilike(songs.subGenre, pattern),
                  ilike(songs.genre, pattern),
                  ilike(albums.primaryGenre, pattern),
                  ilike(albums.subGenre, pattern),
                  ilike(albums.genre, pattern),
                  sql`${songs.tags}::text ILIKE ${pattern}`,
                  sql`${songs.moods}::text ILIKE ${pattern}`,
                  sql`${albums.tags}::text ILIKE ${pattern}`,
                  sql`${albums.moods}::text ILIKE ${pattern}`
                )
              )
            )
            .orderBy(desc(songs.playsCount))
            .limit(limit)
        : Promise.resolve([]),

      // 2. Albums Query
      shouldSearchAlbums
        ? db
            .select({
              id: albums.id,
              title: albums.title,
              slug: albums.slug,
              coverImageUrl: albums.coverImageUrl,
              albumType: albums.albumType,
              releaseDate: albums.releaseDate,
              artistId: albums.artistId,
              artistName: artistProfiles.stageName,
              artistSlug: artistProfiles.slug,
              likesCount: albums.likesCount,
              scope: albums.scope,
              primaryGenre: albums.primaryGenre,
              subGenre: albums.subGenre,
              tags: albums.tags,
            })
            .from(albums)
            .innerJoin(artistProfiles, eq(albums.artistId, artistProfiles.id))
            .where(
              and(
                isNull(albums.deletedAt),
                includePersonal && _requesterId
                  ? or(
                      and(
                        eq(albums.scope, "GLOBAL"),
                        eq(albums.visibility, "PUBLIC"),
                        or(
                          eq(albums.status, "PUBLISHED"),
                          and(
                            eq(albums.status, "SCHEDULED"),
                            lte(albums.scheduledReleaseAt, sql`NOW()`)
                          ),
                          eq(artistProfiles.userId, _requesterId)
                        )
                      ),
                      and(
                        eq(albums.scope, "PERSONAL"),
                        eq(albums.uploaderUserId, _requesterId)
                      )
                    )
                  : and(
                      eq(albums.scope, "GLOBAL"),
                      eq(albums.visibility, "PUBLIC"),
                      or(
                        eq(albums.status, "PUBLISHED"),
                        and(
                          eq(albums.status, "SCHEDULED"),
                          lte(albums.scheduledReleaseAt, sql`NOW()`)
                        ),
                        _requesterId
                          ? eq(artistProfiles.userId, _requesterId)
                          : sql`FALSE`
                      )
                    ),
                or(
                  ilike(albums.title, pattern),
                  ilike(artistProfiles.stageName, pattern),
                  ilike(albums.slug, pattern),
                  ilike(albums.primaryGenre, pattern),
                  ilike(albums.subGenre, pattern),
                  ilike(albums.genre, pattern),
                  sql`${albums.tags}::text ILIKE ${pattern}`,
                  sql`${albums.moods}::text ILIKE ${pattern}`
                )
              )
            )
            .orderBy(desc(albums.likesCount))
            .limit(limit)
        : Promise.resolve([]),

      // 3. Artists Query
      shouldSearchArtists
        ? db
            .select({
              id: artistProfiles.id,
              stageName: artistProfiles.stageName,
              slug: artistProfiles.slug,
              avatarUrl: sql<string | null>`coalesce(${artistProfiles.avatarUrl}, ${users.avatarUrl})`,
              bannerUrl: artistProfiles.bannerUrl,
              verified: artistProfiles.verified,
              monthlyListeners: artistProfiles.monthlyListeners,
              scope: artistProfiles.scope,
            })
            .from(artistProfiles)
            .leftJoin(users, eq(artistProfiles.userId, users.id))
            .where(
              and(
                includePersonal && _requesterId
                  ? or(
                      and(
                        eq(artistProfiles.scope, "GLOBAL"),
                        eq(users.isActive, true)
                      ),
                      and(
                        eq(artistProfiles.scope, "PERSONAL"),
                        eq(artistProfiles.ownerUserId, _requesterId)
                      )
                    )
                  : and(
                      eq(artistProfiles.scope, "GLOBAL"),
                      eq(users.isActive, true)
                    ),
                or(
                  ilike(artistProfiles.stageName, pattern),
                  ilike(artistProfiles.slug, pattern),
                  ilike(artistProfiles.bio, pattern),
                  sql`EXISTS (
                    SELECT 1 FROM albums
                    WHERE albums.artist_id = ${artistProfiles.id}
                      AND albums.deleted_at IS NULL
                      AND albums.scope = 'GLOBAL'
                      AND albums.visibility = 'PUBLIC'
                      AND (
                        albums.status = 'PUBLISHED'
                        OR (
                          albums.status = 'SCHEDULED'
                          AND albums.scheduled_release_at <= NOW()
                        )
                      )
                      AND (
                        albums.primary_genre ILIKE ${pattern}
                        OR albums.sub_genre ILIKE ${pattern}
                        OR albums.genre ILIKE ${pattern}
                        OR albums.tags::text ILIKE ${pattern}
                        OR albums.moods::text ILIKE ${pattern}
                      )
                  )`
                )
              )
            )
            .orderBy(
              desc(artistProfiles.verified),
              desc(artistProfiles.monthlyListeners)
            )
            .limit(limit)
        : Promise.resolve([]),

      // 4. Playlists Query
      shouldSearchPlaylists
        ? db
            .select({
              id: playlists.id,
              title: playlists.title,
              description: playlists.description,
              coverImageUrl: playlists.coverImageUrl,
              savesCount: playlists.savesCount,
              ownerId: playlists.ownerId,
              ownerName: users.displayName,
              tracksCount: sql<number>`(SELECT count(*)::int FROM playlist_songs WHERE playlist_songs.playlist_id = ${playlists.id})`,
            })
            .from(playlists)
            .innerJoin(users, eq(playlists.ownerId, users.id))
            .where(
              and(
                eq(playlists.visibility, "PUBLIC"),
                or(
                  ilike(playlists.title, pattern),
                  ilike(playlists.description, pattern)
                )
              )
            )
            .orderBy(desc(playlists.savesCount))
            .limit(limit)
        : Promise.resolve([]),

      // 5. Users Query
      shouldSearchUsers
        ? db
            .select({
              id: users.id,
              displayName: users.displayName,
              avatarUrl: users.avatarUrl,
              role: users.role,
              isPrivateAccount: users.isPrivateAccount,
            })
            .from(users)
            .where(
              and(
                eq(users.isActive, true),
                ilike(users.displayName, pattern)
              )
            )
            .orderBy(desc(users.createdAt))
            .limit(limit)
        : Promise.resolve([]),
    ]);

    const mappedSongs: SearchSongItem[] = (songsRows as any[]).map((s) => ({
      ...s,
      playsCount: Number(s.playsCount || 0),
      isPersonal: s.scope === "PERSONAL",
    }));

    const mappedAlbums: SearchAlbumItem[] = (albumsRows as any[]).map((a) => ({
      ...a,
      isReleased: true,
      likesCount: Number(a.likesCount || 0),
      isPersonal: a.scope === "PERSONAL",
    }));

    const mappedArtists: SearchArtistItem[] = (artistsRows as any[]).map((a) => ({
      ...a,
      monthlyListeners: Number(a.monthlyListeners || 0),
      isPersonal: a.scope === "PERSONAL",
    }));

    const mappedPlaylists: SearchPlaylistItem[] = (playlistsRows as any[]).map((p) => ({
      ...p,
      savesCount: Number(p.savesCount || 0),
      tracksCount: Number(p.tracksCount || 0),
    }));

    const mappedUsers: SearchUserItem[] = usersRows as any[];

    // Determine Top Result
    let topResult: TopSearchResult | null = null;
    const lowerQuery = cleanQuery.toLowerCase();

    // Priority 1: Exact Artist Match
    const exactArtist = mappedArtists.find(
      (a) => a.stageName.toLowerCase() === lowerQuery
    );
    if (exactArtist) {
      topResult = { type: "artist", item: exactArtist };
    }

    // Priority 2: Exact Song Match
    if (!topResult) {
      const exactSong = mappedSongs.find(
        (s) => s.title.toLowerCase() === lowerQuery
      );
      if (exactSong) {
        topResult = { type: "song", item: exactSong };
      }
    }

    // Priority 3: Exact Album Match
    if (!topResult) {
      const exactAlbum = mappedAlbums.find(
        (a) => a.title.toLowerCase() === lowerQuery
      );
      if (exactAlbum) {
        topResult = { type: "album", item: exactAlbum };
      }
    }

    // Priority 4: Exact Playlist Match
    if (!topResult) {
      const exactPlaylist = mappedPlaylists.find(
        (p) => p.title.toLowerCase() === lowerQuery
      );
      if (exactPlaylist) {
        topResult = { type: "playlist", item: exactPlaylist };
      }
    }

    // Priority 5: Fallback to highest ranked first entity
    if (!topResult) {
      if (mappedArtists.length > 0) {
        topResult = { type: "artist", item: mappedArtists[0] };
      } else if (mappedSongs.length > 0) {
        topResult = { type: "song", item: mappedSongs[0] };
      } else if (mappedAlbums.length > 0) {
        topResult = { type: "album", item: mappedAlbums[0] };
      } else if (mappedPlaylists.length > 0) {
        topResult = { type: "playlist", item: mappedPlaylists[0] };
      } else if (mappedUsers.length > 0) {
        topResult = { type: "user", item: mappedUsers[0] };
      }
    }

    const response: GlobalSearchResponse = {
      query: rawQuery,
      topResult,
      songs: mappedSongs,
      albums: mappedAlbums,
      artists: mappedArtists,
      playlists: mappedPlaylists,
      users: mappedUsers,
    };

    if (searchCacheKey) {
      const totalHits =
        mappedSongs.length +
        mappedAlbums.length +
        mappedArtists.length +
        mappedPlaylists.length +
        mappedUsers.length;
      if (totalHits > 0) {
        await redis
          .set(searchCacheKey, JSON.stringify(response), "EX", 45)
          .catch(() => null);
      }
    }

    return response;
  }
}
