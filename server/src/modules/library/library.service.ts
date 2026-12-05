import {
  eq,
  and,
  or,
  desc,
  ne,
  count,
  max,
  isNull,
  inArray,
  sql,
} from "drizzle-orm";
import { db } from "../../db";
import {
  playlists,
  playlistSongs,
  userLibraryPlaylists,
  users,
  albums,
  songs,
  artistProfiles,
  artistFollowers,
  albumLikes,
  songLikes,
  userLibraryPins,
} from "../../db/schema";
import {
  isPublicLiveAlbumCondition,
  isPublicLiveSongCondition,
} from "../../lib/visibility";
import { cacheKeys, cacheManager } from "../../lib/cache";
import type { PinItemInput } from "./library.schemas";

const LIBRARY_ME_CACHE_TTL_SEC = 60;
const MAX_LIBRARY_COLLECTION_ITEMS = 250;

/**
 * Maximum number of items a user may pin to the top of their library.
 * Single source of truth for the limit — it is also returned to the client in
 * `getUserLibrary` so the UI pre-check can never drift from the backend.
 */
export const MAX_LIBRARY_PINS = 6;

/** Canonical limit message, shared by the route error and the client toast. */
export const PIN_LIMIT_MESSAGE = `You can only pin up to ${MAX_LIBRARY_PINS} items to the top of your library.`;

