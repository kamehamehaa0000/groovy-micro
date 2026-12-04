import { and, eq, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import { albums, songs } from "../db/schema";

/**
 * Shared catalog & social visibility helpers.
 *
 * Centralizes release-status, scope, and visibility gates so catalog, search,
 * playlists, library, users, social feeds, and comments evaluate identical rules.
 */

export function isAlbumReleasedCondition(nowSql: SQL = sql`NOW()`): SQL {
  return or(
    eq(albums.status, "PUBLISHED"),
    and(
      eq(albums.status, "SCHEDULED"),
      lte(albums.scheduledReleaseAt, nowSql)
    )
  )!;
}

export function isPublicLiveAlbumCondition(nowSql: SQL = sql`NOW()`): SQL {
  return and(
    isNull(albums.deletedAt),
    eq(albums.scope, "GLOBAL"),
    eq(albums.visibility, "PUBLIC"),
    isAlbumReleasedCondition(nowSql)
  )!;
}

/**
 * Requires `leftJoin(albums, eq(songs.albumId, albums.id))` on queries where
 * `songs.albumId` may be non-null.
 */
export function isPublicLiveSongCondition(nowSql: SQL = sql`NOW()`): SQL {
  return and(
    isNull(songs.deletedAt),
    eq(songs.scope, "GLOBAL"),
    or(
      isNull(songs.albumId),
      isPublicLiveAlbumCondition(nowSql)
    )
  )!;
}

export interface GlobalAlbumAccessParams {
  status: string;
  visibility: string;
  shareToken?: string | null;
  deletedAt?: Date | string | null;
  scheduledReleaseAt?: Date | string | null;
  isOwner: boolean;
  providedShareToken?: string;
  allowScheduledPreview?: boolean;
}

/**
 * Access gate for a GLOBAL album or a song belonging to one.
 * Blocks DRAFTs, deleted albums, PRIVATE albums, and UNLISTED albums without
 * a valid shareToken for non-owners.
 */
export function canAccessGlobalAlbum(params: GlobalAlbumAccessParams): boolean {
  if (params.deletedAt) {
    return false;
  }

  if (params.isOwner) {
    return true;
  }

  if (params.status === "DRAFT") {
    return false;
  }

  if (params.visibility === "PRIVATE") {
    return false;
  }

  if (params.visibility === "UNLISTED") {
    return Boolean(
      params.providedShareToken &&
        params.shareToken &&
        params.providedShareToken === params.shareToken
    );
  }

  if (params.visibility !== "PUBLIC") {
    return false;
  }

  if (params.status === "PUBLISHED") {
    return true;
  }

  if (params.status === "SCHEDULED") {
    if (params.allowScheduledPreview) {
      return true;
    }
    return Boolean(
      params.scheduledReleaseAt &&
        new Date(params.scheduledReleaseAt).getTime() <= Date.now()
    );
  }

  return false;
}

/**
 * Checks whether a GLOBAL song (possibly standalone with albumId === null)
 * may be added to a user/collaborative playlist. Allows PUBLIC/UNLISTED
 * PUBLISHED or upcoming SCHEDULED releases, while blocking DRAFT and PRIVATE.
 */
export function isSongAddableToPlaylist(params: {
  scope: string;
  albumId: string | null;
  albumScope?: string | null;
  albumStatus?: string | null;
  albumVisibility?: string | null;
  albumDeletedAt?: Date | string | null;
  isArtistOwner: boolean;
}): boolean {
  if (params.scope !== "GLOBAL") {
    return false;
  }

  if (params.isArtistOwner) {
    return !params.albumDeletedAt;
  }

  if (!params.albumId) {
    return true;
  }

  if (params.albumDeletedAt || params.albumScope !== "GLOBAL") {
    return false;
  }

  const allowedStatus =
    params.albumStatus === "PUBLISHED" || params.albumStatus === "SCHEDULED";
  const allowedVisibility =
    params.albumVisibility === "PUBLIC" || params.albumVisibility === "UNLISTED";

  return allowedStatus && allowedVisibility;
}
