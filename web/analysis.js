/* Pitch, spectrum and A/B comparison, all in the browser.
   Pitch: SwiftF0 (MIT, github.com/lars76/swift-f0) via onnxruntime-web, falling back to YIN.
   Spectrum and waveform: AudioLab (audio.js). Comparison: same rules as the original
   Python backend (DTW on mel cepstra, relative pitch in semitones). No scores. */
(() => {
  'use strict';
  const SR = 16000, HOP = 256, FMIN = 55, FMAX = 750;
  let session = null, loadError = null;

  async function swift() {
    if (session || loadError) return session;
    try {
      if (!window.ort) throw new Error('onnxruntime-web did not load');
      ort.env.wasm.numThreads = 1;
      session = await ort.InferenceSession.create('models/swift-f0.onnx', {executionProviders: ['wasm']});
    } catch (e) { loadError = e; console.warn('SwiftF0 unavailable, using YIN:', e); }
    return session;
  }

  // Mono samples for [start, end) of an AudioBuffer-like object, resampled to 16 kHz.
  async function to16k(buffer, start = 0, end = buffer.duration) {
    const a = Math.max(0, Math.round(start * buffer.sampleRate)), z = Math.min(buffer.length, Math.round(end * buffer.sampleRate));
    const chans = Array.from({length: buffer.numberOfChannels}, (_, i) => buffer.getChannelData(i));
    const mono = new Float32Array(z - a);
    for (const c of chans) for (let i = 0; i < mono.length; i++) mono[i] += c[a + i] / chans.length;
    if (buffer.sampleRate === SR) return mono;
    const src = new AudioBuffer({length: mono.length, sampleRate: buffer.sampleRate, numberOfChannels: 1});
    src.copyToChannel(mono, 0);
    const ctx = new OfflineAudioContext(1, Math.max(1, Math.ceil(mono.length * SR / buffer.sampleRate)), SR);
    const node = ctx.createBufferSource(); node.buffer = src; node.connect(ctx.destination); node.start();
    return (await ctx.startRendering()).getChannelData(0);
  }

  async function swiftPitch(y) {
    const s = await swift(); if (!s) return null;
    let peak = 0; for (const v of y) peak = Math.max(peak, Math.abs(v));
    const len = Math.max(y.length, 1600), x = new Float32Array(len);
    const gain = peak > .001 && peak < .05 ? .1 / peak : 1;   // gain only for the detector, never for the gates
    for (let i = 0; i < y.length; i++) x[i] = y[i] * gain;
    const out = await s.run({audio: new ort.Tensor('float32', x, [1, len]),
      fmin: new ort.Tensor('float32', new Float32Array([FMIN]), []), fmax: new ort.Tensor('float32', new Float32Array([FMAX]), [])});
    const hz = out.pitch.data, conf = out.confidence.data, n = Math.max(1, Math.floor(len / HOP));
    // Level gate: window RMS relative to the loudest region, plus an absolute floor.
    const cum = new Float64Array(y.length + 1); for (let i = 0; i < y.length; i++) cum[i + 1] = cum[i] + y[i] * y[i];
    const rms = [], times = [];
    for (let i = 0; i < Math.min(n, hz.length); i++) {
      const t = i * HOP / SR; if (t >= y.length / SR) break;
      const c = Math.min(y.length, Math.round(t * SR)), lo = Math.max(0, c - 256), hi = Math.min(y.length, c + 256);
      times.push(t); rms.push(Math.sqrt((cum[hi] - cum[lo]) / Math.max(1, hi - lo)));
    }
    const top = Math.max(0, ...rms), gate = Math.max(.0004, .013 * top);
    return times.map((t, i) => {
      let p = 0; for (let k = i * HOP; k < Math.min(x.length, (i + 1) * HOP); k++) p = Math.max(p, Math.abs(x[k]));
      const f = Number(hz[i]), ok = conf[i] >= .7 && p >= 1e-3 && f >= FMIN && f <= FMAX && rms[i] > gate;
      return [+t.toFixed(4), ok ? +f.toFixed(2) : null];
    });
  }

  /** Analyze [start, end) of an AudioBuffer-like object. */
  async function analyze(buffer, start = 0, end = buffer.duration) {
    const base = AudioLab.analyze(buffer, start, end);   // waveform, spectrum, YIN pitch
    try {
      const pitch = await swiftPitch(await to16k(buffer, start, end));
      if (pitch) return {...base, pitch, model: 'SwiftF0 neural pitch'};
    } catch (e) { console.warn('SwiftF0 failed, using YIN:', e); }
    return base;
  }

  // ---- comparison (port of analysis.py compare) ----
  const median = xs => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b), m = s.length >> 1; return !s.length ? NaN : s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  function active(clip) {
    const {db, time} = clip.spectrum, bands = db.length, frames = time.length, act = [];
    for (let t = 0; t < frames; t++) { let m = -Infinity; for (let f = 0; f < bands; f++) m = Math.max(m, db[f][t]); if (m > -37) act.push(t); }
    if (act.length < 3) return null;
    const all = []; for (let t = act[0]; t <= act.at(-1); t++) all.push(t);
    const k = Math.min(160, all.length), ids = Array.from({length: k}, (_, i) => all[Math.floor(i * (all.length - 1) / Math.max(1, k - 1))]);
    return {t: ids.map(i => time[i]), d: ids.map(i => Array.from({length: bands}, (_, f) => db[f][i]))};
  }
  function features(d) {
    const N = d[0].length;
    return d.map(row => {
      const x = row.map(v => Math.max(v, -65)), c = [];
      for (let k = 1; k <= 12; k++) { let s = 0; for (let n = 0; n < N; n++) s += x[n] * Math.cos(Math.PI * k * (2 * n + 1) / (2 * N)); c.push(s * Math.sqrt(2 / N)); }
      const norm = Math.max(1, Math.hypot(...c)); return c.map(v => v / norm);
    });
  }
  function align(a, b) {
    const fa = features(a), fb = features(b), n = fa.length, m = fb.length;
    const dist = Array.from({length: n + 1}, () => new Float64Array(m + 1).fill(Infinity)), prev = Array.from({length: n}, () => new Int8Array(m));
    dist[0][0] = 0;
    for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) {
      if (Math.abs(i / (n - 1) - j / (m - 1)) > .20 + 1 / Math.min(n, m)) continue;
      let cost = 0; for (let k = 0; k < 12; k++) cost += (fa[i][k] - fb[j][k]) ** 2;
      const opts = [dist[i][j], dist[i][j + 1] + .12, dist[i + 1][j] + .12];
      let k = 0; if (opts[1] < opts[k]) k = 1; if (opts[2] < opts[k]) k = 2;
      dist[i + 1][j + 1] = opts[k] + Math.sqrt(cost); prev[i][j] = k;
    }
    const ri = [], ti = []; let i = n - 1, j = m - 1;
    while (i >= 0 && j >= 0) { ri.push(i); ti.push(j); const k = prev[i][j]; i -= k !== 2 ? 1 : 0; j -= k !== 1 ? 1 : 0; }
    return [ri.reverse(), ti.reverse()];
  }
  function voicing(clip, times) {
    const p = clip.pitch; if (!p.length) return times.map(() => NaN);
    return times.map(t => {
      let lo = 0, hi = p.length - 1; while (lo < hi) { const mid = (lo + hi) >> 1; if (p[mid][0] < t) lo = mid + 1; else hi = mid; }
      let i = lo; if (i > 0 && Math.abs(p[i - 1][0] - t) < Math.abs(p[i][0] - t)) i--;
      return Math.abs(p[i][0] - t) <= .04 && p[i][1] > 0 ? p[i][1] : NaN;
    });
  }
  function compare(reference, take) {
    if (reference.model !== take.model) return AudioLab.compare(reference, take);
    const a = active(reference), b = active(take);
    if (!a || !b) return {feedback: ['Too little audible material to compare. Try recording the whole phrase in a quiet room.']};
    if (Math.min(a.t.at(-1) - a.t[0], b.t.at(-1) - b.t[0]) < .12) return {feedback: ['This clip is too short for reliable phrase-level feedback.']};
    const [ri, ti] = align(a.d, b.d), rp = voicing(reference, a.t), tp = voicing(take, b.t);
    const voiced = ri.map((r, k) => Number.isFinite(rp[r]) && Number.isFinite(tp[ti[k]]));
    const uniq = (idx, mask) => new Set(idx.filter((_, k) => mask[k])).size;
    if (Math.min(uniq(ri, voiced), uniq(ti, voiced)) < 5 || voiced.filter(Boolean).length / voiced.length < .15)
      return {feedback: ['The recordings contain too little overlapping voiced speech for a reliable comparison. Record the same phrase clearly without music.']};
    const refspan = a.t.at(-1) - a.t[0], takespan = b.t.at(-1) - b.t[0], ratio = takespan / refspan;
    const pace = ratio > 1.15 ? 'longer' : ratio < .85 ? 'shorter' : 'close in length';
    const notes = [`Pacing: your audible phrase is ${pace} (${takespan.toFixed(2)} s; reference ${refspan.toFixed(2)} s).`];
    const rm = median(rp), tm = median(tp), rs = rp.map(v => 12 * Math.log2(v / rm)), ts = tp.map(v => 12 * Math.log2(v / tm));
    const dev = ri.map((r, k) => ts[ti[k]] - rs[r]), parts = [];
    ['start', 'middle', 'end'].forEach((name, part) => {
      const mask = ri.map((r, k) => voiced[k] && Math.min(2, Math.floor(3 * (a.t[r] - a.t[0]) / refspan)) === part);
      if (Math.min(uniq(ri, mask), uniq(ti, mask)) >= 4) parts.push([name, median(dev.filter((_, k) => mask[k]))]);
    });
    if (parts.length) {
      const [name, diff] = parts.reduce((x, y) => Math.abs(y[1]) > Math.abs(x[1]) ? y : x);
      notes.push(Math.abs(diff) >= 2
        ? `Pitch: around the ${name}, your contour sits ${diff > 0 ? 'higher' : 'lower'} relative to your usual pitch than the reference does. Replay that part and trace its rise or fall.`
        : 'Pitch: the typical relative pitch level in the comparable phrase sections is within two semitones of the reference. Listen for shorter rises or drops that the section medians can miss.');
    } else notes.push('Pitch: too few matched voiced frames in each phrase section to localize a contour difference.');
    const hz = reference.spectrum.hz, hi = hz.map(h => h >= 2000 && h < 4500), lo = hz.map(h => h >= 300 && h < 1800);
    const bal = row => { let h = 0, nh = 0, l = 0, nl = 0; row.forEach((v, f) => { const p = 10 ** (v / 10); if (hi[f]) { h += p; nh++; } if (lo[f]) { l += p; nl++; } }); return 10 * Math.log10((h / nh) / (l / nl)); };
    const delta = median(ri.map((r, k) => voiced[k] ? bal(b.d[ti[k]]) - bal(a.d[r]) : NaN));
    notes.push(Math.abs(delta) >= 5
      ? `Spectrum: your matched voiced sounds have ${delta > 0 ? 'more' : 'less'} upper-band energy relative to the lower bands. Mic placement and voice timbre can also cause this difference.`
      : 'Spectrum: the typical balance of upper and lower bands is similar in matched voiced sounds. This alone cannot verify vowel or consonant accuracy.');
    return {feedback: notes};
  }

  window.Analysis = Object.freeze({analyze, compare, to16k});
})();
