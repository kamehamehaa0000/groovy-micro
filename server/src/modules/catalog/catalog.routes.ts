import type { FastifyPluginAsync } from "fastify";
import { CatalogService } from "./catalog.service";
import {
  requireAuth,
  requireRole,
  optionalAuth,
} from "../auth/auth.guards";
import {
  createAlbumSchema,
  updateAlbumSchema,
  createSongSchema,
  updateSongSchema,
  searchAlbumsQuerySchema,
  searchSongsQuerySchema,
} from "./catalog.schemas";
import { subscriptionsService } from "../subscriptions/subscriptions.guards";

const catalogService = new CatalogService();

function capHlsManifestUrl(
  hlsManifestUrl: string | null | undefined,
  maxBitrateKbps: number
): string | null {
  if (!hlsManifestUrl) return null;
  if (maxBitrateKbps >= 320) return hlsManifestUrl;
  const targetVariant = maxBitrateKbps >= 192 ? "192k" : "128k";
  if (/\/master\.m3u8(\?.*)?$/i.test(hlsManifestUrl)) {
    return hlsManifestUrl.replace(
      /\/master\.m3u8(\?.*)?$/i,
      `/${targetVariant}/index.m3u8$1`
    );
  }
  return hlsManifestUrl;
}

/**
 * Albums API Routes (/api/v1/albums)
 */
