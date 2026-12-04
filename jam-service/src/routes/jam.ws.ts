import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import { clientMessageSchema } from "../schemas";
import { authenticateToken } from "../services/auth.service";
import { pubsub } from "../services/pubsub.service";
import { roomService } from "../services/room.service";
import type { AuthenticatedUser, ServerMessage } from "../types";

// Pending disconnect timers for host grace period: roomCode -> Timeout
const hostDisconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function clearAllHostDisconnectTimers(): void {
  for (const timer of hostDisconnectTimers.values()) {
    clearTimeout(timer);
  }
  hostDisconnectTimers.clear();
}

const ERROR_MESSAGES: Record<string, string> = {
  ENTITLEMENT_REQUIRED: "A Premium plan is required to host a Live Jam session.",
  ROOM_FULL: "This Live Jam room has reached its maximum participant limit.",
  FRIENDS_ONLY_ROOM: "Only mutual friends of the host can join this Live Jam.",
  RATE_LIMITED: "Too many failed join attempts. Please wait a minute and try again.",
  ROOM_NOT_FOUND: "Live Jam room not found or has ended.",
  NOT_ROOM_HOST: "Only the room host can perform this action.",
  GUEST_QUEUE_DISABLED: "The host has disabled guest queue additions.",
  QUEUE_FULL: "The Jam queue has reached its maximum capacity.",
  NOT_PERMITTED_TO_REMOVE_TRACK: "You can only remove tracks that you added.",
  TARGET_MEMBER_NOT_IN_ROOM: "That listener is not in this Jam room.",
};

