import { randomInt } from "node:crypto";
import {
  DEFAULT_MAX_PARTICIPANTS,
  MAX_QUEUE_SIZE,
  redis,
  redisKeys,
  SESSION_TTL_SEC,
} from "../redis";
import type {
  AuthenticatedUser,
  JamRoomMeta,
  PlayerTrack,
  PlaybackState,
  RoomMember,
  RoomPrivacy,
} from "../types";
import { getUserHostEntitlements, isHostFriend } from "./context.service";

const CODE_CHARS = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const JOIN_RATE_LIMIT_MAX = 10;
const JOIN_RATE_LIMIT_WINDOW_SEC = 60;

const ADD_QUEUE_LUA = `
local key = KEYS[1]
local maxLen = tonumber(ARGV[1])
local item = ARGV[2]
local ttl = tonumber(ARGV[3])
if redis.call('LLEN', key) >= maxLen then
  return {err = 'QUEUE_FULL'}
end
redis.call('RPUSH', key, item)
redis.call('EXPIRE', key, ttl)
return redis.call('LRANGE', key, 0, -1)
`;

const REMOVE_QUEUE_LUA = `
local key = KEYS[1]
local idx = tonumber(ARGV[1])
local userId = ARGV[2]
local isHost = ARGV[3] == '1'
local ttl = tonumber(ARGV[4])
local list = redis.call('LRANGE', key, 0, -1)
if idx < 0 or idx >= #list then
  return list
end
local target = cjson.decode(list[idx + 1])
if not isHost and target.addedByUserId ~= userId then
  return {err = 'NOT_PERMITTED_TO_REMOVE_TRACK'}
end
table.remove(list, idx + 1)
redis.call('DEL', key)
if #list > 0 then
  redis.call('RPUSH', key, unpack(list))
  redis.call('EXPIRE', key, ttl)
end
return list
`;

const REORDER_QUEUE_LUA = `
local key = KEYS[1]
local fromIdx = tonumber(ARGV[1])
local toIdx = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
local list = redis.call('LRANGE', key, 0, -1)
if fromIdx < 0 or fromIdx >= #list or toIdx < 0 or toIdx >= #list or fromIdx == toIdx then
  return list
end
local item = table.remove(list, fromIdx + 1)
table.insert(list, toIdx + 1, item)
redis.call('DEL', key)
if #list > 0 then
  redis.call('RPUSH', key, unpack(list))
  redis.call('EXPIRE', key, ttl)
end
return list
`;

function generateCode(length = 6): string {
  let slug = "";
  for (let i = 0; i < length; i++) {
    slug += CODE_CHARS.charAt(randomInt(CODE_CHARS.length));
  }
  return `JAM-${slug}`;
}

export class RoomService {
  /**
   * Generates a unique 6-character room code (fallbacks to 8 chars on collision).
   */
  private async generateUniqueCode(): Promise<string> {
    for (let attempt = 0; attempt < 10; attempt++) {
      const code = generateCode(6);
      const exists = await redis.exists(redisKeys.roomMeta(code));
      if (!exists) return code;
    }
    return generateCode(8);
  }

  private async checkJoinRateLimit(userId: string): Promise<void> {
    const key = redisKeys.joinRateLimit(userId);
    const countStr = await redis.get(key);
    if (countStr && parseInt(countStr, 10) >= JOIN_RATE_LIMIT_MAX) {
      throw new Error("RATE_LIMITED");
    }
  }

  private async recordFailedJoin(userId: string): Promise<void> {
    const key = redisKeys.joinRateLimit(userId);
    const count = await redis.incr(key);
    if (count === 1) {
      await redis.expire(key, JOIN_RATE_LIMIT_WINDOW_SEC);
    }
  }

