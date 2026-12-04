import { z } from "zod";
import { config } from "./config";

function isSafeDisplayImageUrl(url: string): boolean {
  if (url.startsWith("/")) return !url.startsWith("//");
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function isAllowedMediaUrl(url: string): boolean {
  // Allow app-relative API streaming paths
  if (url.startsWith("/api/")) return true;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return false;
  }

  const origin = parsed.origin.replace(/\/+$/, "");
  if (config.ALLOWED_CDN_ORIGINS.includes(origin)) {
    return true;
  }

  if (
    config.NODE_ENV !== "production" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
  ) {
    return true;
  }

  return false;
}

const emptyToNull = (val: unknown) => (val === "" ? null : val);

const safeMediaUrlSchema = z.preprocess(
  emptyToNull,
  z
    .string()
    .max(2048)
    .refine(isAllowedMediaUrl, {
      message: "Media URL must belong to an allowed CDN origin",
    })
    .nullable()
    .optional()
);

const safeImageUrlSchema = z.preprocess(
  emptyToNull,
  z
    .string()
    .max(2048)
    .refine(isSafeDisplayImageUrl, {
      message: "Image URL must be a valid HTTP(S) or relative URL",
    })
    .nullable()
    .optional()
);

export const playerTrackSchema = z.object({
  id: z.string().trim().min(1).max(128),
  title: z.string().trim().min(1).max(300),
  duration: z.number().finite().min(0).max(86400),
  audioUrl: safeMediaUrlSchema,
  streamUrl: safeMediaUrlSchema,
  hlsManifestUrl: safeMediaUrlSchema,
  artworkUrl: safeImageUrlSchema,
  artistId: z.string().max(128).optional(),
  artistName: z.string().max(200).optional(),
  artistSlug: z.string().max(200).optional(),
  albumId: z.string().max(128).nullable().optional(),
  albumTitle: z.string().max(300).nullable().optional(),
  albumSlug: z.string().max(200).nullable().optional(),
  rawAudioKey: z.string().max(512).nullable().optional(),
});

const roomPrivacySchema = z.enum(["PUBLIC", "FRIENDS_ONLY", "INVITE_ONLY"]);

const positionMsSchema = z.number().finite().min(0).max(86_400_000);

export const clientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("AUTH_HANDSHAKE"),
    token: z.string().min(1).max(4096),
    displayName: z.string().trim().min(1).max(100).optional(),
    avatarUrl: safeImageUrlSchema,
  }),
  z.object({
    type: z.literal("SYNC_PING"),
    clientSendTime: z.number().finite().nonnegative(),
  }),
  z.object({
    type: z.literal("ROOM_CREATE"),
    privacy: roomPrivacySchema.optional(),
    allowGuestQueue: z.boolean().optional(),
    initialTrack: playerTrackSchema.optional(),
    initialPositionMs: positionMsSchema.optional(),
    friendIds: z.array(z.string().min(1).max(128)).max(500).optional(),
  }),
  z.object({
    type: z.literal("ROOM_JOIN"),
    roomCode: z
      .string()
      .trim()
      .min(4)
      .max(24)
      .regex(/^JAM-[A-Z0-9]{4,8}$/i, "Invalid room code format"),
  }),
  z.object({
    type: z.literal("ROOM_LEAVE"),
  }),
  z.object({
    type: z.literal("HOST_PLAY"),
    positionMs: positionMsSchema,
  }),
  z.object({
    type: z.literal("HOST_PAUSE"),
    positionMs: positionMsSchema,
  }),
  z.object({
    type: z.literal("HOST_SEEK"),
    positionMs: positionMsSchema,
  }),
  z.object({
    type: z.literal("HOST_CHANGE_TRACK"),
    track: playerTrackSchema,
    positionMs: positionMsSchema.optional(),
  }),
  z.object({
    type: z.literal("HOST_TRANSFER"),
    newHostUserId: z.string().trim().min(1).max(128),
  }),
  z.object({
    type: z.literal("QUEUE_ADD"),
    track: playerTrackSchema,
  }),
  z.object({
    type: z.literal("QUEUE_REMOVE"),
    index: z.number().int().min(0).max(500),
  }),
  z.object({
    type: z.literal("QUEUE_REORDER"),
    fromIndex: z.number().int().min(0).max(500),
    toIndex: z.number().int().min(0).max(500),
  }),
]);