export const albumsRoutes: FastifyPluginAsync = async (fastify) => {
  /**
   * GET /
   * Search and browse albums with filters and pagination.
   */
  fastify.get("/", async (request, reply) => {
    const parseResult = searchAlbumsQuerySchema.safeParse(request.query);
    if (!parseResult.success) {
      return reply.status(400).send({
        statusCode: 400,
        error: "Bad Request",
        message: "Invalid query parameters",
        errors: parseResult.error.flatten().fieldErrors,
      });
    }

    const result = await catalogService.searchAlbums(parseResult.data);
    return reply.status(200).send(result);
  });

  /**
   * POST /
   * Creates a new album (with optional initial tracks and credits).
   */
  fastify.post(
    "/",
    { preHandler: [requireAuth, requireRole("ARTIST", "ADMIN")] },
    async (request, reply) => {
      const parseResult = createAlbumSchema.safeParse(request.body);
      if (!parseResult.success) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "Validation failed",
          errors: parseResult.error.flatten().fieldErrors,
        });
      }

      try {
        const album = await catalogService.createAlbum(
          request.user.id,
          parseResult.data
        );
        return reply.status(201).send(album);
      } catch (err: any) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: err.message || "Failed to create album",
        });
      }
    }
  );

  /**
   * GET /presaves/mine
   * List all upcoming releases pre-saved by the current user.
   * Defined before /:idOrSlug to avoid route collisions.
   */
  fastify.get(
    "/presaves/mine",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const presaves = await catalogService.getUserPreSaves(request.user.id);
      return reply.status(200).send({ presaves });
    }
  );

  /**
   * GET /presaves/ids
   * Fast sync endpoint returning all album IDs pre-saved by current user.
   */
  fastify.get(
    "/presaves/ids",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const albumIds = await catalogService.getUserPreSavedAlbumIds(request.user.id);
      return reply.status(200).send({ albumIds });
    }
  );

  /**
   * GET /liked/ids
   * Fast sync endpoint returning all album IDs liked by current user.
   */
  fastify.get(
    "/liked/ids",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const albumIds = await catalogService.getUserLikedAlbumIds(request.user.id);
      return reply.status(200).send({ albumIds });
    }
  );

  /**
   * GET /:idOrSlug
   * Dual lookup by album UUID or vanity slug, includes tracklist and like state.
   */
  fastify.get(
    "/:idOrSlug",
    { preHandler: [optionalAuth] },
    async (request, reply) => {
      const { idOrSlug } = request.params as { idOrSlug: string };
      const { shareToken } = (request.query as { shareToken?: string }) || {};
      const album = await catalogService.getAlbumByIdOrSlug(
        idOrSlug,
        request.user?.id,
        shareToken
      );

      if (!album) {
        return reply.status(404).send({
          statusCode: 404,
          error: "Not Found",
          message: "Album not found",
        });
      }

      return reply.status(200).send(album);
    }
  );

  /**
   * PATCH /:id
   * Updates album metadata.
   */
  fastify.patch(
    "/:id",
    { preHandler: [requireAuth, requireRole("ARTIST", "ADMIN")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parseResult = updateAlbumSchema.safeParse(request.body);
      if (!parseResult.success) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "Validation failed",
          errors: parseResult.error.flatten().fieldErrors,
        });
      }

      try {
        const updated = await catalogService.updateAlbum(
          request.user.id,
          id,
          parseResult.data
        );
        return reply.status(200).send(updated);
      } catch (err: any) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: err.message || "Failed to update album",
        });
      }
    }
  );

  /**
   * DELETE /:id
   * Soft-deletes an album and cascades soft-delete to its songs (30-day restore).
   */
  fastify.delete(
    "/:id",
    { preHandler: [requireAuth, requireRole("ARTIST", "ADMIN")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const result = await catalogService.softDeleteAlbum(request.user.id, id);
        return reply.status(200).send(result);
      } catch (err: any) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: err.message || "Failed to archive album",
        });
      }
    }
  );

  /**
   * POST /:id/restore
   * Restores a soft-deleted album and its tracks within the 30-day restore window.
   */
  fastify.post(
    "/:id/restore",
    { preHandler: [requireAuth, requireRole("ARTIST", "ADMIN")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const result = await catalogService.restoreAlbum(request.user.id, id);
        return reply.status(200).send(result);
      } catch (err: any) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: err.message || "Failed to restore album",
        });
      }
    }
  );

  /**
   * DELETE /:id/permanent
   * Permanently deletes a global album release, all associated tracks, and R2 assets.
   */
  fastify.delete(
    "/:id/permanent",
    { preHandler: [requireAuth, requireRole("ARTIST", "ADMIN")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const result = await catalogService.permanentlyDeleteAlbum(request.user.id, id);
        return reply.status(200).send(result);
      } catch (err: any) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: err.message || "Failed to permanently delete release",
        });
      }
    }
  );


  /**
   * POST /:id/like
   * Toggles like/unlike on an album.
   */
  fastify.post(
    "/:id/like",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const result = await catalogService.toggleAlbumLike(request.user.id, id);
        return reply.status(200).send(result);
      } catch (err: any) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: err.message || "Failed to toggle album like",
        });
      }
    }
  );

  /**
   * POST /:id/pre-save
   * Pre-saves an upcoming release for the user.
   */
  fastify.post(
    "/:id/pre-save",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const result = await catalogService.preSaveAlbum(request.user.id, id);
        return reply.status(200).send(result);
      } catch (err: any) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: err.message || "Failed to pre-save release",
        });
      }
    }
  );

  /**
   * DELETE /:id/pre-save
   * Removes a pre-save on an upcoming release.
   */
  fastify.delete(
    "/:id/pre-save",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const result = await catalogService.removePreSave(request.user.id, id);
        return reply.status(200).send(result);
      } catch (err: any) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: err.message || "Failed to remove pre-save",
        });
      }
    }
  );
};

/**
 * Songs API Routes (/api/v1/songs)
 */
