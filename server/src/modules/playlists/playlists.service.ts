import { eq, and, sql, desc, asc, inArray, ilike, or, isNull } from "drizzle-orm";
import crypto from "crypto";
import { db } from "../../db";
import { redis } from "../../db/redis";
import {
  playlists,
  playlistSongs,
  playlistCollaborators,
  userLibraryPlaylists,
  users,
  songs,
  albums,
  artistProfiles,
  type Playlist,
} from "../../db/schema";
import { playlistsCacheService, likesCacheService, cacheKeys, cacheManager, EMPTY_SENTINEL } from "../../lib/cache";
import { isSongAddableToPlaylist } from "../../lib/visibility";
import { removePinsForItem } from "../../lib/library-pins";
import type {
  CreatePlaylistInput,
  UpdatePlaylistInput,
  SearchPlaylistsQuery,
} from "./playlists.schemas";

export interface EnrichedPlaylistTrack {
  id: string;
  entryId: string;
  playlistId: string;
  position: number;
  addedAt: Date;
  addedByUserId: string;
  addedByDisplayName: string;
  addedByAvatarUrl: string | null;
  songId: string;
  title: string;
  slug: string;
  durationSeconds: number;
  audioUrl: string | null;
  hlsManifestUrl: string | null;
  isExplicit: boolean;
  coverImageUrl: string | null;
  albumId: string | null;
  albumTitle: string | null;
  albumCoverUrl: string | null;
  artistId: string;
  artistStageName: string;
  artistSlug: string;
  artistVerified: boolean;
  scope?: "GLOBAL" | "PERSONAL";
  uploaderUserId?: string | null;
  isLiked?: boolean;
  isStreamable?: boolean;
  scheduledReleaseAt?: Date | string | null;
  song?: any;
}

export interface PlaylistDetail {
  id: string;
  ownerId: string;
  ownerDisplayName: string;
  ownerAvatarUrl: string | null;
  title: string;
  description: string | null;
  coverImageUrl: string | null;
  mosaicCoverUrls: string[];
  mosaicCovers?: string[];
  visibility: "PUBLIC" | "UNLISTED" | "PRIVATE";
  isPublic: boolean;
  isCollaborative: boolean;
  collaborationToken: string | null;
  allowDuplicates: boolean;
  allowComments: boolean;
  savesCount: number;
  isSaved: boolean;
  isOwner: boolean;
  isCollaborator: boolean;
  tracksCount: number;
  totalDurationSeconds: number;
  tracks: EnrichedPlaylistTrack[];
  collaborators: any[];
  createdAt: Date;
  updatedAt: Date;
}

export interface PlaylistSummary {
  id: string;
  ownerId: string;
  ownerDisplayName: string;
  ownerAvatarUrl: string | null;
  title: string;
  description: string | null;
  coverImageUrl: string | null;
  mosaicCoverUrls: string[];
  visibility: "PUBLIC" | "UNLISTED" | "PRIVATE";
  isPublic: boolean;
  isCollaborative: boolean;
  allowDuplicates: boolean;
  savesCount: number;
  isSaved: boolean;
  tracksCount: number;
  /** Present when `getUserPlaylists` is called with `forSongIds`. */
  containsCount?: number;
  containsAll?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** Lean payload for the public playlist directory. */
export interface PublicPlaylistSummary {
  id: string;
  ownerDisplayName: string;
  title: string;
  coverImageUrl: string | null;
  mosaicCoverUrls: string[];
  tracksCount: number;
  isSaved: boolean;
}

export class PlaylistsService {
  private generateToken(prefix: string): string {
    return `${prefix}_${crypto.randomBytes(16).toString("hex")}`;
  }

  // =========================================================================
  // 1. CREATE & INITIALIZE
  // =========================================================================

  async createPlaylist(userId: string, input: CreatePlaylistInput): Promise<Playlist> {
    const visibility = input.visibility || "PUBLIC";
    const shareToken = visibility === "UNLISTED" ? this.generateToken("share") : null;

    const createdPlaylist = await db.transaction(async (tx) => {
      const [newPlaylist] = await tx
        .insert(playlists)
        .values({
          ownerId: userId,
          title: input.title,
          description: input.description ?? null,
          coverImageUrl: input.coverImageUrl ?? null,
          visibility,
          isPublic: visibility === "PUBLIC",
          isCollaborative: false,
          shareToken,
          collaborationToken: null,
          allowDuplicates: input.allowDuplicates ?? false,
          allowComments: input.allowComments ?? true,
          savesCount: 1,
        })
        .returning();

      // Automatically save playlist into creator's library
      await tx.insert(userLibraryPlaylists).values({
        userId,
        playlistId: newPlaylist.id,
      });

      if (input.initialSongIds && input.initialSongIds.length > 0) {
        // Validate song IDs exist and are released or owned by the creator
        const validSongs = await tx
          .select({
            id: songs.id,
            scope: songs.scope,
            uploaderUserId: songs.uploaderUserId,
            albumId: songs.albumId,
            albumStatus: albums.status,
            albumScheduledReleaseAt: albums.scheduledReleaseAt,
            artistUserId: artistProfiles.userId,
          })
          .from(songs)
          .innerJoin(artistProfiles, eq(songs.artistId, artistProfiles.id))
          .leftJoin(albums, eq(songs.albumId, albums.id))
          .where(and(inArray(songs.id, input.initialSongIds), isNull(songs.deletedAt)));

        const now = Date.now();
        const hasPersonalTrack = validSongs.some((s) => s.scope === "PERSONAL");
        if (hasPersonalTrack && visibility !== "PRIVATE") {
          throw new Error("Personal collection tracks can only be added to private playlists");
        }

        const addableSongs = validSongs.filter((s) => {
          if (s.scope === "PERSONAL") {
            return s.uploaderUserId === userId && visibility === "PRIVATE";
          }
          const isOwner = s.artistUserId === userId;
          const isLive =
            !s.albumId ||
            s.albumStatus === "PUBLISHED" ||
            (s.albumStatus === "SCHEDULED" &&
              s.albumScheduledReleaseAt &&
              new Date(s.albumScheduledReleaseAt).getTime() <= now);
          return isLive || isOwner;
        });

        const validSongIdSet = new Set(addableSongs.map((s) => s.id));
        const toAdd = input.allowDuplicates
          ? input.initialSongIds.filter((id) => validSongIdSet.has(id))
          : Array.from(new Set(input.initialSongIds.filter((id) => validSongIdSet.has(id))));

        if (toAdd.length > 0) {
          const rows = toAdd.map((songId, index) => ({
            playlistId: newPlaylist.id,
            songId,
            addedByUserId: userId,
            position: index,
          }));
          await tx.insert(playlistSongs).values(rows);
        }
      }

      return newPlaylist;
    });

    // Sync Redis Set for fast sync and 0ms checks
    const key = cacheKeys.social.userSavedPlaylists(userId);
    try {
      await redis.srem(key, EMPTY_SENTINEL);
      await redis.sadd(key, createdPlaylist.id);
      await redis.expire(key, 86400 * 7);
    } catch (err) {
      console.warn(`[PlaylistsService] Redis SADD failed for created playlist save:`, err);
    }

    await cacheManager.invalidateUserLibrary(userId);
    return createdPlaylist;
  }

