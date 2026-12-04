import { and, eq, or, ilike, ne, desc, asc, inArray, lt, isNull } from "drizzle-orm";
import { db } from "../../db";
import { redis } from "../../db/redis";
import {
  users,
  userFollows,
  artistProfiles,
  artistFollowers,
  albums,
  songs,
  playlists,
  userLibraryPlaylists,
  songLikes,
} from "../../db/schema";
import { cacheKeys } from "../../lib/cache/keys";
import { isPublicLiveSongCondition } from "../../lib/visibility";
import type {
  RelationshipStatus,
  SocialFeedQuery,
  SocialFeedResponse,
  FeedItem,
} from "./social.schemas";
import { NotificationService } from "../notifications/notification.service";

export class SocialService {
  private notificationService = new NotificationService();

  private static readonly FRIENDS_CACHE_TTL_SEC = 86400;
  private static readonly FRIENDS_EMPTY_SENTINEL = "__EMPTY__";

  private socialFriendsKey(userId: string): string {
    return `user:${userId}:social:friends`;
  }

  /**
   * Keeps `user:<id>:social:friends` (consumed by jam-service) in sync when
   * follow relationships change. Only mutates an existing cache key or adds a
   * mutual pair; full hydration happens lazily via `getMutualFriendIds`.
   */
  private async syncMutualFriendsCache(
    userA: string,
    userB: string,
    isMutual: boolean
  ): Promise<void> {
    try {
      const pairs: [string, string][] = [
        [userA, userB],
        [userB, userA],
      ];
      for (const [owner, friend] of pairs) {
        const key = this.socialFriendsKey(owner);
        const exists = await redis.exists(key);
        if (!exists) continue;
        if (isMutual) {
          await redis.srem(key, SocialService.FRIENDS_EMPTY_SENTINEL);
          await redis.sadd(key, friend);
        } else {
          await redis.srem(key, friend);
          if ((await redis.scard(key)) === 0) {
            await redis.sadd(key, SocialService.FRIENDS_EMPTY_SENTINEL);
          }
        }
        await redis.expire(key, SocialService.FRIENDS_CACHE_TTL_SEC);
      }
    } catch (err) {
      console.warn("[SocialService] Failed to sync mutual friends Redis cache:", err);
    }
  }
  /**
   * Follows a user. If the target user has isPrivateAccount = true,
   * creates a PENDING follow request. Otherwise, creates an ACCEPTED follow immediately.
   */
  async followUser(followerId: string, targetUserId: string) {
    if (followerId === targetUserId) {
      throw new Error("You cannot follow yourself");
    }

    // 1. Verify target user exists & get privacy setting
    const [targetUser] = await db
      .select({
        id: users.id,
        displayName: users.displayName,
        isPrivateAccount: users.isPrivateAccount,
      })
      .from(users)
      .where(eq(users.id, targetUserId));

    if (!targetUser) {
      throw new Error("Target user not found");
    }

    // 2. Check existing relationship
    const [existing] = await db
      .select()
      .from(userFollows)
      .where(
        and(
          eq(userFollows.followerId, followerId),
          eq(userFollows.followingId, targetUserId)
        )
      );

    if (existing) {
      if (existing.status === "ACCEPTED") {
        return { status: "ACCEPTED", alreadyFollowing: true, isMutualFriend: await this.isMutualFriend(followerId, targetUserId) };
      }
      return { status: "PENDING", alreadyPending: true, isMutualFriend: false };
    }

    const initialStatus = targetUser.isPrivateAccount ? "PENDING" : "ACCEPTED";

    // 3. Insert record
    await db.insert(userFollows).values({
      followerId,
      followingId: targetUserId,
      status: initialStatus,
    });

    // 4. Update Redis caches if ACCEPTED
    if (initialStatus === "ACCEPTED") {
      await redis.sadd(cacheKeys.social.userFollowing(followerId), targetUserId);
      await redis.sadd(cacheKeys.social.userFollowers(targetUserId), followerId);
      await this.bumpFeedVersion(followerId);
    } else {
      await redis.sadd(cacheKeys.social.incomingRequests(targetUserId), followerId);
    }

    // 5. Dispatch notification to target user
    try {
      const [followerUser] = await db
        .select({
          id: users.id,
          displayName: users.displayName,
          avatarUrl: users.avatarUrl,
        })
        .from(users)
        .where(eq(users.id, followerId));

      if (initialStatus === "PENDING") {
        await this.notificationService.createNotification({
          recipientId: targetUserId,
          actorId: followerId,
          type: "FOLLOW_REQUEST",
          entityType: "user",
          entityId: followerId,
          title: "Follow Request",
          body: `${followerUser?.displayName || "A user"} requested to follow you`,
          metadata: {
            requesterId: followerId,
            actorName: followerUser?.displayName,
            avatarUrl: followerUser?.avatarUrl,
          },
        });
      } else {
        await this.notificationService.createNotification({
          recipientId: targetUserId,
          actorId: followerId,
          type: "NEW_FOLLOWER",
          entityType: "user",
          entityId: followerId,
          title: "New Follower",
          body: `${followerUser?.displayName || "A user"} started following you`,
          metadata: {
            followerId,
            actorName: followerUser?.displayName,
            avatarUrl: followerUser?.avatarUrl,
          },
        });
      }
    } catch (notifErr) {
      console.warn("[SocialService] Failed to dispatch follow notification:", notifErr);
    }

    const isMutual = initialStatus === "ACCEPTED" ? await this.isMutualFriend(followerId, targetUserId) : false;
    if (isMutual) {
      await this.syncMutualFriendsCache(followerId, targetUserId, true);
    }

    return {
      status: initialStatus,
      isPrivateAccount: targetUser.isPrivateAccount,
      isMutualFriend: isMutual,
    };
  }