export const songsRoutes: FastifyPluginAsync = async (fastify) => {
  /**
   * GET /liked
   * Retrieves authenticated user's Liked Songs library.
   * Defined before /:id to prevent routing collisions.
   */
  fastify.get(
    "/liked",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { page = "1", limit = "50" } = request.query as {
        page?: string;
        limit?: string;
      };

      const result = await catalogService.getLikedSongs(
        request.user.id,
        parseInt(page, 10) || 1,
        parseInt(limit, 10) || 50
      );
      return reply.status(200).send(result);
    }
  );

  /**
   * GET /liked/ids
   * Fast sync endpoint returning all song IDs liked by current user.
   */
  fastify.get(
    "/liked/ids",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const songIds = await catalogService.getUserLikedSongIds(request.user.id);
      return reply.status(200).send({ songIds });
    }
  );

  /**
   * GET /
   * Searches and discovers songs (by title, genre, artist, popularity).
   */
  fastify.get(
    "/",
    { preHandler: [optionalAuth] },
    async (request, reply) => {
      const parseResult = searchSongsQuerySchema.safeParse(request.query);
      if (!parseResult.success) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "Invalid query parameters",
          errors: parseResult.error.flatten().fieldErrors,
        });
      }

      const result = await catalogService.searchSongs(
        parseResult.data,
        request.user?.id
      );
      return reply.status(200).send(result);
    }
  );

  /**
   * POST /
   * Creates a standalone track or appends to an album.
   */
  fastify.post(
    "/",
    { preHandler: [requireAuth, requireRole("ARTIST", "ADMIN")] },
    async (request, reply) => {
      const parseResult = createSongSchema.safeParse(request.body);
      if (!parseResult.success) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "Validation failed",
          errors: parseResult.error.flatten().fieldErrors,
        });
      }

      try {
        const song = await catalogService.createSong(
          request.user.id,
          parseResult.data
        );
        return reply.status(201).send(song);
      } catch (err: any) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: err.message || "Failed to create song",
        });
      }
    }
  );

  /**
   * GET /:id/stream
   * Stream security gate: returns playable URL if released or requester is the creator, else 403 Forbidden.
   */
  fastify.get(
    "/:id/stream",
    { preHandler: [optionalAuth] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const query = request.query as { quality?: string; redirect?: string; shareToken?: string } | undefined;
      const song = await catalogService.getSongById(id, request.user?.id, query?.shareToken);

      if (!song) {
        return reply.status(404).send({
          statusCode: 404,
          error: "Not Found",
          message: "Song not found",
        });
      }

      if (!song.isStreamable) {
        return reply.status(403).send({
          statusCode: 403,
          error: "Forbidden",
          message: "This cut is scheduled and has not been released yet.",
        });
      }

      // Dynamic Entitlements Quality & Bitrate Gate (cached Redis lookup)
      const requestedQuality = query?.quality?.toLowerCase();
      const wantsLossless =
        requestedQuality === "lossless" || requestedQuality === "flac";
      const requiredRequestedBitrate =
        requestedQuality === "320k" || requestedQuality === "high"
          ? 320
          : requestedQuality === "192k" || requestedQuality === "medium"
            ? 192
            : null;

      let maxBitrateKbps = 128; // Anonymous / Free tier baseline cap
      if (request.user) {
        const bitrateVal = await subscriptionsService.getFeatureValue(
          request.user.id,
          "max_bitrate_kbps"
        );
        if (typeof bitrateVal === "number" && bitrateVal > 0) {
          maxBitrateKbps = bitrateVal;
        }
      }

      if (wantsLossless) {
        if (!request.user) {
          return reply.status(401).send({
            statusCode: 401,
            error: "Unauthorized",
            message: "Authentication required to stream in lossless quality",
          });
        }

        const isEntitled = await subscriptionsService.hasEntitlement(
          request.user.id,
          "lossless"
        );

        if (!isEntitled) {
          return reply.status(403).send({
            statusCode: 403,
            error: "Forbidden",
            message: "Your current plan does not include lossless audio streaming. Upgrade to Premium for Hi-Fi playback.",
            code: "ENTITLEMENT_REQUIRED",
            requiredFeature: "lossless",
          });
        }
      } else if (requiredRequestedBitrate !== null && maxBitrateKbps < requiredRequestedBitrate) {
        if (!request.user) {
          return reply.status(401).send({
            statusCode: 401,
            error: "Unauthorized",
            message: `Authentication required to stream at ${requiredRequestedBitrate} kbps`,
          });
        }
        return reply.status(403).send({
          statusCode: 403,
          error: "Forbidden",
          message: `Your current plan is capped at ${maxBitrateKbps} kbps. Upgrade your plan to unlock ${requiredRequestedBitrate} kbps audio.`,
          code: "ENTITLEMENT_REQUIRED",
          requiredFeature: "max_bitrate_kbps",
        });
      }

      const rawFallback = song.audioUrl || song.rawAudioKey;
      const effectiveHlsUrl = wantsLossless
        ? song.hlsManifestUrl
        : capHlsManifestUrl(song.hlsManifestUrl, maxBitrateKbps);
      const isBitrateCappedHls = Boolean(effectiveHlsUrl && maxBitrateKbps < 320 && !wantsLossless);
      // Do not expose raw full-quality audio when a lower-tier HLS variant is available
      const fallbackAudio = isBitrateCappedHls ? null : rawFallback;
      const primaryStream = effectiveHlsUrl || fallbackAudio;

      // Direct stream redirect support for simple audio tags (?redirect=true)
      if (query?.redirect === "true" || query?.redirect === "1") {
        if (!primaryStream) {
          return reply.status(404).send({
            statusCode: 404,
            error: "Not Found",
            message: "Audio stream unavailable",
          });
        }
        return reply.redirect(primaryStream, 302);
      }

      return reply.status(200).send({
        streamUrl: primaryStream,
        audioUrl: fallbackAudio,
        hlsManifestUrl: effectiveHlsUrl,
        processingStatus: song.processingStatus,
        quality: wantsLossless ? "lossless" : "standard",
        maxBitrateKbps,
      });
    }
  );

  /**
   * GET /:id
   * Retrieves song details, credits, and direct stream URL.
   */
  fastify.get(
    "/:id",
    { preHandler: [optionalAuth] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const query = request.query as { quality?: string; redirect?: string; shareToken?: string } | undefined;
      const song = await catalogService.getSongById(id, request.user?.id, query?.shareToken);

      if (!song) {
        return reply.status(404).send({
          statusCode: 404,
          error: "Not Found",
          message: "Song not found",
        });
      }

      return reply.status(200).send(song);
    }
  );

  /**
   * PATCH /:id
   * Updates song details (supports detaching from album, re-ordering, credits).
   */
  fastify.patch(
    "/:id",
    { preHandler: [requireAuth, requireRole("ARTIST", "ADMIN")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parseResult = updateSongSchema.safeParse(request.body);
      if (!parseResult.success) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "Validation failed",
          errors: parseResult.error.flatten().fieldErrors,
        });
      }

      try {
        const updated = await catalogService.updateSong(
          request.user.id,
          id,
          parseResult.data
        );
        return reply.status(200).send(updated);
      } catch (err: any) {
        const statusCode =
          err?.statusCode === 403 || err?.statusCode === 404
            ? err.statusCode
            : 400;
        const errorLabel =
          statusCode === 403
            ? "Forbidden"
            : statusCode === 404
              ? "Not Found"
              : "Bad Request";
        return reply.status(statusCode).send({
          statusCode,
          error: errorLabel,
          message: err.message || "Failed to update song",
        });
      }
    }
  );

  /**
   * DELETE /:id
   * Soft-deletes a song (30-day restore window).
   */
  fastify.delete(
    "/:id",
    { preHandler: [requireAuth, requireRole("ARTIST", "ADMIN")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const result = await catalogService.softDeleteSong(request.user.id, id);
        return reply.status(200).send(result);
      } catch (err: any) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: err.message || "Failed to archive song",
        });
      }
    }
  );

  /**
   * POST /:id/transcode
   * Triggers on-demand audio re-transcoding for a song.
   */
  fastify.post(
    "/:id/transcode",
    { preHandler: [requireAuth, requireRole("ARTIST", "ADMIN")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const result = await catalogService.retranscodeSong(request.user.id, id);
        return reply.status(200).send(result);
      } catch (err: any) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: err.message || "Failed to trigger transcoding",
        });
      }
    }
  );

  /**
   * POST /:id/restore
   * Restores a soft-deleted song.
   */
  fastify.post(
    "/:id/restore",
    { preHandler: [requireAuth, requireRole("ARTIST", "ADMIN")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const result = await catalogService.restoreSong(request.user.id, id);
        return reply.status(200).send(result);
      } catch (err: any) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: err.message || "Failed to restore song",
        });
      }
    }
  );

  /**
   * DELETE /:id/permanent
   * Permanently deletes a global song, credits, and R2 raw audio asset.
   */
  fastify.delete(
    "/:id/permanent",
    { preHandler: [requireAuth, requireRole("ARTIST", "ADMIN")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const result = await catalogService.permanentlyDeleteSong(request.user.id, id);
        return reply.status(200).send(result);
      } catch (err: any) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: err.message || "Failed to permanently delete song",
        });
      }
    }
  );


  /**
   * POST /:id/like
   * Toggles like/unlike on a song.
   */
  fastify.post(
    "/:id/like",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const result = await catalogService.toggleSongLike(request.user.id, id);
        return reply.status(200).send(result);
      } catch (err: any) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: err.message || "Failed to toggle song like",
        });
      }
    }
  );
};

