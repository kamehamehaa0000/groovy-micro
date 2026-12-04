import { app, redis, bootstrap } from "../../index";
import { client as pgClient, db } from "../../db";
import {
  users,
  userSubscriptions,
  subscriptionPlans,
  planFeatureDefinitions,
  outboxEvents,
} from "../../db/schema";
import { eq } from "drizzle-orm";
import { AuthService } from "../auth/auth.service";
import { requireAuth } from "../auth/auth.guards";
import { requireEntitlement, attachEntitlements, subscriptionsService } from "./subscriptions.guards";
import { cacheKeys } from "../../lib/cache";

// Register test routes BEFORE bootstrap() freezes routing table
app.get(
  "/test/entitled/lossless",
  { preHandler: [requireAuth, requireEntitlement("lossless")] },
  async (_req, reply) => {
    return reply.status(200).send({ allowed: true, message: "Lossless access granted" });
  }
);

app.get(
  "/test/entitled/jam-host",
  { preHandler: [requireAuth, requireEntitlement("can_host_jam")] },
  async (_req, reply) => {
    return reply.status(200).send({ allowed: true, message: "Jam hosting granted" });
  }
);

app.get(
  "/test/entitled/jam-size-10",
  { preHandler: [requireAuth, requireEntitlement("max_jam_participants", 10)] },
  async (_req, reply) => {
    return reply.status(200).send({ allowed: true, message: "Large Jam room size granted" });
  }
);

app.get(
  "/test/entitled/attached-features",
  { preHandler: [requireAuth, attachEntitlements] },
  async (req, reply) => {
    return reply.status(200).send({
      planId: (req.user as any).planId,
      entitlements: (req.user as any).entitlements,
    });
  }
);

async function createTestUser(displayName: string, role: "ADMIN" | "LISTENER" | "ARTIST" = "LISTENER") {
  const email = `test_${Date.now()}_${Math.random().toString(36).substring(2, 7)}@groovy.test`;
  const [user] = await db
    .insert(users)
    .values({
      email,
      passwordHash: "mock_hash",
      displayName,
      role,
      isEmailVerified: true,
      isActive: true,
      tokenVersion: 0,
    })
    .returning();

  await db
    .insert(userSubscriptions)
    .values({
      userId: user.id,
      planId: "free",
      status: "active",
    })
    .onConflictDoNothing();

  const authService = new AuthService(app);
  const tokens = await authService.issueTokenPair({
    id: user.id,
    email: user.email,
    role: user.role,
    tokenVersion: user.tokenVersion,
  });

  return { user, tokens };
}