  // =========================================================================
  // 2. READ & DETAIL (WITH MOSAIC COVERS & PERMISSIONS)
  // =========================================================================

  async getPlaylistById(
    playlistId: string,
    currentUserId?: string,
    shareToken?: string,
    collabToken?: string,
    trackSlice?: { offset?: number; limit?: number }
  ): Promise<PlaylistDetail> {
    const cachedData = await cacheManager.getOrSet(
      cacheKeys.social.playlist(playlistId),
      async () => {
        const [playlist] = await db
          .select({
            id: playlists.id,
            ownerId: playlists.ownerId,
            ownerDisplayName: users.displayName,
            ownerAvatarUrl: users.avatarUrl,
            title: playlists.title,
            description: playlists.description,
            coverImageUrl: playlists.coverImageUrl,
            visibility: playlists.visibility,
            isPublic: playlists.isPublic,
            isCollaborative: playlists.isCollaborative,
            shareToken: playlists.shareToken,
            collaborationToken: playlists.collaborationToken,
            allowDuplicates: playlists.allowDuplicates,
            allowComments: playlists.allowComments,
            savesCount: playlists.savesCount,
            createdAt: playlists.createdAt,
            updatedAt: playlists.updatedAt,
          })
          .from(playlists)
          .innerJoin(users, eq(playlists.ownerId, users.id))
          .where(eq(playlists.id, playlistId))
          .limit(1);

        if (!playlist) return null;

        const trackRows = await db
          .select({
            entryId: playlistSongs.id,
            position: playlistSongs.position,
            addedAt: playlistSongs.addedAt,
            addedByUserId: playlistSongs.addedByUserId,
            addedByDisplayName: users.displayName,
            addedByAvatarUrl: users.avatarUrl,
            songId: songs.id,
            title: songs.title,
            slug: songs.slug,
            durationSeconds: songs.durationSeconds,
            audioUrl: songs.audioUrl,
            hlsManifestUrl: songs.hlsManifestUrl,
            isExplicit: songs.isExplicit,
            songCoverUrl: songs.coverImageUrl,
            scope: songs.scope,
            uploaderUserId: songs.uploaderUserId,
            albumId: albums.id,
            albumTitle: albums.title,
            albumCoverUrl: albums.coverImageUrl,
            albumScope: albums.scope,
            albumStatus: albums.status,
            albumVisibility: albums.visibility,
            albumScheduledReleaseAt: albums.scheduledReleaseAt,
            albumDeletedAt: albums.deletedAt,
            artistId: artistProfiles.id,
            artistUserId: artistProfiles.userId,
            artistStageName: artistProfiles.stageName,
            artistSlug: artistProfiles.slug,
            artistVerified: artistProfiles.verified,
          })
          .from(playlistSongs)
          .innerJoin(songs, eq(playlistSongs.songId, songs.id))
          .innerJoin(artistProfiles, eq(songs.artistId, artistProfiles.id))
          .leftJoin(albums, eq(songs.albumId, albums.id))
          .innerJoin(users, eq(playlistSongs.addedByUserId, users.id))
          .where(and(eq(playlistSongs.playlistId, playlistId), isNull(songs.deletedAt)))
          .orderBy(asc(playlistSongs.position));

        let collaborators: any[] = [];
        if (playlist.isCollaborative) {
          try {
            collaborators = await this.listCollaboratorsInternal(playlistId);
          } catch (err) {
            collaborators = [];
          }
        }

        return { playlist, trackRows, collaborators };
      },
      3600
    );

    if (!cachedData || !cachedData.playlist) {
      throw new Error("Playlist not found");
    }

    const { playlist, trackRows, collaborators } = cachedData;

    const isOwner = currentUserId === playlist.ownerId;
    const isCollaborator =
      !isOwner && !!currentUserId
        ? (collaborators ?? []).some((c: any) => c.userId === currentUserId)
        : false;

    const hasValidCollabToken = !!(
      playlist.isCollaborative &&
      playlist.collaborationToken &&
      collabToken &&
      playlist.collaborationToken === collabToken
    );

    // Permission Enforcement
    if (playlist.visibility === "PRIVATE" && !isOwner && !isCollaborator && !hasValidCollabToken) {
      throw new Error("This playlist is private");
    }

    if (playlist.visibility === "UNLISTED" && !isOwner && !isCollaborator && !hasValidCollabToken) {
      if (!shareToken || shareToken !== playlist.shareToken) {
        throw new Error("Invalid or missing share link token for unlisted playlist");
      }
    }

    // Construct enriched tracklist with release status & visibility gating
    const now = Date.now();
    const visibleTrackRows = trackRows.filter((row: any) => {
      if (row.scope === "PERSONAL") {
        return !!(currentUserId && row.uploaderUserId === currentUserId);
      }
      const isArtistOwner = !!(currentUserId && row.artistUserId === currentUserId);
      if (row.albumId && !isArtistOwner) {
        if (row.albumDeletedAt || row.albumScope !== "GLOBAL") {
          return false;
        }
        if (row.albumStatus === "DRAFT" || row.albumVisibility === "PRIVATE") {
          return false;
        }
      }
      return true;
    });

    const tracks: EnrichedPlaylistTrack[] = visibleTrackRows.map((row: any) => {
      const isArtistOwner = !!(currentUserId && row.artistUserId === currentUserId);
      const isPersonalOwner = !!(currentUserId && row.uploaderUserId === currentUserId);

      let isStreamable = false;
      let isLive = false;
      if (row.scope === "PERSONAL") {
        isStreamable = isPersonalOwner;
      } else {
        isLive =
          !row.albumId ||
          row.albumStatus === "PUBLISHED" ||
          (row.albumStatus === "SCHEDULED" &&
            row.albumScheduledReleaseAt &&
            new Date(row.albumScheduledReleaseAt).getTime() <= now);
        isStreamable = isLive || isArtistOwner;
      }

      const coverUrl = row.songCoverUrl || row.albumCoverUrl;
      const scheduledRelease = !isLive && row.albumScheduledReleaseAt ? row.albumScheduledReleaseAt : null;

      const songObj = {
        id: row.songId,
        title: row.title,
        slug: row.slug,
        durationSeconds: row.durationSeconds,
        audioUrl: isStreamable ? row.audioUrl : null,
        hlsManifestUrl: isStreamable ? row.hlsManifestUrl : null,
        isExplicit: row.isExplicit,
        coverImageUrl: coverUrl,
        albumId: row.albumId,
        albumTitle: row.albumTitle,
        albumCoverUrl: row.albumCoverUrl,
        artistId: row.artistId,
        artistStageName: row.artistStageName,
        artistSlug: row.artistSlug,
        artistVerified: row.artistVerified,
        scope: row.scope,
        uploaderUserId: row.uploaderUserId,
        isStreamable,
        scheduledReleaseAt: scheduledRelease,
        isLiked: false,
      };

      return {
        id: row.entryId,
        entryId: row.entryId,
        playlistId,
        position: row.position,
        addedAt: row.addedAt,
        addedByUserId: row.addedByUserId,
        addedByDisplayName: row.addedByDisplayName,
        addedByAvatarUrl: row.addedByAvatarUrl,
        songId: row.songId,
        title: row.title,
        slug: row.slug,
        durationSeconds: row.durationSeconds,
        audioUrl: isStreamable ? row.audioUrl : null,
        hlsManifestUrl: isStreamable ? row.hlsManifestUrl : null,
        isExplicit: row.isExplicit,
        coverImageUrl: coverUrl,
        albumId: row.albumId,
        albumTitle: row.albumTitle,
        albumCoverUrl: row.albumCoverUrl,
        artistId: row.artistId,
        artistStageName: row.artistStageName,
        artistSlug: row.artistSlug,
        artistVerified: row.artistVerified,
        scope: row.scope,
        uploaderUserId: row.uploaderUserId,
        isStreamable,
        scheduledReleaseAt: scheduledRelease,
        song: songObj,
      };
    });

    const totalTracksCount = tracks.length;
    const mosaicCoverUrls: string[] = [];
    let totalDurationSeconds = 0;
    for (const t of tracks) {
      totalDurationSeconds += t.durationSeconds;
      if (!t.isStreamable || mosaicCoverUrls.length >= 4) continue;
      const cover = t.coverImageUrl || t.albumCoverUrl;
      if (cover && !mosaicCoverUrls.includes(cover)) {
        mosaicCoverUrls.push(cover);
      }
    }

    const sliceStart = Math.max(0, trackSlice?.offset ?? 0);
    const slicedTracks =
      trackSlice?.offset !== undefined || trackSlice?.limit !== undefined
        ? tracks.slice(
            sliceStart,
            trackSlice.limit !== undefined ? sliceStart + trackSlice.limit : undefined
          )
        : tracks;

    // Likes and saved state are independent Redis lookups — resolve them together
    // over only the returned tracks slice.
    const [enrichedTracksWithLikes, isSaved] = await Promise.all([
      likesCacheService.enrichSongsWithLikes(
        currentUserId,
        // Only the song IDs are needed; avoids copying the full track payload.
        slicedTracks.map((track) => ({ id: track.songId }))
      ),
      playlistsCacheService.isPlaylistSaved(currentUserId, playlistId),
    ]);

    for (let i = 0; i < slicedTracks.length; i++) {
      const isLiked = enrichedTracksWithLikes[i]?.isLiked ?? false;
      slicedTracks[i].isLiked = isLiked;
      if (slicedTracks[i].song) {
        slicedTracks[i].song.isLiked = isLiked;
      }
    }

    return {
      id: playlist.id,
      ownerId: playlist.ownerId,
      ownerDisplayName: playlist.ownerDisplayName,
      ownerAvatarUrl: playlist.ownerAvatarUrl,
      title: playlist.title,
      description: playlist.description,
      coverImageUrl: playlist.coverImageUrl,
      mosaicCoverUrls,
      mosaicCovers: mosaicCoverUrls,
      visibility: playlist.visibility,
      isPublic: playlist.isPublic,
      isCollaborative: playlist.isCollaborative,
      collaborationToken: isOwner || isCollaborator ? playlist.collaborationToken : null,
      allowDuplicates: playlist.allowDuplicates,
      allowComments: playlist.allowComments,
      savesCount: playlist.savesCount,
      isSaved,
      isOwner,
      isCollaborator,
      tracksCount: totalTracksCount,
      totalDurationSeconds,
      tracks: slicedTracks,
      collaborators,
      createdAt: playlist.createdAt,
      updatedAt: playlist.updatedAt,
    };
  }