/**
 * Studio Catalog & Discography Routes (/api/v1/studio/releases)
 */
export const studioCatalogRoutes: FastifyPluginAsync = async (fastify) => {
  const getReleasesHandler = async (
    request: any,
    reply: any
  ) => {
    const { trash } = request.query as { trash?: string };
    const showTrash = trash === "true" || trash === "1";

    try {
      const result = await catalogService.getStudioReleases(
        request.user.id,
        showTrash
      );
      return reply.status(200).send(result);
    } catch (err: any) {
      return reply.status(400).send({
        statusCode: 400,
        error: "Bad Request",
        message: err.message || "Failed to retrieve studio releases",
      });
    }
  };

  fastify.get(
    "/",
    { preHandler: [requireAuth, requireRole("ARTIST", "ADMIN")] },
    getReleasesHandler
  );

  fastify.get(
    "/releases",
    { preHandler: [requireAuth, requireRole("ARTIST", "ADMIN")] },
    getReleasesHandler
  );

  /**
   * GET /overview
   * Single studio bootstrap payload: artist profile, active releases and trash
   * tallies, so opening the studio costs one request instead of two or three.
   * An account without an artist profile gets the same payload with a null
   * artist, which is an answer rather than an error.
   */
  fastify.get(
    "/overview",
    { preHandler: [requireAuth, requireRole("ARTIST", "ADMIN")] },
    async (request, reply) => {
      try {
        const overview = await catalogService.getStudioOverview(
          request.user.id
        );
        return reply.status(200).send(overview);
      } catch (err: any) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: err.message || "Failed to retrieve studio overview",
        });
      }
    }
  );

  /**
   * DELETE /trash
   * Empties all soft-deleted releases and master cuts in the artist's studio trash permanently.
   */
  fastify.delete(
    "/trash",
    { preHandler: [requireAuth, requireRole("ARTIST", "ADMIN")] },
    async (request, reply) => {
      try {
        const result = await catalogService.emptyStudioTrash(request.user.id);
        return reply.status(200).send(result);
      } catch (err: any) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: err.message || "Failed to empty studio trash",
        });
      }
    }
  );

  /**
   * DELETE /releases/:id/permanent
   */
  fastify.delete(
    "/releases/:id/permanent",
    { preHandler: [requireAuth, requireRole("ARTIST", "ADMIN")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const result = await catalogService.permanentlyDeleteAlbum(request.user.id, id);
        return reply.status(200).send(result);
      } catch (err: any) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: err.message || "Failed to permanently delete release",
        });
      }
    }
  );

  /**
   * DELETE /songs/:id/permanent
   */
  fastify.delete(
    "/songs/:id/permanent",
    { preHandler: [requireAuth, requireRole("ARTIST", "ADMIN")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const result = await catalogService.permanentlyDeleteSong(request.user.id, id);
        return reply.status(200).send(result);
      } catch (err: any) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: err.message || "Failed to permanently delete song",
        });
      }
    }
  );
};

