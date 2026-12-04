import { config } from "../config";
import { DEFAULT_MAX_PARTICIPANTS, redis, redisKeys } from "../redis";

const EMPTY_SENTINEL = "__EMPTY__";

export interface JamUserEntitlements {
  canHostJam: boolean;
  maxJamParticipants: number;
}

interface InternalJamContextResponse {
  canHostJam: boolean;
  maxJamParticipants: number;
  friendIds: string[];
}

async function fetchUserContextFromServer(
  userId: string
): Promise<InternalJamContextResponse | null> {
  try {
    const res = await fetch(
      `${config.SERVER_INTERNAL_URL}/api/v1/internal/jam/user-context/${encodeURIComponent(userId)}`,
      {
        method: "GET",
        headers: {
          "x-internal-secret": config.INTERNAL_API_SECRET,
        },
        signal: AbortSignal.timeout(2000),
      }
    );

    if (!res.ok) {
      return null;
    }

    const data = (await res.json()) as Partial<InternalJamContextResponse>;
    return {
      canHostJam: Boolean(data.canHostJam),
      maxJamParticipants:
        typeof data.maxJamParticipants === "number" && data.maxJamParticipants >= 1
          ? Math.floor(data.maxJamParticipants)
          : DEFAULT_MAX_PARTICIPANTS,
      friendIds: Array.isArray(data.friendIds) ? data.friendIds : [],
    };
  } catch {
    return null;
  }
}

export async function getUserHostEntitlements(
  userId: string
): Promise<JamUserEntitlements> {
  try {
    const cached = await redis.get(redisKeys.userEntitlements(userId));
    if (cached) {
      const parsed = JSON.parse(cached) as {
        features?: Record<string, boolean | number>;
      };
      const features = parsed.features || {};
      const maxParticipantsRaw = features.max_jam_participants;
      return {
        canHostJam: features.can_host_jam === true,
        maxJamParticipants:
          typeof maxParticipantsRaw === "number" && maxParticipantsRaw >= 1
            ? Math.floor(maxParticipantsRaw)
            : DEFAULT_MAX_PARTICIPANTS,
      };
    }
  } catch {
    // Fall through to server lookup
  }

  const serverCtx = await fetchUserContextFromServer(userId);
  if (serverCtx) {
    return {
      canHostJam: serverCtx.canHostJam,
      maxJamParticipants: serverCtx.maxJamParticipants,
    };
  }

  // Fail closed when entitlements cannot be verified
  return {
    canHostJam: false,
    maxJamParticipants: DEFAULT_MAX_PARTICIPANTS,
  };
}

export async function isHostFriend(
  hostId: string,
  candidateUserId: string,
  roomCode: string
): Promise<boolean> {
  const isExplicitFriend = await redis.sismember(
    redisKeys.roomFriends(roomCode),
    candidateUserId
  );
  if (isExplicitFriend === 1) {
    return true;
  }

  const friendsKey = redisKeys.userSocialFriends(hostId);
  const exists = await redis.exists(friendsKey);
  if (exists === 1) {
    const isCachedFriend = await redis.sismember(friendsKey, candidateUserId);
    return isCachedFriend === 1;
  }

  // Cache miss: ask server to resolve mutual friends from Postgres & hydrate Redis
  const serverCtx = await fetchUserContextFromServer(hostId);
  if (serverCtx) {
    // Ensure sentinel is stored if server didn't hydrate (e.g. mocked server)
    try {
      const stillMissing = (await redis.exists(friendsKey)) === 0;
      if (stillMissing) {
        if (serverCtx.friendIds.length > 0) {
          await redis.sadd(friendsKey, ...serverCtx.friendIds);
        } else {
          await redis.sadd(friendsKey, EMPTY_SENTINEL);
        }
        await redis.expire(friendsKey, 86400);
      }
    } catch {
      // Ignore cache warming failure
    }
    return serverCtx.friendIds.includes(candidateUserId);
  }

  // Fail closed when friendship cannot be verified
  return false;
}
