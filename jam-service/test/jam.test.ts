import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { buildJamApp } from "../src/index";
import { redis, redisKeys } from "../src/redis";
import type { FastifyInstance } from "fastify";
import type { ServerMessage } from "../src/types";

function waitForMessage<T extends ServerMessage = ServerMessage>(
  ws: WebSocket,
  predicate: (msg: ServerMessage) => boolean,
  timeoutMs = 3000
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", handler);
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for WS message`));
    }, timeoutMs);

    const handler = (event: MessageEvent) => {
      const msg = JSON.parse(event.data.toString()) as ServerMessage;
      if (predicate(msg)) {
        clearTimeout(timer);
        ws.removeEventListener("message", handler);
        resolve(msg as T);
      }
    };

    ws.addEventListener("message", handler);
  });
}

async function connectAndAuth(
  port: number,
  token: string,
  extra?: { displayName?: string; avatarUrl?: string }
): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/jam/ws`);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("WebSocket failed to open"));
  });

  const authPromise = waitForMessage(ws, (m) => m.type === "AUTH_SUCCESS" || m.type === "ERROR");
  ws.send(
    JSON.stringify({
      type: "AUTH_HANDSHAKE",
      token,
      displayName: extra?.displayName,
      avatarUrl: extra?.avatarUrl,
    })
  );

  const msg = await authPromise;
  if (msg.type !== "AUTH_SUCCESS") {
    throw new Error(`Expected AUTH_SUCCESS, got ${JSON.stringify(msg)}`);
  }
  return ws;
}

