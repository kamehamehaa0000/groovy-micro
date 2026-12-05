import { eq, inArray } from "drizzle-orm";
import { app, bootstrap, redis } from "../../index";
import { client as pgClient, db } from "../../db";
import { notifications, notificationPreferences, users } from "../../db/schema";
import { AuthService } from "../auth/auth.service";
import { NotificationService } from "./notification.service";
import { cacheKeys } from "../../lib/cache/keys";
import { ssePubSubHub, closeSsePubSubHub } from "../../lib/sse/pubsub-hub";
import { publishPlayerEvent } from "../player/player.events";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    throw new Error(`Assertion failed: ${msg}`);
  }
}

async function runNotificationAndSseTests() {
  console.log("🔔 Running SSE PubSub Hub & Notifications Integration Tests...\n");

  await bootstrap({ listen: false });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  const authService = new AuthService(app);
  const notificationService = new NotificationService();
  const ts = Date.now();
  const createdUserIds: string[] = [];

  const createUser = async (name: string) => {
    const email = `notif_${name.toLowerCase()}_${ts}_${Math.random().toString(36).slice(2, 6)}@groovy.test`;
    const [u] = await db
      .insert(users)
      .values({
        email,
        displayName: name,
        role: "LISTENER",
        isEmailVerified: true,
      })
      .returning();
    createdUserIds.push(u.id);
    const tokens = await authService.issueTokenPair({
      id: u.id,
      email: u.email,
      role: u.role,
      tokenVersion: u.tokenVersion,
    });
    return { user: u, token: tokens.accessToken };
  };

  try {
    const actor = await createUser("ArtistActor");
    const alice = await createUser("AliceListener");
    const bob = await createUser("BobListener");

    // -----------------------------------------------------------------------
    // 1. Shared SsePubSubHub multiplexing & clean ref-counted unsubscribe
    // -----------------------------------------------------------------------
    console.log("1️⃣ Testing shared SsePubSubHub multiplexing...");
    const gotA1: string[] = [];
    const gotA2: string[] = [];
    const gotB: string[] = [];

    const chA = cacheKeys.notifications.events(alice.user.id);
    const chB = cacheKeys.notifications.events(bob.user.id);

    const unsubA1 = await ssePubSubHub.subscribe(chA, (m) => gotA1.push(m));
    const unsubA2 = await ssePubSubHub.subscribe(chA, (m) => gotA2.push(m));
    const unsubB = await ssePubSubHub.subscribe(chB, (m) => gotB.push(m));

    assert(ssePubSubHub.hasSubscriberConnection(), "Expected single subscriber connection");
    assert(ssePubSubHub.getActiveChannelCount() === 2, "Expected 2 active channels");

    await redis.publish(chA, "hello-a");
    await redis.publish(chB, "hello-b");
    await new Promise((r) => setTimeout(r, 80));

    assert(gotA1.includes("hello-a") && gotA2.includes("hello-a"), "Channel A failed to fan out to both local tabs");
    assert(gotB.includes("hello-b"), "Channel B missing message");

    // Removing 1st listener on chA keeps chA subscribed for 2nd listener
    unsubA1();
    assert(ssePubSubHub.getActiveChannelCount() === 2, "Channel A unsubscribed prematurely");
    await redis.publish(chA, "still-here");
    await new Promise((r) => setTimeout(r, 80));
    assert(gotA2.includes("still-here") && !gotA1.includes("still-here"), "Ref-count unsubscribe failed");

    unsubA2();
    unsubB();
    assert(ssePubSubHub.getActiveChannelCount() === 0, "Expected 0 active channels after cleanup");
    console.log("   ✅ Shared PubSubHub multiplexed & cleaned up without leaking Redis clients");

    // -----------------------------------------------------------------------
    // 2. Unread badge counter drift protection (expired Redis key + TTLs)
    // -----------------------------------------------------------------------
    console.log("2️⃣ Testing unread badge drift immunity on expired Redis keys...");
    const unreadKey = cacheKeys.notifications.unread(alice.user.id);

    const n1 = await notificationService.createNotification({
      recipientId: alice.user.id,
      actorId: actor.user.id,
      type: "NEW_FOLLOWER",
      entityType: "USER",
      entityId: actor.user.id,
      title: "New follower",
      body: "ArtistActor started following you",
    });
    const n2 = await notificationService.createNotification({
      recipientId: alice.user.id,
      actorId: actor.user.id,
      type: "NEW_FOLLOWER",
      entityType: "USER",
      entityId: actor.user.id,
      title: "Another notice",
      body: "Notice 2",
    });

    // Simulate 7-day key expiry
    await redis.del(unreadKey);

    // Create 3rd notification while key is expired -> must NOT INCR 0 -> 1
    const n3 = await notificationService.createNotification({
      recipientId: alice.user.id,
      actorId: actor.user.id,
      type: "JAM_INVITE",
      entityType: "JAM",
      entityId: actor.user.id,
      title: "Jam invite",
      body: "Join session",
    });
    const rawAfterExpiredCreate = await redis.get(unreadKey);
    assert(
      rawAfterExpiredCreate === null,
      `Expected unread key to stay uncached on miss, got '${rawAfterExpiredCreate}'`
    );

    const hydratedCount = await notificationService.getUnreadCount(alice.user.id);
    assert(hydratedCount === 3, `Expected hydrated unreadCount=3, got ${hydratedCount}`);

    // Simulate expiry again then markAsRead -> must NOT DECR to -1 or clamp to 0!
    await redis.del(unreadKey);
    const markRes = await notificationService.markAsRead(alice.user.id, n1.id);
    assert(markRes.unreadCount === 2, `Expected unreadCount=2 after marking 1 of 3 read, got ${markRes.unreadCount}`);

    // Test unread-count route returns both `count` and `unreadCount`
    const unreadRes = await app.inject({
      method: "GET",
      url: "/api/v1/notifications/unread-count",
      headers: { authorization: `Bearer ${alice.token}` },
    });
    assert(unreadRes.statusCode === 200, "unread-count failed");
    const unreadJson = unreadRes.json();
    assert(unreadJson.count === 2 && unreadJson.unreadCount === 2, `Expected count=unreadCount=2, got ${JSON.stringify(unreadJson)}`);

    // Warm markAsRead decrements cleanly, markAllAsRead sets "0" with positive TTL
    const mark2 = await notificationService.markAsRead(alice.user.id, n2.id);
    assert(mark2.unreadCount === 1, `Expected warm decrement to 1, got ${mark2.unreadCount}`);
    await notificationService.markAllAsRead(alice.user.id);
    const ttlAllRead = await redis.ttl(unreadKey);
    assert(ttlAllRead > 0, `Expected positive TTL after markAllAsRead, got ${ttlAllRead}`);
    assert((await notificationService.getUnreadCount(alice.user.id)) === 0, "Expected 0 after markAllAsRead");
    assert(Boolean(n3.id), "Expected valid n3 ID");
    console.log("   ✅ Unread counter drift protection & route parity verified");

    // -----------------------------------------------------------------------
    // 3. Invalid cursor validation (400 instead of 500) & preferences route
    // -----------------------------------------------------------------------
    console.log("3️⃣ Testing invalid cursor 400 validation & preferences route...");
    const badCursorRes = await app.inject({
      method: "GET",
      url: "/api/v1/notifications?cursor=not-a-valid-date",
      headers: { authorization: `Bearer ${alice.token}` },
    });
    assert(badCursorRes.statusCode === 400, `Expected 400 for invalid cursor, got ${badCursorRes.statusCode}`);

    const prefRes = await app.inject({
      method: "PATCH",
      url: "/api/v1/notifications/preferences",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { pushJams: false },
    });
    assert(prefRes.statusCode === 200 && prefRes.json().preferences.pushJams === false, "preferences update failed");
    console.log("   ✅ Invalid cursor returns 400 and preferences endpoints still persist cleanly");

    // -----------------------------------------------------------------------
    // 4. Live SSE streams: strict CORS, named frames & bulkCreateNotifications push
    // -----------------------------------------------------------------------
    console.log("4️⃣ Testing live SSE /notifications/stream, bulk publish & /player/session/events CORS...");
    const notifCtrl = new AbortController();
    const notifResp = await fetch(
      `${address}/api/v1/notifications/stream?token=${encodeURIComponent(bob.token)}`,
      {
        headers: { Origin: "https://evil-attacker.example" },
        signal: notifCtrl.signal,
      }
    );
    assert(notifResp.status === 200, `Notifications SSE failed: ${notifResp.status}`);
    const notifCors = notifResp.headers.get("access-control-allow-origin");
    assert(
      notifCors !== "https://evil-attacker.example" && notifCors !== "*",
      `Notifications SSE reflected unauthorized origin: ${notifCors}`
    );

    const reader = notifResp.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = "";
    const readUntil = async (needle: string) => {
      const deadline = Date.now() + 3000;
      while (!sseBuffer.includes(needle)) {
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for '${needle}' in SSE stream. Got:\n${sseBuffer}`);
        }
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ value?: Uint8Array; done: boolean }>((res) =>
            setTimeout(() => res({ done: false }), 250)
          ),
        ]);
        if (chunk.value) {
          sseBuffer += decoder.decode(chunk.value, { stream: true });
        }
      }
    };

    await readUntil("event: connected\n");

    const pushedCount = await notificationService.bulkCreateNotifications([
      {
        recipientId: bob.user.id,
        actorId: actor.user.id,
        type: "ARTIST_RELEASE",
        entityType: "ALBUM",
        entityId: actor.user.id,
        title: "New album dropped",
        body: "Live release push check",
      },
    ]);
    assert(pushedCount === 1, "Expected bulkCreateNotifications to insert 1");
    await readUntil("event: notification\n");
    assert(sseBuffer.includes("Live release push check"), "Bulk release notification payload missing from SSE stream");
    notifCtrl.abort();

    // Check player SSE CORS & live publishPlayerEvent over shared hub
    const playerCtrl = new AbortController();
    const playerResp = await fetch(
      `${address}/api/v1/player/session/events?token=${encodeURIComponent(bob.token)}`,
      {
        headers: { Origin: "https://evil-attacker.example" },
        signal: playerCtrl.signal,
      }
    );
    assert(playerResp.status === 200, `Player SSE failed: ${playerResp.status}`);
    const playerCors = playerResp.headers.get("access-control-allow-origin");
    assert(
      playerCors !== "https://evil-attacker.example" && playerCors !== "*",
      `Player SSE reflected unauthorized origin: ${playerCors}`
    );
    const pReader = playerResp.body!.getReader();
    let pBuffer = "";
    const deadlineP = Date.now() + 3000;
    while (!pBuffer.includes('"type":"hello"')) {
      if (Date.now() > deadlineP) throw new Error("Timed out waiting for player SSE hello");
      const { value } = await pReader.read();
      if (value) pBuffer += decoder.decode(value, { stream: true });
    }
    await publishPlayerEvent(bob.user.id, { type: "DEVICES_CHANGED", devices: [] });
    while (!pBuffer.includes('"type":"DEVICES_CHANGED"')) {
      if (Date.now() > deadlineP) throw new Error("Timed out waiting for player DEVICES_CHANGED");
      const { value } = await pReader.read();
      if (value) pBuffer += decoder.decode(value, { stream: true });
    }
    playerCtrl.abort();

    // Allow close events to flush and assert zero leaked subscriptions
    await new Promise((r) => setTimeout(r, 100));
    assert(ssePubSubHub.getActiveChannelCount() === 0, `Expected 0 active channels after SSE closes, got ${ssePubSubHub.getActiveChannelCount()}`);
    console.log("   ✅ Live SSE named frames, bulk release push, player SSE & strict CORS verified");
    console.log("\n🎉 ALL SSE & NOTIFICATIONS TESTS PASSED SUCCESSFULLY!");
  } finally {
    await closeSsePubSubHub();
    if (createdUserIds.length > 0) {
      await db.delete(notifications).where(inArray(notifications.recipientId, createdUserIds));
      await db.delete(notificationPreferences).where(inArray(notificationPreferences.userId, createdUserIds));
      for (const uid of createdUserIds) {
        await redis.del(cacheKeys.notifications.unread(uid));
      }
      await db.delete(users).where(inArray(users.id, createdUserIds));
    }
    await app.close();
    await redis.quit();
    await pgClient.end();
  }
}

runNotificationAndSseTests()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error("❌ Notifications & SSE test failed:", err);
    process.exit(1);
  });