  // =========================================================================
  // 3. SEARCH & DISCOVERY (PUBLIC PLAYLISTS)
  // =========================================================================

  /**
   * Batch-fetches up to 4 distinct released mosaic cover URLs per playlist in a
   * single window-function query instead of N correlated nested subqueries.
   */
  private async getPublicPlaylistMosaicMap(
    playlistIds: string[]
  ): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    if (playlistIds.length === 0) return result;

    const mosaicRes = await db.execute<{
      playlist_id: string;
      mosaic_cover_urls: string[];
    }>(sql`
      WITH distinct_covers AS (
        SELECT
          ps.playlist_id,
          COALESCE(s.cover_image_url, a.cover_image_url) AS cover_url,
          MIN(ps.position) AS first_position
        FROM playlist_songs ps
        INNER JOIN songs s ON s.id = ps.song_id
        LEFT JOIN albums a ON a.id = s.album_id
        WHERE ps.playlist_id IN (${sql.join(playlistIds.map((id) => sql`${id}::uuid`), sql`, `)})
          AND s.deleted_at IS NULL
          AND s.scope = 'GLOBAL'
          AND COALESCE(s.cover_image_url, a.cover_image_url) IS NOT NULL
          AND (
            a.id IS NULL
            OR a.status = 'PUBLISHED'
            OR (a.status = 'SCHEDULED' AND a.scheduled_release_at <= NOW())
          )
        GROUP BY ps.playlist_id, COALESCE(s.cover_image_url, a.cover_image_url)
      ),
      ranked_covers AS (
        SELECT
          playlist_id,
          cover_url,
          first_position,
          ROW_NUMBER() OVER (PARTITION BY playlist_id ORDER BY first_position ASC) AS rn
        FROM distinct_covers
      )
      SELECT
        playlist_id,
        array_agg(cover_url ORDER BY first_position ASC) AS mosaic_cover_urls
      FROM ranked_covers
      WHERE rn <= 4
      GROUP BY playlist_id
    `);

    const rows = Array.isArray(mosaicRes) ? mosaicRes : (mosaicRes as any).rows ?? [];
    for (const row of rows) {
      if (row.playlist_id && Array.isArray(row.mosaic_cover_urls)) {
        result.set(row.playlist_id, row.mosaic_cover_urls);
      }
    }
    return result;
  }