  /**
   * Creates a new Jam room (enforcing host entitlement and participant cap).
   */
  public async createRoom(
    host: AuthenticatedUser,
    options?: {
      privacy?: RoomPrivacy;
      allowGuestQueue?: boolean;
      initialTrack?: PlayerTrack;
      initialPositionMs?: number;
      friendIds?: string[];
      connId?: string;
    }
  ): Promise<{ room: JamRoomMeta; hostMember: RoomMember }> {
    const entitlements = await getUserHostEntitlements(host.id);
    if (!entitlements.canHostJam) {
      throw new Error("ENTITLEMENT_REQUIRED");
    }

    const roomCode = await this.generateUniqueCode();
    const now = Date.now();

    const room: JamRoomMeta = {
      roomCode,
      hostId: host.id,
      hostName: host.displayName,
      privacy: options?.privacy || "FRIENDS_ONLY",
      allowGuestQueue: options?.allowGuestQueue ?? true,
      maxParticipants: entitlements.maxJamParticipants,
      playbackState: options?.initialTrack ? "PLAYING" : "PAUSED",
      currentTrack: options?.initialTrack || null,
      anchorPositionMs: Math.max(0, Math.round(options?.initialPositionMs ?? 0)),
      anchorServerTime: now,
      createdAt: now,
      lastActivity: now,
    };

    const hostMember: RoomMember = {
      userId: host.id,
      displayName: host.displayName,
      avatarUrl: host.avatarUrl || null,
      role: "HOST",
      joinedAt: now,
      lastPing: now,
    };

    const metaKey = redisKeys.roomMeta(roomCode);
    const membersKey = redisKeys.roomMembers(roomCode);
    const queueKey = redisKeys.roomQueue(roomCode);
    const userActiveKey = redisKeys.userActiveRoom(host.id);

    const pipeline = redis.pipeline();

    pipeline.hset(metaKey, {
      roomCode: room.roomCode,
      hostId: room.hostId,
      hostName: room.hostName,
      privacy: room.privacy,
      allowGuestQueue: room.allowGuestQueue.toString(),
      maxParticipants: room.maxParticipants.toString(),
      playbackState: room.playbackState,
      currentTrack: room.currentTrack ? JSON.stringify(room.currentTrack) : "",
      anchorPositionMs: room.anchorPositionMs.toString(),
      anchorServerTime: room.anchorServerTime.toString(),
      createdAt: room.createdAt.toString(),
      lastActivity: room.lastActivity.toString(),
    });
    pipeline.expire(metaKey, SESSION_TTL_SEC);

    pipeline.hset(membersKey, host.id, JSON.stringify(hostMember));
    pipeline.expire(membersKey, SESSION_TTL_SEC);

    if (options?.connId) {
      const connsKey = redisKeys.roomUserConns(roomCode, host.id);
      pipeline.sadd(connsKey, options.connId);
      pipeline.expire(connsKey, SESSION_TTL_SEC);
    }

    pipeline.expire(queueKey, SESSION_TTL_SEC);
    pipeline.set(userActiveKey, roomCode, "EX", SESSION_TTL_SEC);

    if (
      options?.privacy === "FRIENDS_ONLY" &&
      options.friendIds &&
      options.friendIds.length > 0
    ) {
      const friendsKey = redisKeys.roomFriends(roomCode);
      pipeline.sadd(friendsKey, ...options.friendIds);
      pipeline.expire(friendsKey, SESSION_TTL_SEC);
    }

    await pipeline.exec();

    return { room, hostMember };
  }

  /**
   * Retrieves full room metadata from Redis.
   */
  public async getRoom(roomCode: string): Promise<JamRoomMeta | null> {
    const metaKey = redisKeys.roomMeta(roomCode);
    const raw = await redis.hgetall(metaKey);

    if (!raw || !raw.roomCode) return null;

    let currentTrack: PlayerTrack | null = null;
    if (raw.currentTrack) {
      try {
        currentTrack = JSON.parse(raw.currentTrack);
      } catch {
        currentTrack = null;
      }
    }

    const parsedMax = parseInt(raw.maxParticipants || "", 10);

    return {
      roomCode: raw.roomCode,
      hostId: raw.hostId,
      hostName: raw.hostName,
      privacy: (raw.privacy as RoomPrivacy) || "FRIENDS_ONLY",
      allowGuestQueue: raw.allowGuestQueue === "true",
      maxParticipants:
        Number.isFinite(parsedMax) && parsedMax >= 1
          ? parsedMax
          : DEFAULT_MAX_PARTICIPANTS,
      playbackState: (raw.playbackState as PlaybackState) || "PAUSED",
      currentTrack,
      anchorPositionMs: parseInt(raw.anchorPositionMs || "0", 10),
      anchorServerTime: parseInt(raw.anchorServerTime || "0", 10),
      createdAt: parseInt(raw.createdAt || "0", 10),
      lastActivity: parseInt(raw.lastActivity || "0", 10),
    };
  }

  /**
   * Retrieves all members connected to a room.
   */
  public async getMembers(roomCode: string): Promise<RoomMember[]> {
    const membersKey = redisKeys.roomMembers(roomCode);
    const raw = await redis.hgetall(membersKey);
    if (!raw) return [];

    const members: RoomMember[] = [];
    for (const val of Object.values(raw)) {
      try {
        members.push(JSON.parse(val));
      } catch {
        // ignore malformed entries
      }
    }

    return members.sort((a, b) => a.joinedAt - b.joinedAt);
  }