  /**
   * Unfollows a user or cancels a pending outgoing follow request.
   */
  async unfollowUser(followerId: string, targetUserId: string) {
    await db
      .delete(userFollows)
      .where(
        and(
          eq(userFollows.followerId, followerId),
          eq(userFollows.followingId, targetUserId)
        )
      );

    await redis.srem(cacheKeys.social.userFollowing(followerId), targetUserId);
    await redis.srem(cacheKeys.social.userFollowers(targetUserId), followerId);
    await redis.srem(cacheKeys.social.incomingRequests(targetUserId), followerId);
    await this.syncMutualFriendsCache(followerId, targetUserId, false);
    await this.bumpFeedVersion(followerId);

    return { success: true };
  }

  /**
   * Accepts a pending follow request.
   */
  async acceptFollowRequest(targetUserId: string, requesterId: string) {
    const [existing] = await db
      .select()
      .from(userFollows)
      .where(
        and(
          eq(userFollows.followerId, requesterId),
          eq(userFollows.followingId, targetUserId),
          eq(userFollows.status, "PENDING")
        )
      );

    if (!existing) {
      throw new Error("No pending follow request found from this user");
    }

    await db
      .update(userFollows)
      .set({ status: "ACCEPTED", updatedAt: new Date() })
      .where(
        and(
          eq(userFollows.followerId, requesterId),
          eq(userFollows.followingId, targetUserId)
        )
      );

    await redis.srem(cacheKeys.social.incomingRequests(targetUserId), requesterId);
    await redis.sadd(cacheKeys.social.userFollowing(requesterId), targetUserId);
    await redis.sadd(cacheKeys.social.userFollowers(targetUserId), requesterId);
    await this.bumpFeedVersion(requesterId);

    // Dispatch notification to requester
    try {
      const [targetUser] = await db
        .select({
          id: users.id,
          displayName: users.displayName,
          avatarUrl: users.avatarUrl,
        })
        .from(users)
        .where(eq(users.id, targetUserId));

      await this.notificationService.createNotification({
        recipientId: requesterId,
        actorId: targetUserId,
        type: "FOLLOW_ACCEPTED",
        entityType: "user",
        entityId: targetUserId,
        title: "Follow Request Accepted",
        body: `${targetUser?.displayName || "A user"} accepted your follow request`,
        metadata: {
          actorName: targetUser?.displayName,
          avatarUrl: targetUser?.avatarUrl,
        },
      });
    } catch (notifErr) {
      console.warn("[SocialService] Failed to dispatch accept follow notification:", notifErr);
    }

    const isMutual = await this.isMutualFriend(targetUserId, requesterId);
    if (isMutual) {
      await this.syncMutualFriendsCache(targetUserId, requesterId, true);
    }

    return { success: true, status: "ACCEPTED", isMutualFriend: isMutual };
  }