  async searchPublicPlaylists(
    params: SearchPlaylistsQuery,
    currentUserId?: string
  ): Promise<{ data: PublicPlaylistSummary[]; total: number; page: number; limit: number }> {
    const { search, sort = "popular", order = "desc", page, limit } = params;
    const isAsc = order === "asc";
    const offset = (page - 1) * limit;

    const conditions = [eq(playlists.visibility, "PUBLIC")];
    if (search && search.trim()) {
      const q = `%${search.trim()}%`;
      conditions.push(or(ilike(playlists.title, q), ilike(playlists.description, q))!);
    }

    const whereClause = and(...conditions);

    const trackCountsSub =
      sort === "tracks"
        ? db
            .select({
              playlistId: playlistSongs.playlistId,
              tracksCount: sql<number>`count(*)::int`.as("tracks_count"),
            })
            .from(playlistSongs)
            .innerJoin(songs, eq(playlistSongs.songId, songs.id))
            .where(and(isNull(songs.deletedAt), eq(songs.scope, "GLOBAL")))
            .groupBy(playlistSongs.playlistId)
            .as("track_counts")
        : null;

    let orderByClause;
    if (sort === "recent") {
      orderByClause = isAsc
        ? [
            asc(playlists.createdAt),
            asc(playlists.savesCount),
            asc(playlists.id),
          ]
        : [
            desc(playlists.createdAt),
            desc(playlists.savesCount),
            desc(playlists.id),
          ];
    } else if (sort === "tracks" && trackCountsSub) {
      const joinedCountExpr = sql<number>`COALESCE(${trackCountsSub.tracksCount}, 0)`;
      orderByClause = isAsc
        ? [
            asc(joinedCountExpr),
            asc(playlists.savesCount),
            asc(playlists.id),
          ]
        : [
            desc(joinedCountExpr),
            desc(playlists.savesCount),
            desc(playlists.id),
          ];
    } else {
      orderByClause = isAsc
        ? [
            asc(playlists.savesCount),
            asc(playlists.createdAt),
            asc(playlists.id),
          ]
        : [
            desc(playlists.savesCount),
            desc(playlists.createdAt),
            desc(playlists.id),
          ];
    }

    const baseListQuery = db
      .select({
        id: playlists.id,
        ownerDisplayName: users.displayName,
        title: playlists.title,
        coverImageUrl: playlists.coverImageUrl,
        ...(trackCountsSub
          ? { tracksCount: sql<number>`COALESCE(${trackCountsSub.tracksCount}, 0)` }
          : {}),
      })
      .from(playlists)
      .innerJoin(users, eq(playlists.ownerId, users.id));

    const orderedListQuery = trackCountsSub
      ? baseListQuery.leftJoin(
          trackCountsSub,
          eq(playlists.id, trackCountsSub.playlistId)
        )
      : baseListQuery;

    const [[countResult], rawPlaylistRows] = await Promise.all([
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(playlists)
        .where(whereClause),
      orderedListQuery
        .where(whereClause)
        .orderBy(...orderByClause)
        .limit(limit)
        .offset(offset),
    ]);

    const playlistIds = rawPlaylistRows.map((r) => r.id);
    const [mosaicMap, countsRows] = await Promise.all([
      this.getPublicPlaylistMosaicMap(playlistIds),
      trackCountsSub || playlistIds.length === 0
        ? Promise.resolve(null)
        : db
            .select({
              playlistId: playlistSongs.playlistId,
              tracksCount: sql<number>`count(*)::int`,
            })
            .from(playlistSongs)
            .innerJoin(songs, eq(playlistSongs.songId, songs.id))
            .where(
              and(
                inArray(playlistSongs.playlistId, playlistIds),
                isNull(songs.deletedAt),
                eq(songs.scope, "GLOBAL")
              )
            )
            .groupBy(playlistSongs.playlistId),
    ]);

    const tracksCountMap = new Map<string, number>();
    if (countsRows) {
      for (const row of countsRows) {
        tracksCountMap.set(row.playlistId, Number(row.tracksCount));
      }
    }

    const playlistRows = rawPlaylistRows.map((row) => ({
      id: row.id,
      ownerDisplayName: row.ownerDisplayName,
      title: row.title,
      coverImageUrl: row.coverImageUrl,
      mosaicCoverUrls: mosaicMap.get(row.id) ?? [],
      tracksCount:
        "tracksCount" in row && row.tracksCount !== undefined
          ? Number(row.tracksCount)
          : (tracksCountMap.get(row.id) ?? 0),
    }));

    const data: PublicPlaylistSummary[] =
      await playlistsCacheService.enrichPlaylistsWithSaves(playlistRows, currentUserId);

    return {
      data,
      total: countResult?.count ?? 0,
      page,
      limit,
    };
  }

  // =========================================================================
  // 4. USER OWNED & USER SAVED PLAYLISTS
  // =========================================================================

  async getUserPlaylists(
    targetUserId: string,
    currentUserId?: string,
    forSongIds: string[] = [],
    pagination?: { page?: number; limit?: number }
  ): Promise<PlaylistSummary[]> {
    const isSelf = targetUserId === currentUserId;
    const conditions = [eq(playlists.ownerId, targetUserId)];
    const safeLimit = Math.min(Math.max(1, pagination?.limit ?? 100), 200);
    const safeOffset = (Math.max(1, pagination?.page ?? 1) - 1) * safeLimit;

    if (!isSelf) {
      conditions.push(eq(playlists.visibility, "PUBLIC"));
    }

    const rows = await db
      .select({
        id: playlists.id,
        ownerId: playlists.ownerId,
        ownerDisplayName: users.displayName,
        ownerAvatarUrl: users.avatarUrl,
        title: playlists.title,
        description: playlists.description,
        coverImageUrl: playlists.coverImageUrl,
        visibility: playlists.visibility,
        isPublic: playlists.isPublic,
        isCollaborative: playlists.isCollaborative,
        allowDuplicates: playlists.allowDuplicates,
        savesCount: playlists.savesCount,
        createdAt: playlists.createdAt,
        updatedAt: playlists.updatedAt,
        tracksCount: sql<number>`count(${songs.id})::int`,
      })
      .from(playlists)
      .innerJoin(users, eq(playlists.ownerId, users.id))
      .leftJoin(playlistSongs, eq(playlists.id, playlistSongs.playlistId))
      .leftJoin(songs, and(eq(playlistSongs.songId, songs.id), isNull(songs.deletedAt)))
      .where(and(...conditions))
      .groupBy(playlists.id, users.displayName, users.avatarUrl)
      .orderBy(desc(playlists.updatedAt))
      .limit(safeLimit)
      .offset(safeOffset);

    const summaries: PlaylistSummary[] = rows.map((r) => ({
      ...r,
      mosaicCoverUrls: [],
      isSaved: false,
    }));

    const enriched = await playlistsCacheService.enrichPlaylistsWithSaves(
      summaries,
      currentUserId
    );

    if (forSongIds.length === 0 || enriched.length === 0) return enriched;

    // One aggregate lookup answers "is this batch already in each playlist?"
    // for every playlist at once — no per-track round-trips.
    const uniqueSongIds = Array.from(new Set(forSongIds));
    const playlistIds = enriched.map((p) => p.id);
    const membershipRows = await db
      .select({
        playlistId: playlistSongs.playlistId,
        matchedCount: sql<number>`count(distinct ${playlistSongs.songId})::int`,
      })
      .from(playlistSongs)
      .where(
        and(
          inArray(playlistSongs.playlistId, playlistIds),
          inArray(playlistSongs.songId, uniqueSongIds)
        )
      )
      .groupBy(playlistSongs.playlistId);

    const matchedByPlaylist = new Map(
      membershipRows.map((row) => [row.playlistId, Number(row.matchedCount)])
    );

    return enriched.map((summary) => {
      const containsCount = matchedByPlaylist.get(summary.id) ?? 0;
      return {
        ...summary,
        containsCount,
        containsAll: containsCount === uniqueSongIds.length,
      };
    });
  }