  /**
   * Retrieves the collaborative queue for a room.
   */
  public async getQueue(roomCode: string): Promise<PlayerTrack[]> {
    const queueKey = redisKeys.roomQueue(roomCode);
    const raw = await redis.lrange(queueKey, 0, -1);
    if (!raw || raw.length === 0) return [];

    const tracks: PlayerTrack[] = [];
    for (const item of raw) {
      try {
        tracks.push(JSON.parse(item));
      } catch {
        // ignore
      }
    }
    return tracks;
  }

  private parseQueueStrings(rawList: unknown): PlayerTrack[] {
    if (!Array.isArray(rawList)) return [];
    const tracks: PlayerTrack[] = [];
    for (const item of rawList) {
      if (typeof item !== "string") continue;
      try {
        tracks.push(JSON.parse(item));
      } catch {
        // ignore
      }
    }
    return tracks;
  }

  /**
   * Adds a user (and connection ID) to an existing room.
   */
  public async joinRoom(
    roomCode: string,
    user: AuthenticatedUser,
    connId?: string
  ): Promise<{
    room: JamRoomMeta;
    members: RoomMember[];
    queue: PlayerTrack[];
    member: RoomMember;
    isHost: boolean;
    isNewMember: boolean;
  }> {
    const normalizedCode = roomCode.toUpperCase().trim();
    await this.checkJoinRateLimit(user.id);

    const room = await this.getRoom(normalizedCode);
    if (!room) {
      await this.recordFailedJoin(user.id);
      throw new Error("ROOM_NOT_FOUND");
    }

    const isHost = room.hostId === user.id;

    // Privacy Check for non-hosts (FRIENDS_ONLY fails closed; INVITE_ONLY requires exact room code)
    if (!isHost && room.privacy === "FRIENDS_ONLY") {
      const allowed = await isHostFriend(room.hostId, user.id, normalizedCode);
      if (!allowed) {
        await this.recordFailedJoin(user.id);
        throw new Error("FRIENDS_ONLY_ROOM");
      }
    }

    const now = Date.now();
    const membersKey = redisKeys.roomMembers(normalizedCode);
    const existingRaw = await redis.hget(membersKey, user.id);

    if (!existingRaw && !isHost) {
      const currentCount = await redis.hlen(membersKey);
      if (currentCount >= room.maxParticipants) {
        throw new Error("ROOM_FULL");
      }
    }

    let member: RoomMember;
    const isNewMember = !existingRaw;

    if (existingRaw) {
      try {
        member = JSON.parse(existingRaw);
        member.lastPing = now;
        member.displayName = user.displayName;
        member.avatarUrl = user.avatarUrl || member.avatarUrl || null;
        if (isHost) member.role = "HOST";
      } catch {
        member = {
          userId: user.id,
          displayName: user.displayName,
          avatarUrl: user.avatarUrl || null,
          role: isHost ? "HOST" : "LISTENER",
          joinedAt: now,
          lastPing: now,
        };
      }
    } else {
      member = {
        userId: user.id,
        displayName: user.displayName,
        avatarUrl: user.avatarUrl || null,
        role: isHost ? "HOST" : "LISTENER",
        joinedAt: now,
        lastPing: now,
      };
    }

    const pipeline = redis.pipeline();
    pipeline.hset(membersKey, user.id, JSON.stringify(member));
    pipeline.set(redisKeys.userActiveRoom(user.id), room.roomCode, "EX", SESSION_TTL_SEC);
    if (connId) {
      const connsKey = redisKeys.roomUserConns(normalizedCode, user.id);
      pipeline.sadd(connsKey, connId);
      pipeline.expire(connsKey, SESSION_TTL_SEC);
    }
    pipeline.expire(redisKeys.roomMeta(normalizedCode), SESSION_TTL_SEC);
    pipeline.expire(membersKey, SESSION_TTL_SEC);
    pipeline.expire(redisKeys.roomQueue(normalizedCode), SESSION_TTL_SEC);
    await pipeline.exec();

    const [members, queue] = await Promise.all([
      this.getMembers(normalizedCode),
      this.getQueue(normalizedCode),
    ]);

    return {
      room,
      members,
      queue,
      member,
      isHost,
      isNewMember,
    };
  }

  /**
   * Removes a single WebSocket connection from the user's room connection set.
   * Returns how many active connections remain for this user in the room.
   */
  public async removeConnection(
    roomCode: string,
    userId: string,
    connId: string
  ): Promise<number> {
    const connsKey = redisKeys.roomUserConns(roomCode, userId);
    await redis.srem(connsKey, connId);
    return redis.scard(connsKey);
  }

