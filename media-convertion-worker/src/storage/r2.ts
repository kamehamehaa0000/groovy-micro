import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
} from "@aws-sdk/client-s3";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import pLimit from "p-limit";
import { config } from "../config";

let overrideEndpoint: string | undefined;
let overrideBucketName: string | undefined;

function buildS3Client(endpoint?: string): S3Client {
  const effectiveEndpoint = endpoint ?? overrideEndpoint ?? config.R2_ENDPOINT;
  return new S3Client({
    region: "auto",
    endpoint:
      effectiveEndpoint ??
      `https://${config.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    // Custom endpoints (local emulators) require path-style addressing.
    forcePathStyle: Boolean(effectiveEndpoint),
    credentials: {
      accessKeyId: config.R2_ACCESS_KEY_ID,
      secretAccessKey: config.R2_SECRET_ACCESS_KEY,
    },
  });
}

export let s3Client = buildS3Client();

export function configureR2ForTests(opts: {
  endpoint: string;
  bucketName?: string;
}): void {
  overrideEndpoint = opts.endpoint;
  overrideBucketName = opts.bucketName;
  s3Client = buildS3Client(opts.endpoint);
}

function getBucketName(): string {
  return overrideBucketName ?? config.R2_BUCKET_NAME;
}

export interface TransferOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Extracts an R2 object key from a full CDN URL or raw key.
 */
export function extractR2KeyFromUrl(
  urlOrKey: string | null | undefined
): string | null {
  if (!urlOrKey) return null;
  if (!urlOrKey.startsWith("http://") && !urlOrKey.startsWith("https://")) {
    return urlOrKey.replace(/^\/+/, "") || null;
  }
  try {
    const parsed = new URL(urlOrKey);
    return parsed.pathname.replace(/^\/+/, "") || null;
  } catch {
    return null;
  }
}

/**
 * Downloads a raw object from Cloudflare R2 to a local destination path.
 */
export async function downloadRawAudio(
  rawKey: string,
  localDestinationPath: string,
  options: TransferOptions = {}
): Promise<void> {
  const dir = path.dirname(localDestinationPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const res = await s3Client.send(
    new GetObjectCommand({
      Bucket: getBucketName(),
      Key: rawKey,
    }),
    {
      abortSignal: options.signal,
      requestTimeout: options.timeoutMs ?? config.DOWNLOAD_TIMEOUT_MS,
    }
  );

  if (!res.Body) {
    throw new Error(`S3 GetObjectCommand returned empty body for key: ${rawKey}`);
  }

  const writeStream = fs.createWriteStream(localDestinationPath);
  await pipeline(res.Body as NodeJS.ReadableStream, writeStream, {
    signal: options.signal,
  });
}

/**
 * Recursively scans a directory and collects all relative file paths.
 */
function getFilesRecursively(dir: string, baseDir: string = dir): string[] {
  let results: string[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results = results.concat(getFilesRecursively(fullPath, baseDir));
    } else {
      results.push(path.relative(baseDir, fullPath).replace(/\\/g, "/"));
    }
  }

  return results;
}

/**
 * Uploads all files from a local directory (e.g. HLS output) to R2 under an S3 key prefix,
 * utilizing concurrent worker pools (p-limit) and setting immutable cache headers for media segments.
 */
export async function uploadHlsDirectory(
  localDir: string,
  s3Prefix: string,
  options: TransferOptions = {}
): Promise<{ uploadedKeys: string[] }> {
  const cleanPrefix = s3Prefix.replace(/^\/+|\/+$/g, "");
  const relativeFiles = getFilesRecursively(localDir);

  if (relativeFiles.length === 0) {
    throw new Error(`No files found to upload in directory: ${localDir}`);
  }

  const limit = pLimit(config.UPLOAD_CONCURRENCY);
  const uploadedKeys: string[] = [];

  const uploadPromises = relativeFiles.map((relFile) =>
    limit(async () => {
      const fullPath = path.join(localDir, relFile);
      const s3Key = `${cleanPrefix}/${relFile}`;

      let contentType = "application/octet-stream";
      let cacheControl = "public, max-age=86400";

      if (relFile.endsWith(".m3u8")) {
        contentType = "application/vnd.apple.mpegurl";
        cacheControl = "public, max-age=86400";
      } else if (relFile.endsWith(".ts")) {
        contentType = "video/MP2T";
        cacheControl = "public, max-age=31536000, immutable";
      } else if (relFile.endsWith(".json")) {
        contentType = "application/json";
        cacheControl = "public, max-age=86400";
      }

      const fileBuffer = await fs.promises.readFile(fullPath);

      await s3Client.send(
        new PutObjectCommand({
          Bucket: getBucketName(),
          Key: s3Key,
          Body: fileBuffer,
          ContentLength: fileBuffer.length,
          ContentType: contentType,
          CacheControl: cacheControl,
        }),
        {
          abortSignal: options.signal,
          requestTimeout: options.timeoutMs ?? config.UPLOAD_TIMEOUT_MS,
        }
      );

      uploadedKeys.push(s3Key);
    })
  );

  await Promise.all(uploadPromises);

  return { uploadedKeys };
}

/**
 * Deletes an array of R2 keys in batches of 1,000.
 */
export async function deleteR2Keys(
  keys: string[],
  options: TransferOptions = {}
): Promise<number> {
  if (keys.length === 0) return 0;

  let deletedCount = 0;
  for (let i = 0; i < keys.length; i += 1000) {
    const batch = keys.slice(i, i + 1000);
    await s3Client.send(
      new DeleteObjectsCommand({
        Bucket: getBucketName(),
        Delete: {
          Objects: batch.map((Key) => ({ Key })),
          Quiet: true,
        },
      }),
      {
        abortSignal: options.signal,
        requestTimeout: options.timeoutMs ?? config.UPLOAD_TIMEOUT_MS,
      }
    );
    deletedCount += batch.length;
  }

  return deletedCount;
}

/**
 * Lists and deletes all R2 objects under a key prefix, optionally skipping any key
 * starting with `excludePrefix` (used to preserve the active version during re-transcode cleanup).
 */
export async function deleteR2Prefix(
  prefix: string,
  options: TransferOptions & { excludePrefix?: string } = {}
): Promise<number> {
  const cleanPrefix = prefix.replace(/^\/+/, "");
  if (!cleanPrefix) return 0;

  let continuationToken: string | undefined;
  let totalDeleted = 0;

  do {
    const listRes = await s3Client.send(
      new ListObjectsV2Command({
        Bucket: getBucketName(),
        Prefix: cleanPrefix,
        ContinuationToken: continuationToken,
      }),
      {
        abortSignal: options.signal,
        requestTimeout: options.timeoutMs ?? config.UPLOAD_TIMEOUT_MS,
      }
    );

    const keys = (listRes.Contents || [])
      .map((obj) => obj.Key)
      .filter((key): key is string => Boolean(key))
      .filter((key) =>
        options.excludePrefix ? !key.startsWith(options.excludePrefix) : true
      );

    if (keys.length > 0) {
      totalDeleted += await deleteR2Keys(keys, options);
    }

    continuationToken = listRes.IsTruncated ? listRes.NextContinuationToken : undefined;
  } while (continuationToken);

  return totalDeleted;
}
