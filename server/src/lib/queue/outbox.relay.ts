import { and, asc, eq, isNull, lt, notInArray, sql } from "drizzle-orm";
import { db } from "../../db";
import { outboxEvents, artistFollowers, albums, artistProfiles } from "../../db/schema";
import { enqueueTranscodeJob, type TranscodeJobData } from "./transcode.queue";
import { NotificationService } from "../../modules/notifications/notification.service";

const notificationService = new NotificationService();

export const MAX_OUTBOX_RETRIES = 5;
const MAX_SWEEP_BATCH = 50;

let pollTimer: ReturnType<typeof setInterval> | null = null;
let isProcessing = false;

async function dispatchOutboxEvent(event: {
  id: string;
  eventType: string;
  payload: unknown;
}): Promise<void> {
  if (event.eventType === "SONG_UPLOADED") {
    const payload = event.payload as TranscodeJobData;
    if (payload && payload.songId && payload.rawAudioKey) {
      await enqueueTranscodeJob(payload);
    }
  } else if (event.eventType === "album.released") {
    const payload = event.payload as any;
    if (payload && payload.albumId && payload.artistId) {
      const [[artist], [album]] = await Promise.all([
        db
          .select({ stageName: artistProfiles.stageName, avatarUrl: artistProfiles.avatarUrl })
          .from(artistProfiles)
          .where(eq(artistProfiles.id, payload.artistId))
          .limit(1),
        db
          .select({ title: albums.title, slug: albums.slug, coverImageUrl: albums.coverImageUrl })
          .from(albums)
          .where(eq(albums.id, payload.albumId))
          .limit(1),
      ]);

      const followers = await db
        .select({ userId: artistFollowers.userId })
        .from(artistFollowers)
        .where(eq(artistFollowers.artistId, payload.artistId));

      if (followers.length > 0) {
        const notificationsToCreate = followers.map((f) => ({
          recipientId: f.userId,
          actorId: null,
          type: "ARTIST_RELEASE" as const,
          entityType: "album",
          entityId: payload.albumId,
          title: "New Release Drop",
          body: `${artist?.stageName || "An artist you follow"} released "${album?.title || "a new project"}"`,
          metadata: {
            albumId: payload.albumId,
            slug: payload.slug || album?.slug,
            coverImageUrl: album?.coverImageUrl,
            artistName: artist?.stageName,
          },
        }));

        for (let i = 0; i < notificationsToCreate.length; i += 500) {
          await notificationService.bulkCreateNotifications(
            notificationsToCreate.slice(i, i + 500)
          );
        }
      }
    }
  }
}

/**
 * Polls the outbox_events table for any unpublished events older than 5 seconds
 * using row-level `FOR UPDATE SKIP LOCKED` claims and capping retries at MAX_OUTBOX_RETRIES.
 */
export async function sweepOutboxEvents(options?: {
  minAgeMs?: number;
}): Promise<number> {
  if (isProcessing) return 0;
  isProcessing = true;

  try {
    const minAgeMs = options?.minAgeMs ?? 5000;
    const cutoff = new Date(Date.now() - minAgeMs);
    const seenIds: string[] = [];
    let processedCount = 0;

    for (let i = 0; i < MAX_SWEEP_BATCH; i++) {
      const outcome = await db.transaction(async (tx) => {
        const conditions = [
          isNull(outboxEvents.publishedAt),
          lt(outboxEvents.createdAt, cutoff),
          lt(outboxEvents.retryCount, MAX_OUTBOX_RETRIES),
        ];
        if (seenIds.length > 0) {
          conditions.push(notInArray(outboxEvents.id, seenIds));
        }

        const [row] = await tx
          .select({
            id: outboxEvents.id,
            eventType: outboxEvents.eventType,
            payload: outboxEvents.payload,
          })
          .from(outboxEvents)
          .where(and(...conditions))
          .orderBy(asc(outboxEvents.createdAt))
          .limit(1)
          .for("update", { skipLocked: true });

        if (!row) {
          return { found: false as const, published: false };
        }

        seenIds.push(row.id);

        try {
          await tx.execute(sql`SAVEPOINT sp_outbox_dispatch`);
          await dispatchOutboxEvent({
            id: row.id,
            eventType: row.eventType,
            payload: row.payload,
          });
          await tx.execute(sql`RELEASE SAVEPOINT sp_outbox_dispatch`);

          await tx
            .update(outboxEvents)
            .set({
              publishedAt: new Date(),
              errorMessage: null,
            })
            .where(eq(outboxEvents.id, row.id));

          return { found: true as const, published: true };
        } catch (err) {
          await tx.execute(sql`ROLLBACK TO SAVEPOINT sp_outbox_dispatch`).catch(() => {});
          await tx
            .update(outboxEvents)
            .set({
              retryCount: sql`${outboxEvents.retryCount} + 1`,
              errorMessage: (err as Error).message,
            })
            .where(eq(outboxEvents.id, row.id));

          return { found: true as const, published: false };
        }
      });

      if (!outcome.found) break;
      if (outcome.published) processedCount++;
    }

    return processedCount;
  } catch (error) {
    console.error("[OutboxRelay] Error sweeping outbox events:", error);
    return 0;
  } finally {
    isProcessing = false;
  }
}

/**
 * Starts the background outbox polling timer (default every 10 seconds).
 */
export function startOutboxRelay(intervalMs: number = 10000): void {
  if (pollTimer) return;
  pollTimer = setInterval(sweepOutboxEvents, intervalMs);
}

/**
 * Stops the outbox relay timer for graceful shutdown.
 */
export function stopOutboxRelay(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}
