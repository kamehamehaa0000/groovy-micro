import { eq, and, or, lte, gt, count, desc, isNull, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { db } from '../../db'
import {
  users,
  playlists,
  playlistSongs,
  userLibraryPlaylists,
  albumLikes,
  releasePresaves,
  songLikes,
  songs,
  albums,
  artistProfiles,
  userFollows,
} from '../../db/schema'
import { redis } from '../../index'
import { hashPassword, verifyPassword } from '../auth/auth.hasher'
import {
  ACCESS_TOKEN_TTL_SEC,
  REFRESH_TOKEN_TTL_SEC,
  generateTokenIdentifiers,
} from '../auth/auth.utils'
import type {
  AccessTokenPayload,
  RefreshTokenPayload,
  UserRole,
} from '../auth/auth.schemas'
import { cacheKeys, cacheManager } from '../../lib/cache'
import { isPublicLiveSongCondition } from '../../lib/visibility'
import { SocialService } from '../social/social.service'
import type { RelationshipStatus } from '../social/social.schemas'
import type {
  UpdateProfileInput,
  UpdatePasswordInput,
  UpdatePrivacySettingsInput,
  UserProfileResponse,
  UserLibraryResponse,
  SharedPlaylistItem,
  SharedAlbumItem,
} from './users.schemas'

export class UsersService {
  private fastify: FastifyInstance
  private socialService = new SocialService()

  constructor(fastify: FastifyInstance) {
    this.fastify = fastify
  }

  /**
   * Updates user display name and/or avatar URL.
   */
  async updateProfile(userId: string, input: UpdateProfileInput) {
    const updateData: Partial<typeof users.$inferInsert> = {
      updatedAt: new Date(),
    }

    if (input.displayName !== undefined) {
      updateData.displayName = input.displayName
    }

    if (input.avatarUrl !== undefined) {
      updateData.avatarUrl = input.avatarUrl
    }

    if (input.country !== undefined) {
      updateData.country = input.country ? input.country.trim().toLowerCase() : null
    }

    if (input.state !== undefined) {
      updateData.state = input.state ? input.state.trim().toLowerCase() : null
    }

    if (input.city !== undefined) {
      updateData.city = input.city ? input.city.trim().toLowerCase() : null
    }

    if (input.preferredLanguages !== undefined) {
      updateData.preferredLanguages = input.preferredLanguages
    }

    const [updatedUser] = await db
      .update(users)
      .set(updateData)
      .where(eq(users.id, userId))
      .returning({
        id: users.id,
        email: users.email,
        displayName: users.displayName,
        avatarUrl: users.avatarUrl,
        country: users.country,
        state: users.state,
        city: users.city,
        preferredLanguages: users.preferredLanguages,
        role: users.role,
        isEmailVerified: users.isEmailVerified,
        updatedAt: users.updatedAt,
      })

    if (!updatedUser) {
      throw this.fastify.httpErrors.notFound('User not found')
    }

    if (input.preferredLanguages !== undefined) {
      await cacheManager.invalidateRecommendationsForUser(userId).catch(() => null)
    }

    // Display name, location and preferences feed the composite profile
    await cacheManager.invalidateSelfProfile(userId)
    await cacheManager.invalidate(cacheKeys.users.publicProfile(userId))

    return updatedUser
  }

  /**
   * Updates user password with Argon2id and handles session revocation.
   */
  async updatePassword(userId: string, input: UpdatePasswordInput) {
    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)

    if (!user) {
      throw this.fastify.httpErrors.notFound('User not found')
    }

    if (!user.isActive) {
      await redis.set(cacheKeys.auth.suspended(userId), '1', 'EX', 300)
      throw this.fastify.httpErrors.forbidden('Account has been suspended')
    }

    // 1. OAuth-only accounts must set an initial password via verified email reset
    if (!user.passwordHash) {
      throw this.fastify.httpErrors.badRequest(
        'This account uses social sign-in and does not have a password set yet. Use Forgot Password to verify your email and set a password.',
      )
    }

    if (!input.currentPassword) {
      throw this.fastify.httpErrors.badRequest(
        'Current password is required to change password',
      )
    }

    const isCurrentValid = await verifyPassword(
      input.currentPassword,
      user.passwordHash,
    )

    if (!isCurrentValid) {
      throw this.fastify.httpErrors.unauthorized(
        'Current password does not match',
      )
    }

    // 2. Hash new password with Argon2id
    const newHash = await hashPassword(input.newPassword)

    // 3. Increment token_version if revoking other sessions (security default)
    const newTokenVersion = input.revokeOtherSessions
      ? user.tokenVersion + 1
      : user.tokenVersion

    await db
      .update(users)
      .set({
        passwordHash: newHash,
        tokenVersion: newTokenVersion,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId))

    let tokens: { accessToken: string; refreshToken: string } | null = null

    if (input.revokeOtherSessions) {
      // Sync to Redis fast-lookup cache
      await redis.set(
        cacheKeys.auth.tokenVersion(userId),
        newTokenVersion.toString(),
        'EX',
        REFRESH_TOKEN_TTL_SEC,
      )

      // Issue fresh tokens for the current device
      const { familyId, jti } = generateTokenIdentifiers()

      const accessPayload: AccessTokenPayload = {
        sub: user.id,
        email: user.email,
        role: user.role as UserRole,
        tokenVersion: newTokenVersion,
        tokenType: 'access',
      }

      const refreshPayload: RefreshTokenPayload = {
        sub: user.id,
        familyId,
        jti,
        tokenVersion: newTokenVersion,
        tokenType: 'refresh',
      }

      const accessToken = this.fastify.jwt.sign(accessPayload, {
        expiresIn: ACCESS_TOKEN_TTL_SEC,
      })

      const refreshToken = this.fastify.jwt.sign(refreshPayload, {
        expiresIn: REFRESH_TOKEN_TTL_SEC,
      })

      await Promise.all([
        redis.set(
          `session:${familyId}:${jti}`,
          'active',
          'EX',
          REFRESH_TOKEN_TTL_SEC,
        ),
        redis.sadd(cacheKeys.auth.family(familyId), jti),
        redis.expire(cacheKeys.auth.family(familyId), REFRESH_TOKEN_TTL_SEC),
      ])

      tokens = { accessToken, refreshToken }
    }

    return {
      message: input.revokeOtherSessions
        ? 'Password changed successfully. All other devices have been logged out.'
        : 'Password changed successfully.',
      tokens,
    }
  }

  /**
   * Updates user privacy preferences (private account, listening activity privacy, library privacy).
   */
  async updatePrivacySettings(
    userId: string,
    input: UpdatePrivacySettingsInput,
  ) {
    const updateData: Partial<typeof users.$inferInsert> = {
      updatedAt: new Date(),
    }

    if (input.isPrivateAccount !== undefined) {
      updateData.isPrivateAccount = input.isPrivateAccount
    }
    if (input.listeningActivityPrivacy !== undefined) {
      updateData.listeningActivityPrivacy = input.listeningActivityPrivacy
      if (input.listeningActivityPrivacy === 'OFF') {
        await redis.del(cacheKeys.player.presence(userId))
      }
    }
    if (input.libraryPrivacy !== undefined) {
      updateData.libraryPrivacy = input.libraryPrivacy
    }
    if (input.lockerIncludeInSearch !== undefined) {
      updateData.lockerIncludeInSearch = input.lockerIncludeInSearch
    }
    if (input.lockerIncludeInHome !== undefined) {
      updateData.lockerIncludeInHome = input.lockerIncludeInHome
    }
    if (input.lockerIncludeInRecentlyPlayed !== undefined) {
      updateData.lockerIncludeInRecentlyPlayed = input.lockerIncludeInRecentlyPlayed
    }
    if (input.lockerLinkToGlobalArtists !== undefined) {
      updateData.lockerLinkToGlobalArtists = input.lockerLinkToGlobalArtists
    }

    const [updatedUser] = await db
      .update(users)
      .set(updateData)
      .where(eq(users.id, userId))
      .returning({
        id: users.id,
        isPrivateAccount: users.isPrivateAccount,
        listeningActivityPrivacy: users.listeningActivityPrivacy,
        libraryPrivacy: users.libraryPrivacy,
        lockerIncludeInSearch: users.lockerIncludeInSearch,
        lockerIncludeInHome: users.lockerIncludeInHome,
        lockerIncludeInRecentlyPlayed: users.lockerIncludeInRecentlyPlayed,
        lockerLinkToGlobalArtists: users.lockerLinkToGlobalArtists,
        updatedAt: users.updatedAt,
      })

    if (input.lockerIncludeInHome !== undefined) {
      await cacheManager.invalidateRecommendationsForUser(userId).catch(() => null);
    }

    if (input.lockerIncludeInSearch !== undefined) {
      await redis
        .del(cacheKeys.users.lockerSearchPref(userId))
        .catch(() => null);
    }

    if (
      input.listeningActivityPrivacy !== undefined ||
      input.lockerIncludeInRecentlyPlayed !== undefined
    ) {
      await redis
        .del(cacheKeys.player.privacy(userId))
        .catch(() => null);
    }

    // Privacy and locker preferences are all reported by the composite profile
    await cacheManager.invalidateSelfProfile(userId)
    await cacheManager.invalidate(cacheKeys.users.publicProfile(userId))

    return updatedUser
  }

  /**
   * Retrieves public user profile details, social stats, and viewer relationship.
   */
  async getUserProfile(
    targetUserId: string,
    requesterId?: string,
  ): Promise<UserProfileResponse> {
    const publicProfile = await cacheManager.getOrSet(
      cacheKeys.users.publicProfile(targetUserId),
      async () => {
        const [user] = await db
          .select({
            id: users.id,
            displayName: users.displayName,
            avatarUrl: users.avatarUrl,
            role: users.role,
            isPrivateAccount: users.isPrivateAccount,
            libraryPrivacy: users.libraryPrivacy,
            isActive: users.isActive,
            createdAt: users.createdAt,
          })
          .from(users)
          .where(eq(users.id, targetUserId))
          .limit(1)

        if (!user || !user.isActive) {
          return null
        }

        const [[followersRes], [followingRes], [playlistsRes]] =
          await Promise.all([
            db
              .select({ count: count() })
              .from(userFollows)
              .where(
                and(
                  eq(userFollows.followingId, targetUserId),
                  eq(userFollows.status, 'ACCEPTED'),
                ),
              ),
            db
              .select({ count: count() })
              .from(userFollows)
              .where(
                and(
                  eq(userFollows.followerId, targetUserId),
                  eq(userFollows.status, 'ACCEPTED'),
                ),
              ),
            db
              .select({ count: count() })
              .from(playlists)
              .where(
                and(
                  eq(playlists.ownerId, targetUserId),
                  eq(playlists.visibility, 'PUBLIC'),
                ),
              ),
          ])

        return {
          id: user.id,
          displayName: user.displayName,
          avatarUrl: user.avatarUrl,
          role: user.role,
          isPrivateAccount: user.isPrivateAccount,
          libraryPrivacy: user.libraryPrivacy,
          followersCount: Number(followersRes?.count || 0),
          followingCount: Number(followingRes?.count || 0),
          publicPlaylistsCount: Number(playlistsRes?.count || 0),
          createdAt: user.createdAt,
        }
      },
      60,
    )

    if (!publicProfile) {
      throw this.fastify.httpErrors.notFound('User not found')
    }

    // Relationship status
    let relationship: RelationshipStatus = 'NONE'
    if (requesterId) {
      if (requesterId === targetUserId) {
        relationship = 'SELF'
      } else {
        relationship = await this.socialService.getRelationshipStatus(
          requesterId,
          targetUserId,
        )
      }
    }

    return {
      user: {
        ...publicProfile,
        createdAt: new Date(publicProfile.createdAt),
      },
      relationship,
    }
  }

  /**
   * Retrieves user's public or shared library respecting libraryPrivacy:
   * - PUBLIC: accessible to anyone (including anonymous)
   * - FOLLOWERS_ONLY: accessible to accepted followers & owner
   * - PRIVATE: accessible only to owner
   */
  async getUserLibrary(
    targetUserId: string,
    requesterId?: string,
  ): Promise<UserLibraryResponse> {
    const [user] = await db
      .select({
        id: users.id,
        displayName: users.displayName,
        avatarUrl: users.avatarUrl,
        libraryPrivacy: users.libraryPrivacy,
        isActive: users.isActive,
      })
      .from(users)
      .where(eq(users.id, targetUserId))
      .limit(1)

    if (!user || !user.isActive) {
      throw this.fastify.httpErrors.notFound('User not found')
    }

    const isOwner = requesterId === targetUserId

    // Enforce privacy gating if requester is not owner
    if (!isOwner) {
      if (user.libraryPrivacy === 'PRIVATE') {
        const err: any = this.fastify.httpErrors.forbidden(
          "This user's library is private.",
        )
        err.libraryPrivacy = 'PRIVATE'
        throw err
      }

      if (user.libraryPrivacy === 'FOLLOWERS_ONLY') {
        if (!requesterId) {
          const err: any = this.fastify.httpErrors.forbidden(
            "This user's library is visible to followers only.",
          )
          err.libraryPrivacy = 'FOLLOWERS_ONLY'
          throw err
        }

        const [followRecord] = await db
          .select()
          .from(userFollows)
          .where(
            and(
              eq(userFollows.followerId, requesterId),
              eq(userFollows.followingId, targetUserId),
              eq(userFollows.status, 'ACCEPTED'),
            ),
          )
          .limit(1)

        if (!followRecord) {
          const err: any = this.fastify.httpErrors.forbidden(
            "This user's library is visible to followers only.",
          )
          err.libraryPrivacy = 'FOLLOWERS_ONLY'
          throw err
        }
      }
    }

    // Access granted -> Query library collections in parallel
    const [
      createdPlaylistsRows,
      savedPlaylistsRows,
      savedAlbumsRows,
      presavedReleasesRows,
      likedSongsCountRes,
      likedSongsRows,
    ] = await Promise.all([
      // 1. Created Playlists (PUBLIC, count non-deleted songs only)
      db
        .select({
          id: playlists.id,
          title: playlists.title,
          description: playlists.description,
          coverImageUrl: playlists.coverImageUrl,
          visibility: playlists.visibility,
          isCollaborative: playlists.isCollaborative,
          savesCount: playlists.savesCount,
          createdAt: playlists.createdAt,
          updatedAt: playlists.updatedAt,
          tracksCount: count(songs.id),
        })
        .from(playlists)
        .leftJoin(playlistSongs, eq(playlists.id, playlistSongs.playlistId))
        .leftJoin(
          songs,
          and(eq(playlistSongs.songId, songs.id), isNull(songs.deletedAt)),
        )
        .where(
          and(
            eq(playlists.ownerId, targetUserId),
            eq(playlists.visibility, 'PUBLIC'),
          ),
        )
        .groupBy(playlists.id)
        .orderBy(desc(playlists.createdAt))
        .limit(100),

      // 2. Saved Playlists (PUBLIC, count non-deleted songs only)
      db
        .select({
          id: playlists.id,
          title: playlists.title,
          description: playlists.description,
          coverImageUrl: playlists.coverImageUrl,
          visibility: playlists.visibility,
          isCollaborative: playlists.isCollaborative,
          savesCount: playlists.savesCount,
          ownerId: playlists.ownerId,
          ownerName: users.displayName,
          ownerAvatarUrl: users.avatarUrl,
          savedAt: userLibraryPlaylists.savedAt,
          createdAt: playlists.createdAt,
          tracksCount: count(songs.id),
        })
        .from(userLibraryPlaylists)
        .innerJoin(playlists, eq(userLibraryPlaylists.playlistId, playlists.id))
        .innerJoin(users, eq(playlists.ownerId, users.id))
        .leftJoin(playlistSongs, eq(playlists.id, playlistSongs.playlistId))
        .leftJoin(
          songs,
          and(eq(playlistSongs.songId, songs.id), isNull(songs.deletedAt)),
        )
        .where(
          and(
            eq(userLibraryPlaylists.userId, targetUserId),
            eq(playlists.visibility, 'PUBLIC'),
          ),
        )
        .groupBy(
          playlists.id,
          users.displayName,
          users.avatarUrl,
          userLibraryPlaylists.savedAt,
        )
        .orderBy(desc(userLibraryPlaylists.savedAt))
        .limit(100),

      // 3. Saved Albums (PUBLIC)
      db
        .select({
          id: albums.id,
          title: albums.title,
          slug: albums.slug,
          coverImageUrl: albums.coverImageUrl,
          type: albums.albumType,
          releaseDate: albums.releaseDate,
          artistId: albums.artistId,
          artistName: artistProfiles.stageName,
          artistSlug: artistProfiles.slug,
          savedAt: albumLikes.createdAt,
        })
        .from(albumLikes)
        .innerJoin(albums, eq(albumLikes.albumId, albums.id))
        .innerJoin(artistProfiles, eq(albums.artistId, artistProfiles.id))
        .where(
          and(
            eq(albumLikes.userId, targetUserId),
            eq(albums.visibility, 'PUBLIC'),
            eq(albums.scope, 'GLOBAL'),
            isNull(albums.deletedAt),
            or(
              eq(albums.status, 'PUBLISHED'),
              and(eq(albums.status, 'SCHEDULED'), lte(albums.scheduledReleaseAt, sql`NOW()`))
            ),
          ),
        )
        .orderBy(desc(albumLikes.createdAt))
        .limit(100),

      // 4. Pre-saved Releases
      db
        .select({
          id: albums.id,
          title: albums.title,
          slug: albums.slug,
          coverImageUrl: albums.coverImageUrl,
          type: albums.albumType,
          releaseDate: albums.releaseDate,
          artistId: albums.artistId,
          artistName: artistProfiles.stageName,
          artistSlug: artistProfiles.slug,
          savedAt: releasePresaves.createdAt,
        })
        .from(releasePresaves)
        .innerJoin(albums, eq(releasePresaves.albumId, albums.id))
        .innerJoin(artistProfiles, eq(albums.artistId, artistProfiles.id))
        .where(
          and(
            eq(releasePresaves.userId, targetUserId),
            isNull(albums.deletedAt),
            eq(albums.scope, 'GLOBAL'),
            eq(albums.visibility, 'PUBLIC'),
            eq(albums.status, 'SCHEDULED'),
            gt(albums.scheduledReleaseAt, sql`NOW()`),
          ),
        )
        .orderBy(desc(releasePresaves.createdAt))
        .limit(100),

      // 5. Liked songs total count (public live global tracks only)
      db
        .select({ count: count() })
        .from(songLikes)
        .innerJoin(songs, eq(songLikes.songId, songs.id))
        .leftJoin(albums, eq(songs.albumId, albums.id))
        .where(
          and(eq(songLikes.userId, targetUserId), isPublicLiveSongCondition()),
        ),

      // 6. Recent Liked Songs (top 30, public live global tracks only)
      db
        .select({
          id: songs.id,
          title: songs.title,
          slug: songs.slug,
          coverImageUrl: sql<
            string | null
          >`COALESCE(${songs.coverImageUrl}, ${albums.coverImageUrl})`,
          durationSeconds: songs.durationSeconds,
          audioUrl: songs.audioUrl,
          isExplicit: songs.isExplicit,
          artistId: songs.artistId,
          artistName: artistProfiles.stageName,
          artistSlug: artistProfiles.slug,
          likedAt: songLikes.createdAt,
        })
        .from(songLikes)
        .innerJoin(songs, eq(songLikes.songId, songs.id))
        .innerJoin(artistProfiles, eq(songs.artistId, artistProfiles.id))
        .leftJoin(albums, eq(songs.albumId, albums.id))
        .where(
          and(eq(songLikes.userId, targetUserId), isPublicLiveSongCondition()),
        )
        .orderBy(desc(songLikes.createdAt))
        .limit(30),
    ])

    const createdPlaylists: SharedPlaylistItem[] = createdPlaylistsRows.map(
      (p) => ({
        ...p,
        tracksCount: Number(p.tracksCount || 0),
      }),
    )

    const savedPlaylists: SharedPlaylistItem[] = savedPlaylistsRows.map(
      (p) => ({
        ...p,
        tracksCount: Number(p.tracksCount || 0),
      }),
    )

    const savedAlbums: SharedAlbumItem[] = savedAlbumsRows.map((a) => ({
      ...a,
      isReleased: true,
    }))

    const presavedReleases: SharedAlbumItem[] = presavedReleasesRows.map(
      (a) => ({
        ...a,
        isReleased: false,
      }),
    )

    const likedSongs = {
      totalCount: Number(likedSongsCountRes[0]?.count || 0),
      items: likedSongsRows,
    }

    return {
      user: {
        id: user.id,
        displayName: user.displayName,
        avatarUrl: user.avatarUrl,
        libraryPrivacy: user.libraryPrivacy,
      },
      createdPlaylists,
      savedPlaylists,
      savedAlbums,
      presavedReleases,
      likedSongs,
    }
  }
}