  public async getUserConnectionCount(
    roomCode: string,
    userId: string
  ): Promise<number> {
    return redis.scard(redisKeys.roomUserConns(roomCode, userId));
  }

  /**
   * Removes a user from a room.
   * If host leaves, automatically promotes the next senior member or cleans up empty room.
   */
  public async leaveRoom(
    roomCode: string,
    userId: string
  ): Promise<{
    room: JamRoomMeta | null;
    newHost: RoomMember | null;
    remainingMembers: RoomMember[];
    isRoomClosed: boolean;
  }> {
    const normalizedCode = roomCode.toUpperCase().trim();
    const room = await this.getRoom(normalizedCode);

    const membersKey = redisKeys.roomMembers(normalizedCode);
    const connsKey = redisKeys.roomUserConns(normalizedCode, userId);
    const activeKey = redisKeys.userActiveRoom(userId);

    const activeRoom = await redis.get(activeKey);
    const pipeline = redis.pipeline();
    pipeline.hdel(membersKey, userId);
    pipeline.del(connsKey);
    if (!activeRoom || activeRoom.toUpperCase() === normalizedCode) {
      pipeline.del(activeKey);
    }
    await pipeline.exec();

    if (!room) {
      return { room: null, newHost: null, remainingMembers: [], isRoomClosed: true };
    }

    const remainingMembers = await this.getMembers(normalizedCode);

    if (remainingMembers.length === 0) {
      const cleanup = redis.pipeline();
      cleanup.del(redisKeys.roomMeta(normalizedCode));
      cleanup.del(membersKey);
      cleanup.del(redisKeys.roomQueue(normalizedCode));
      cleanup.del(redisKeys.roomFriends(normalizedCode));
      await cleanup.exec();

      return { room: null, newHost: null, remainingMembers: [], isRoomClosed: true };
    }

    let newHost: RoomMember | null = null;

    if (room.hostId === userId) {
      const promoted = remainingMembers[0];
      promoted.role = "HOST";
      newHost = promoted;

      room.hostId = promoted.userId;
      room.hostName = promoted.displayName;

      const promotePipeline = redis.pipeline();
      promotePipeline.hset(membersKey, promoted.userId, JSON.stringify(promoted));
      promotePipeline.hset(redisKeys.roomMeta(normalizedCode), {
        hostId: promoted.userId,
        hostName: promoted.displayName,
      });
      await promotePipeline.exec();
    }

    return {
      room,
      newHost,
      remainingMembers,
      isRoomClosed: false,
    };
  }

  /**
   * Updates playback state (host authority).
   */
  public async updatePlaybackState(
    roomCode: string,
    hostId: string,
    update: {
      playbackState?: PlaybackState;
      positionMs: number;
      currentTrack?: PlayerTrack | null;
    }
  ): Promise<JamRoomMeta> {
    const room = await this.getRoom(roomCode);
    if (!room) throw new Error("ROOM_NOT_FOUND");
    if (room.hostId !== hostId) throw new Error("NOT_ROOM_HOST");

    const now = Date.now();
    const metaKey = redisKeys.roomMeta(roomCode);

    const hashUpdates: Record<string, string> = {
      anchorPositionMs: Math.max(0, Math.round(update.positionMs)).toString(),
      anchorServerTime: now.toString(),
      lastActivity: now.toString(),
    };

    if (update.playbackState) {
      hashUpdates.playbackState = update.playbackState;
      room.playbackState = update.playbackState;
    }

    if (update.currentTrack !== undefined) {
      hashUpdates.currentTrack = update.currentTrack
        ? JSON.stringify(update.currentTrack)
        : "";
      room.currentTrack = update.currentTrack;
    }

    room.anchorPositionMs = Math.max(0, Math.round(update.positionMs));
    room.anchorServerTime = now;
    room.lastActivity = now;

    await redis.hset(metaKey, hashUpdates);
    return room;
  }

