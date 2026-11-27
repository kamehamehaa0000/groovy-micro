// AGPL-3.0-or-later. Input: mono Float32 PCM at exactly 16 kHz.
export const INDEX_VERSION = 'olaf-f6f7cbe-default-stable-peaks-v1';
export const SAMPLE_RATE = 16000;
const CAPACITY = 4096;

export async function createExtractor(wasmBytes, { onBatch = () => {}, maxSeconds = 30 } = {}) {
  if (!Number.isFinite(maxSeconds) || maxSeconds <= 0 || maxSeconds > 30) throw new RangeError('maxSeconds must be in (0, 30]');
  let memory;
  const wasi = {
    fd_write(fd, iovs, count, written) {
      const view = new DataView(memory.buffer);
      let total = 0;
      for (let i = 0; i < count; i++) total += view.getUint32(iovs + i*8 + 4, true);
      view.setUint32(written, total, true);
      return 0;
    },
    environ_sizes_get(count, size) { const v = new DataView(memory.buffer); v.setUint32(count, 0, true); v.setUint32(size, 0, true); return 0; },
    environ_get: () => 0, fd_close: () => 0, fd_seek: () => 0, fd_fdstat_get: () => 0,
    proc_exit(code) { throw new Error(`OLAF exited: ${code}`); },
  };
  const { instance } = await WebAssembly.instantiate(wasmBytes, {
    wasi_snapshot_preview1: wasi,
    env: { olaf_fingerprints(ptr, count) {
      // Copy: C reuses this buffer and malloc can grow memory.
      const batch = new Uint32Array(memory.buffer, ptr, count*3).slice();
      onBatch(batch);
    } },
  });
  const api = instance.exports;
  memory = api.memory;
  api._initialize();
  let ptr = api.malloc(CAPACITY * 4);
  if (!ptr) throw new Error('OLAF input allocation failed');
  let finished = false, disposed = false, samplesFed = 0;
  function alive() { if (disposed) throw new Error('Extractor disposed'); }
  function reset() {
    alive();
    if (api.olaf_extract_reset() !== 0) throw new Error('OLAF initialization failed');
    finished = false; samplesFed = 0;
  }
  try { reset(); } catch (error) { api.free(ptr); throw error; }
  return {
    indexVersion: INDEX_VERSION,
    sampleRate: SAMPLE_RATE,
    stepSize: 128,
    push(samples) {
      alive();
      if (finished) throw new Error('Call reset before another recording');
      if (!(samples instanceof Float32Array)) throw new TypeError('Expected Float32Array');
      if (samplesFed + samples.length > maxSeconds * SAMPLE_RATE) throw new RangeError('Recording exceeds duration limit');
      // Validate before mutating the extraction state.
      for (const sample of samples) if (!Number.isFinite(sample)) throw new TypeError('Non-finite PCM');
      for (let i=0; i<samples.length; i+=CAPACITY) {
        const chunk = samples.subarray(i, i+CAPACITY);
        new Float32Array(memory.buffer, ptr, chunk.length).set(chunk);
        if (api.olaf_extract_push(ptr, chunk.length) !== 0) throw new Error('OLAF push failed');
      }
      samplesFed += samples.length;
    },
    finish() { alive(); if (!finished && api.olaf_extract_finish() !== 0) throw new Error('OLAF finish failed'); finished = true; },
    reset,
    dispose() { if (!disposed) { api.olaf_extract_destroy(); api.free(ptr); ptr = 0; disposed = true; } },
    get memoryBytes() { alive(); return memory.buffer.byteLength; },
  };
}

// JSON-safe transport. Do not combine hash words using JavaScript bitwise ops.
export function toPayload(batches) {
  const fingerprints = [];
  for (const batch of batches) {
    if (!(batch instanceof Uint32Array) || batch.length % 3) throw new TypeError('Invalid fingerprint batch');
    for (let i=0; i<batch.length; i+=3) fingerprints.push({ hi: batch[i], lo: batch[i+1], frame: batch[i+2] });
  }
  return { indexVersion: INDEX_VERSION, sampleRate: SAMPLE_RATE, stepSize: 128, fingerprints };
}