export class LibraryService {
  /**
   * Retrieves user's complete private library hub payload in a single consolidated call.
   */
  async getUserLibrary(userId: string) {
    return await cacheManager.getOrSet(
      cacheKeys.library.me(userId),
      async () => {
        const [
          createdPlaylists,
          savedPlaylists,
          savedReleases,
          followedArtists,
          likedSongsSummary,
          personalReleasesSummary,
          personalTracksSummary,
          userPins,
        ] = await Promise.all([
          // 1. Created Playlists (count non-deleted songs only)
          db
            .select({
              id: playlists.id,
              title: playlists.title,
              description: playlists.description,
              coverImageUrl: playlists.coverImageUrl,
              visibility: playlists.visibility,
              isCollaborative: playlists.isCollaborative,
              ownerId: playlists.ownerId,
              ownerName: users.displayName,
              ownerAvatarUrl: users.avatarUrl,
              savesCount: playlists.savesCount,
              createdAt: playlists.createdAt,
              updatedAt: playlists.updatedAt,
              tracksCount: count(songs.id),
            })
            .from(playlists)
            .innerJoin(users, eq(playlists.ownerId, users.id))
            .leftJoin(playlistSongs, eq(playlists.id, playlistSongs.playlistId))
            .leftJoin(
              songs,
              and(eq(playlistSongs.songId, songs.id), isNull(songs.deletedAt))
            )
            .where(eq(playlists.ownerId, userId))
            .groupBy(
              playlists.id,
              users.displayName,
              users.avatarUrl,
              playlists.createdAt,
              playlists.updatedAt
            )
            .orderBy(desc(playlists.createdAt))
            .limit(MAX_LIBRARY_COLLECTION_ITEMS),

          // 2. Saved Playlists (excluding own playlists; count non-deleted songs only)
          db
            .select({
              id: playlists.id,
              title: playlists.title,
              description: playlists.description,
              coverImageUrl: playlists.coverImageUrl,
              visibility: playlists.visibility,
              isCollaborative: playlists.isCollaborative,
              ownerId: playlists.ownerId,
              ownerName: users.displayName,
              ownerAvatarUrl: users.avatarUrl,
              savesCount: playlists.savesCount,
              savedAt: userLibraryPlaylists.savedAt,
              tracksCount: count(songs.id),
            })
            .from(userLibraryPlaylists)
            .innerJoin(playlists, eq(userLibraryPlaylists.playlistId, playlists.id))
            .innerJoin(users, eq(playlists.ownerId, users.id))
            .leftJoin(playlistSongs, eq(playlists.id, playlistSongs.playlistId))
            .leftJoin(
              songs,
              and(eq(playlistSongs.songId, songs.id), isNull(songs.deletedAt))
            )
            .where(
              and(
                eq(userLibraryPlaylists.userId, userId),
                ne(playlists.ownerId, userId),
                or(
                  ne(playlists.visibility, "PRIVATE"),
                  sql`EXISTS (SELECT 1 FROM playlist_collaborators pc WHERE pc.playlist_id = ${playlists.id} AND pc.user_id = ${userId})`
                )
              )
            )
            .groupBy(
              playlists.id,
              users.displayName,
              users.avatarUrl,
              userLibraryPlaylists.savedAt
            )
            .orderBy(desc(userLibraryPlaylists.savedAt))
            .limit(MAX_LIBRARY_COLLECTION_ITEMS),

          // 3. Saved Releases (Albums, EPs, LPs, Singles)
          db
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
              savedAt: albumLikes.createdAt,
              tracksCount: count(songs.id),
            })
            .from(albumLikes)
            .innerJoin(albums, eq(albumLikes.albumId, albums.id))
            .innerJoin(artistProfiles, eq(albums.artistId, artistProfiles.id))
            .leftJoin(
              songs,
              and(eq(songs.albumId, albums.id), isNull(songs.deletedAt))
            )
            .where(
              and(
                eq(albumLikes.userId, userId),
                or(
                  isPublicLiveAlbumCondition(),
                  and(
                    isNull(albums.deletedAt),
                    eq(albums.scope, "GLOBAL"),
                    eq(artistProfiles.userId, userId)
                  )
                )
              )
            )
            .groupBy(
              albums.id,
              artistProfiles.stageName,
              artistProfiles.slug,
              albumLikes.createdAt
            )
            .orderBy(desc(albumLikes.createdAt))
            .limit(MAX_LIBRARY_COLLECTION_ITEMS),

          // 4. Followed Artists
          db
            .select({
              id: artistProfiles.id,
              stageName: artistProfiles.stageName,
              slug: artistProfiles.slug,
              avatarUrl: artistProfiles.avatarUrl,
              verified: artistProfiles.verified,
              followedAt: artistFollowers.createdAt,
            })
            .from(artistFollowers)
            .innerJoin(
              artistProfiles,
              eq(artistFollowers.artistId, artistProfiles.id)
            )
            .where(eq(artistFollowers.userId, userId))
            .orderBy(desc(artistFollowers.createdAt))
            .limit(MAX_LIBRARY_COLLECTION_ITEMS),

          // 5. Liked Songs Summary
          db
            .select({
              total: count(),
              lastAddedAt: max(songLikes.createdAt),
            })
            .from(songLikes)
            .innerJoin(songs, eq(songLikes.songId, songs.id))
            .leftJoin(albums, eq(songs.albumId, albums.id))
            .where(
              and(
                eq(songLikes.userId, userId),
                or(
                  isPublicLiveSongCondition(),
                  and(
                    isNull(songs.deletedAt),
                    eq(songs.scope, "PERSONAL"),
                    eq(songs.uploaderUserId, userId)
                  )
                )
              )
            ),

          // 6a. Personal Collection Releases Summary
          db
            .select({
              total: count(),
              lastAddedAt: max(albums.createdAt),
            })
            .from(albums)
            .where(
              and(
                eq(albums.uploaderUserId, userId),
                eq(albums.scope, "PERSONAL"),
                isNull(albums.deletedAt)
              )
            ),

          // 6b. Personal Collection Tracks Summary
          db
            .select({
              total: count(),
            })
            .from(songs)
            .where(
              and(
                eq(songs.uploaderUserId, userId),
                eq(songs.scope, "PERSONAL"),
                isNull(songs.deletedAt)
              )
            ),

          // 7. User Pins
          db
            .select({
              id: userLibraryPins.id,
              itemType: userLibraryPins.itemType,
              itemId: userLibraryPins.itemId,
              pinnedAt: userLibraryPins.pinnedAt,
            })
            .from(userLibraryPins)
            .where(eq(userLibraryPins.userId, userId))
            .orderBy(desc(userLibraryPins.pinnedAt)),
        ]);

        const formattedPlaylists = [
          ...createdPlaylists.map((p) => ({
            id: p.id,
            title: p.title,
            description: p.description,
            coverImageUrl: p.coverImageUrl,
            visibility: p.visibility,
            isCollaborative: p.isCollaborative,
            isOwner: true,
            ownerId: p.ownerId,
            ownerName: p.ownerName,
            ownerAvatarUrl: p.ownerAvatarUrl,
            savesCount: p.savesCount,
            tracksCount: Number(p.tracksCount),
            addedAt: p.createdAt.toISOString(),
          })),
          ...savedPlaylists.map((p) => ({
            id: p.id,
            title: p.title,
            description: p.description,
            coverImageUrl: p.coverImageUrl,
            visibility: p.visibility,
            isCollaborative: p.isCollaborative,
            isOwner: false,
            ownerId: p.ownerId,
            ownerName: p.ownerName,
            ownerAvatarUrl: p.ownerAvatarUrl,
            savesCount: p.savesCount,
            tracksCount: Number(p.tracksCount),
            addedAt: p.savedAt.toISOString(),
          })),
        ];

        const formattedReleases = savedReleases.map((r) => ({
          id: r.id,
          title: r.title,
          slug: r.slug,
          coverImageUrl: r.coverImageUrl,
          albumType: r.albumType,
          releaseDate: r.releaseDate,
          artistId: r.artistId,
          artistName: r.artistName,
          artistSlug: r.artistSlug,
          savedAt: r.savedAt.toISOString(),
          tracksCount: Number(r.tracksCount),
        }));

        const formattedArtists = followedArtists.map((a) => ({
          id: a.id,
          stageName: a.stageName,
          slug: a.slug,
          avatarUrl: a.avatarUrl,
          verified: a.verified,
          followedAt: a.followedAt.toISOString(),
        }));

        const likedSongs = {
          totalTracks: Number(likedSongsSummary[0]?.total ?? 0),
          lastAddedAt: likedSongsSummary[0]?.lastAddedAt
            ? new Date(likedSongsSummary[0].lastAddedAt).toISOString()
            : null,
        };

        const personalCollection = {
          totalReleases: Number(personalReleasesSummary[0]?.total ?? 0),
          totalTracks: Number(personalTracksSummary[0]?.total ?? 0),
          lastAddedAt: personalReleasesSummary[0]?.lastAddedAt
            ? new Date(personalReleasesSummary[0].lastAddedAt).toISOString()
            : null,
        };

        // Prune pins whose target no longer exists in the user's library before
        // returning/caching so stale pins never persist in Redis or eat pin slots.
        const validPinKeys = new Set<string>([
          "LIKED_SONGS:LIKED_SONGS",
          "PERSONAL_COLLECTION:PERSONAL_COLLECTION",
          ...formattedPlaylists.map((p) => `PLAYLIST:${p.id}`),
          ...formattedReleases.map((r) => `ALBUM:${r.id}`),
          ...formattedArtists.map((a) => `ARTIST:${a.id}`),
        ]);

        const livePins = userPins.filter((pin) =>
          validPinKeys.has(`${pin.itemType}:${pin.itemId}`)
        );

        if (livePins.length !== userPins.length) {
          const stalePinIds = userPins
            .filter((pin) => !validPinKeys.has(`${pin.itemType}:${pin.itemId}`))
            .map((pin) => pin.id);
          await db
            .delete(userLibraryPins)
            .where(inArray(userLibraryPins.id, stalePinIds))
            .catch((err) => {
              console.error("[LibraryService] Failed to prune stale pins:", err);
            });
        }

        const pins = livePins.map((pin) => ({
          id: pin.id,
          itemType: pin.itemType as
            | "LIKED_SONGS"
            | "PERSONAL_COLLECTION"
            | "PLAYLIST"
            | "ALBUM"
            | "ARTIST",
          itemId: pin.itemId,
          pinnedAt: pin.pinnedAt.toISOString(),
        }));

        return {
          likedSongs,
          personalCollection,
          playlists: formattedPlaylists,
          releases: formattedReleases,
          artists: formattedArtists,
          pins,
          maxPins: MAX_LIBRARY_PINS,
        };
      },
      LIBRARY_ME_CACHE_TTL_SEC
    );
  }

  /**
   * Pins an item to the top of user's library (max `MAX_LIBRARY_PINS` items).
   */
  async pinItem(userId: string, input: PinItemInput) {
    const existingPins = await db
      .select({
        id: userLibraryPins.id,
        itemType: userLibraryPins.itemType,
        itemId: userLibraryPins.itemId,
      })
      .from(userLibraryPins)
      .where(eq(userLibraryPins.userId, userId));

    const alreadyPinned = existingPins.some(
      (p) => p.itemType === input.itemType && p.itemId === input.itemId
    );

    if (alreadyPinned) {
      return { success: true, message: "Item already pinned" };
    }

    if (existingPins.length >= MAX_LIBRARY_PINS) {
      const error: any = new Error(PIN_LIMIT_MESSAGE);
      error.statusCode = 400;
      throw error;
    }

    const [newPin] = await db
      .insert(userLibraryPins)
      .values({
        userId,
        itemType: input.itemType,
        itemId: input.itemId,
      })
      .returning();

    await cacheManager.invalidateUserLibrary(userId);

    return {
      success: true,
      pin: {
        id: newPin.id,
        itemType: newPin.itemType,
        itemId: newPin.itemId,
        pinnedAt: newPin.pinnedAt.toISOString(),
      },
    };
  }

  /**
   * Unpins an item from user's library.
   */
  async unpinItem(userId: string, itemType: string, itemId: string) {
    await db
      .delete(userLibraryPins)
      .where(
        and(
          eq(userLibraryPins.userId, userId),
          eq(userLibraryPins.itemType, itemType),
          eq(userLibraryPins.itemId, itemId)
        )
      );

    await cacheManager.invalidateUserLibrary(userId);

    return { success: true };
  }
}
