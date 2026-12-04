import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { eq } from "drizzle-orm";
import type { Job } from "bullmq";
import { resolveFfmpeg } from "../src/lib/ffmpeg-resolver";

const objects = new Map<string, Buffer>();
let mockR2Server: ReturnType<typeof Bun.serve> | null = null;
let testDir = "";
let sampleWavBuffer: Buffer;
let validArtistId: string | undefined;
const createdSongIds: string[] = [];

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

describe("Transcode Processor Lifecycle", () => {
  beforeAll(async () => {
    testDir = path.join(os.tmpdir(), `groovy-proc-test-${Date.now()}`);
    fs.mkdirSync(testDir, { recursive: true });
    const wavPath = path.join(testDir, "sample.wav");

    const { ffmpegPath } = resolveFfmpeg();
    execFileSync(ffmpegPath, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=4",
      "-ac",
      "2",
      "-ar",
      "44100",
      wavPath,
    ]);
    sampleWavBuffer = fs.readFileSync(wavPath);

    mockR2Server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        const body = Buffer.from(await request.arrayBuffer());

        if (request.method === "PUT") {
          objects.set(url.pathname, body);
          return new Response(null, { status: 200 });
        }

        if (request.method === "GET" && url.searchParams.get("list-type") === "2") {
          const bucketPrefix = `${url.pathname.replace(/\/+$/, "")}/`;
          const reqPrefix = url.searchParams.get("prefix") || "";
          const fullPrefix = `${bucketPrefix}${reqPrefix}`;
          const matchedKeys: string[] = [];

          for (const key of objects.keys()) {
            if (key.startsWith(fullPrefix)) {
              matchedKeys.push(key.slice(bucketPrefix.length));
            }
          }

          const contentsXml = matchedKeys
            .map((k) => `<Contents><Key>${escapeXml(k)}</Key><Size>10</Size></Contents>`)
            .join("");
          const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>test-bucket</Name><Prefix>${escapeXml(reqPrefix)}</Prefix><KeyCount>${matchedKeys.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${contentsXml}</ListBucketResult>`;
          return new Response(xml, {
            status: 200,
            headers: { "content-type": "application/xml" },
          });
        }

        if (request.method === "POST" && url.searchParams.has("delete")) {
          const bucketPrefix = `${url.pathname.replace(/\/+$/, "")}/`;
          const xmlStr = body.toString("utf8");
          for (const m of xmlStr.matchAll(/<Key>([^<]+)<\/Key>/g)) {
            objects.delete(`${bucketPrefix}${m[1]}`);
          }
          return new Response(
            `<?xml version="1.0" encoding="UTF-8"?><DeleteResult></DeleteResult>`,
            { status: 200, headers: { "content-type": "application/xml" } }
          );
        }

        if (request.method === "GET") {
          const stored = objects.get(url.pathname);
          if (!stored) return new Response("Not Found", { status: 404 });
          return new Response(new Uint8Array(stored), { status: 200 });
        }

        return new Response(null, { status: 405 });
      },
    });

    const { configureR2ForTests } = await import("../src/storage/r2");
    configureR2ForTests({
      endpoint: `http://127.0.0.1:${mockR2Server.port}`,
      bucketName: "test-bucket",
    });
    const { config } = await import("../src/config");
    config.CDN_BASE_URL = "https://cdn.example.test";

    const { db } = await import("../src/lib/db");
    const artistRes = await db.execute<{ id: string }>(
      "SELECT id FROM artist_profiles LIMIT 1"
    );
    validArtistId = (artistRes as unknown as Array<{ id: string }>)[0]?.id;
  });

  afterAll(async () => {
    const { db, songs } = await import("../src/lib/db");
    for (const id of createdSongIds) {
      await db.delete(songs).where(eq(songs.id, id)).catch(() => {});
    }
    mockR2Server?.stop(true);
    if (testDir && fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  it("1. Skips soft-deleted songs without transcoding", async () => {
    if (!validArtistId) return;
    const { db, songs } = await import("../src/lib/db");
    const { processTranscodeJob } = await import("../src/jobs/transcode.processor");

    const songId = crypto.randomUUID();
    createdSongIds.push(songId);
    await db.insert(songs).values({
      id: songId,
      artistId: validArtistId,
      title: "Deleted Song",
      slug: `deleted-${Date.now()}`,
      rawAudioKey: `audio/raw/${songId}/missing.wav`,
      processingStatus: "PENDING",
      deletedAt: new Date(),
    });

    await processTranscodeJob({
      id: "job-del-1",
      data: { songId, rawAudioKey: `audio/raw/${songId}/missing.wav` },
      attemptsMade: 0,
      opts: { attempts: 3 },
    } as Job<any>);

    const [row] = await db.select().from(songs).where(eq(songs.id, songId));
    expect(row.processingStatus).toBe("PENDING");
  });

  it("2. Keeps PENDING on intermediate retry failure and marks FAILED only on final attempt", async () => {
    if (!validArtistId) return;
    const { db, songs } = await import("../src/lib/db");
    const { processTranscodeJob } = await import("../src/jobs/transcode.processor");

    const songId = crypto.randomUUID();
    createdSongIds.push(songId);
    const missingKey = `audio/raw/${songId}/does-not-exist.wav`;

    await db.insert(songs).values({
      id: songId,
      artistId: validArtistId,
      title: "Retry Song",
      slug: `retry-${Date.now()}`,
      rawAudioKey: missingKey,
      processingStatus: "PENDING",
    });

    // Attempt 1 of 3 -> must NOT become FAILED yet
    await expect(
      processTranscodeJob({
        id: "job-retry-1",
        data: { songId, rawAudioKey: missingKey },
        attemptsMade: 0,
        opts: { attempts: 3 },
      } as Job<any>)
    ).rejects.toThrow();

    const [afterAttempt1] = await db.select().from(songs).where(eq(songs.id, songId));
    expect(afterAttempt1.processingStatus).toBe("PENDING");
    expect(afterAttempt1.processingError).toContain("Attempt 1/3 failed");

    // Attempt 3 of 3 (final) -> MUST mark FAILED
    await expect(
      processTranscodeJob({
        id: "job-retry-1",
        data: { songId, rawAudioKey: missingKey },
        attemptsMade: 2,
        opts: { attempts: 3 },
      } as Job<any>)
    ).rejects.toThrow();

    const [afterAttempt3] = await db.select().from(songs).where(eq(songs.id, songId));
    expect(afterAttempt3.processingStatus).toBe("FAILED");
    expect(afterAttempt3.processingError).toBeTruthy();
  });

  it("3. Uploads to versioned HLS prefix, cleans old HLS prefix, and publishes song:transcoded", async () => {
    if (!validArtistId) return;
    const { db, songs } = await import("../src/lib/db");
    const { redis } = await import("../src/lib/redis");
    const { processTranscodeJob } = await import("../src/jobs/transcode.processor");

    const songId = crypto.randomUUID();
    createdSongIds.push(songId);
    const rawKey = `audio/raw/${songId}/source.wav`;

    objects.set(`/test-bucket/${rawKey}`, sampleWavBuffer);
    objects.set(`/test-bucket/audio/hls/${songId}/v_old/master.m3u8`, Buffer.from("old"));
    objects.set(`/test-bucket/audio/hls/${songId}/v_old/128k/index0.ts`, Buffer.from("old"));

    await db.insert(songs).values({
      id: songId,
      artistId: validArtistId,
      title: "Versioned Song",
      slug: `versioned-${Date.now()}`,
      rawAudioKey: rawKey,
      hlsManifestUrl: `https://cdn.example.test/audio/hls/${songId}/v_old/master.m3u8`,
      processingStatus: "PENDING",
    });

    const sub = redis.duplicate();
    await sub.subscribe("song:transcoded");
    const eventPromise = new Promise<any>((resolve) => {
      sub.on("message", (_ch, payload) => {
        const parsed = JSON.parse(payload);
        if (parsed.songId === songId) resolve(parsed);
      });
    });

    await processTranscodeJob({
      id: "job-ver-1",
      data: { songId, rawAudioKey: rawKey, title: "Versioned Song" },
      attemptsMade: 0,
      opts: { attempts: 3 },
    } as Job<any>);

    const evt = await eventPromise;
    await sub.unsubscribe("song:transcoded");
    await sub.quit();

    expect(evt.status).toBe("READY");
    expect(evt.hlsManifestUrl).toMatch(
      new RegExp(`^https://cdn\\.example\\.test/audio/hls/${songId}/v\\d+-job-ver-1/master\\.m3u8$`)
    );

    const [updated] = await db.select().from(songs).where(eq(songs.id, songId));
    expect(updated.processingStatus).toBe("READY");
    expect(updated.hlsManifestUrl).toBe(evt.hlsManifestUrl);
    expect(updated.durationSeconds).toBe(4);

    // Wait briefly for async old-prefix cleanup
    await new Promise((r) => setTimeout(r, 150));
    expect(objects.has(`/test-bucket/audio/hls/${songId}/v_old/master.m3u8`)).toBe(false);
    expect(objects.has(`/test-bucket/audio/hls/${songId}/v_old/128k/index0.ts`)).toBe(false);

    const newKey = evt.hlsManifestUrl.replace("https://cdn.example.test/", "");
    expect(objects.has(`/test-bucket/${newKey}`)).toBe(true);
  });
});
