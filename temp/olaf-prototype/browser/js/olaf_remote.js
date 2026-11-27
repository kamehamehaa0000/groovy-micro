// AGPL-3.0-or-later. React can call these functions without owning WASM state.
export async function extractPcm(samples) {
  if (!(samples instanceof Float32Array) || samples.length > 16000*30) throw new RangeError('Expected at most 30 seconds of mono 16 kHz PCM');
  const worker = new Worker(new URL('./olaf_extract_worker.js', import.meta.url), { type: 'module' });
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Extraction timed out')), 30000);
      worker.onmessage = ({ data }) => { clearTimeout(timer); data.error ? reject(new Error(data.error)) : resolve(data.payload); };
      worker.onerror = event => { clearTimeout(timer); reject(new Error(event.message || 'Extraction worker failed')); };
      const pcm = samples.slice(); // Transfer a copy; retain the caller's buffer.
      worker.postMessage({ pcm: pcm.buffer }, [pcm.buffer]);
    });
  } finally { worker.terminate(); }
}

// Decode MP3 or a MediaRecorder Blob, average channels, then resample to 16 kHz.
// Browser resampling can differ slightly from FFmpeg; parity tests use identical
// PCM so they test the extractor independently of decoding/resampling.
export async function extractAudioBlob(blob) {
  if (!(blob instanceof Blob) || blob.size === 0 || blob.size > 20*1024*1024) throw new RangeError('Expected a nonempty audio blob no larger than 20 MiB');
  const context = new AudioContext();
  let decoded;
  try { decoded = await context.decodeAudioData(await blob.arrayBuffer()); }
  finally { await context.close(); }
  if (decoded.duration > 30) throw new RangeError('Audio must be at most 30 seconds');
  const offline = new OfflineAudioContext(1, Math.max(1, Math.round(decoded.duration*16000)), 16000);
  const mono = offline.createBuffer(1, decoded.length, decoded.sampleRate);
  const target = mono.getChannelData(0);
  for (let ch=0; ch<decoded.numberOfChannels; ch++) {
    const source = decoded.getChannelData(ch);
    for (let i=0; i<target.length; i++) target[i] += source[i]/decoded.numberOfChannels;
  }
  const source = offline.createBufferSource();
  source.buffer = mono; source.connect(offline.destination); source.start();
  const rendered = await offline.startRendering();
  return extractPcm(rendered.getChannelData(0));
}

export async function submitQuery(endpoint, payload, { signal } = {}) {
  const response = await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload), signal,
  });
  if (!response.ok) throw new Error(`Recognition request failed: ${response.status}`);
  return response.json();
}