  /**
   * Rejects/declines a pending follow request.
   */
  async rejectFollowRequest(targetUserId: string, requesterId: string) {
    await db
      .delete(userFollows)
      .where(
        and(
          eq(userFollows.followerId, requesterId),
          eq(userFollows.followingId, targetUserId),
          eq(userFollows.status, "PENDING")
        )
      );

    await redis.srem(cacheKeys.social.incomingRequests(targetUserId), requesterId);

    return { success: true };
  }

  /**
   * Checks if two users mutually follow each other with ACCEPTED status (Friends).
   */
  async isMutualFriend(userA: string, userB: string): Promise<boolean> {
    const follows = await db
      .select({
        followerId: userFollows.followerId,
        followingId: userFollows.followingId,
      })
      .from(userFollows)
      .where(
        and(
          or(
            and(eq(userFollows.followerId, userA), eq(userFollows.followingId, userB)),
            and(eq(userFollows.followerId, userB), eq(userFollows.followingId, userA))
          ),
          eq(userFollows.status, "ACCEPTED")
        )
      );

    return follows.length === 2;
  }

  /**
   * Rotates the cache generation for a user's feed. Old pages keep their TTL
   * and expire naturally; new reads use the fresh generation.
   */
  private async bumpFeedVersion(userId: string): Promise<void> {
    try {
      await redis.incr(cacheKeys.social.feedVersion(userId));
    } catch (err) {
      console.warn("[SocialService] Failed to bump feed version:", err);
    }
  }

  /**
   * Evaluates the granular relationship between current user and target user.
   */
  async getRelationshipStatus(
    currentUserId: string,
    targetUserId: string
  ): Promise<RelationshipStatus> {
    if (currentUserId === targetUserId) {
      return "SELF";
    }

    const records = await db
      .select({
        followerId: userFollows.followerId,
        followingId: userFollows.followingId,
        status: userFollows.status,
      })
      .from(userFollows)
      .where(
        or(
          and(
            eq(userFollows.followerId, currentUserId),
            eq(userFollows.followingId, targetUserId)
          ),
          and(
            eq(userFollows.followerId, targetUserId),
            eq(userFollows.followingId, currentUserId)
          )
        )
      );

    const forward = records.find(
      (r) => r.followerId === currentUserId && r.followingId === targetUserId
    );
    const reverse = records.find(
      (r) => r.followerId === targetUserId && r.followingId === currentUserId
    );

    if (forward?.status === "ACCEPTED" && reverse?.status === "ACCEPTED") {
      return "FRIENDS";
    }
    if (forward?.status === "ACCEPTED") {
      return "FOLLOWING";
    }
    if (forward?.status === "PENDING") {
      return "PENDING_SENT";
    }
    if (reverse?.status === "PENDING") {
      return "PENDING_RECEIVED";
    }

    return "NONE";
  }

  /**
   * Retrieves pending incoming follow requests for the authenticated user.
   */
  async getIncomingRequests(userId: string) {
    const requests = await db
      .select({
        requesterId: users.id,
        displayName: users.displayName,
        avatarUrl: users.avatarUrl,
        createdAt: userFollows.createdAt,
      })
      .from(userFollows)
      .innerJoin(users, eq(userFollows.followerId, users.id))
      .where(
        and(
          eq(userFollows.followingId, userId),
          eq(userFollows.status, "PENDING")
        )
      )
      .orderBy(desc(userFollows.createdAt));

    return requests;
  }

  /**
   * Retrieves all mutual friends (two-way accepted follows) of the user.
   */
  async getMutualFriends(userId: string) {
    // 1. Get all users followed by userId with ACCEPTED status
    const following = await db
      .select({ targetId: userFollows.followingId })
      .from(userFollows)
      .where(
        and(
          eq(userFollows.followerId, userId),
          eq(userFollows.status, "ACCEPTED")
        )
      );

    if (following.length === 0) return [];
    const followingIds = following.map((f) => f.targetId);

    // 2. Find which of those users also follow userId back with ACCEPTED status
    const mutuals = await db
      .select({
        id: users.id,
        displayName: users.displayName,
        avatarUrl: users.avatarUrl,
        listeningActivityPrivacy: users.listeningActivityPrivacy,
        isPrivateAccount: users.isPrivateAccount,
      })
      .from(userFollows)
      .innerJoin(users, eq(userFollows.followerId, users.id))
      .where(
        and(
          eq(userFollows.followingId, userId),
          eq(userFollows.status, "ACCEPTED"),
          inArray(userFollows.followerId, followingIds)
        )
      );

    return mutuals;
  }