async function runTests() {
  console.log("🧪 Starting Comprehensive Subscription & Dynamic Entitlements Tests...\n");

  await bootstrap({ listen: false });

  let adminUserId = "";
  let listenerUserId = "";
  let newFeatureKey = "";
  let customPlanId = "";
  let yearlyPlanId = "";

  try {
    // 1. Setup Admin User & Listener User
    const admin = await createTestUser("Entitlement Admin", "ADMIN");
    const adminToken = admin.tokens.accessToken;
    adminUserId = admin.user.id;

    const listener = await createTestUser("Free Listener", "LISTENER");
    const listenerToken = listener.tokens.accessToken;
    listenerUserId = listener.user.id;
    // =========================================================================
    // 1. DYNAMIC FEATURE CATALOG (ADMIN)
    // =========================================================================
    console.log("1️⃣ Testing Admin Feature Catalog Listing...");
    const featListRes = await app.inject({
      method: "GET",
      url: "/api/v1/admin/subscriptions/features",
      headers: { authorization: `Bearer ${adminToken}` },
    });

    if (featListRes.statusCode !== 200) {
      throw new Error(`Failed to list features: ${featListRes.body}`);
    }
    const featList = JSON.parse(featListRes.body).features;
    const keys = featList.map((f: any) => f.key);
    console.log("   ✅ Active Catalog Feature Keys:", keys);
    if (
      !keys.includes("max_bitrate_kbps") ||
      !keys.includes("lossless") ||
      !keys.includes("can_host_jam") ||
      !keys.includes("max_jam_participants") ||
      !keys.includes("ad_free")
    ) {
      throw new Error("Missing required baseline features in catalog!");
    }

    console.log("\n2️⃣ Testing Dynamic Feature Creation by Admin...");
    newFeatureKey = `early_access_${Date.now()}`;
    const createFeatRes = await app.inject({
      method: "POST",
      url: "/api/v1/admin/subscriptions/features",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        key: newFeatureKey,
        name: "Early Access Master Drops",
        description: "Listen to master cuts 48 hours prior to official catalog drop",
        valueType: "BOOLEAN",
        defaultValue: false,
        category: "music",
      },
    });

    if (createFeatRes.statusCode !== 201) {
      throw new Error(`Failed to create feature: ${createFeatRes.body}`);
    }
    console.log(`   ✅ Dynamic feature '${newFeatureKey}' registered in catalog!`);

    // Update feature definition
    const updateFeatRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/subscriptions/features/${newFeatureKey}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        description: "Updated description for early access drops",
      },
    });
    if (updateFeatRes.statusCode !== 200) {
      throw new Error(`Failed to update feature: ${updateFeatRes.body}`);
    }
    console.log("   ✅ Feature definition description updated successfully");

    // Non-admin blocked
    const unauthFeatRes = await app.inject({
      method: "POST",
      url: "/api/v1/admin/subscriptions/features",
      headers: { authorization: `Bearer ${listenerToken}` },
      payload: {
        key: "unauthorized_feature",
        name: "Unauthorized",
        valueType: "BOOLEAN",
        defaultValue: false,
      },
    });
    if (unauthFeatRes.statusCode !== 403) {
      throw new Error("Expected 403 Forbidden for non-admin on feature catalog!");
    }
    console.log("   ✅ Status 403 Forbidden: Non-admin cannot register features");

    // =========================================================================
    // 2. SUBSCRIPTION PLANS (ADMIN & PUBLIC)
    // =========================================================================
    console.log("\n3️⃣ Testing Public Listing of Plans & Feature Perks...");
    const pubPlansRes = await app.inject({
      method: "GET",
      url: "/api/v1/subscriptions/plans",
    });
    if (pubPlansRes.statusCode !== 200) {
      throw new Error(`Public plans lookup failed: ${pubPlansRes.body}`);
    }
    const pubPlans = JSON.parse(pubPlansRes.body).plans;
    console.log("   ✅ Public Plans:", pubPlans.map((p: any) => p.id));

    const pubFeatRes = await app.inject({
      method: "GET",
      url: "/api/v1/subscriptions/features",
    });
    if (pubFeatRes.statusCode !== 200) {
      throw new Error(`Public features lookup failed: ${pubFeatRes.body}`);
    }
    console.log("   ✅ Public Feature Catalog returned successfully");

    console.log("\n4️⃣ Testing Admin Plan Creation with Dynamic Features...");
    customPlanId = `hifi_family_${Date.now()}`;
    const createPlanRes = await app.inject({
      method: "POST",
      url: "/api/v1/admin/subscriptions/plans",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        id: customPlanId,
        name: "Groovy HiFi Family",
        priceCents: 1999,
        currency: "USD",
        interval: "month",
        features: {
          max_bitrate_kbps: 1411,
          lossless: true,
          can_host_jam: true,
          max_jam_participants: 25,
          ad_free: true,
          [newFeatureKey]: true,
        },
        isActive: true,
      },
    });
    if (createPlanRes.statusCode !== 201) {
      throw new Error(`Failed to create custom plan: ${createPlanRes.body}`);
    }
    console.log(`   ✅ Custom plan '${customPlanId}' created with dynamic feature values!`);

    // =========================================================================
    // 3. USER ENTITLEMENTS & FASTIFY GUARD ENFORCEMENT
    // =========================================================================
    console.log("\n5️⃣ Testing Default Free User Entitlements Evaluation...");
    const meRes = await app.inject({
      method: "GET",
      url: "/api/v1/subscriptions/me",
      headers: { authorization: `Bearer ${listenerToken}` },
    });
    if (meRes.statusCode !== 200) {
      throw new Error(`Failed to get /me entitlements: ${meRes.body}`);
    }
    const meData = JSON.parse(meRes.body);
    console.log("   ✅ Active Plan ID:", meData.planId);
    console.log("   ✅ Free Bitrate:", meData.features.max_bitrate_kbps);
    console.log("   ✅ Free Lossless:", meData.features.lossless);
    console.log("   ✅ Dynamic Feature Fallback (default value):", meData.features[newFeatureKey]);

    if (meData.planId !== "free") throw new Error("Expected default plan to be 'free'!");
    if (meData.features.max_bitrate_kbps !== 128) throw new Error("Expected free bitrate to be 128!");
    if (meData.features.lossless !== false) throw new Error("Expected free lossless to be false!");
    if (meData.features[newFeatureKey] !== false) throw new Error("Expected omitted feature to fallback to false!");

    console.log("\n6️⃣ Testing requireEntitlement Guards on Protected Routes (Free User)...");
    const losslessBlocked = await app.inject({
      method: "GET",
      url: "/test/entitled/lossless",
      headers: { authorization: `Bearer ${listenerToken}` },
    });
    if (losslessBlocked.statusCode !== 403) {
      throw new Error(`Expected 403 Forbidden for lossless on free tier, got: ${losslessBlocked.statusCode}`);
    }
    const lossBlockBody = JSON.parse(losslessBlocked.body);
    if (lossBlockBody.code !== "ENTITLEMENT_REQUIRED" || lossBlockBody.requiredFeature !== "lossless") {
      throw new Error(`Unexpected 403 response structure: ${losslessBlocked.body}`);
    }
    console.log("   ✅ Status 403 Forbidden: requireEntitlement('lossless') blocked Free user");

    const jamBlocked = await app.inject({
      method: "GET",
      url: "/test/entitled/jam-host",
      headers: { authorization: `Bearer ${listenerToken}` },
    });
    if (jamBlocked.statusCode !== 403) {
      throw new Error("Expected 403 Forbidden for can_host_jam on free tier!");
    }
    console.log("   ✅ Status 403 Forbidden: requireEntitlement('can_host_jam') blocked Free user");

    const jamSizeBlocked = await app.inject({
      method: "GET",
      url: "/test/entitled/jam-size-10",
      headers: { authorization: `Bearer ${listenerToken}` },
    });
    if (jamSizeBlocked.statusCode !== 403) {
      throw new Error("Expected 403 Forbidden for max_jam_participants >= 10 on free tier!");
    }
    console.log("   ✅ Status 403 Forbidden: requireEntitlement('max_jam_participants', 10) blocked Free user (limit: 3)");

    // =========================================================================
    // 4. MOCK UPGRADE & INSTANT FEATURE UNLOCKING
    // =========================================================================
    console.log("\n7️⃣ Testing Mock Upgrade to 'premium_individual'...");
    const upgradeRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions/upgrade",
      headers: { authorization: `Bearer ${listenerToken}` },
      payload: {
        planId: "premium_individual",
      },
    });

    if (upgradeRes.statusCode !== 200) {
      throw new Error(`Upgrade failed: ${upgradeRes.body}`);
    }
    const upData = JSON.parse(upgradeRes.body).subscription;
    console.log("   ✅ Upgraded Plan:", upData.planId);
    console.log("   ✅ Premium Bitrate:", upData.features.max_bitrate_kbps);
    console.log("   ✅ Premium Lossless:", upData.features.lossless);
    console.log("   ✅ Premium Jam Host:", upData.features.can_host_jam);
    console.log("   ✅ Premium Jam Size:", upData.features.max_jam_participants);

    if (upData.features.lossless !== true) throw new Error("Lossless not unlocked on premium!");
    if (upData.features.max_bitrate_kbps !== 320) throw new Error("320kbps not unlocked on premium!");

    // Verify outbox event
    const [outboxEvent] = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, listenerUserId))
      .orderBy(outboxEvents.createdAt)
      .limit(1);

    if (!outboxEvent || outboxEvent.eventType !== "USER_SUBSCRIPTION_CHANGED") {
      throw new Error("Expected USER_SUBSCRIPTION_CHANGED outbox event!");
    }
    console.log("   ✅ Transactional outbox event 'USER_SUBSCRIPTION_CHANGED' captured");

    console.log("\n8️⃣ Testing Gated Routes for Upgraded Premium User...");
    const losslessAllowed = await app.inject({
      method: "GET",
      url: "/test/entitled/lossless",
      headers: { authorization: `Bearer ${listenerToken}` },
    });
    if (losslessAllowed.statusCode !== 200) {
      throw new Error(`Expected 200 OK for lossless on premium, got: ${losslessAllowed.body}`);
    }
    console.log("   ✅ Status 200 OK: requireEntitlement('lossless') granted for Premium user!");

    const jamAllowed = await app.inject({
      method: "GET",
      url: "/test/entitled/jam-host",
      headers: { authorization: `Bearer ${listenerToken}` },
    });
    if (jamAllowed.statusCode !== 200) {
      throw new Error("Expected 200 OK for can_host_jam on premium!");
    }
    console.log("   ✅ Status 200 OK: requireEntitlement('can_host_jam') granted for Premium user!");

    const jamSizeAllowed = await app.inject({
      method: "GET",
      url: "/test/entitled/jam-size-10",
      headers: { authorization: `Bearer ${listenerToken}` },
    });
    if (jamSizeAllowed.statusCode !== 200) {
      throw new Error("Expected 200 OK for max_jam_participants >= 10 on premium!");
    }
    console.log("   ✅ Status 200 OK: requireEntitlement('max_jam_participants', 10) granted for Premium user (limit: 15)!");

    // Test attachEntitlements hook
    const attachedRes = await app.inject({
      method: "GET",
      url: "/test/entitled/attached-features",
      headers: { authorization: `Bearer ${listenerToken}` },
    });
    const attachedData = JSON.parse(attachedRes.body);
    if (attachedData.planId !== "premium_individual" || attachedData.entitlements.max_bitrate_kbps !== 320) {
      throw new Error(`attachEntitlements failed: ${attachedRes.body}`);
    }
    console.log("   ✅ attachEntitlements preHandler attached user entitlements to request.user");

    // =========================================================================
    // 5. CANCELLATION & DOWNGRADE
    // =========================================================================
    console.log("\n9️⃣ Testing Subscription Cancellation & Downgrade...");
    const cancelRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions/cancel",
      headers: { authorization: `Bearer ${listenerToken}` },
    });
    if (cancelRes.statusCode !== 200) {
      throw new Error(`Cancel failed: ${cancelRes.body}`);
    }
    const cancelData = JSON.parse(cancelRes.body).subscription;
    if (cancelData.cancelAtPeriodEnd !== true) {
      throw new Error("Expected cancelAtPeriodEnd to be true!");
    }
    console.log("   ✅ Subscription set to cancel at end of current period");

    // Downgrade back to Free
    const downRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions/upgrade",
      headers: { authorization: `Bearer ${listenerToken}` },
      payload: {
        planId: "free",
      },
    });
    if (downRes.statusCode !== 200) {
      throw new Error(`Downgrade failed: ${downRes.body}`);
    }
    console.log("   ✅ Downgrade to 'free' completed successfully");

    // Re-verify that user is blocked again
    const reBlockLossless = await app.inject({
      method: "GET",
      url: "/test/entitled/lossless",
      headers: { authorization: `Bearer ${listenerToken}` },
    });
    if (reBlockLossless.statusCode !== 403) {
      throw new Error("Expected 403 after downgrade back to free!");
    }
    console.log("   ✅ Status 403 Forbidden: Lossless access revoked immediately after downgrade");

    // =========================================================================
    // 6. EXPIRATION ENFORCEMENT, YEARLY INTERVAL & SHORT-TTL CACHING
    // =========================================================================
    console.log("\n🔟 Testing Period Expiration, Near-Expiry Redis TTL Capping & Yearly Interval...");
    yearlyPlanId = `pro_annual_${Date.now()}`;
    const createYearPlanRes = await app.inject({
      method: "POST",
      url: "/api/v1/admin/subscriptions/plans",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        id: yearlyPlanId,
        name: "Groovy Annual Pro",
        priceCents: 9999,
        currency: "USD",
        interval: "year",
        features: {
          max_bitrate_kbps: 320,
          lossless: true,
          can_host_jam: true,
          max_jam_participants: 15,
          ad_free: true,
        },
        isActive: true,
      },
    });
    if (createYearPlanRes.statusCode !== 201) {
      throw new Error(`Failed to create annual plan: ${createYearPlanRes.body}`);
    }

    const upgradeYearRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions/upgrade",
      headers: { authorization: `Bearer ${listenerToken}` },
      payload: { planId: yearlyPlanId },
    });
    if (upgradeYearRes.statusCode !== 200) {
      throw new Error(`Failed to upgrade to annual plan: ${upgradeYearRes.body}`);
    }
    const yearSub = JSON.parse(upgradeYearRes.body).subscription;
    const yearEndMs = new Date(yearSub.currentPeriodEnd).getTime();
    const minExpectedMs = Date.now() + 330 * 24 * 60 * 60 * 1000;
    if (!yearSub.currentPeriodEnd || yearEndMs < minExpectedMs) {
      throw new Error(`Expected ~1 year currentPeriodEnd, got ${yearSub.currentPeriodEnd}`);
    }

    // Verify cached entry expires right at currentPeriodEnd when expiring soon (+12s)
    const soonEnd = new Date(Date.now() + 12_000);
    await db
      .update(userSubscriptions)
      .set({ currentPeriodEnd: soonEnd })
      .where(eq(userSubscriptions.userId, listenerUserId));
    await redis.del(
      cacheKeys.subscriptions.userMeta(listenerUserId),
      cacheKeys.subscriptions.userEntitlements(listenerUserId),
      cacheKeys.subscriptions.userEntitlementsSet(listenerUserId)
    );
    await subscriptionsService.getUserEntitlements(listenerUserId);
    const shortTtl = await redis.ttl(cacheKeys.subscriptions.userEntitlementsSet(listenerUserId));
    if (shortTtl <= 0 || shortTtl > 12) {
      throw new Error(`Expected entitlements Set TTL capped <= 12s, got ${shortTtl}s`);
    }

    // Expire currentPeriodEnd in DB AND test stale-cache rejection
    const stalePayload = await redis.get(cacheKeys.subscriptions.userEntitlements(listenerUserId));
    if (!stalePayload) throw new Error("Expected cached entitlements JSON");
    const parsedStale = JSON.parse(stalePayload);
    parsedStale.currentPeriodEnd = new Date(Date.now() - 5_000).toISOString();
    await redis.set(
      cacheKeys.subscriptions.userEntitlements(listenerUserId),
      JSON.stringify(parsedStale),
      "EX",
      300
    );
    await db
      .update(userSubscriptions)
      .set({ currentPeriodEnd: new Date(Date.now() - 5_000) })
      .where(eq(userSubscriptions.userId, listenerUserId));

    const expiredMeRes = await app.inject({
      method: "GET",
      url: "/api/v1/subscriptions/me",
      headers: { authorization: `Bearer ${listenerToken}` },
    });
    const expiredMe = JSON.parse(expiredMeRes.body);
    if (expiredMe.planId !== "free" || expiredMe.features.lossless !== false) {
      throw new Error(`Expected expired subscription to fall back to free, got ${expiredMeRes.body}`);
    }
    const expiredLossless = await app.inject({
      method: "GET",
      url: "/test/entitled/lossless",
      headers: { authorization: `Bearer ${listenerToken}` },
    });
    if (expiredLossless.statusCode !== 403) {
      throw new Error(`Expected 403 for expired subscription, got ${expiredLossless.statusCode}`);
    }
    console.log("   ✅ Annual interval, near-expiry TTL cap, and expired period fallback to 'free' verified");

    // =========================================================================
    // 7. ADMIN PROPAGATION, FEATURE REMOVAL (null) & DEACTIVATION
    // =========================================================================
    console.log("\n1️⃣1️⃣ Testing Admin Plan Propagation, Feature Removal (null), & Feature Deactivation...");
    // Switch listener to customPlanId and warm Redis cache
    await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions/upgrade",
      headers: { authorization: `Bearer ${listenerToken}` },
      payload: { planId: customPlanId },
    });
    const warmBefore = await app.inject({
      method: "GET",
      url: "/api/v1/subscriptions/me",
      headers: { authorization: `Bearer ${listenerToken}` },
    });
    if (JSON.parse(warmBefore.body).features[newFeatureKey] !== true) {
      throw new Error(`Expected ${newFeatureKey}=true on ${customPlanId}`);
    }

    // Update plan: bump max_jam_participants to 40 and remove custom feature via null
    const patchPlanRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/subscriptions/plans/${customPlanId}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        features: {
          max_jam_participants: 40,
          [newFeatureKey]: null,
        },
      },
    });
    if (patchPlanRes.statusCode !== 200) {
      throw new Error(`Admin plan patch failed: ${patchPlanRes.body}`);
    }
    const afterPlanPatch = JSON.parse(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/subscriptions/me",
          headers: { authorization: `Bearer ${listenerToken}` },
        })
      ).body
    );
    if (
      afterPlanPatch.features.max_jam_participants !== 40 ||
      afterPlanPatch.features[newFeatureKey] !== false
    ) {
      throw new Error(`Expected propagated plan update & null feature removal, got ${JSON.stringify(afterPlanPatch.features)}`);
    }

    // Deactivate the custom feature definition -> disappears completely from resolved features
    const delFeatRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/subscriptions/features/${newFeatureKey}`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    if (delFeatRes.statusCode !== 200) {
      throw new Error(`Admin delete feature failed: ${delFeatRes.body}`);
    }
    const afterFeatDelete = JSON.parse(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/subscriptions/me",
          headers: { authorization: `Bearer ${listenerToken}` },
        })
      ).body
    );
    if (newFeatureKey in afterFeatDelete.features) {
      throw new Error(`Deactivated feature '${newFeatureKey}' leaked into resolved entitlements!`);
    }
    console.log("   ✅ Admin plan edits, null feature removal, and deactivated feature exclusion propagated to cached user");

    // =========================================================================
    // 8. NUMERIC ENTITLEMENT CONSISTENCY & ACCURATE ADMIN ERROR STATUS CODES
    // =========================================================================
    console.log("\n1️⃣2️⃣ Testing Numeric hasEntitlement Cache Consistency & Admin Status Codes...");
    await redis.del(
      cacheKeys.subscriptions.userMeta(listenerUserId),
      cacheKeys.subscriptions.userEntitlements(listenerUserId),
      cacheKeys.subscriptions.userEntitlementsSet(listenerUserId)
    );
    const bitrateMiss = await subscriptionsService.hasEntitlement(listenerUserId, "max_bitrate_kbps");
    const bitrateHit = await subscriptionsService.hasEntitlement(listenerUserId, "max_bitrate_kbps");
    if (bitrateMiss !== true || bitrateHit !== true) {
      throw new Error(`Expected consistent true across cache miss (${bitrateMiss}) and 1-RTT Lua hit (${bitrateHit})`);
    }

    const dupPlanRes = await app.inject({
      method: "POST",
      url: "/api/v1/admin/subscriptions/plans",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { id: customPlanId, name: "Duplicate", priceCents: 100 },
    });
    if (dupPlanRes.statusCode !== 409) {
      throw new Error(`Expected 409 Conflict for duplicate plan ID, got ${dupPlanRes.statusCode}`);
    }

    const missingPlanRes = await app.inject({
      method: "PATCH",
      url: "/api/v1/admin/subscriptions/plans/missing_plan_xyz",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { name: "Nope" },
    });
    if (missingPlanRes.statusCode !== 404) {
      throw new Error(`Expected 404 Not Found for missing plan, got ${missingPlanRes.statusCode}`);
    }

    const missingFeatRes = await app.inject({
      method: "PATCH",
      url: "/api/v1/admin/subscriptions/features/missing_feat_xyz",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { name: "Nope" },
    });
    if (missingFeatRes.statusCode !== 404) {
      throw new Error(`Expected 404 Not Found for missing feature, got ${missingFeatRes.statusCode}`);
    }
    console.log("   ✅ Numeric entitlement cache parity & 404/409 admin HTTP status codes verified");

    console.log("\n🎉 ALL SUBSCRIPTION & DYNAMIC ENTITLEMENTS TESTS PASSED! 🚀\n");
  } finally {
    console.log("🧹 Cleaning up subscription test records...");
    if (listenerUserId) {
      await db.delete(outboxEvents).where(eq(outboxEvents.aggregateId, listenerUserId));
      await db.delete(users).where(eq(users.id, listenerUserId));
    }
    if (adminUserId) {
      await db.delete(outboxEvents).where(eq(outboxEvents.aggregateId, adminUserId));
      await db.delete(users).where(eq(users.id, adminUserId));
    }
    if (yearlyPlanId) {
      await db.delete(subscriptionPlans).where(eq(subscriptionPlans.id, yearlyPlanId));
      await redis.del(cacheKeys.subscriptions.plan(yearlyPlanId));
    }
    if (customPlanId) {
      await db.delete(subscriptionPlans).where(eq(subscriptionPlans.id, customPlanId));
      await redis.del(cacheKeys.subscriptions.plan(customPlanId));
    }
    if (newFeatureKey) {
      await db.delete(planFeatureDefinitions).where(eq(planFeatureDefinitions.key, newFeatureKey));
      await redis.del(cacheKeys.subscriptions.feature(newFeatureKey));
    }
    await redis.del(
      cacheKeys.subscriptions.plansActive(),
      cacheKeys.subscriptions.plansAll(),
      cacheKeys.subscriptions.featuresActive(),
      cacheKeys.subscriptions.featuresAll()
    );
    await app.close();
    await redis.quit();
    await pgClient.end();
  }
}

runTests()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error("❌ Subscription test suite failed:", err);
    process.exit(1);
  });
