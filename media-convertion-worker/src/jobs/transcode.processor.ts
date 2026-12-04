import type { Job } from "bullmq";
import fs from "node:fs";
import path from "node:path";
import { and, eq, isNull } from "drizzle-orm";
import { config } from "../config";
import { db, songs } from "../lib/db";
import { redis } from "../lib/redis";
import {
  deleteR2Prefix,
  downloadRawAudio,
  extractR2KeyFromUrl,
  uploadHlsDirectory,
} from "../storage/r2";
import { transcodeSong } from "../transcoder/pipeline";
import { transcodeJobPayloadSchema, type TranscodeJobPayload } from "./types";

function buildHlsVersion(jobId: string | undefined): string {
  const safeJob = (jobId || "run").replace(/[^a-zA-Z0-9_-]/g, "_");
  return `v${Date.now()}-${safeJob}`;
}

/**
 * BullMQ processor function handling end-to-end audio transcoding,
 * audio analysis, versioned R2 uploads, stale HLS cleanup, and database status updates.
 */
export async function processTranscodeJob(job: Job<TranscodeJobPayload>): Promise<void> {
  const parsed = transcodeJobPayloadSchema.safeParse(job.data);
  if (!parsed.success) {
    throw new Error(`Invalid job data payload: ${JSON.stringify(parsed.error.flatten())}`);
  }

  const { songId, rawAudioKey, title } = parsed.data;
  console.log(`[Transcoder] 🎵 Starting transcode job ${job.id} for song "${title || songId}" (${rawAudioKey})`);

  // 1. Verify active (non-deleted) song exists in DB
  const [existingSong] = await db
    .select({
      id: songs.id,
      albumId: songs.albumId,
      hlsManifestUrl: songs.hlsManifestUrl,
    })
    .from(songs)
    .where(and(eq(songs.id, songId), isNull(songs.deletedAt)));

  if (!existingSong) {
    console.warn(`[Transcoder] ⚠️ Active song ${songId} not found in database (deleted or missing). Skipping job.`);
    return;
  }

  // 2. Transition DB state to PROCESSING
  await db
    .update(songs)
    .set({
      processingStatus: "PROCESSING",
      processingError: null,
      updatedAt: new Date(),
    })
    .where(eq(songs.id, songId));

  // 3. Prepare isolated scratch space & versioned R2 prefix
  const jobScratchDir = path.join(config.TEMP_DIR, `job-${job.id || songId}-${Date.now()}`);
  const rawExt = path.extname(rawAudioKey) || ".flac";
  const localRawAudioPath = path.join(jobScratchDir, `source${rawExt}`);
  const hlsOutputDir = path.join(jobScratchDir, "hls");
  const artifactsDir = path.join(jobScratchDir, "analysis");
  const version = buildHlsVersion(job.id);
  const s3Prefix = `audio/hls/${songId}/${version}`;

  const jobAbort = new AbortController();
  const jobTimer = setTimeout(() => {
    jobAbort.abort(
      new Error(`Job exceeded the ${config.JOB_TIMEOUT_MS}ms budget`)
    );
  }, config.JOB_TIMEOUT_MS);
  jobTimer.unref?.();

  let uploadAttempted = false;

  try {
    fs.mkdirSync(jobScratchDir, { recursive: true });

    // 4. Download raw master from Cloudflare R2
    console.log(`[Transcoder] ⬇️ Downloading raw audio from R2: ${rawAudioKey}`);
    await downloadRawAudio(rawAudioKey, localRawAudioPath, {
      signal: jobAbort.signal,
    });

    // 5. Single-pass transcode + analysis
    console.log(`[Transcoder] ⚙️ Encoding multi-bitrate HLS ladder + analysis in a single pass...`);
    const { analysis } = await transcodeSong(
      localRawAudioPath,
      hlsOutputDir,
      {
        artifactsDir,
        timeoutMs: config.FFMPEG_TIMEOUT_MS,
        signal: jobAbort.signal,
      }
    );
    console.log(
      `[Transcoder] 📊 Analysis: ${analysis.durationSeconds}s | Format: ${analysis.specs.format} | Integrated: ${analysis.loudness?.integratedLufs} LUFS | BPM: ${analysis.musical?.bpm || "N/A"}`
    );

    // 6. Parallel upload to versioned R2 prefix
    uploadAttempted = true;
    console.log(`[Transcoder] ⬆️ Uploading HLS segments & playlists to R2 under "${s3Prefix}"...`);
    const { uploadedKeys } = await uploadHlsDirectory(hlsOutputDir, s3Prefix, {
      signal: jobAbort.signal,
    });
    console.log(`[Transcoder] ✅ Uploaded ${uploadedKeys.length} files to R2`);

    // 7. Update DB state to READY with new CDN URL and audio analysis
    const hlsManifestUrl = `${config.CDN_BASE_URL}/${s3Prefix}/master.m3u8`;

    await db
      .update(songs)
      .set({
        processingStatus: "READY",
        hlsManifestUrl,
        durationSeconds: analysis.durationSeconds > 0 ? analysis.durationSeconds : undefined,
        audioAnalysis: analysis,
        bpm: analysis.musical?.bpm || undefined,
        musicalKey: analysis.musical?.key || undefined,
        energy: analysis.energy !== undefined ? analysis.energy : undefined,
        updatedAt: new Date(),
      })
      .where(eq(songs.id, songId));

    // 8. Clean up previous HLS objects (supporting both legacy unversioned and old versioned prefixes)
    const oldManifestKey = extractR2KeyFromUrl(existingSong.hlsManifestUrl);
    if (oldManifestKey && oldManifestKey !== `${s3Prefix}/master.m3u8`) {
      const oldDirPrefix = path.posix.dirname(oldManifestKey).replace(/\/+$/, "") + "/";
      deleteR2Prefix(oldDirPrefix, {
        excludePrefix: `${s3Prefix}/`,
      }).catch((cleanupErr) => {
        console.warn(`[Transcoder] ⚠️ Failed to clean up previous HLS prefix ${oldDirPrefix}:`, cleanupErr);
      });
    }

    // 9. Emit real-time event on Redis Pub/Sub for API server cache invalidation
    await redis.publish(
      "song:transcoded",
      JSON.stringify({
        songId,
        albumId: existingSong.albumId,
        status: "READY",
        hlsManifestUrl,
        durationSeconds: analysis.durationSeconds,
      })
    );

    console.log(`[Transcoder] 🎉 Song ${songId} successfully transcoded! Manifest: ${hlsManifestUrl}`);
  } catch (error) {
    const errMessage = (error as Error).message || "Unknown transcoding error";
    console.error(`[Transcoder] ❌ Transcode job failed for song ${songId}:`, errMessage);

    // Best-effort rollback of any partial HLS objects uploaded during this failed attempt
    if (uploadAttempted) {
      await deleteR2Prefix(`${s3Prefix}/`).catch((cleanupErr) => {
        console.warn(`[Transcoder] ⚠️ Failed to roll back partial R2 prefix ${s3Prefix}:`, cleanupErr);
      });
    }

    const maxAttempts = job.opts?.attempts ?? 1;
    const isFinalAttempt = job.attemptsMade + 1 >= maxAttempts;

    try {
      if (isFinalAttempt) {
        await db
          .update(songs)
          .set({
            processingStatus: "FAILED",
            processingError: errMessage,
            updatedAt: new Date(),
          })
          .where(eq(songs.id, songId));

        await redis.publish(
          "song:transcoded",
          JSON.stringify({
            songId,
            albumId: existingSong.albumId,
            status: "FAILED",
            error: errMessage,
          })
        );
      } else {
        await db
          .update(songs)
          .set({
            processingStatus: "PENDING",
            processingError: `Attempt ${job.attemptsMade + 1}/${maxAttempts} failed: ${errMessage}`,
            updatedAt: new Date(),
          })
          .where(eq(songs.id, songId));
      }
    } catch (dbErr) {
      console.warn(`[Transcoder] ⚠️ Failed to persist error status for song ${songId}:`, dbErr);
    }

    throw error;
  } finally {
    clearTimeout(jobTimer);
    if (fs.existsSync(jobScratchDir)) {
      try {
        fs.rmSync(jobScratchDir, { recursive: true, force: true });
      } catch (cleanupErr) {
        console.warn(`[Transcoder] ⚠️ Failed to clean up scratch dir ${jobScratchDir}:`, cleanupErr);
      }
    }
  }
}