  /**
   * Returns mutual friend IDs and hydrates `user:<id>:social:friends` in Redis.
   */
  async getMutualFriendIds(userId: string): Promise<string[]> {
    const mutuals = await this.getMutualFriends(userId);
    const friendIds = mutuals.map((m) => m.id);
    const key = this.socialFriendsKey(userId);

    try {
      const pipeline = redis.pipeline();
      pipeline.del(key);
      if (friendIds.length > 0) {
        pipeline.sadd(key, ...friendIds);
      } else {
        pipeline.sadd(key, SocialService.FRIENDS_EMPTY_SENTINEL);
      }
      pipeline.expire(key, SocialService.FRIENDS_CACHE_TTL_SEC);
      await pipeline.exec();
    } catch (err) {
      console.warn("[SocialService] Failed to hydrate mutual friends Redis cache:", err);
    }

    return friendIds;
  }

  private async assertCanViewSocialGraph(
    targetUserId: string,
    viewerUserId?: string
  ): Promise<void> {
    const [target] = await db
      .select({
        id: users.id,
        isActive: users.isActive,
        isPrivateAccount: users.isPrivateAccount,
      })
      .from(users)
      .where(eq(users.id, targetUserId))
      .limit(1);

    if (!target || !target.isActive) {
      throw Object.assign(new Error("User not found"), { statusCode: 404 });
    }

    if (!target.isPrivateAccount || viewerUserId === targetUserId) {
      return;
    }

    if (viewerUserId) {
      const [follow] = await db
        .select({ followerId: userFollows.followerId })
        .from(userFollows)
        .where(
          and(
            eq(userFollows.followerId, viewerUserId),
            eq(userFollows.followingId, targetUserId),
            eq(userFollows.status, "ACCEPTED")
          )
        )
        .limit(1);
      if (follow) {
        return;
      }
    }

    throw Object.assign(new Error("This account's follower graph is private"), {
      statusCode: 403,
    });
  }

  /**
   * Retrieves users who follow the target user (with ACCEPTED status).
   */
  async getFollowers(targetUserId: string, viewerUserId?: string) {
    await this.assertCanViewSocialGraph(targetUserId, viewerUserId);
    return await db
      .select({
        id: users.id,
        displayName: users.displayName,
        avatarUrl: users.avatarUrl,
        createdAt: userFollows.createdAt,
      })
      .from(userFollows)
      .innerJoin(users, eq(userFollows.followerId, users.id))
      .where(
        and(
          eq(userFollows.followingId, targetUserId),
          eq(userFollows.status, "ACCEPTED")
        )
      )
      .orderBy(desc(userFollows.createdAt));
  }

  /**
   * Retrieves users followed by the target user (with ACCEPTED status).
   */
  async getFollowing(targetUserId: string, viewerUserId?: string) {
    await this.assertCanViewSocialGraph(targetUserId, viewerUserId);
    return await db
      .select({
        id: users.id,
        displayName: users.displayName,
        avatarUrl: users.avatarUrl,
        createdAt: userFollows.createdAt,
      })
      .from(userFollows)
      .innerJoin(users, eq(userFollows.followingId, users.id))
      .where(
        and(
          eq(userFollows.followerId, targetUserId),
          eq(userFollows.status, "ACCEPTED")
        )
      )
      .orderBy(desc(userFollows.createdAt));
  }

