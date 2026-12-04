import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

interface RecordedRequest {
  method: string;
  path: string;
  contentType?: string;
  cacheControl?: string;
  contentLength?: string;
  transferEncoding?: string;
  checksum?: string;
  bodyLength: number;
  body: Buffer;
}

const recorded: RecordedRequest[] = [];
/** Minimal object store so the download, list, and delete paths can be exercised. */
const objects = new Map<string, Buffer>();
let server: ReturnType<typeof Bun.serve> | null = null;
let testDir = "";

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

describe("R2 upload & cleanup pipeline (mock S3 endpoint)", () => {
  beforeAll(async () => {
    testDir = path.join(os.tmpdir(), `groovy-r2-test-${Date.now()}`);
    fs.mkdirSync(testDir, { recursive: true });

    server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        const body = Buffer.from(await request.arrayBuffer());
        recorded.push({
          method: request.method,
          path: url.pathname,
          contentType: request.headers.get("content-type") ?? undefined,
          cacheControl: request.headers.get("cache-control") ?? undefined,
          contentLength: request.headers.get("content-length") ?? undefined,
          transferEncoding: request.headers.get("transfer-encoding") ?? undefined,
          checksum: request.headers.get("x-amz-checksum-crc32") ?? undefined,
          bodyLength: body.length,
          body,
        });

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
          const keyMatches = Array.from(xmlStr.matchAll(/<Key>([^<]+)<\/Key>/g));
          for (const m of keyMatches) {
            objects.delete(`${bucketPrefix}${m[1]}`);
          }
          return new Response(
            `<?xml version="1.0" encoding="UTF-8"?><DeleteResult></DeleteResult>`,
            { status: 200, headers: { "content-type": "application/xml" } }
          );
        }

        if (request.method === "GET") {
          const stored = objects.get(url.pathname);
          if (!stored) {
            return new Response("Not Found", { status: 404 });
          }
          return new Response(new Uint8Array(stored), { status: 200 });
        }

        return new Response(null, { status: 405 });
      },
    });

    const { configureR2ForTests } = await import("../src/storage/r2");
    configureR2ForTests({
      endpoint: `http://127.0.0.1:${server.port}`,
      bucketName: "test-bucket",
    });
  });

  afterAll(() => {
    server?.stop(true);
    if (testDir && fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  it("1. streams a directory of HLS segments to the object store", async () => {
    const { uploadHlsDirectory, downloadRawAudio } = await import(
      "../src/storage/r2"
    );

    const sourceDir = path.join(testDir, "hls");
    fs.mkdirSync(path.join(sourceDir, "128k"), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, "192k"), { recursive: true });

    const segment = Buffer.alloc(64 * 1024, 7);
    fs.writeFileSync(path.join(sourceDir, "128k", "index0.ts"), segment);
    fs.writeFileSync(path.join(sourceDir, "192k", "index0.ts"), segment);
    fs.writeFileSync(
      path.join(sourceDir, "master.m3u8"),
      "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=128000\n128k/index.m3u8\n"
    );

    recorded.length = 0;
    const { uploadedKeys } = await uploadHlsDirectory(sourceDir, "audio/hls/song-1");

    expect(uploadedKeys.length).toBe(3);
    expect(uploadedKeys).toContain("audio/hls/song-1/master.m3u8");
    expect(uploadedKeys).toContain("audio/hls/song-1/128k/index0.ts");

    for (const req of recorded) {
      expect(req.method).toBe("PUT");
      expect(req.transferEncoding).toBeUndefined();
      expect(req.contentLength).toBeDefined();
      expect(Number(req.contentLength)).toBe(req.bodyLength);
    }

    const tsRequest = recorded.find((r) => r.path.endsWith(".ts"))!;
    expect(tsRequest.contentType).toBe("video/MP2T");
    expect(tsRequest.cacheControl).toBe("public, max-age=31536000, immutable");
    expect(tsRequest.bodyLength).toBe(segment.length);
    expect(tsRequest.body.equals(segment)).toBe(true);

    const m3u8Request = recorded.find((r) => r.path.endsWith(".m3u8"))!;
    expect(m3u8Request.contentType).toBe("application/vnd.apple.mpegurl");
    expect(m3u8Request.cacheControl).toBe("public, max-age=86400");

    objects.set("/test-bucket/audio/raw/song-1.flac", Buffer.from("raw-audio"));
    const destination = path.join(testDir, "downloaded.bin");
    await downloadRawAudio("audio/raw/song-1.flac", destination);
    expect(fs.existsSync(destination)).toBe(true);
    expect(fs.readFileSync(destination, "utf-8")).toBe("raw-audio");
  });

  it("2. deleteR2Prefix removes stale HLS objects while preserving excludePrefix", async () => {
    const { deleteR2Prefix, extractR2KeyFromUrl } = await import(
      "../src/storage/r2"
    );

    expect(
      extractR2KeyFromUrl("https://cdn.example.com/audio/hls/song-2/v1/master.m3u8")
    ).toBe("audio/hls/song-2/v1/master.m3u8");
    expect(extractR2KeyFromUrl("audio/hls/song-2/master.m3u8")).toBe(
      "audio/hls/song-2/master.m3u8"
    );
    expect(extractR2KeyFromUrl(null)).toBeNull();

    // Legacy unversioned files + new versioned files under audio/hls/song-2/
    objects.set("/test-bucket/audio/hls/song-2/master.m3u8", Buffer.from("old"));
    objects.set("/test-bucket/audio/hls/song-2/128k/index0.ts", Buffer.from("old"));
    objects.set("/test-bucket/audio/hls/song-2/v2/master.m3u8", Buffer.from("new"));
    objects.set("/test-bucket/audio/hls/song-2/v2/128k/index0.ts", Buffer.from("new"));

    const deletedCount = await deleteR2Prefix("audio/hls/song-2/", {
      excludePrefix: "audio/hls/song-2/v2/",
    });

    expect(deletedCount).toBe(2);
    expect(objects.has("/test-bucket/audio/hls/song-2/master.m3u8")).toBe(false);
    expect(objects.has("/test-bucket/audio/hls/song-2/128k/index0.ts")).toBe(false);
    expect(objects.has("/test-bucket/audio/hls/song-2/v2/master.m3u8")).toBe(true);
    expect(objects.has("/test-bucket/audio/hls/song-2/v2/128k/index0.ts")).toBe(true);
  });
});
