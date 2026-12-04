import { Queue } from "bullmq";
import Redis from "ioredis";

const redisUrl = process.env.REDIS_URL || "redis://localhost:6379";

const queueConnection = new Redis(redisUrl, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
});

export const MEDIA_TRANSCODE_QUEUE_NAME = "media-transcode";

export interface TranscodeJobData {
  songId: string;
  rawAudioKey: string;
  artistId?: string;
  title?: string;
}

export const transcodeQueue = new Queue<TranscodeJobData>(
  MEDIA_TRANSCODE_QUEUE_NAME,
  {
    connection: queueConnection,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: "exponential",
        delay: 5000,
      },
      removeOnComplete: {
        count: 100,
        age: 86400, // 24 hours
      },
      removeOnFail: {
        count: 500,
      },
    },
  }
);

/**
 * Enqueues an audio transcode job to the BullMQ media-transcode queue.
 * Deduplicates active/waiting jobs by songId, while removing completed/failed
 * jobs so retries and on-demand re-transcodes always enqueue cleanly.
 */
export async function enqueueTranscodeJob(
  data: TranscodeJobData,
  queue: Queue<TranscodeJobData> = transcodeQueue
): Promise<string> {
  const jobId = `song-${data.songId}`;
  const existing = await queue.getJob(jobId);

  if (existing) {
    const state = await existing.getState();
    if (state === "completed" || state === "failed") {
      await existing.remove().catch(() => {});
    } else {
      return existing.id!;
    }
  }

  const job = await queue.add(`transcode-${data.songId}`, data, {
    jobId,
  });
  return job.id!;
}

export async function closeTranscodeQueue(): Promise<void> {
  await transcodeQueue.close().catch(() => {});
  await queueConnection.quit().catch(() => {});
}