  async getUserSavedPlaylists(
    userId: string,
    pagination?: { page?: number; limit?: number }
  ): Promise<PlaylistSummary[]> {
    const safeLimit = Math.min(Math.max(1, pagination?.limit ?? 100), 200);
    const safeOffset = (Math.max(1, pagination?.page ?? 1) - 1) * safeLimit;

    const rows = await db
      .select({
        id: playlists.id,
        ownerId: playlists.ownerId,
        ownerDisplayName: users.displayName,
        ownerAvatarUrl: users.avatarUrl,
        title: playlists.title,
        description: playlists.description,
        coverImageUrl: playlists.coverImageUrl,
        visibility: playlists.visibility,
        isPublic: playlists.isPublic,
        isCollaborative: playlists.isCollaborative,
        allowDuplicates: playlists.allowDuplicates,
        savesCount: playlists.savesCount,
        createdAt: playlists.createdAt,
        updatedAt: playlists.updatedAt,
        tracksCount: sql<number>`count(${songs.id})::int`,
      })
      .from(userLibraryPlaylists)
      .innerJoin(playlists, eq(userLibraryPlaylists.playlistId, playlists.id))
      .innerJoin(users, eq(playlists.ownerId, users.id))
      .leftJoin(playlistSongs, eq(playlists.id, playlistSongs.playlistId))
      .leftJoin(songs, and(eq(playlistSongs.songId, songs.id), isNull(songs.deletedAt)))
      .where(eq(userLibraryPlaylists.userId, userId))
      .groupBy(
        playlists.id,
        users.displayName,
        users.avatarUrl,
        userLibraryPlaylists.savedAt
      )
      .orderBy(desc(userLibraryPlaylists.savedAt))
      .limit(safeLimit)
      .offset(safeOffset);

    return rows.map((r) => ({
      ...r,
      mosaicCoverUrls: [],
      isSaved: true,
    }));
  }

  // =========================================================================
  // 5. UPDATE & DELETE PLAYLIST
  // =========================================================================

  async updatePlaylist(
    userId: string,
    playlistId: string,
    input: UpdatePlaylistInput
  ): Promise<Playlist> {
    const [existing] = await db
      .select()
      .from(playlists)
      .where(eq(playlists.id, playlistId))
      .limit(1);

    if (!existing) throw new Error("Playlist not found");
    if (existing.ownerId !== userId) throw new Error("Only the playlist creator can edit metadata");

    if (input.visibility !== undefined && input.visibility !== "PRIVATE") {
      const [personalTrack] = await db
        .select({ id: playlistSongs.id })
        .from(playlistSongs)
        .innerJoin(songs, eq(playlistSongs.songId, songs.id))
        .where(
          and(
            eq(playlistSongs.playlistId, playlistId),
            eq(songs.scope, "PERSONAL"),
            isNull(songs.deletedAt)
          )
        )
        .limit(1);

      if (personalTrack) {
        throw new Error("Cannot make playlist public or unlisted while it contains personal collection tracks");
      }
    }

    let shareToken = existing.shareToken;
    if (input.visibility === "UNLISTED" && !shareToken) {
      shareToken = this.generateToken("share");
    }

    const [updated] = await db
      .update(playlists)
      .set({
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.coverImageUrl !== undefined ? { coverImageUrl: input.coverImageUrl } : {}),
        ...(input.visibility !== undefined
          ? {
              visibility: input.visibility,
              isPublic: input.visibility === "PUBLIC",
              shareToken,
            }
          : {}),
        ...(input.allowDuplicates !== undefined ? { allowDuplicates: input.allowDuplicates } : {}),
        ...(input.allowComments !== undefined ? { allowComments: input.allowComments } : {}),
        updatedAt: new Date(),
      })
      .where(eq(playlists.id, playlistId))
      .returning();