  /**
   * Searches for community members and enriches results with relationship status.
   */
  async searchUsers(currentUserId: string, query?: string, limit = 20) {
    const trimmed = query?.trim() || "";
    // Display names only: matching email addresses would let anyone probe
    // whether an account exists for a given address.
    const condition = trimmed
      ? and(
          ne(users.id, currentUserId),
          ilike(users.displayName, `%${trimmed}%`)
        )
      : ne(users.id, currentUserId);

    const candidates = await db
      .select({
        id: users.id,
        displayName: users.displayName,
        avatarUrl: users.avatarUrl,
        role: users.role,
        isPrivateAccount: users.isPrivateAccount,
      })
      .from(users)
      .where(condition)
      .orderBy(asc(users.displayName))
      .limit(limit);

    if (candidates.length === 0) return [];

    // One relationship query for the whole page instead of one per candidate.
    const candidateIds = candidates.map((candidate) => candidate.id);
    const relationships = await db
      .select({
        followerId: userFollows.followerId,
        followingId: userFollows.followingId,
        status: userFollows.status,
      })
      .from(userFollows)
      .where(
        or(
          and(
            eq(userFollows.followerId, currentUserId),
            inArray(userFollows.followingId, candidateIds)
          ),
          and(
            inArray(userFollows.followerId, candidateIds),
            eq(userFollows.followingId, currentUserId)
          )
        )
      );

    const byUserId = new Map<
      string,
      { forward?: string; reverse?: string }
    >();
    for (const record of relationships) {
      const otherId =
        record.followerId === currentUserId
          ? record.followingId
          : record.followerId;
      const entry = byUserId.get(otherId) ?? {};
      if (record.followerId === currentUserId) {
        entry.forward = record.status;
      } else {
        entry.reverse = record.status;
      }
      byUserId.set(otherId, entry);
    }

    return candidates.map((candidate) => {
      const relation = byUserId.get(candidate.id);
      let relationship: RelationshipStatus = "NONE";

      if (relation?.forward === "ACCEPTED" && relation?.reverse === "ACCEPTED") {
        relationship = "FRIENDS";
      } else if (relation?.forward === "ACCEPTED") {
        relationship = "FOLLOWING";
      } else if (relation?.forward === "PENDING") {
        relationship = "PENDING_SENT";
      } else if (relation?.reverse === "PENDING") {
        relationship = "PENDING_RECEIVED";
      }

      return { ...candidate, relationship };
    });
  }

