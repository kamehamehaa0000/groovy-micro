import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { SubscriptionsService } from "../subscriptions/subscriptions.service";
import { SocialService } from "../social/social.service";

const DEFAULT_DEV_INTERNAL_SECRET = "groovy_internal_dev_secret_32chars!";
const userIdParamsSchema = z.object({
  userId: z.string().uuid(),
});

function getExpectedInternalSecret(): string | null {
  if (process.env.INTERNAL_API_SECRET) {
    return process.env.INTERNAL_API_SECRET;
  }
  if (process.env.NODE_ENV !== "production") {
    return DEFAULT_DEV_INTERNAL_SECRET;
  }
  return null;
}

function isValidSecret(provided: string | undefined, expected: string | null): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function internalRoutes(fastify: FastifyInstance): Promise<void> {
  const subscriptionsService = new SubscriptionsService();
  const socialService = new SocialService();

  fastify.get("/jam/user-context/:userId", async (request, reply) => {
    const providedSecret = request.headers["x-internal-secret"];
    const secretStr = Array.isArray(providedSecret) ? providedSecret[0] : providedSecret;
    const expectedSecret = getExpectedInternalSecret();

    if (!isValidSecret(secretStr, expectedSecret)) {
      return reply.status(401).send({
        statusCode: 401,
        error: "Unauthorized",
        message: "Invalid internal secret",
      });
    }

    const parsedParams = userIdParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return reply.status(400).send({
        statusCode: 400,
        error: "Bad Request",
        message: "Invalid userId",
      });
    }

    const { userId } = parsedParams.data;

    const [entitlements, friendIds] = await Promise.all([
      subscriptionsService.getUserEntitlements(userId),
      socialService.getMutualFriendIds(userId),
    ]);

    const maxRaw = entitlements.features.max_jam_participants;
    const maxJamParticipants =
      typeof maxRaw === "number" && maxRaw >= 1 ? Math.floor(maxRaw) : 3;

    return reply.status(200).send({
      canHostJam: entitlements.features.can_host_jam === true,
      maxJamParticipants,
      friendIds,
    });
  });
}
