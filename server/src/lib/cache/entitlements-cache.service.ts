import { redis } from "../../db/redis";
import { cacheKeys } from "./keys";

export interface CachedUserEntitlements {
  planId: string;
  planName: string;
  status: string;
  currentPeriodEnd: Date | string | null;
  cancelAtPeriodEnd: boolean;
  features: Record<string, boolean | number>;
}

const USER_ENTITLEMENTS_TTL_SEC = 3600; // 1 hour
const EMPTY_SENTINEL = "__NONE__";

const CHECK_ENTITLEMENT_SET_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then
  return -1
end
return redis.call('SISMEMBER', KEYS[1], ARGV[1])
`;

export function computeEntitlementCacheTtlSec(
  currentPeriodEnd: Date | string | null | undefined,
  maxTtlSec = USER_ENTITLEMENTS_TTL_SEC
): number {
  if (!currentPeriodEnd) return maxTtlSec;
  const endMs =
    currentPeriodEnd instanceof Date
      ? currentPeriodEnd.getTime()
      : new Date(currentPeriodEnd).getTime();
  if (!Number.isFinite(endMs)) return maxTtlSec;
  const remainingSec = Math.floor((endMs - Date.now()) / 1000);
  if (remainingSec <= 0) return 1;
  return Math.max(1, Math.min(maxTtlSec, remainingSec));
}

export class EntitlementsCacheService {
  /**
   * Retrieves user's full cached entitlements result (JSON) from Redis.
   * Returns null if missing or past currentPeriodEnd so expired plans recompute immediately.
   */
  async getUserCachedEntitlements(userId: string): Promise<CachedUserEntitlements | null> {
    const key = cacheKeys.subscriptions.userEntitlements(userId);
    try {
      const cached = await redis.get(key);
      if (cached) {
        const parsed = JSON.parse(cached) as CachedUserEntitlements;
        if (parsed.currentPeriodEnd) {
          const endDate = new Date(parsed.currentPeriodEnd);
          parsed.currentPeriodEnd = endDate;
          if (
            parsed.planId !== "free" &&
            (parsed.status === "active" || parsed.status === "trialing") &&
            endDate.getTime() <= Date.now()
          ) {
            await this.invalidateUserEntitlements(userId);
            return null;
          }
        }
        return parsed;
      }
    } catch (err) {
      console.warn(`[EntitlementsCacheService] Redis get failed for ${key}:`, err);
    }
    return null;
  }

  /**
   * Caches resolved user entitlements both as JSON (for full payload & numeric thresholds)
   * and as a Redis Set (for 1-RTT SISMEMBER checks on feature flags).
   */
  async setUserCachedEntitlements(userId: string, entitlements: CachedUserEntitlements): Promise<void> {
    const jsonKey = cacheKeys.subscriptions.userEntitlements(userId);
    const setKey = cacheKeys.subscriptions.userEntitlementsSet(userId);
    const isPaidActive =
      entitlements.planId !== "free" &&
      (entitlements.status === "active" || entitlements.status === "trialing");
    const ttlSec = isPaidActive
      ? computeEntitlementCacheTtlSec(entitlements.currentPeriodEnd)
      : USER_ENTITLEMENTS_TTL_SEC;

    try {
      const pipeline = redis.pipeline();

      // 1. Cache full JSON
      pipeline.set(jsonKey, JSON.stringify(entitlements), "EX", ttlSec);

      // 2. Refresh Redis Set of enabled features (boolean true or positive numeric threshold >= 1)
      const activeFeatures: string[] = [];
      for (const [featKey, featVal] of Object.entries(entitlements.features)) {
        if (featVal === true || (typeof featVal === "number" && featVal >= 1)) {
          activeFeatures.push(featKey);
        }
      }

      pipeline.del(setKey);
      if (activeFeatures.length > 0) {
        pipeline.sadd(setKey, ...activeFeatures);
      } else {
        pipeline.sadd(setKey, EMPTY_SENTINEL);
      }
      pipeline.expire(setKey, ttlSec);

      await pipeline.exec();
    } catch (err) {
      console.warn(`[EntitlementsCacheService] Redis cache update failed for user ${userId}:`, err);
    }
  }

  /**
   * Fast 1-RTT Lua EXISTS + SISMEMBER check for entitlement features without a numeric threshold.
   * Returns:
   *   boolean if Set was cached in Redis.
   *   null if Redis Set missed (needs hydration).
   */
  async checkBooleanEntitlementFast(userId: string, featureKey: string): Promise<boolean | null> {
    const setKey = cacheKeys.subscriptions.userEntitlementsSet(userId);
    try {
      const res = Number(
        await redis.eval(CHECK_ENTITLEMENT_SET_LUA, 1, setKey, featureKey)
      );
      if (res === -1) return null;
      return res === 1;
    } catch (err) {
      console.warn(`[EntitlementsCacheService] Fast SISMEMBER check failed for ${setKey}:`, err);
    }
    return null;
  }

  /**
   * Invalidates all cached subscription and entitlement keys for a user.
   */
  async invalidateUserEntitlements(userId: string): Promise<void> {
    const metaKey = cacheKeys.subscriptions.userMeta(userId);
    const jsonKey = cacheKeys.subscriptions.userEntitlements(userId);
    const setKey = cacheKeys.subscriptions.userEntitlementsSet(userId);

    try {
      await redis.del(metaKey, jsonKey, setKey);
    } catch (err) {
      console.warn(`[EntitlementsCacheService] Invalidation failed for user ${userId}:`, err);
    }
  }
}

export const entitlementsCacheService = new EntitlementsCacheService();
