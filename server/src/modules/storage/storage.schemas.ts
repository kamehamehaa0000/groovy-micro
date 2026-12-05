import { z } from "zod";

const SAFE_RESOURCE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const SAFE_FILE_EXT_REGEX = /^\.?[a-zA-Z0-9]{1,16}$/;

export const presignedUrlSchema = z.object({
  category: z.enum([
    "USER_AVATAR",
    "ARTIST_AVATAR",
    "ARTIST_BANNER",
    "ALBUM_COVER",
    "PLAYLIST_COVER",
    "SONG_AUDIO_RAW",
    "SONG_LYRICS",
    "ARTIST_VERIFICATION_DOC",
  ]),
  resourceId: z
    .string()
    .regex(
      SAFE_RESOURCE_ID_REGEX,
      "resourceId must contain only alphanumeric characters, hyphens, or underscores"
    ),
  mimeType: z.string().min(1, "mimeType is required"),
  fileExtension: z
    .string()
    .regex(SAFE_FILE_EXT_REGEX, "Invalid fileExtension format"),
  fileSizeBytes: z.number().int().positive("fileSizeBytes must be positive"),
  scope: z.enum(["PERSONAL", "GLOBAL"]).default("PERSONAL"),
});

export const batchPresignedUrlsSchema = z.object({
  files: z
    .array(
      z.object({
        clientFileId: z.string().min(1, "clientFileId is required"),
        category: z.enum(["SONG_AUDIO_RAW", "ALBUM_COVER"]),
        resourceId: z
          .string()
          .regex(
            SAFE_RESOURCE_ID_REGEX,
            "resourceId must contain only alphanumeric characters, hyphens, or underscores"
          ),
        mimeType: z.string().min(1, "mimeType is required"),
        fileExtension: z
          .string()
          .regex(SAFE_FILE_EXT_REGEX, "Invalid fileExtension format"),
        fileSizeBytes: z.number().int().positive("fileSizeBytes must be positive"),
      })
    )
    .min(1, "At least one file is required")
    .max(500, "Maximum 500 files per batch request"),
});

export const bulkImportTrackSchema = z.object({
  title: z.string().min(1, "Track title is required").max(255),
  trackNumber: z.number().int().min(1).default(1),
  discNumber: z.number().int().min(1).default(1),
  durationSeconds: z.number().int().min(0).default(0),
  genre: z.string().max(60).nullish(),
  isExplicit: z.boolean().default(false),
  rawAudioKey: z.string().min(1, "rawAudioKey is required"),
  artistName: z.string().max(150).nullish(),
});

export const bulkImportReleaseSchema = z.object({
  artistName: z.string().min(1, "Artist name is required").max(150),
  albumTitle: z.string().min(1, "Album/Release title is required").max(255),
  albumType: z.enum(["ALBUM", "EP", "SINGLE", "MIXTAPE", "LP"]).optional(),
  genre: z.string().max(60).nullish(),
  releaseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Format must be YYYY-MM-DD").nullish(),
  coverImageUrl: z.string().nullish(),
  existingAlbumId: z.string().uuid().nullish(),
  tracks: z.array(bulkImportTrackSchema).min(1, "At least one track is required").max(1000),
});

export const createPersonalArtistSchema = z.object({
  stageName: z.string().min(1, "Artist name is required").max(150),
  bio: z.string().max(1000).nullish(),
});

export const personalReleasesQuerySchema = z.object({
  search: z.string().optional(),
  type: z.enum(["ALL", "SINGLE", "ALBUM", "EP", "LP", "MIXTAPE"]).optional().default("ALL"),
  sort: z.enum(["recent", "title", "artist", "releaseDate"]).optional().default("recent"),
  order: z.enum(["asc", "desc"]).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const personalArtistsQuerySchema = z.object({
  search: z.string().optional(),
  sort: z.enum(["name", "releases", "tracks", "recent"]).optional().default("name"),
  order: z.enum(["asc", "desc"]).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const personalTracksQuerySchema = z.object({
  shuffle: z.coerce.boolean().optional().default(false),
  limit: z.coerce.number().int().min(1).max(500).optional().default(200),
  albumType: z.enum(["SINGLE", "ALBUM", "EP", "LP", "MIXTAPE"]).optional(),
  search: z.string().optional(),
});

export type PresignedUrlInput = z.infer<typeof presignedUrlSchema>;
export type BatchPresignedUrlsInput = z.infer<typeof batchPresignedUrlsSchema>;
export type BulkImportReleaseInput = z.infer<typeof bulkImportReleaseSchema>;
export type BulkImportTrackInput = z.infer<typeof bulkImportTrackSchema>;
export type CreatePersonalArtistInput = z.infer<typeof createPersonalArtistSchema>;
export type PersonalReleasesQuery = z.infer<typeof personalReleasesQuerySchema>;
export type PersonalArtistsQuery = z.infer<typeof personalArtistsQuerySchema>;
export type PersonalTracksQuery = z.infer<typeof personalTracksQuerySchema>;