  /**
   * Aggregates a chronological social activity feed for the current user.
   * Combines:
   * 1. New published releases from followed artists
   * 2. Public playlists created by followed users
   * 3. Public playlists saved by friends
   * 4. Tracks liked by friends
   * The feed is strictly personal: a source is only queried when the user
   * follows the accounts that feed it, and a new account sees an empty feed.
   */
  async getFeed(
    currentUserId: string,
    query: SocialFeedQuery
  ): Promise<SocialFeedResponse> {
    const { cursor, limit = 20, filter = "all" } = query;
    // Rotate with follow changes so a cached page cannot outlive a new follow.
    const feedVersion =
      (await redis.get(cacheKeys.social.feedVersion(currentUserId))) ?? "0";
    const cacheTag = `${feedVersion}:${cursor || "initial"}:${filter}:${limit}`;
    const cacheKey = cacheKeys.social.feed(currentUserId, cacheTag);

    // 1. Check Redis cache
    const cached = await redis.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached) as SocialFeedResponse;
      } catch {
        // invalid JSON cache, proceed to live query
      }
    }

    // 2. Fetch followed artist IDs & followed user IDs
    const [followedArtists, followedUsers] = await Promise.all([
      db
        .select({ artistId: artistFollowers.artistId })
        .from(artistFollowers)
        .where(eq(artistFollowers.userId, currentUserId)),
      db
        .select({ followingId: userFollows.followingId })
        .from(userFollows)
        .where(
          and(
            eq(userFollows.followerId, currentUserId),
            eq(userFollows.status, "ACCEPTED")
          )
        ),
    ]);

    const followedArtistIds = followedArtists.map((r) => r.artistId);
    const followedUserIds = followedUsers.map((r) => r.followingId);
    const meta = {
      followingArtists: followedArtistIds.length,
      followingPeople: followedUserIds.length,
    };

    const cursorDate = cursor ? new Date(cursor) : null;
    const fetchLimit = limit + 10; // headroom for the merged timeline

    /*
     * Only query a source the user actually follows. Without this guard a user
     * who follows artists (but no people) would receive every public playlist
     * on the platform, and vice versa. No follows at all means no feed content,
     * not a global highlight reel.
     */
    const includeReleases =
      (filter === "all" || filter === "releases") &&
      followedArtistIds.length > 0;
    const includePlaylists =
      (filter === "all" || filter === "playlists") &&
      followedUserIds.length > 0;
    const includeFriendActivity =
      (filter === "all" || filter === "friends") &&
      followedUserIds.length > 0;

    if (!includeReleases && !includePlaylists && !includeFriendActivity) {
      const emptyResponse: SocialFeedResponse = {
        items: [],
        nextCursor: null,
        hasMore: false,
        meta,
      };
      await redis.set(cacheKey, JSON.stringify(emptyResponse), "EX", 45);
      return emptyResponse;
    }

    const loadReleases = async (): Promise<FeedItem[]> => {
      if (!includeReleases) return [];

      const conditions = [
        isNull(albums.deletedAt),
        eq(albums.scope, "GLOBAL"),
        eq(albums.status, "PUBLISHED"),
        eq(albums.visibility, "PUBLIC"),
        inArray(albums.artistId, followedArtistIds),
      ];
      if (cursorDate) {
        conditions.push(lt(albums.publishedAt, cursorDate));
      }

      const rows = await db
        .select({
          id: albums.id,
          title: albums.title,
          slug: albums.slug,
          albumType: albums.albumType,
          coverImageUrl: albums.coverImageUrl,
          publishedAt: albums.publishedAt,
          createdAt: albums.createdAt,
          artistId: artistProfiles.id,
          stageName: artistProfiles.stageName,
          artistSlug: artistProfiles.slug,
          bannerUrl: artistProfiles.bannerUrl,
          avatarUrl: artistProfiles.avatarUrl,
        })
        .from(albums)
        .innerJoin(artistProfiles, eq(albums.artistId, artistProfiles.id))
        .where(and(...conditions))
        .orderBy(desc(albums.publishedAt))
        .limit(fetchLimit);

      return rows.map((rel) => {
        const itemDate = rel.publishedAt || rel.createdAt;
        return {
          id: `release:${rel.id}`,
          type: "NEW_RELEASE",
          timestamp: itemDate.toISOString(),
          actor: {
            id: rel.artistId,
            name: rel.stageName,
            avatarUrl: rel.avatarUrl || rel.bannerUrl,
            slug: rel.artistSlug,
            isArtist: true,
          },
          target: {
            id: rel.id,
            title: rel.title,
            subtitle: `${rel.albumType || "Album"} · ${rel.stageName}`,
            coverImageUrl: rel.coverImageUrl,
            slug: rel.slug,
            type: "album",
          },
        };
      });
    };

    const loadPlaylists = async (): Promise<FeedItem[]> => {
      if (!includePlaylists) return [];

      const conditions = [
        eq(playlists.visibility, "PUBLIC"),
        inArray(playlists.ownerId, followedUserIds),
      ];
      if (cursorDate) {
        conditions.push(lt(playlists.createdAt, cursorDate));
      }

      const rows = await db
        .select({
          id: playlists.id,
          title: playlists.title,
          coverImageUrl: playlists.coverImageUrl,
          savesCount: playlists.savesCount,
          createdAt: playlists.createdAt,
          ownerId: users.id,
          ownerName: users.displayName,
          ownerAvatar: users.avatarUrl,
        })
        .from(playlists)
        .innerJoin(users, eq(playlists.ownerId, users.id))
        .where(and(...conditions))
        .orderBy(desc(playlists.createdAt))
        .limit(fetchLimit);

      return rows.map((pl) => ({
        id: `playlist:${pl.id}`,
        type: "PLAYLIST_CREATED",
        timestamp: pl.createdAt.toISOString(),
        actor: {
          id: pl.ownerId,
          name: pl.ownerName,
          avatarUrl: pl.ownerAvatar,
          isArtist: false,
        },
        target: {
          id: pl.id,
          title: pl.title,
          subtitle: `Playlist · ${pl.savesCount || 0} saves`,
          coverImageUrl: pl.coverImageUrl,
          type: "playlist",
        },
      }));
    };

    const loadSavedPlaylists = async (): Promise<FeedItem[]> => {
      if (!includeFriendActivity) return [];

      const conditions = [
        inArray(userLibraryPlaylists.userId, followedUserIds),
        eq(playlists.visibility, "PUBLIC"),
      ];
      if (cursorDate) {
        conditions.push(lt(userLibraryPlaylists.savedAt, cursorDate));
      }

      const rows = await db
        .select({
          userId: userLibraryPlaylists.userId,
          savedAt: userLibraryPlaylists.savedAt,
          playlistId: playlists.id,
          playlistTitle: playlists.title,
          coverImageUrl: playlists.coverImageUrl,
          userName: users.displayName,
          userAvatar: users.avatarUrl,
        })
        .from(userLibraryPlaylists)
        .innerJoin(playlists, eq(userLibraryPlaylists.playlistId, playlists.id))
        .innerJoin(users, eq(userLibraryPlaylists.userId, users.id))
        .where(and(...conditions))
        .orderBy(desc(userLibraryPlaylists.savedAt))
        .limit(fetchLimit);

      return rows.map((sp) => ({
        id: `save:${sp.userId}:${sp.playlistId}`,
        type: "PLAYLIST_SAVED",
        timestamp: sp.savedAt.toISOString(),
        actor: {
          id: sp.userId,
          name: sp.userName,
          avatarUrl: sp.userAvatar,
          isArtist: false,
        },
        target: {
          id: sp.playlistId,
          title: sp.playlistTitle,
          subtitle: "Saved to library",
          coverImageUrl: sp.coverImageUrl,
          type: "playlist",
        },
      }));
    };

    const loadLikedSongs = async (): Promise<FeedItem[]> => {
      if (!includeFriendActivity) return [];

      const conditions = [
        inArray(songLikes.userId, followedUserIds),
        isPublicLiveSongCondition(),
      ];
      if (cursorDate) {
        conditions.push(lt(songLikes.createdAt, cursorDate));
      }

      const rows = await db
        .select({
          userId: songLikes.userId,
          createdAt: songLikes.createdAt,
          songId: songs.id,
          songTitle: songs.title,
          coverImageUrl: songs.coverImageUrl,
          audioUrl: songs.audioUrl,
          durationSeconds: songs.durationSeconds,
          isExplicit: songs.isExplicit,
          artistName: artistProfiles.stageName,
          userName: users.displayName,
          userAvatar: users.avatarUrl,
        })
        .from(songLikes)
        .innerJoin(songs, eq(songLikes.songId, songs.id))
        .innerJoin(artistProfiles, eq(songs.artistId, artistProfiles.id))
        .leftJoin(albums, eq(songs.albumId, albums.id))
        .innerJoin(users, eq(songLikes.userId, users.id))
        .where(and(...conditions))
        .orderBy(desc(songLikes.createdAt))
        .limit(fetchLimit);

      return rows.map((sl) => ({
        id: `like:${sl.userId}:${sl.songId}`,
        type: "SONG_LIKED",
        timestamp: sl.createdAt.toISOString(),
        actor: {
          id: sl.userId,
          name: sl.userName,
          avatarUrl: sl.userAvatar,
          isArtist: false,
        },
        target: {
          id: sl.songId,
          title: sl.songTitle,
          subtitle: `Track · ${sl.artistName}`,
          coverImageUrl: sl.coverImageUrl,
          type: "song",
          audioUrl: sl.audioUrl,
          durationSeconds: sl.durationSeconds,
          isExplicit: sl.isExplicit,
        },
      }));
    };

    // The four sources are independent — run them together instead of serially.
    const [releaseItems, playlistItems, savedPlaylistItems, likedSongItems] =
      await Promise.all([
        loadReleases(),
        loadPlaylists(),
        loadSavedPlaylists(),
        loadLikedSongs(),
      ]);

    const items: FeedItem[] = [
      ...releaseItems,
      ...playlistItems,
      ...savedPlaylistItems,
      ...likedSongItems,
    ];

    // Deduplicate items by ID
    const uniqueMap = new Map<string, FeedItem>();
    for (const item of items) {
      uniqueMap.set(item.id, item);
    }

    // Sort chronologically descending
    const sorted = Array.from(uniqueMap.values()).sort(
      (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );

    // Apply limit & pagination
    const pageItems = sorted.slice(0, limit);
    const hasMore = sorted.length > limit;
    const nextCursor = hasMore ? pageItems[pageItems.length - 1].timestamp : null;

    const response: SocialFeedResponse = {
      items: pageItems,
      nextCursor,
      hasMore,
      meta,
    };

    // Cache in Redis for 45 seconds
    await redis.set(cacheKey, JSON.stringify(response), "EX", 45);

    return response;
  }
}
