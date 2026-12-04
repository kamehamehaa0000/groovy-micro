import { eq } from "drizzle-orm";
import { db } from "../../db";
import { redis } from "../../db/redis";
import { albums } from "../../db/schema";
import { cacheManager } from "../cache";

const SONG_TRANSCODED_CHANNEL = "song:transcoded";

let subClient: ReturnType<typeof redis.duplicate> | null = null;

export interface SongTranscodedEvent {
  songId: string;
  albumId?: string | null;
  status: "READY" | "FAILED";
  hlsManifestUrl?: string;
  durationSeconds?: number;
  error?: string;
}

export async function handleSongTranscodedEvent(
  event: SongTranscodedEvent
): Promise<void> {
  if (!event || !event.songId) return;

  let albumSlug: string | null = null;
  let artistId: string | null = null;

  if (event.albumId) {
    try {
      const [album] = await db
        .select({ slug: albums.slug, artistId: albums.artistId })
        .from(albums)
        .where(eq(albums.id, event.albumId))
        .limit(1);
      albumSlug = album?.slug ?? null;
      artistId = album?.artistId ?? null;
    } catch {
      // Best-effort lookup
    }
  }

  await cacheManager.invalidateSong({
    id: event.songId,
    albumId: event.albumId ?? null,
    albumSlug,
    artistId,
  });
}

export async function initTranscodeEventsSubscriber(): Promise<void> {
  if (subClient) return;

  const client = redis.duplicate();
  subClient = client;

  client.on("error", (err) => {
    console.warn("[TranscodeEvents] Redis subscriber error:", err.message);
  });

  client.on("message", async (channel, payload) => {
    if (channel !== SONG_TRANSCODED_CHANNEL) return;
    try {
      const parsed = JSON.parse(payload) as SongTranscodedEvent;
      await handleSongTranscodedEvent(parsed);
    } catch (err) {
      console.warn("[TranscodeEvents] Failed to handle song:transcoded event:", err);
    }
  });

  await client.subscribe(SONG_TRANSCODED_CHANNEL);
}

export async function closeTranscodeEventsSubscriber(): Promise<void> {
  if (!subClient) return;
  const client = subClient;
  subClient = null;
  await client.unsubscribe(SONG_TRANSCODED_CHANNEL).catch(() => {});
  await client.quit().catch(() => {});
}
