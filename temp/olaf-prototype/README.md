# OLAF browser extraction → remote lookup

Prototype implemented and tested against upstream JorenSix/Olaf commit
`f6f7cbefb50485953f71100c9d08c625f01780ba` (3.3.3), using Zig 0.16.0.
This is an OLAF patch and a browser integration example; it does not modify Groovy.

## What you get

- `olaf-remote.patch`: source changes, build targets, browser helpers/demo and tests.
- `browser/`: ready-built extraction-only WASM and browser JS, plus a demo page.
- `TEST-RESULTS.md`: checks actually executed, evidence, and limits.
- `LICENSE`: upstream AGPL-3.0 license; the additions use the same license.

The extraction module contains no reference index, database or local matcher.
It accepts mono Float32 PCM at 16,000 Hz, uses desktop-default fingerprint
settings and emits lossless `(hash_hi, hash_lo, original_frame)` batches.
The browser helper processes after recording finishes in a dedicated Worker.
There is no per-audio-frame HTTP request. A clip can be at most 30 seconds.

## Try the prebuilt browser demo

```sh
cd browser
python -m http.server 8000
```

Open `http://localhost:8000/remote.html`. Pick a short MP3, or record 10 seconds.
The page displays a fingerprint preview. Audio stays local. The Send button
posts a JSON batch only if you supply a recognition endpoint.
Microphone access requires localhost or HTTPS and permission. Stop/recording
codec behavior still needs checking on your users' browsers, particularly iOS.

## Apply and rebuild

In a matching OLAF checkout:

```sh
git apply --check /path/to/olaf-remote.patch
git apply /path/to/olaf-remote.patch
zig build web-extract extract-reference remote-match-reference
```

This writes `wasm/js/olaf-extract.wasm`. The new targets do not replace
`zig build web` or the original matching-only browser API.
Upstream Zig dependencies must be available as for a normal OLAF build.

**Important compatibility change:** upstream sorts event points by time only.
Equal-time points can be reordered differently by native and WASM libc qsort;
usage limits then produce different fingerprint selections. The patch sorts
these ties by frequency, in both native and WASM builds. Rebuild your upload
worker from this patched source and create a fresh index namespace. Reindex
existing songs for reproducible results. Do not label an existing unpatched
index with this version:

`olaf-f6f7cbe-default-stable-peaks-v1`

The reference extraction settings are desktop defaults: 16 kHz, 1024-sample
FFT, 128-sample hop, 3 peaks/fingerprint. A customized native CLI configuration
must not be used under this version. Changing extraction parameters or the
code requires a new index version and matching WASM build.

## React integration

Copy `browser/js/` as one directory of public assets. Keep WASM, Worker and JS
paths relative to each other. Serve `.wasm` as `application/wasm` and JS with a
JavaScript MIME type. Permit same-origin module workers in your CSP.
Call helpers from an event handler, outside React render:

```js
// For plain public assets, import using the public path at runtime.
const { extractAudioBlob, submitQuery } = await import('/recognition/js/olaf_remote.js');

// shortAudioBlob: a short MP3 File or a MediaRecorder Blob
const payload = await extractAudioBlob(shortAudioBlob);
if (payload.fingerprints.length === 0) {
  // Ask for a louder/longer recording; do not submit an empty query.
  return;
}
const result = await submitQuery('/api/recognition/query', payload);
```

The demo deliberately uses recording → decoding/resampling → worker extraction
rather than integrating a continuous AudioWorklet. This is a simpler initial
implementation. The low-level `createExtractor` also supports incremental PCM
input if a future live recording path supplies correct mono 16 kHz samples.
Do not feed 44.1/48 kHz samples directly to it.

## Payload contract

```json
{
  "indexVersion": "olaf-f6f7cbe-default-stable-peaks-v1",
  "sampleRate": 16000,
  "stepSize": 128,
  "fingerprints": [{"hi": 1, "lo": 4294967295, "frame": 12}]
}
```

Hash reconstruction uses `(uint64(hi) << 32) | lo`. In JS use BigInt, never a
Number or 32-bit bitwise combination. `frame` is OLAF's original frame index;
retain it unchanged for matching. One frame is 128/16000 = 0.008 seconds.
Fingerprint iteration order is not a protocol guarantee; retain duplicates.

The Groovy endpoint still needs payload validation, authentication/rate limits,
index version enforcement, database lookup and native-equivalent matching.
Do not implement it as exact hash equality alone: preserve OLAF's searchRange,
time-offset bucketing, collision bounds and match thresholds. The included
native test receiver calls OLAF's actual hash matcher, but is a test tool, not
a production HTTP service. Its single-fingerprint function is currently an
internal upstream symbol and needs a supported API for production use.

## Repeat the tests

Native/WASM parity (Node + FFmpeg + Zig):

```sh
zig build web-extract extract-reference remote-match-reference
node wasm/olaf_extract_test.mjs zig-out/bin/olaf-extract-reference /path/to/clip1.mp3 /path/to/clip2.mp3
```

Pass clips with meaningful music. The test decodes the first 15 seconds of each
file into identical PCM and compares all fingerprint hashes and frames as
multisets. It also checks irregular chunking, EOF boundaries, silence, resets,
input validation, memory stability and full-width uint64 JSON transport.

Browser/HTTP flow (Playwright + Chromium + FFmpeg):

```sh
npm install --no-save playwright
npx playwright install chromium
node wasm/olaf_remote_browser_test.mjs /path/to/a-short-music-clip.mp3
```

Set `CHROMIUM_PATH` if using a separately installed Chromium executable.
The browser test uses a local HTTP fixture to inspect the JSON payload, then
feeds the received hashes to a real native OLAF matcher against a native index.
It also exercises the browser's MP3 decoder/resampler and a simulated microphone.
This is not a microphone recognition accuracy benchmark or a production load test.

## Lifecycle

`createExtractor(bytes, {onBatch})` returns `push`, `finish`, `reset`, `dispose`.
Finish flushes the native-compatible final hop and pending event points, once.
Push after finish requires reset. Dispose releases C allocations. Reset clears
prior recording state and timestamps. The browser worker is terminated after
each recording, including errors and timeouts.

The native-compatible framing intentionally reproduces the desktop reader's
initial priming hop and final padded hop. Do not remove these as an apparent
off-by-one cleanup without changing both sides and rerunning parity tests.