describe("Live Jam Service (Hardened)", () => {
  let app: FastifyInstance;
  let serverPort: number;
  let hostToken: string;
  let listenerToken: string;
  let freeUserToken: string;
  let thirdUserToken: string;
  const createdRoomCodes: string[] = [];

  const hostUser = {
    sub: "usr_test_host_01",
    email: "host@example.com",
    role: "LISTENER",
    tokenVersion: 1,
  };

  const listenerUser = {
    sub: "usr_test_listener_02",
    email: "listener@example.com",
    role: "LISTENER",
    tokenVersion: 1,
  };

  const freeUser = {
    sub: "usr_test_free_03",
    email: "free@example.com",
    role: "LISTENER",
    tokenVersion: 1,
  };

  const thirdUser = {
    sub: "usr_test_third_04",
    email: "third@example.com",
    role: "LISTENER",
    tokenVersion: 1,
  };

  const allUserIds = [hostUser.sub, listenerUser.sub, freeUser.sub, thirdUser.sub];

  beforeAll(async () => {
    app = await buildJamApp();
    await app.ready();

    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const portMatch = address.match(/:(\d+)$/);
    serverPort = portMatch ? parseInt(portMatch[1], 10) : 4001;

    hostToken = app.jwt.sign(hostUser);
    listenerToken = app.jwt.sign(listenerUser);
    freeUserToken = app.jwt.sign(freeUser);
    thirdUserToken = app.jwt.sign(thirdUser);

    for (const u of [hostUser, listenerUser, freeUser, thirdUser]) {
      await redis.set(redisKeys.userTokenVersion(u.sub), "1");
    }

    await redis.set(`user:${hostUser.sub}:profile`, JSON.stringify({ displayName: "DJ Host", avatarUrl: null }));
    await redis.set(`user:${listenerUser.sub}:profile`, JSON.stringify({ displayName: "Party Listener", avatarUrl: null }));
    await redis.set(`user:${freeUser.sub}:profile`, JSON.stringify({ displayName: "Free User", avatarUrl: null }));
    await redis.set(`user:${thirdUser.sub}:profile`, JSON.stringify({ displayName: "Third User", avatarUrl: null }));

    // Seed entitlements in Redis
    await redis.set(
      redisKeys.userEntitlements(hostUser.sub),
      JSON.stringify({
        planId: "premium_individual",
        features: { can_host_jam: true, max_jam_participants: 15 },
      }),
      "EX",
      300
    );
    await redis.set(
      redisKeys.userEntitlements(freeUser.sub),
      JSON.stringify({
        planId: "free",
        features: { can_host_jam: false, max_jam_participants: 3 },
      }),
      "EX",
      300
    );
    // Clear rate limits
    for (const id of allUserIds) {
      await redis.del(redisKeys.joinRateLimit(id));
    }
  });

  afterAll(async () => {
    for (const code of createdRoomCodes) {
      await redis.del(
        redisKeys.roomMeta(code),
        redisKeys.roomMembers(code),
        redisKeys.roomQueue(code),
        redisKeys.roomFriends(code)
      );
      for (const id of allUserIds) {
        await redis.del(redisKeys.roomUserConns(code, id));
      }
    }
    for (const id of allUserIds) {
      await redis.del(
        redisKeys.userTokenVersion(id),
        `user:${id}:profile`,
        redisKeys.userActiveRoom(id),
        redisKeys.userEntitlements(id),
        redisKeys.userSocialFriends(id),
        redisKeys.joinRateLimit(id)
      );
    }

    await app.close();
  });

  it("1. GET /health returns service status and Redis connectivity", async () => {
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.status).toBe("ok");
    expect(body.service).toBe("jam-service");
  });

  it("2. Rejects invalid token and refresh tokens with ERROR + 4401", async () => {
    const badWs = new WebSocket(`ws://127.0.0.1:${serverPort}/jam/ws?token=invalid_token`);
    const badFrames: ServerMessage[] = [];
    badWs.onmessage = (ev) => badFrames.push(JSON.parse(ev.data.toString()));

    const badClose = await new Promise<number>((resolve) => {
      badWs.onclose = (ev) => resolve(ev.code);
    });
    expect(badClose).toBe(4401);
    expect(badFrames.some((m) => m.type === "ERROR" && m.code === "UNAUTHORIZED")).toBe(true);

    // Refresh token (no email / tokenType: "refresh") must be rejected
    const refreshLikeToken = app.jwt.sign({
      sub: hostUser.sub,
      familyId: "fam_1",
      jti: "jti_1",
      tokenVersion: 1,
      tokenType: "refresh",
    });
    const refWs = new WebSocket(`ws://127.0.0.1:${serverPort}/jam/ws`);
    await new Promise<void>((r) => (refWs.onopen = () => r()));
    refWs.send(JSON.stringify({ type: "AUTH_HANDSHAKE", token: refreshLikeToken }));
    const refClose = await new Promise<number>((resolve) => {
      refWs.onclose = (ev) => resolve(ev.code);
    });
    expect(refClose).toBe(4401);
  });

  it("3. In-band AUTH_HANDSHAKE with displayName & NTP SYNC_PING/PONG", async () => {
    const ws = await connectAndAuth(serverPort, hostToken, {
      displayName: "Custom DJ Name",
    });

    const t1 = Date.now();
    const pongPromise = waitForMessage<any>(ws, (m) => m.type === "SYNC_PONG");
    ws.send(JSON.stringify({ type: "SYNC_PING", clientSendTime: t1 }));

    const pongMsg = await pongPromise;
    expect(pongMsg.type).toBe("SYNC_PONG");
    expect(pongMsg.clientSendTime).toBe(t1);
    expect(pongMsg.serverRecvTime).toBeGreaterThanOrEqual(t1);
    expect(pongMsg.serverSendTime).toBeGreaterThanOrEqual(pongMsg.serverRecvTime);

    ws.close();
  });

  it("4. Zod validation rejects negative positions, bad room codes, and untrusted URLs", async () => {
    const ws = await connectAndAuth(serverPort, hostToken);

    // Invalid ROOM_CREATE external audioUrl
    const badCreate = waitForMessage<any>(ws, (m) => m.type === "ERROR");
    ws.send(
      JSON.stringify({
        type: "ROOM_CREATE",
        privacy: "PUBLIC",
        initialTrack: {
          id: "track_bad",
          title: "Evil Track",
          duration: 120,
          audioUrl: "https://evil.example.com/payload.mp3",
        },
      })
    );
    const err1 = await badCreate;
    expect(err1.code).toBe("VALIDATION_ERROR");

    // Valid ROOM_CREATE with allowed CDN URL
    const roomCreated = waitForMessage<any>(ws, (m) => m.type === "ROOM_STATE");
    ws.send(
      JSON.stringify({
        type: "ROOM_CREATE",
        privacy: "PUBLIC",
        initialTrack: {
          id: "track_good",
          title: "Good Track",
          duration: 120,
          audioUrl: "https://pub-d2ff94b6e6924c22875a6799aa101a70.r2.dev/audio/good.mp3",
        },
      })
    );
    const state = await roomCreated;
    createdRoomCodes.push(state.room.roomCode);

    // Negative positionMs rejected
    const badSeek = waitForMessage<any>(ws, (m) => m.type === "ERROR");
    ws.send(JSON.stringify({ type: "HOST_SEEK", positionMs: -500 }));
    expect((await badSeek).code).toBe("VALIDATION_ERROR");

    ws.send(JSON.stringify({ type: "ROOM_LEAVE" }));
    ws.close();
  });

  it("5. Entitlement checks block free hosts and enforce maxParticipants cap", async () => {
    // Free user blocked from hosting
    const freeWs = await connectAndAuth(serverPort, freeUserToken);
    const freeErrPromise = waitForMessage<any>(freeWs, (m) => m.type === "ERROR");
    freeWs.send(JSON.stringify({ type: "ROOM_CREATE", privacy: "PUBLIC" }));
    const freeErr = await freeErrPromise;
    expect(freeErr.code).toBe("ENTITLEMENT_REQUIRED");
    freeWs.close();

    // Uncached user fails closed when server is unavailable
    await redis.del(redisKeys.userEntitlements(thirdUser.sub));
    const thirdWs = await connectAndAuth(serverPort, thirdUserToken);
    const thirdErrPromise = waitForMessage<any>(thirdWs, (m) => m.type === "ERROR");
    thirdWs.send(JSON.stringify({ type: "ROOM_CREATE", privacy: "PUBLIC" }));
    expect((await thirdErrPromise).code).toBe("ENTITLEMENT_REQUIRED");

    // Set host max_jam_participants = 2 and test ROOM_FULL
    await redis.set(
      redisKeys.userEntitlements(hostUser.sub),
      JSON.stringify({
        planId: "custom_small",
        features: { can_host_jam: true, max_jam_participants: 2 },
      }),
      "EX",
      300
    );

    const hostWs = await connectAndAuth(serverPort, hostToken);
    const createdPromise = waitForMessage<any>(hostWs, (m) => m.type === "ROOM_STATE");
    hostWs.send(JSON.stringify({ type: "ROOM_CREATE", privacy: "PUBLIC" }));
    const created = await createdPromise;
    const roomCode = created.room.roomCode;
    createdRoomCodes.push(roomCode);
    expect(created.room.maxParticipants).toBe(2);

    const listenerWs = await connectAndAuth(serverPort, listenerToken);
    const joinedPromise = waitForMessage<any>(listenerWs, (m) => m.type === "ROOM_STATE");
    listenerWs.send(JSON.stringify({ type: "ROOM_JOIN", roomCode }));
    await joinedPromise;

    // 3rd user hits ROOM_FULL
    const fullErrPromise = waitForMessage<any>(thirdWs, (m) => m.type === "ERROR");
    thirdWs.send(JSON.stringify({ type: "ROOM_JOIN", roomCode }));
    expect((await fullErrPromise).code).toBe("ROOM_FULL");

    hostWs.send(JSON.stringify({ type: "ROOM_LEAVE" }));
    listenerWs.send(JSON.stringify({ type: "ROOM_LEAVE" }));
    hostWs.close();
    listenerWs.close();
    thirdWs.close();

    // Restore host limit to 15
    await redis.set(
      redisKeys.userEntitlements(hostUser.sub),
      JSON.stringify({
        planId: "premium_individual",
        features: { can_host_jam: true, max_jam_participants: 15 },
      }),
      "EX",
      300
    );
  });

  it("6. FRIENDS_ONLY fails closed for strangers & allows friends; INVITE_ONLY rate-limits brute force", async () => {
    const hostWs = await connectAndAuth(serverPort, hostToken);
    const createdPromise = waitForMessage<any>(hostWs, (m) => m.type === "ROOM_STATE");
    hostWs.send(JSON.stringify({ type: "ROOM_CREATE", privacy: "FRIENDS_ONLY" }));
    const created = await createdPromise;
    const friendsRoomCode = created.room.roomCode;
    createdRoomCodes.push(friendsRoomCode);
    expect(friendsRoomCode).toMatch(/^JAM-[A-Z0-9]{6,8}$/);

    // Clear host friends in Redis -> fail-closed blocks stranger
    await redis.del(redisKeys.userSocialFriends(hostUser.sub));
    const strangerWs = await connectAndAuth(serverPort, thirdUserToken);
    const denied1 = waitForMessage<any>(strangerWs, (m) => m.type === "ERROR");
    strangerWs.send(JSON.stringify({ type: "ROOM_JOIN", roomCode: friendsRoomCode }));
    expect((await denied1).code).toBe("FRIENDS_ONLY_ROOM");

    // Populate host's Redis friends with listenerUser only
    await redis.sadd(redisKeys.userSocialFriends(hostUser.sub), listenerUser.sub);
    const denied2 = waitForMessage<any>(strangerWs, (m) => m.type === "ERROR");
    strangerWs.send(JSON.stringify({ type: "ROOM_JOIN", roomCode: friendsRoomCode }));
    expect((await denied2).code).toBe("FRIENDS_ONLY_ROOM");

    // Actual friend succeeds
    const friendWs = await connectAndAuth(serverPort, listenerToken);
    const friendJoined = waitForMessage<any>(friendWs, (m) => m.type === "ROOM_STATE");
    friendWs.send(JSON.stringify({ type: "ROOM_JOIN", roomCode: friendsRoomCode }));
    expect((await friendJoined).room.roomCode).toBe(friendsRoomCode);

    // Rate-limit brute force joins on unknown/private codes (10 failures -> RATE_LIMITED)
    await redis.del(redisKeys.joinRateLimit(thirdUser.sub));
    for (let i = 0; i < 10; i++) {
      const p = waitForMessage<any>(strangerWs, (m) => m.type === "ERROR");
      strangerWs.send(JSON.stringify({ type: "ROOM_JOIN", roomCode: "JAM-ZZZZZZ" }));
      expect((await p).code).toBe("ROOM_NOT_FOUND");
    }
    const rateLimited = waitForMessage<any>(strangerWs, (m) => m.type === "ERROR");
    strangerWs.send(JSON.stringify({ type: "ROOM_JOIN", roomCode: "JAM-ZZZZZZ" }));
    expect((await rateLimited).code).toBe("RATE_LIMITED");

    // Host switches to a new INVITE_ONLY room -> auto-leaves friendsRoomCode
    const inviteCreated = waitForMessage<any>(hostWs, (m) => m.type === "ROOM_STATE");
    const friendHostTransfer = waitForMessage<any>(friendWs, (m) => m.type === "HOST_TRANSFER");
    hostWs.send(JSON.stringify({ type: "ROOM_CREATE", privacy: "INVITE_ONLY" }));
    const inviteRoom = await inviteCreated;
    createdRoomCodes.push(inviteRoom.room.roomCode);
    expect((await friendHostTransfer).newHostId).toBe(listenerUser.sub);

    hostWs.send(JSON.stringify({ type: "ROOM_LEAVE" }));
    friendWs.send(JSON.stringify({ type: "ROOM_LEAVE" }));
    hostWs.close();
    friendWs.close();
    strangerWs.close();
  });

  it("7. Multi-tab host disconnect keeps room alive; queue ops are atomic & bounded", async () => {
    const hostTab1 = await connectAndAuth(serverPort, hostToken);
    const createdPromise = waitForMessage<any>(hostTab1, (m) => m.type === "ROOM_STATE");
    hostTab1.send(
      JSON.stringify({
        type: "ROOM_CREATE",
        privacy: "PUBLIC",
        allowGuestQueue: true,
        initialTrack: { id: "track_01", title: "Midnight City", duration: 240 },
      })
    );
    const created = await createdPromise;
    const roomCode = created.room.roomCode;
    createdRoomCodes.push(roomCode);

    // Host opens Tab 2 in same room
    const hostTab2 = await connectAndAuth(serverPort, hostToken);
    const tab2Joined = waitForMessage<any>(hostTab2, (m) => m.type === "ROOM_STATE");
    hostTab2.send(JSON.stringify({ type: "ROOM_JOIN", roomCode }));
    await tab2Joined;

    // Close Tab 1 -> Tab 2 still connected, connection count = 1, member remains
    hostTab1.close();
    await new Promise((r) => setTimeout(r, 100));
    const connsLeft = await redis.scard(redisKeys.roomUserConns(roomCode, hostUser.sub));
    expect(connsLeft).toBe(1);
    const membersRaw = await redis.hgetall(redisKeys.roomMembers(roomCode));
    expect(Object.keys(membersRaw)).toEqual([hostUser.sub]);

    // Listener joins
    const listenerWs = await connectAndAuth(serverPort, listenerToken);
    const listenerJoined = waitForMessage<any>(listenerWs, (m) => m.type === "ROOM_STATE");
    listenerWs.send(JSON.stringify({ type: "ROOM_JOIN", roomCode }));
    await listenerJoined;

    // Playback update propagates
    const playbackPromise = waitForMessage<any>(listenerWs, (m) => m.type === "PLAYBACK_STATE_UPDATE");
    hostTab2.send(JSON.stringify({ type: "HOST_PLAY", positionMs: 12500 }));
    const pb = await playbackPromise;
    expect(pb.playbackState).toBe("PLAYING");
    expect(pb.anchorPositionMs).toBe(12500);

    // Concurrent queue additions + reorder + remove
    const q1Promise = waitForMessage<any>(hostTab2, (m) => m.type === "QUEUE_UPDATED");
    listenerWs.send(JSON.stringify({ type: "QUEUE_ADD", track: { id: "t1", title: "Track 1", duration: 100 } }));
    await q1Promise;

    const q2Promise = waitForMessage<any>(hostTab2, (m) => m.type === "QUEUE_UPDATED");
    const listenerQ2Promise = waitForMessage<any>(
      listenerWs,
      (m) => m.type === "QUEUE_UPDATED" && m.queue.length === 2
    );
    hostTab2.send(JSON.stringify({ type: "QUEUE_ADD", track: { id: "t2", title: "Track 2", duration: 200 } }));
    const [q2] = await Promise.all([q2Promise, listenerQ2Promise]);
    expect(q2.queue.length).toBe(2);

    const reorderPromise = waitForMessage<any>(listenerWs, (m) => m.type === "QUEUE_UPDATED");
    hostTab2.send(JSON.stringify({ type: "QUEUE_REORDER", fromIndex: 1, toIndex: 0 }));
    const reordered = await reorderPromise;
    expect(reordered.queue.map((t: any) => t.id)).toEqual(["t2", "t1"]);

    // Listener cannot remove host's track (index 0 = t2)
    const removeDenied = waitForMessage<any>(listenerWs, (m) => m.type === "ERROR");
    listenerWs.send(JSON.stringify({ type: "QUEUE_REMOVE", index: 0 }));
    expect((await removeDenied).code).toBe("NOT_PERMITTED_TO_REMOVE_TRACK");

    // Verify QUEUE_FULL cap (MAX_QUEUE_SIZE = 100)
    const filler = Array.from({ length: 98 }, (_, i) =>
      JSON.stringify({ id: `fill_${i}`, title: `Fill ${i}`, duration: 60 })
    );
    await redis.rpush(redisKeys.roomQueue(roomCode), ...filler);
    const queueFullErr = waitForMessage<any>(hostTab2, (m) => m.type === "ERROR");
    hostTab2.send(JSON.stringify({ type: "QUEUE_ADD", track: { id: "overflow", title: "Overflow", duration: 60 } }));
    expect((await queueFullErr).code).toBe("QUEUE_FULL");

    // Host transfers aux to listener, then leaves cleanly
    const transferPromise = waitForMessage<any>(listenerWs, (m) => m.type === "HOST_TRANSFER");
    hostTab2.send(JSON.stringify({ type: "HOST_TRANSFER", newHostUserId: listenerUser.sub }));
    expect((await transferPromise).newHostId).toBe(listenerUser.sub);

    const leftPromise = waitForMessage<any>(listenerWs, (m) => m.type === "MEMBER_LEFT");
    hostTab2.send(JSON.stringify({ type: "ROOM_LEAVE" }));
    expect((await leftPromise).userId).toBe(hostUser.sub);

    listenerWs.send(JSON.stringify({ type: "ROOM_LEAVE" }));
    hostTab2.close();
    listenerWs.close();
  });
});