  /**
   * "Pass the Aux": Transfers host / DJ controller role to another member.
   */
  public async transferHost(
    roomCode: string,
    currentHostId: string,
    newHostUserId: string
  ): Promise<{ room: JamRoomMeta; newHost: RoomMember; oldHost: RoomMember }> {
    const room = await this.getRoom(roomCode);
    if (!room) throw new Error("ROOM_NOT_FOUND");
    if (room.hostId !== currentHostId) throw new Error("NOT_ROOM_HOST");

    const membersKey = redisKeys.roomMembers(roomCode);
    const targetRaw = await redis.hget(membersKey, newHostUserId);
    if (!targetRaw) throw new Error("TARGET_MEMBER_NOT_IN_ROOM");

    const oldHostRaw = await redis.hget(membersKey, currentHostId);
    if (!oldHostRaw) throw new Error("HOST_MEMBER_NOT_FOUND");

    const newHostMember: RoomMember = JSON.parse(targetRaw);
    const oldHostMember: RoomMember = JSON.parse(oldHostRaw);

    newHostMember.role = "HOST";
    oldHostMember.role = "LISTENER";

    room.hostId = newHostMember.userId;
    room.hostName = newHostMember.displayName;

    const pipeline = redis.pipeline();
    pipeline.hset(redisKeys.roomMeta(roomCode), {
      hostId: newHostMember.userId,
      hostName: newHostMember.displayName,
    });
    pipeline.hset(membersKey, newHostMember.userId, JSON.stringify(newHostMember));
    pipeline.hset(membersKey, oldHostMember.userId, JSON.stringify(oldHostMember));
    await pipeline.exec();

    return { room, newHost: newHostMember, oldHost: oldHostMember };
  }

  /**
   * Collaborative Queue: Atomically adds a track to the end of the room queue.
   */
  public async addToQueue(
    roomCode: string,
    track: PlayerTrack,
    addedBy: AuthenticatedUser
  ): Promise<PlayerTrack[]> {
    const room = await this.getRoom(roomCode);
    if (!room) throw new Error("ROOM_NOT_FOUND");

    if (!room.allowGuestQueue && room.hostId !== addedBy.id) {
      throw new Error("GUEST_QUEUE_DISABLED");
    }

    const queueKey = redisKeys.roomQueue(roomCode);
    const trackWithMeta: PlayerTrack = {
      ...track,
      addedByUserId: addedBy.id,
      addedByDisplayName: addedBy.displayName,
    };

    try {
      const raw = await redis.eval(
        ADD_QUEUE_LUA,
        1,
        queueKey,
        MAX_QUEUE_SIZE.toString(),
        JSON.stringify(trackWithMeta),
        SESSION_TTL_SEC.toString()
      );
      return this.parseQueueStrings(raw);
    } catch (err: any) {
      if (err?.message?.includes("QUEUE_FULL")) {
        throw new Error("QUEUE_FULL");
      }
      throw err;
    }
  }

  /**
   * Collaborative Queue: Atomically removes a track at index.
   */
  public async removeFromQueue(
    roomCode: string,
    index: number,
    requestUser: AuthenticatedUser
  ): Promise<PlayerTrack[]> {
    const room = await this.getRoom(roomCode);
    if (!room) throw new Error("ROOM_NOT_FOUND");

    const queueKey = redisKeys.roomQueue(roomCode);
    const isHost = room.hostId === requestUser.id;

    try {
      const raw = await redis.eval(
        REMOVE_QUEUE_LUA,
        1,
        queueKey,
        index.toString(),
        requestUser.id,
        isHost ? "1" : "0",
        SESSION_TTL_SEC.toString()
      );
      return this.parseQueueStrings(raw);
    } catch (err: any) {
      if (err?.message?.includes("NOT_PERMITTED_TO_REMOVE_TRACK")) {
        throw new Error("NOT_PERMITTED_TO_REMOVE_TRACK");
      }
      throw err;
    }
  }

  /**
   * Collaborative Queue: Atomically reorders tracks (Host only).
   */
  public async reorderQueue(
    roomCode: string,
    fromIndex: number,
    toIndex: number,
    requestUser: AuthenticatedUser
  ): Promise<PlayerTrack[]> {
    const room = await this.getRoom(roomCode);
    if (!room) throw new Error("ROOM_NOT_FOUND");
    if (room.hostId !== requestUser.id) throw new Error("NOT_ROOM_HOST");

    const queueKey = redisKeys.roomQueue(roomCode);
    const raw = await redis.eval(
      REORDER_QUEUE_LUA,
      1,
      queueKey,
      fromIndex.toString(),
      toIndex.toString(),
      SESSION_TTL_SEC.toString()
    );
    return this.parseQueueStrings(raw);
  }

  /**
   * Updates ping timestamp for a member.
   */
  public async touchMember(roomCode: string, userId: string): Promise<void> {
    const membersKey = redisKeys.roomMembers(roomCode);
    const raw = await redis.hget(membersKey, userId);
    if (raw) {
      try {
        const member: RoomMember = JSON.parse(raw);
        member.lastPing = Date.now();
        await redis.hset(membersKey, userId, JSON.stringify(member));
      } catch {
        // ignore
      }
    }
  }
}

export const roomService = new RoomService();
