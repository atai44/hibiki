/* Japanese transcription with word timings, in a module worker.
   Whisper via transformers.js; weights download from Hugging Face once and are
   cached by the browser. Input: windows of 16 kHz audio cut at pauses (< 30 s). */
import {pipeline, env} from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';

env.allowLocalModels = false;

// Tried in order; the first that loads and returns word timings is used.
const CANDIDATES = [
  {id: 'onnx-community/whisper-large-v3-turbo_timestamped', device: 'webgpu', dtype: {encoder_model: 'fp16', decoder_model_merged: 'q4'}, label: 'Whisper large-v3-turbo'},
  {id: 'onnx-community/whisper-small_timestamped', device: 'webgpu', dtype: {encoder_model: 'fp32', decoder_model_merged: 'q4'}, label: 'Whisper small'},
  {id: 'onnx-community/whisper-small_timestamped', device: 'wasm', dtype: 'q8', label: 'Whisper small'},
  {id: 'onnx-community/whisper-base_timestamped', device: 'wasm', dtype: 'q8', label: 'Whisper base'},
];
const OPTS = {language: 'japanese', task: 'transcribe', return_timestamps: 'word'};
let asr = null, label = null;

async function load(post) {
  if (asr) return;
  let gpu = false;
  try { gpu = !!(navigator.gpu && await navigator.gpu.requestAdapter()); } catch { /* no WebGPU */ }
  const errors = [];
  for (const c of CANDIDATES) {
    if (c.device === 'webgpu' && !gpu) continue;
    try {
      post({type: 'loading', label: c.label});
      const p = await pipeline('automatic-speech-recognition', c.id, {
        device: c.device, dtype: c.dtype,
        progress_callback: e => { if (e.status === 'progress') post({type: 'download', file: `${c.id}/${e.file}`, loaded: e.loaded, total: e.total}); },
      });
      await p(new Float32Array(16000), OPTS);   // fails here if the model can't give word timings
      asr = p; label = `${c.label} (${c.device === 'webgpu' ? 'GPU' : 'CPU'})`;
      return;
    } catch (e) {
      errors.push(`${c.label}/${c.device}: ${e?.message || e}`);
    }
  }
  throw new Error(`No transcription model could load (${errors.join('; ')}).`);
}

self.onmessage = async ({data}) => {
  const post = msg => self.postMessage({...msg, job: data.job});
  try {
    await load(post);
    post({type: 'ready', label});
    const words = [];
    for (let i = 0; i < data.windows.length; i++) {
      const w = data.windows[i], out = await asr(w.audio, OPTS);
      for (const c of out.chunks || []) {
        const [s, e] = c.timestamp || [];
        if (s == null || !c.text?.trim()) continue;
        words.push({text: c.text, start: w.offset + s, end: w.offset + (e ?? s + .2)});
      }
      post({type: 'step', done: i + 1, total: data.windows.length});
    }
    post({type: 'done', words, label});
  } catch (e) {
    post({type: 'error', message: e?.message || String(e)});
  }
};