    await playlistsCacheService.invalidatePlaylistCache(playlistId);
    await playlistsCacheService.invalidateLibrariesForPlaylist(playlistId, [existing.ownerId]);
    return updated;
  }

  async deletePlaylist(userId: string, playlistId: string): Promise<void> {
    const [existing] = await db
      .select()
      .from(playlists)
      .where(eq(playlists.id, playlistId))
      .limit(1);

    if (!existing) throw new Error("Playlist not found");
    if (existing.ownerId !== userId) throw new Error("Only the playlist creator can delete it");

    const saverIds = await playlistsCacheService.cleanupUserSavedPlaylists(playlistId);
    await db.delete(playlists).where(eq(playlists.id, playlistId));
    // Drop any pins pointing at the now-deleted playlist, for every user.
    await removePinsForItem("PLAYLIST", playlistId);
    await playlistsCacheService.invalidatePlaylistCache(playlistId);
    await cacheManager.invalidateUserLibrary(existing.ownerId, ...saverIds);
  }

  // =========================================================================
  // 6. TRACKLIST MANAGEMENT (ADD, REMOVE, ATOMIC REORDER)
  // =========================================================================

  async addTracks(
    userId: string,
    playlistId: string,
    songIds: string[]
  ): Promise<{ addedCount: number; skippedCount: number }> {
    const [playlist] = await db
      .select()
      .from(playlists)
      .where(eq(playlists.id, playlistId))
      .limit(1);

    if (!playlist) throw new Error("Playlist not found");

    const isOwner = playlist.ownerId === userId;
    let isCollaborator = false;
    if (!isOwner && playlist.isCollaborative) {
      const [collab] = await db
        .select()
        .from(playlistCollaborators)
        .where(
          and(
            eq(playlistCollaborators.playlistId, playlistId),
            eq(playlistCollaborators.userId, userId)
          )
        )
        .limit(1);
      isCollaborator = !!collab;
    }

    if (!isOwner && !isCollaborator) {
      throw new Error("You do not have permission to add tracks to this playlist");
    }

    // Verify songs exist and are eligible to be added
    const validSongs = await db
      .select({
        id: songs.id,
        scope: songs.scope,
        uploaderUserId: songs.uploaderUserId,
        albumId: songs.albumId,
        albumScope: albums.scope,
        albumStatus: albums.status,
        albumVisibility: albums.visibility,
        albumDeletedAt: albums.deletedAt,
        albumScheduledReleaseAt: albums.scheduledReleaseAt,
        artistUserId: artistProfiles.userId,
      })
      .from(songs)
      .innerJoin(artistProfiles, eq(songs.artistId, artistProfiles.id))
      .leftJoin(albums, eq(songs.albumId, albums.id))
      .where(and(inArray(songs.id, songIds), isNull(songs.deletedAt)));

    const addableSongs = validSongs.filter((s) => {
      if (s.scope === "PERSONAL") {
        return (
          playlist.visibility === "PRIVATE" &&
          !playlist.isCollaborative &&
          isOwner &&
          s.uploaderUserId === userId
        );
      }
      return isSongAddableToPlaylist({
        scope: s.scope,
        albumId: s.albumId,
        albumScope: s.albumScope,
        albumStatus: s.albumStatus,
        albumVisibility: s.albumVisibility,
        albumDeletedAt: s.albumDeletedAt,
        isArtistOwner: s.artistUserId === userId,
      });
    });

    const validSongIdSet = new Set(addableSongs.map((s) => s.id));
    let toAdd = songIds.filter((id) => validSongIdSet.has(id));

    if (toAdd.length === 0) {
      const hasAttemptedPersonal = validSongs.some((s) => s.scope === "PERSONAL");
      if (hasAttemptedPersonal) {
        throw new Error(
          "Personal collection tracks can only be added to private, non-collaborative playlists owned by you"
        );
      }
      throw new Error("No eligible songs found to add");
    }

    // Duplicate check if allowDuplicates is false. Existing tracks (and
    // duplicates within the request) are skipped rather than rejected, so a
    // partial add still succeeds and the client can report what landed.
    let skippedCount = 0;
    if (!playlist.allowDuplicates) {
      const existingEntries = await db
        .select({ songId: playlistSongs.songId })
        .from(playlistSongs)
        .where(eq(playlistSongs.playlistId, playlistId));

      const existingSet = new Set(existingEntries.map((e) => e.songId));
      const seen = new Set<string>();
      toAdd = toAdd.filter((id) => {
        if (existingSet.has(id) || seen.has(id)) {
          skippedCount += 1;
          return false;
        }
        seen.add(id);
        return true;
      });

      if (toAdd.length === 0) {
        return { addedCount: 0, skippedCount };
      }
    }

    // Determine current max position
    const [posRow] = await db
      .select({ maxPos: sql<number>`COALESCE(MAX(${playlistSongs.position}), -1)` })
      .from(playlistSongs)
      .where(eq(playlistSongs.playlistId, playlistId));

    const startPos = (posRow?.maxPos ?? -1) + 1;
    const rows = toAdd.map((songId, idx) => ({
      playlistId,
      songId,
      addedByUserId: userId,
      position: startPos + idx,
    }));

    await db.insert(playlistSongs).values(rows);
    await db.update(playlists).set({ updatedAt: new Date() }).where(eq(playlists.id, playlistId));
    await playlistsCacheService.invalidatePlaylistCache(playlistId);
    await playlistsCacheService.invalidateLibrariesForPlaylist(playlistId, [playlist.ownerId]);

    return { addedCount: toAdd.length, skippedCount };
  }

  /**
   * Removes every entry for the given songs from a playlist.
   *
   * Song-based counterpart to `addTracks`, used by the Add to Playlist sheet
   * to toggle an already-added track off. Owners may remove any entry;
   * collaborators may only remove entries they added themselves.
   */
  async removeTracksBySongIds(
    userId: string,
    playlistId: string,
    songIds: string[]
  ): Promise<{ removedCount: number; skippedCount: number }> {
    const [playlist] = await db
      .select()
      .from(playlists)
      .where(eq(playlists.id, playlistId))
      .limit(1);

    if (!playlist) throw new Error("Playlist not found");

    const isOwner = playlist.ownerId === userId;
    let isCollaborator = false;
    if (!isOwner && playlist.isCollaborative) {
      const [collab] = await db
        .select()
        .from(playlistCollaborators)
        .where(
          and(
            eq(playlistCollaborators.playlistId, playlistId),
            eq(playlistCollaborators.userId, userId)
          )
        )
        .limit(1);
      isCollaborator = !!collab;
    }

    if (!isOwner && !isCollaborator) {
      throw new Error("You do not have permission to remove tracks from this playlist");
    }

    const conditions = [
      eq(playlistSongs.playlistId, playlistId),
      inArray(playlistSongs.songId, songIds),
    ];

    // Collaborators can only remove entries they contributed.
    if (!isOwner) {
      conditions.push(eq(playlistSongs.addedByUserId, userId));
    }

    const removed = await db
      .delete(playlistSongs)
      .where(and(...conditions))
      .returning({ songId: playlistSongs.songId });

    if (removed.length === 0) {
      return { removedCount: 0, skippedCount: songIds.length };
    }

    await db.update(playlists).set({ updatedAt: new Date() }).where(eq(playlists.id, playlistId));
    await playlistsCacheService.invalidatePlaylistCache(playlistId);
    await playlistsCacheService.invalidateLibrariesForPlaylist(playlistId, [playlist.ownerId]);

    const removedSongIds = new Set(removed.map((row) => row.songId));
    return {
      removedCount: removedSongIds.size,
      skippedCount: Math.max(songIds.length - removedSongIds.size, 0),
    };
  }

  async removeTrack(userId: string, playlistId: string, entryId: string): Promise<void> {
    const [playlist] = await db
      .select()
      .from(playlists)
      .where(eq(playlists.id, playlistId))
      .limit(1);

    if (!playlist) throw new Error("Playlist not found");

    const isOwner = playlist.ownerId === userId;
    let isCollaborator = false;
    if (!isOwner && playlist.isCollaborative) {
      const [collab] = await db
        .select()
        .from(playlistCollaborators)
        .where(
          and(
            eq(playlistCollaborators.playlistId, playlistId),
            eq(playlistCollaborators.userId, userId)
          )
        )
        .limit(1);
      isCollaborator = !!collab;
    }

    if (!isOwner && !isCollaborator) {
      throw new Error("You do not have permission to remove tracks from this playlist");
    }

    const [entry] = await db
      .select()
      .from(playlistSongs)
      .where(and(eq(playlistSongs.id, entryId), eq(playlistSongs.playlistId, playlistId)))
      .limit(1);

    if (!entry) throw new Error("Track entry not found in playlist");

    if (!isOwner && isCollaborator) {
      if (entry.addedByUserId !== userId) {
        throw new Error("Collaborators can only remove tracks they added themselves");
      }
    }

    await db.delete(playlistSongs).where(eq(playlistSongs.id, entryId));
    await db.update(playlists).set({ updatedAt: new Date() }).where(eq(playlists.id, playlistId));
    await playlistsCacheService.invalidatePlaylistCache(playlistId);
    await playlistsCacheService.invalidateLibrariesForPlaylist(playlistId, [playlist.ownerId]);
  }

  /**
   * Option 1: Sequential Integers (Atomic Batch Reorder in a single transaction)
   */
  async reorderTracks(
    userId: string,
    playlistId: string,
    orderedEntryIds: string[]
  ): Promise<{ reorderedCount: number }> {
    const [playlist] = await db
      .select()
      .from(playlists)
      .where(eq(playlists.id, playlistId))
      .limit(1);

    if (!playlist) throw new Error("Playlist not found");

    const isOwner = playlist.ownerId === userId;
    let isCollaborator = false;
    if (!isOwner && playlist.isCollaborative) {
      const [collab] = await db
        .select()
        .from(playlistCollaborators)
        .where(
          and(
            eq(playlistCollaborators.playlistId, playlistId),
            eq(playlistCollaborators.userId, userId)
          )
        )
        .limit(1);
      isCollaborator = !!collab;
    }

    if (!isOwner && !isCollaborator) {
      throw new Error("You do not have permission to reorder tracks in this playlist");
    }

    await db.transaction(async (tx) => {
      // Execute atomic updates with CASE statement
      const sqlChunks = [sql`CASE ${playlistSongs.id}`];
      for (let i = 0; i < orderedEntryIds.length; i++) {
        sqlChunks.push(sql`WHEN ${orderedEntryIds[i]}::uuid THEN ${i}`);
      }
      sqlChunks.push(sql`ELSE ${playlistSongs.position} END`);

      const finalCase = sql.join(sqlChunks, sql` `);

      await tx
        .update(playlistSongs)
        .set({ position: finalCase })
        .where(
          and(
            eq(playlistSongs.playlistId, playlistId),
            inArray(playlistSongs.id, orderedEntryIds)
          )
        );

      await tx
        .update(playlists)
        .set({ updatedAt: new Date() })
        .where(eq(playlists.id, playlistId));
    });

    await playlistsCacheService.invalidatePlaylistCache(playlistId);
    return { reorderedCount: orderedEntryIds.length };
  }

  // =========================================================================
  // 7. CLONING PLAYLISTS
  // =========================================================================

  async clonePlaylist(userId: string, playlistId: string, shareToken?: string): Promise<Playlist> {
    const [source] = await db
      .select()
      .from(playlists)
      .where(eq(playlists.id, playlistId))
      .limit(1);

    if (!source) throw new Error("Source playlist not found");

    const isOwner = source.ownerId === userId;

    // Strict rule: PRIVATE playlists cannot be cloned by anyone except the owner
    if (source.visibility === "PRIVATE" && !isOwner) {
      throw new Error("Private playlists can only be cloned by their creator");
    }

    if (source.visibility === "UNLISTED" && !isOwner) {
      if (!shareToken || shareToken !== source.shareToken) {
        throw new Error("Invalid or missing share token to clone unlisted playlist");
      }
    }

    const sourceTracks = await db
      .select({
        songId: playlistSongs.songId,
        position: playlistSongs.position,
        scope: songs.scope,
        uploaderUserId: songs.uploaderUserId,
      })
      .from(playlistSongs)
      .innerJoin(songs, eq(playlistSongs.songId, songs.id))
      .where(and(eq(playlistSongs.playlistId, playlistId), isNull(songs.deletedAt)))
      .orderBy(asc(playlistSongs.position));

    // Filter out personal songs: only include if scope is GLOBAL or (scope is PERSONAL and cloner is the uploader)
    const eligibleTracks = sourceTracks.filter(
      (t) => t.scope === "GLOBAL" || (t.scope === "PERSONAL" && t.uploaderUserId === userId)
    );

    const clonedPlaylist = await db.transaction(async (tx) => {
      const [cloned] = await tx
        .insert(playlists)
        .values({
          ownerId: userId,
          title: `${source.title} (Copy)`,
          description: source.description,
          coverImageUrl: source.coverImageUrl,
          visibility: "PRIVATE",
          isPublic: false,
          isCollaborative: false,
          allowDuplicates: source.allowDuplicates,
          savesCount: 0,
        })
        .returning();

      if (eligibleTracks.length > 0) {
        const rows = eligibleTracks.map((t, idx) => ({
          playlistId: cloned.id,
          songId: t.songId,
          addedByUserId: userId,
          position: idx,
        }));
        await tx.insert(playlistSongs).values(rows);
      }

      return cloned;
    });

    // Automatically bookmark/save cloned playlist into cloner's library
    const saveRes = await playlistsCacheService.savePlaylist(userId, clonedPlaylist.id);
    clonedPlaylist.savesCount = saveRes.savesCount;

    return clonedPlaylist;
  }

  // =========================================================================
  // 8. LIBRARY SAVES & FAST SYNC
  // =========================================================================

  async savePlaylist(
    userId: string,
    playlistId: string,
    shareToken?: string
  ): Promise<{ saved: boolean; savesCount: number }> {
    return await playlistsCacheService.savePlaylist(userId, playlistId, shareToken);
  }

  async unsavePlaylist(
    userId: string,
    playlistId: string
  ): Promise<{ saved: boolean; savesCount: number }> {
    return await playlistsCacheService.unsavePlaylist(userId, playlistId);
  }

  async getUserSavedPlaylistIds(userId: string): Promise<string[]> {
    const set = await playlistsCacheService.getUserSavedPlaylistIds(userId);
    return Array.from(set);
  }

  // =========================================================================
  // 9. COLLABORATION LIFECYCLE (TOKEN & MEMBERS)
  // =========================================================================

  async enableCollaboration(
    userId: string,
    playlistId: string
  ): Promise<{ collaborationToken: string }> {
    const [playlist] = await db
      .select()
      .from(playlists)
      .where(eq(playlists.id, playlistId))
      .limit(1);

    if (!playlist) throw new Error("Playlist not found");
    if (playlist.ownerId !== userId) throw new Error("Only the playlist creator can enable collaboration");

    // Check if playlist contains any personal collection tracks
    const [personalTrack] = await db
      .select({ id: playlistSongs.id })
      .from(playlistSongs)
      .innerJoin(songs, eq(playlistSongs.songId, songs.id))
      .where(
        and(
          eq(playlistSongs.playlistId, playlistId),
          eq(songs.scope, "PERSONAL"),
          isNull(songs.deletedAt)
        )
      )
      .limit(1);

    if (personalTrack) {
      throw new Error("Cannot enable collaboration on a playlist containing personal collection tracks");
    }

    const token = this.generateToken("collab");
    await db
      .update(playlists)
      .set({
        isCollaborative: true,
        collaborationToken: token,
        updatedAt: new Date(),
      })
      .where(eq(playlists.id, playlistId));

    await playlistsCacheService.invalidatePlaylistCache(playlistId);
    return { collaborationToken: token };
  }

  async regenerateCollaborationToken(
    userId: string,
    playlistId: string
  ): Promise<{ collaborationToken: string }> {
    const [playlist] = await db
      .select()
      .from(playlists)
      .where(eq(playlists.id, playlistId))
      .limit(1);

    if (!playlist) throw new Error("Playlist not found");
    if (playlist.ownerId !== userId) throw new Error("Only the playlist creator can regenerate tokens");

    const token = this.generateToken("collab");
    await db
      .update(playlists)
      .set({
        isCollaborative: true,
        collaborationToken: token,
        updatedAt: new Date(),
      })
      .where(eq(playlists.id, playlistId));

    await playlistsCacheService.invalidatePlaylistCache(playlistId);
    return { collaborationToken: token };
  }

  async disableCollaboration(userId: string, playlistId: string): Promise<void> {
    const [playlist] = await db
      .select()
      .from(playlists)
      .where(eq(playlists.id, playlistId))
      .limit(1);

    if (!playlist) throw new Error("Playlist not found");
    if (playlist.ownerId !== userId) throw new Error("Only the playlist creator can disable collaboration");

    await db.transaction(async (tx) => {
      await tx
        .update(playlists)
        .set({
          isCollaborative: false,
          collaborationToken: null,
          updatedAt: new Date(),
        })
        .where(eq(playlists.id, playlistId));

      await tx
        .delete(playlistCollaborators)
        .where(eq(playlistCollaborators.playlistId, playlistId));
    });

    await playlistsCacheService.invalidatePlaylistCache(playlistId);
  }

  async joinCollaboration(
    userId: string,
    playlistId: string,
    token: string
  ): Promise<{ success: boolean; joined: boolean; message: string; playlistTitle: string; playlistId: string }> {
    const [playlist] = await db
      .select()
      .from(playlists)
      .where(eq(playlists.id, playlistId))
      .limit(1);

    if (!playlist) throw new Error("Playlist not found");
    if (!playlist.isCollaborative || !playlist.collaborationToken) {
      throw new Error("Collaboration is not active on this playlist");
    }

    if (playlist.collaborationToken !== token) {
      throw new Error("Invalid or expired collaboration token");
    }

    if (playlist.ownerId === userId) {
      return { success: true, joined: true, message: `You are the creator of "${playlist.title}"!`, playlistTitle: playlist.title, playlistId };
    }

    await db
      .insert(playlistCollaborators)
      .values({
        playlistId,
        userId,
      })
      .onConflictDoNothing();

    // Automatically bookmark/save collaborative playlist into joining user's library
    await playlistsCacheService.savePlaylist(userId, playlistId);
    await playlistsCacheService.invalidatePlaylistCache(playlistId);

    return { success: true, joined: true, message: `Successfully joined "${playlist.title}" as a collaborator!`, playlistTitle: playlist.title, playlistId };
  }

  async listCollaboratorsInternal(
    playlistId: string
  ): Promise<Array<{ userId: string; displayName: string; avatarUrl: string | null; joinedAt: Date; user: { id: string; displayName: string; avatarUrl: string | null } }>> {
    const rows = await db
      .select({
        userId: users.id,
        displayName: users.displayName,
        avatarUrl: users.avatarUrl,
        joinedAt: playlistCollaborators.joinedAt,
      })
      .from(playlistCollaborators)
      .innerJoin(users, eq(playlistCollaborators.userId, users.id))
      .where(eq(playlistCollaborators.playlistId, playlistId))
      .orderBy(desc(playlistCollaborators.joinedAt));

    return rows.map((r) => ({
      ...r,
      playlistId,
      user: {
        id: r.userId,
        displayName: r.displayName,
        avatarUrl: r.avatarUrl,
      },
    }));
  }

  async listCollaborators(
    userId: string,
    playlistId: string,
    shareToken?: string,
    collabToken?: string
  ): Promise<Array<{ userId: string; displayName: string; avatarUrl: string | null; joinedAt: Date; user: { id: string; displayName: string; avatarUrl: string | null } }>> {
    const [playlist] = await db
      .select()
      .from(playlists)
      .where(eq(playlists.id, playlistId))
      .limit(1);

    if (!playlist) throw new Error("Playlist not found");

    const isOwner = playlist.ownerId === userId;
    let isCollaborator = false;
    if (!isOwner) {
      const [collab] = await db
        .select()
        .from(playlistCollaborators)
        .where(
          and(
            eq(playlistCollaborators.playlistId, playlistId),
            eq(playlistCollaborators.userId, userId)
          )
        )
        .limit(1);
      isCollaborator = !!collab;
    }

    const hasValidShareToken = !!(shareToken && playlist.shareToken && shareToken === playlist.shareToken);
    const hasValidCollabToken = !!(
      playlist.isCollaborative &&
      collabToken &&
      playlist.collaborationToken &&
      collabToken === playlist.collaborationToken
    );

    if (!isOwner && !isCollaborator) {
      if (playlist.visibility === "PRIVATE" && !hasValidCollabToken) {
        throw new Error("Permission denied");
      }
      if (playlist.visibility === "UNLISTED" && !hasValidShareToken && !hasValidCollabToken) {
        throw new Error("Permission denied");
      }
    }

    return await this.listCollaboratorsInternal(playlistId);
  }

  async removeCollaborator(
    ownerId: string,
    playlistId: string,
    targetUserId: string
  ): Promise<void> {
    const [playlist] = await db
      .select()
      .from(playlists)
      .where(eq(playlists.id, playlistId))
      .limit(1);

    if (!playlist) throw new Error("Playlist not found");
    if (playlist.ownerId !== ownerId) throw new Error("Only the playlist creator can remove collaborators");

    await db
      .delete(playlistCollaborators)
      .where(
        and(
          eq(playlistCollaborators.playlistId, playlistId),
          eq(playlistCollaborators.userId, targetUserId)
        )
      );

    await playlistsCacheService.invalidatePlaylistCache(playlistId);
    await playlistsCacheService.invalidateLibrariesForPlaylist(playlistId, [ownerId, targetUserId]);
  }
}
