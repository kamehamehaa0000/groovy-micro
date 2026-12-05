import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from "fastify";
import { NotificationService } from "./notification.service";
import {
  getNotificationsQuerySchema,
  notificationIdParamSchema,
  updateNotificationPreferencesSchema,
} from "./notification.schemas";
import { requireAuth, requireStreamAuth } from "../auth/auth.guards";
import { cacheKeys } from "../../lib/cache/keys";
import { ssePubSubHub, resolveSseCorsOrigin } from "../../lib/sse/pubsub-hub";

export const notificationRoutes: FastifyPluginAsync = async (fastify) => {
  const notificationService = new NotificationService();


  /**
   * GET /api/v1/notifications
   * Cursor-paginated notifications with category filtering
   */
  fastify.get(
    "/",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const parsedQuery = getNotificationsQuerySchema.safeParse(request.query);
      if (!parsedQuery.success) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: parsedQuery.error.issues[0]?.message || "Invalid query parameters",
        });
      }

      const result = await notificationService.getNotifications(
        request.user.id,
        parsedQuery.data
      );
      return reply.status(200).send(result);
    }
  );

  /**
   * GET /api/v1/notifications/unread-count
   * O(1) Redis unread counter for navigation bell badge
   */
  fastify.get(
    "/unread-count",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const count = await notificationService.getUnreadCount(request.user.id);
      return reply.status(200).send({ count, unreadCount: count });
    }
  );

  /**
   * PATCH /api/v1/notifications/:id/read
   * Mark a specific notification as read
   */
  fastify.patch(
    "/:id/read",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const parsedParams = notificationIdParamSchema.safeParse(request.params);
      if (!parsedParams.success) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "Invalid notification ID",
        });
      }

      const result = await notificationService.markAsRead(
        request.user.id,
        parsedParams.data.id
      );
      return reply.status(200).send(result);
    }
  );

  /**
   * POST /api/v1/notifications/read-all
   * Mark all notifications as read for current user
   */
  fastify.post(
    "/read-all",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const result = await notificationService.markAllAsRead(request.user.id);
      return reply.status(200).send(result);
    }
  );

  /**
   * GET /api/v1/notifications/preferences
   * Get user notification preferences
   */
  fastify.get(
    "/preferences",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const preferences = await notificationService.getPreferences(request.user.id);
      return reply.status(200).send({ preferences });
    }
  );

  /**
   * PATCH /api/v1/notifications/preferences
   * Update notification preferences
   */
  fastify.patch(
    "/preferences",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const parsedBody = updateNotificationPreferencesSchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "Invalid preferences body",
        });
      }

      const preferences = await notificationService.updatePreferences(
        request.user.id,
        parsedBody.data
      );
      return reply.status(200).send({ preferences });
    }
  );

  /**
   * GET /api/v1/notifications/stream
   * Real-time Server-Sent Events (SSE) notification stream
   */
  fastify.get(
    "/stream",
    { preHandler: [requireStreamAuth] },
    async (request, reply) => {
      const userId = request.user.id;
      const channelName = cacheKeys.notifications.events(userId);
      let closed = false;

      // Set SSE headers with strict origin allowlist
      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
        "Access-Control-Allow-Origin": resolveSseCorsOrigin(request.headers.origin),
        "Access-Control-Allow-Credentials": "true",
        "Vary": "Origin",
      });

      let pingInterval: ReturnType<typeof setInterval> | null = null;
      let unsubscribe: (() => void) | null = null;

      request.raw.on("close", () => {
        closed = true;
        if (pingInterval) clearInterval(pingInterval);
        unsubscribe?.();
      });

      // Send initial named connection event with current unread count
      const initialUnread = await notificationService.getUnreadCount(userId);
      if (closed) return;
      reply.raw.write(
        `event: connected\ndata: ${JSON.stringify({ type: "CONNECTED", unreadCount: initialUnread })}\n\n`
      );

      // Share a single process-wide Redis Pub/Sub subscriber across all SSE tabs
      unsubscribe = await ssePubSubHub.subscribe(channelName, (message) => {
        if (closed) return;
        let eventName = "notification_sync";
        try {
          const parsed = JSON.parse(message) as { type?: string };
          if (parsed?.type === "NOTIFICATION_CREATED") {
            eventName = "notification";
          }
        } catch {}
        reply.raw.write(`event: ${eventName}\ndata: ${message}\n\n`);
      });

      if (closed) {
        unsubscribe();
        return;
      }

      // Keep-alive heartbeat ping every 25 seconds
      pingInterval = setInterval(() => {
        if (!closed) {
          reply.raw.write(": ping\n\n");
        }
      }, 25000);
    }
  );
};
