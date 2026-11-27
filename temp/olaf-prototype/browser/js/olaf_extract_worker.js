// AGPL-3.0-or-later. One recording per worker; no audio leaves this worker.
import { createExtractor, toPayload } from './olaf_extract.js';
self.onmessage = async ({ data }) => {
  let extractor;
  try {
    const response = await fetch(new URL('./olaf-extract.wasm', import.meta.url));
    if (!response.ok) throw new Error(`WASM fetch failed: ${response.status}`);
    const batches = [];
    extractor = await createExtractor(await response.arrayBuffer(), { onBatch: b => batches.push(b) });
    extractor.push(new Float32Array(data.pcm));
    extractor.finish();
    self.postMessage({ payload: toPayload(batches) });
  } catch (error) {
    self.postMessage({ error: String(error.message ?? error) });
  } finally { extractor?.dispose(); }
};