export async function jamWebSocketRoutes(fastify: FastifyInstance): Promise<void> {
  await pubsub.initialize();

  fastify.get(
    "/jam/ws",
    { websocket: true },
    async (socket: WebSocket, req: FastifyRequest) => {
      const connId = randomUUID();
      let user: AuthenticatedUser | null = null;
      let currentRoomCode: string | null = null;
      let pubsubHandler: ((msg: ServerMessage) => void) | null = null;
      let lastTouchAt = 0;

      const send = (msg: ServerMessage) => {
        if (socket.readyState === socket.OPEN) {
          socket.send(JSON.stringify(msg));
        }
      };

      const sendError = (code: string, fallbackMessage?: string) => {
        send({
          type: "ERROR",
          code,
          message: ERROR_MESSAGES[code] || fallbackMessage || "Request failed",
        });
      };

      const closeUnauthorized = (reason = "Unauthorized") => {
        sendError("UNAUTHORIZED", reason);
        socket.close(4401, reason);
      };

      const setupPubSub = async (roomCode: string) => {
        if (pubsubHandler && currentRoomCode) {
          await pubsub.unsubscribe(currentRoomCode, pubsubHandler);
        }

        pubsubHandler = (msg: ServerMessage) => {
          send(msg);
        };

        await pubsub.subscribe(roomCode, pubsubHandler);
      };

      const leaveCurrentRoomExplicitly = async () => {
        if (!user || !currentRoomCode) return;
        const codeToLeave = currentRoomCode;
        currentRoomCode = null;

        if (pubsubHandler) {
          await pubsub.unsubscribe(codeToLeave, pubsubHandler);
          pubsubHandler = null;
        }

        const pendingTimer = hostDisconnectTimers.get(codeToLeave);
        if (pendingTimer) {
          clearTimeout(pendingTimer);
          hostDisconnectTimers.delete(codeToLeave);
        }

        const left = await roomService.leaveRoom(codeToLeave, user.id);

        if (left.isRoomClosed) {
          await pubsub.publish(codeToLeave, {
            type: "ROOM_CLOSED",
            reason: "Host left and no members remain",
          });
        } else {
          await pubsub.publish(codeToLeave, {
            type: "MEMBER_LEFT",
            userId: user.id,
            newHostId: left.newHost?.userId,
          });

          if (left.newHost) {
            await pubsub.publish(codeToLeave, {
              type: "HOST_TRANSFER",
              newHostId: left.newHost.userId,
              newHostName: left.newHost.displayName,
            });
          }
        }
      };

      const joinRoomWithCleanup = async (rawCode: string) => {
        if (!user) return;
        const code = rawCode.toUpperCase().trim();

        if (currentRoomCode && currentRoomCode !== code) {
          await leaveCurrentRoomExplicitly();
        }

        const pendingTimer = hostDisconnectTimers.get(code);
        if (pendingTimer) {
          clearTimeout(pendingTimer);
          hostDisconnectTimers.delete(code);
        }

        const joined = await roomService.joinRoom(code, user, connId);
        currentRoomCode = joined.room.roomCode;
        await setupPubSub(currentRoomCode);

        send({
          type: "ROOM_STATE",
          room: joined.room,
          members: joined.members,
          queue: joined.queue,
          isHost: joined.isHost,
        });

        if (joined.isNewMember) {
          await pubsub.publish(currentRoomCode, {
            type: "MEMBER_JOINED",
            member: joined.member,
          });
        }
      };

      // 1. Optional Handshake Query Parameters (?token=...&roomCode=...)
      const query = req.query as {
        token?: string;
        roomCode?: string;
        displayName?: string;
        avatarUrl?: string;
      };

      if (query.token) {
        user = await authenticateToken(fastify, query.token, {
          displayName: query.displayName,
          avatarUrl: query.avatarUrl,
        });

        if (user) {
          send({
            type: "AUTH_SUCCESS",
            userId: user.id,
            displayName: user.displayName,
          });

          if (query.roomCode) {
            try {
              await joinRoomWithCleanup(query.roomCode);
            } catch (err: any) {
              sendError(err.message || "JOIN_FAILED", "Failed to auto-join room");
            }
          }
        } else {
          closeUnauthorized("Unauthorized");
          return;
        }
      }

      // 2. Auth Timeout for connections without token in query (5 seconds)
      const authTimeout = setTimeout(() => {
        if (!user) {
          closeUnauthorized("Auth timeout");
        }
      }, 5000);

      // 3. Incoming Message Dispatcher
      socket.on("message", async (data: Buffer | string) => {
        const recvTime = Date.now();
        let rawJson: unknown;

        try {
          rawJson = JSON.parse(data.toString());
        } catch {
          sendError("INVALID_JSON", "Message must be valid JSON");
          return;
        }

        const parsed = clientMessageSchema.safeParse(rawJson);
        if (!parsed.success) {
          sendError(
            "VALIDATION_ERROR",
            parsed.error.issues[0]?.message || "Invalid message payload"
          );
          return;
        }

        const message = parsed.data;

        // Handle In-Band Auth Handshake
        if (message.type === "AUTH_HANDSHAKE") {
          user = await authenticateToken(fastify, message.token, {
            displayName: message.displayName,
            avatarUrl: message.avatarUrl,
          });
          if (user) {
            clearTimeout(authTimeout);
            send({
              type: "AUTH_SUCCESS",
              userId: user.id,
              displayName: user.displayName,
            });
          } else {
            closeUnauthorized("Unauthorized");
          }
          return;
        }

        if (!user) {
          sendError("UNAUTHORIZED", "Authentication required");
          return;
        }

        // --- NTP Clock Sync Handler ---
        if (message.type === "SYNC_PING") {
          send({
            type: "SYNC_PONG",
            clientSendTime: message.clientSendTime,
            serverRecvTime: recvTime,
            serverSendTime: Date.now(),
          });
          if (currentRoomCode && recvTime - lastTouchAt >= 30_000) {
            lastTouchAt = recvTime;
            roomService.touchMember(currentRoomCode, user.id).catch(() => {});
          }
          return;
        }

        // --- Room Creation ---
        if (message.type === "ROOM_CREATE") {
          try {
            if (currentRoomCode) {
              await leaveCurrentRoomExplicitly();
            }

            const created = await roomService.createRoom(user, {
              privacy: message.privacy,
              allowGuestQueue: message.allowGuestQueue,
              initialTrack: message.initialTrack,
              initialPositionMs: message.initialPositionMs,
              friendIds: message.friendIds,
              connId,
            });

            currentRoomCode = created.room.roomCode;
            await setupPubSub(currentRoomCode);

            send({
              type: "ROOM_STATE",
              room: created.room,
              members: [created.hostMember],
              queue: [],
              isHost: true,
            });
          } catch (err: any) {
            sendError(err.message || "CREATE_FAILED", "Failed to create room");
          }
          return;
        }

        // --- Room Join ---
        if (message.type === "ROOM_JOIN") {
          try {
            await joinRoomWithCleanup(message.roomCode);
          } catch (err: any) {
            sendError(err.message || "JOIN_FAILED", "Failed to join room");
          }
          return;
        }

        // --- Room Leave ---
        if (message.type === "ROOM_LEAVE") {
          if (!currentRoomCode) return;
          try {
            await leaveCurrentRoomExplicitly();
          } catch (err: any) {
            sendError("LEAVE_FAILED", err.message || "Failed to leave room");
          }
          return;
        }

        if (!currentRoomCode) {
          sendError("NOT_IN_ROOM", "You are not currently in a room");
          return;
        }

        // --- Host Playback: Play ---
        if (message.type === "HOST_PLAY") {
          try {
            const updated = await roomService.updatePlaybackState(
              currentRoomCode,
              user.id,
              {
                playbackState: "PLAYING",
                positionMs: message.positionMs,
              }
            );

            await pubsub.publish(currentRoomCode, {
              type: "PLAYBACK_STATE_UPDATE",
              playbackState: updated.playbackState,
              anchorPositionMs: updated.anchorPositionMs,
              anchorServerTime: updated.anchorServerTime,
              currentTrack: updated.currentTrack,
            });
          } catch (err: any) {
            sendError(err.message || "ACTION_FAILED", "Play failed");
          }
          return;
        }

        // --- Host Playback: Pause ---
        if (message.type === "HOST_PAUSE") {
          try {
            const updated = await roomService.updatePlaybackState(
              currentRoomCode,
              user.id,
              {
                playbackState: "PAUSED",
                positionMs: message.positionMs,
              }
            );

            await pubsub.publish(currentRoomCode, {
              type: "PLAYBACK_STATE_UPDATE",
              playbackState: updated.playbackState,
              anchorPositionMs: updated.anchorPositionMs,
              anchorServerTime: updated.anchorServerTime,
              currentTrack: updated.currentTrack,
            });
          } catch (err: any) {
            sendError(err.message || "ACTION_FAILED", "Pause failed");
          }
          return;
        }

        // --- Host Playback: Seek ---
        if (message.type === "HOST_SEEK") {
          try {
            const updated = await roomService.updatePlaybackState(
              currentRoomCode,
              user.id,
              {
                positionMs: message.positionMs,
              }
            );

            await pubsub.publish(currentRoomCode, {
              type: "PLAYBACK_STATE_UPDATE",
              playbackState: updated.playbackState,
              anchorPositionMs: updated.anchorPositionMs,
              anchorServerTime: updated.anchorServerTime,
              currentTrack: updated.currentTrack,
            });
          } catch (err: any) {
            sendError(err.message || "ACTION_FAILED", "Seek failed");
          }
          return;
        }

        // --- Host Playback: Track Change ---
        if (message.type === "HOST_CHANGE_TRACK") {
          try {
            const updated = await roomService.updatePlaybackState(
              currentRoomCode,
              user.id,
              {
                playbackState: "PLAYING",
                positionMs: message.positionMs ?? 0,
                currentTrack: message.track,
              }
            );

            await pubsub.publish(currentRoomCode, {
              type: "PLAYBACK_STATE_UPDATE",
              playbackState: updated.playbackState,
              anchorPositionMs: updated.anchorPositionMs,
              anchorServerTime: updated.anchorServerTime,
              currentTrack: updated.currentTrack,
            });
          } catch (err: any) {
            sendError(err.message || "ACTION_FAILED", "Track change failed");
          }
          return;
        }

        // --- "Pass the Aux": Transfer Host Role ---
        if (message.type === "HOST_TRANSFER") {
          try {
            const result = await roomService.transferHost(
              currentRoomCode,
              user.id,
              message.newHostUserId
            );

            await pubsub.publish(currentRoomCode, {
              type: "HOST_TRANSFER",
              newHostId: result.newHost.userId,
              newHostName: result.newHost.displayName,
            });
          } catch (err: any) {
            sendError(err.message || "ACTION_FAILED", "Host transfer failed");
          }
          return;
        }

        // --- Collaborative Queue: Add Track ---
        if (message.type === "QUEUE_ADD") {
          try {
            const queue = await roomService.addToQueue(
              currentRoomCode,
              message.track,
              user
            );

            await pubsub.publish(currentRoomCode, {
              type: "QUEUE_UPDATED",
              queue,
            });
          } catch (err: any) {
            sendError(err.message || "ACTION_FAILED", "Failed to add to queue");
          }
          return;
        }

        // --- Collaborative Queue: Remove Track ---
        if (message.type === "QUEUE_REMOVE") {
          try {
            const queue = await roomService.removeFromQueue(
              currentRoomCode,
              message.index,
              user
            );

            await pubsub.publish(currentRoomCode, {
              type: "QUEUE_UPDATED",
              queue,
            });
          } catch (err: any) {
            sendError(err.message || "ACTION_FAILED", "Failed to remove from queue");
          }
          return;
        }

        // --- Collaborative Queue: Reorder ---
        if (message.type === "QUEUE_REORDER") {
          try {
            const queue = await roomService.reorderQueue(
              currentRoomCode,
              message.fromIndex,
              message.toIndex,
              user
            );

            await pubsub.publish(currentRoomCode, {
              type: "QUEUE_UPDATED",
              queue,
            });
          } catch (err: any) {
            sendError(err.message || "ACTION_FAILED", "Failed to reorder queue");
          }
          return;
        }
      });

      // 4. Socket Disconnect / Cleanup Handling
      socket.on("close", async () => {
        clearTimeout(authTimeout);

        if (user && currentRoomCode) {
          const roomCode = currentRoomCode;
          const leavingUserId = user.id;

          if (pubsubHandler) {
            await pubsub.unsubscribe(roomCode, pubsubHandler);
            pubsubHandler = null;
          }

          const remainingConns = await roomService.removeConnection(
            roomCode,
            leavingUserId,
            connId
          );
          if (remainingConns > 0) {
            return;
          }

          const room = await roomService.getRoom(roomCode);
          if (!room) return;

          if (room.hostId === leavingUserId) {
            const existingTimer = hostDisconnectTimers.get(roomCode);
            if (existingTimer) clearTimeout(existingTimer);

            const timer = setTimeout(async () => {
              hostDisconnectTimers.delete(roomCode);
              const connsNow = await roomService.getUserConnectionCount(
                roomCode,
                leavingUserId
              );
              if (connsNow > 0) return;

              const left = await roomService.leaveRoom(roomCode, leavingUserId);
              if (left.isRoomClosed) {
                await pubsub.publish(roomCode, {
                  type: "ROOM_CLOSED",
                  reason: "Host disconnected and grace period expired",
                });
              } else if (left.newHost) {
                await pubsub.publish(roomCode, {
                  type: "MEMBER_LEFT",
                  userId: leavingUserId,
                  newHostId: left.newHost.userId,
                });
                await pubsub.publish(roomCode, {
                  type: "HOST_TRANSFER",
                  newHostId: left.newHost.userId,
                  newHostName: left.newHost.displayName,
                });
              }
            }, 45000);

            hostDisconnectTimers.set(roomCode, timer);
          } else {
            const left = await roomService.leaveRoom(roomCode, leavingUserId);
            await pubsub.publish(roomCode, {
              type: "MEMBER_LEFT",
              userId: leavingUserId,
              newHostId: left.newHost?.userId,
            });
          }
        }
      });
    }
  );
}
