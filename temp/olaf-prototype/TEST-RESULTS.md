# Executed checks — 2026-11-27

Environment: Linux x86_64, Node 24.22.3, Zig 0.16.0, FFmpeg,
headless Chromium 151.0.7922.34 through Playwright.
Base: OLAF commit f6f7cbefb50485953f71100c9d08c625f01780ba.

## Native vs actual WebAssembly

Decoded eight distinct SoundHelix MP3 clips to mono 16 kHz Float32 PCM,
then passed identical PCM to the patched native desktop stream processor and
the extraction-only WASM module instantiated in Node.

| Clip | Native fingerprints | WASM fingerprints | Hash + frame multiset |
|---|---:|---:|---|
| Song1 | 468 | 468 | Exact agreement |
| Song2 | 290 | 290 | Exact agreement |
| Song3 | 181 | 181 | Exact agreement |
| Song4 | 190 | 190 | Exact agreement |
| Song5 | 335 | 335 | Exact agreement |
| Song6 | 440 | 440 | Exact agreement |
| Song7 | 185 | 185 | Exact agreement |
| Song8 | 311 | 311 | Exact agreement |

All clips were 15 seconds. Every clip was tested with chunk sizes 1, 128, 257,
and 4096 samples, plus an irregular-chunk run with a partial final hop.
Comparison preserves duplicate multiplicities but ignores output order.
These are paired extraction checks, not recognition accuracy statistics.

Additional passed checks:

- Silence/short input lengths: 0, 1, 127, 128, 129, 255, 256, 257, 16000 samples.
- Idempotent finish, push-after-finish rejection and clean reset timestamps.
- Alternating recordings using the same extractor instance.
- 100 reset/extract/finish cycles without linear-memory growth after warmup.
- NaN PCM, oversized recording and wrong typed-array rejection.
- Full-width uint64 reconstruction and JSON round trip.
- Idempotent dispose and rejection after disposal.

## Real browser and remote transport

The test used the actual browser module Worker on a local HTTP fixture:

- Identical 16 kHz PCM produced 468 fingerprints in two independent worker sessions.
- HTTP POST received only version/config metadata and hi/lo/frame records; no audio.
- Browser MP3 decode + channel mixing + OfflineAudioContext resampling produced
  457 fingerprints. This differs from FFmpeg's 468 because decoding/resampling
  is a separate numerical path; exact browser-decoder parity is not claimed.
- The browser-resampled payload was passed to a native OLAF matcher against a
  native reference index and successfully matched that reference. The receiver
  used OLAF's actual hash-range lookup and time-offset matching, not a custom
  exact-equality approximation.
- Simulated Chromium microphone → 10-second MediaRecorder Blob → extraction
  completed. Synthetic input produced zero fingerprints, so this is a lifecycle
  check, not evidence of microphone recognition accuracy.
- Browser non-finite PCM rejection and HTTP error rejection passed.
- No unhandled browser page errors were observed.

The HTTP fixture acknowledges the payload; the native matcher receiver runs as
a test helper on that received payload. This does not constitute a deployed
Groovy recognition service.

## Build and regressions

- `zig build web-extract extract-reference remote-match-reference`: passed.
- Existing `zig build web`: compiled successfully.
- `zig build test-db-safety`: passed (writer safety and database safety checks).
- `git diff --check`: passed.
- Extraction-only WASM: 66,466 bytes (about 65 KiB).

## Compatibility finding

Without the tie-order fix, one test clip's WASM output lacked four native
fingerprints despite identical PCM and preset. Sorting equal-time peaks by
frequency removed that platform-dependent selection difference in all eight
clips. Apply the same source patch to native indexing and WASM extraction;
use the supplied new index version and reindex existing songs.

## Limits

Not tested: real phone microphones, Safari/iOS, Firefox, device battery usage,
large-catalog matching, D1 integration, concurrent load, or free-tier capacity.
This work adds recorded-audio fingerprint transport; it does not add humming
recognition or a production recognition endpoint. The full upstream test suite
was not run; checks above are the tests actually executed.
