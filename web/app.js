/* Hibiki controller. Everything runs in the browser: AudioLab (audio.js), Analysis (analysis.js),
   MouthGuide (mouth.js), Whisper in asr-worker.js, microphone capture in recorder-worklet.js. */
(() => {
  'use strict';
  const V = new URL(document.currentScript.src).search;   // ?v=<commit>, so files from one deploy load together
  const $ = s => document.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
  const fmt = t => { t = Math.max(0, t || 0); const m = Math.floor(t / 60), s = t - m * 60; return `${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`; };
  const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const MAX_TAKE = 30, COUNTDOWN = 3, PRE_ROLL = .3, MAX_IMPORT_BYTES = 100 * 1024 ** 2, MAX_IMPORT_SECONDS = 600;

  const S = {source: null, index: 0, tab: 'pitch', scale: 'hz', mouth: null, refCache: new Map(),
    rec: null, draft: null, takeCount: new Map(), db: null, dbError: null, view: 'studio'};

  let toastTimer;
  function toast(msg, ms = 6000) {
    const el = $('#toast'); el.textContent = msg; el.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, ms);
  }
  const mode = () => document.querySelector('input[name=mode]:checked').value;

  // ---------- storage (IndexedDB) ----------------------------------------
  function openDb() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error('this browser has no IndexedDB'));
      const req = indexedDB.open('hibiki', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('takes', {keyPath: 'id'}).createIndex('created', 'created');
        db.createObjectStore('sources', {keyPath: 'key'});
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('storage could not open'));
      req.onblocked = () => reject(new Error('storage is blocked by another Hibiki tab'));
    });
  }
  function store(name, rw, fn) {
    if (!S.db) return Promise.reject(new Error(S.dbError || 'Storage is unavailable.'));
    return new Promise((resolve, reject) => {
      const tx = S.db.transaction(name, rw), req = fn(tx.objectStore(name)); let out;
      if (req) req.onsuccess = () => { out = req.result; };
      tx.oncomplete = () => resolve(out);
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('Storage write failed.'));
    });
  }
  const allTakes = () => store('takes', 'readonly', os => os.getAll());
  async function refreshCount() {
    try { $('#savedCount').textContent = (await store('takes', 'readonly', os => os.count())) ?? 0; } catch { $('#savedCount').textContent = '–'; }
  }

  // ---------- source and phrases ------------------------------------------
  // ---------- one audio engine ----------------------------------------------
  // A single AudioContext plays everything (the phrase, your take, saved takes) straight from
  // decoded samples, and records the microphone. It is created on the first click and kept
  // running, so the output device never has to wake up again at the start of a clip.
  let ac = null, voice = null, playRaf = 0;
  function engine() {
    if (!ac) ac = new (window.AudioContext || window.webkitAudioContext)();
    if (ac.state !== 'running') ac.resume().catch(() => {});
    return ac;
  }
  const decode = async blob => engine().decodeAudioData(await blob.arrayBuffer());
  function toAudioBuffer(b) {
    if (window.AudioBuffer && b instanceof AudioBuffer) return b;
    const out = engine().createBuffer(1, b.length, b.sampleRate); out.copyToChannel(b.getChannelData(0), 0); return out;
  }
  // Play part of a buffer. Resolves when it ends or is stopped.
  function play(buffer, kind, offset = 0, duration = buffer.duration - offset, onStop = null) {
    stopVoice();
    const ctx = engine(), node = ctx.createBufferSource();
    node.buffer = buffer; node.connect(ctx.destination);
    const when = ctx.currentTime + .03;
    node.start(when, offset, duration);
    return new Promise(resolve => {
      voice = {node, kind, when, offset, resolve, onStop};
      node.onended = () => { if (voice?.node === node) stopVoice(); };
    });
  }
  function stopVoice() {
    const v = voice; if (!v) return; voice = null;
    v.node.onended = null; try { v.node.stop(); } catch { /* already stopped */ } v.node.disconnect();
    v.onStop?.(); v.resolve();
  }
  const voicePos = () => voice ? voice.offset + Math.max(0, ac.currentTime - voice.when) : null;

  async function setSource(rec, index = 0) {
    stopPlayback(); await stopRecording(true); clearDraft();
    const src = {...rec};
    S.source = src; S.refCache.clear(); S.index = Math.min(index, src.chunks.length - 1);
    if (!src.buffer) {
      try { src.buffer = await decode(src.blob); } catch (e) { toast(`Could not decode this audio: ${e.message}`); }
    }
    const how = src.segmenter && src.segmenter !== 'pauses' ? `transcribed with ${src.segmenter}` : 'split at pauses, no transcript';
    $('#sourceTitle').textContent = src.title;
    $('#sourceMeta').textContent = `${src.chunks.length} phrases · ${fmt(src.duration)} · ${how}`;
    $('#importBox').hidden = true; $('#practice').hidden = false;
    $('#chunkList').innerHTML = src.chunks.map((c, i) =>
      `<li><button data-i="${i}"${c.text ? ' lang="ja"' : ''}>${esc(c.text || `Phrase ${i + 1}`)}<span class="t">${(c.end - c.start).toFixed(1)} s</span></button></li>`).join('');
    select(S.index);
  }
  const chunk = () => S.source.chunks[S.index];

  function select(i) {
    if (!S.source || S.rec) return;
    stopPlayback(); clearDraft();
    S.index = Math.max(0, Math.min(S.source.chunks.length - 1, i));
    for (const b of document.querySelectorAll('#chunkList button')) b.classList.toggle('active', +b.dataset.i === S.index);
    document.querySelector('#chunkList button.active')?.scrollIntoView({block: 'nearest'});
    renderPhrase();
    $('#position').textContent = `Phrase ${S.index + 1} of ${S.source.chunks.length}`;
    S.mouth = null; updateButtons(); updateClock(chunk().start); drawWave(); renderLab();
  }

  // Phrase text. With word timings, each word lights up as playback passes it.
  function renderPhrase() {
    const c = chunk(), el = $('#phrase');
    if (c.words?.length) el.innerHTML = c.words.map(w => `<span class="w" data-s="${w.start}">${esc(w.text)}</span>`).join('');
    else if (c.text) el.innerHTML = `<span>${esc(c.text)}</span>`;
    else el.innerHTML = '<span class="sub">No transcript for this phrase.</span>';
    el.lang = c.text ? 'ja' : 'en';
    karaoke(null);
  }
  function karaoke(t) {
    const el = $('#phrase'); el.classList.toggle('karaoke', t != null);
    for (const w of el.querySelectorAll('.w')) w.classList.toggle('sung', t != null && t >= +w.dataset.s);
  }

  // ---------- playback ------------------------------------------------------
  function peaks(buffer, start, end, n) {
    const out = new Array(n).fill(0); if (!buffer) return out;
    const d = buffer.getChannelData(0), a = Math.floor(start * buffer.sampleRate), z = Math.min(d.length, Math.floor(end * buffer.sampleRate)), span = Math.max(1, (z - a) / n);
    for (let i = 0; i < n; i++) {
      const x = a + Math.floor(i * span), y = Math.min(z, a + Math.floor((i + 1) * span)), st = Math.max(1, Math.floor((y - x) / 400));
      let p = 0; for (let k = x; k < y; k += st) p = Math.max(p, Math.abs(d[k])); out[i] = p;
    }
    const m = Math.max(...out, 1e-6); return out.map(v => v / m);
  }
  let peakCache = {key: null, p: null};
  function drawWave(cursor = null) {
    const canvas = $('#wave'); if (!S.source || canvas.offsetParent === null) return;
    const [g, w, h] = canvasCtx(canvas), c = chunk(), n = Math.max(40, Math.floor(w / 3)), key = `${S.source.key}|${S.index}|${n}|${!!S.source.buffer}`;
    if (peakCache.key !== key) peakCache = {key, p: peaks(S.source.buffer, c.start, c.end, n)};
    const p = peakCache.p;
    const frac = cursor == null ? -1 : (cursor - c.start) / (c.end - c.start), bw = w / p.length;
    p.forEach((v, k) => {
      g.fillStyle = (k + .5) / p.length <= frac ? css('--ref') : css('--muted');
      const bh = Math.max(1, v * (h - 6)); g.fillRect(k * bw, (h - bh) / 2, Math.max(1, bw - 1), bh);
    });
  }
  function updateClock(t) { const c = chunk(); $('#clock').textContent = `${fmt(t - c.start)} / ${fmt(c.end - c.start)}`; }
  function playChunk() {
    const c = chunk();
    if (!S.source.buffer) { toast('This audio could not be decoded, so it can’t be played.'); return Promise.resolve(); }
    const done = play(S.source.buffer, 'ref', c.start, c.end - c.start, () => {
      cancelAnimationFrame(playRaf); $('#play').textContent = 'Play';
      if (S.source) { updateClock(chunk().start); drawWave(); karaoke(null); }
    });
    $('#play').textContent = 'Stop';
    const tick = () => {
      if (voice?.kind !== 'ref') return;
      const t = voicePos(); updateClock(t); drawWave(t); karaoke(t);
      playRaf = requestAnimationFrame(tick);
    };
    tick();
    return done;
  }
  const stopPlayback = () => { if (voice?.kind === 'ref') stopVoice(); };
  const playing = () => voice?.kind === 'ref';

  // ---------- recording -------------------------------------------------------
  // Raw samples are captured with an AudioWorklet and saved as WAV. This avoids
  // MediaRecorder codecs, which can produce garbled or empty clips in some browsers.
  function micError(e) {
    if (!window.isSecureContext) return 'Recording needs a secure (https) page.';
    switch (e?.name) {
      case 'NotAllowedError': case 'SecurityError':
        return 'Microphone access was blocked. Allow it in the browser’s site settings (and on a Mac, System Settings → Privacy & Security → Microphone), then try again.';
      case 'NotFoundError': case 'OverconstrainedError': return 'No microphone was found.';
      case 'NotReadableError': case 'AbortError': return 'The microphone is in use by another app or unavailable.';
      default: return `The microphone could not start${e?.message ? `: ${e.message}` : '.'}`;
    }
  }
  const SILENT_MIC = 'The browser is receiving pure silence from the microphone. On a Mac: System Settings → Privacy & Security → Microphone → allow your browser (then restart it), and check System Settings → Sound → Input for the right device and level.';

  let workletReady = null;
  async function startRecording() {
    if (S.rec || !S.source) return;
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) return showError(micError({name: 'Unsupported', message: 'this browser cannot record audio here'}));
    stopVoice(); clearDraft();
    const rec = {mode: mode(), blocks: [], pre: [], level: 0, peak: 0, anyNonZero: false, capturing: false};
    S.rec = rec;
    let ctx;
    try { ctx = engine(); } catch (e) { S.rec = null; return showError(`Audio could not start: ${e.message}`); }
    renderRec('Waiting for microphone permission…'); updateButtons();
    try {
      // Raw microphone signal: no echo cancellation, noise suppression or automatic gain.
      rec.stream = await navigator.mediaDevices.getUserMedia({audio: {echoCancellation: false, noiseSuppression: false, autoGainControl: false}});
      workletReady ||= ctx.audioWorklet.addModule(`recorder-worklet.js${V}`).catch(e => { workletReady = null; throw e; });
      await workletReady;
      await ctx.resume();
    } catch (e) { release(rec); if (S.rec === rec) S.rec = null; return showError(micError(e)); }
    if (S.rec !== rec) return release(rec);
    rec.rate = ctx.sampleRate;
    // Mic → recorder. The recorder's output goes nowhere audible; it only has to be pulled.
    const src = ctx.createMediaStreamSource(rec.stream), node = new AudioWorkletNode(ctx, 'hibiki-recorder'), mute = ctx.createGain();
    mute.gain.value = 0; src.connect(node).connect(mute).connect(ctx.destination);
    Object.assign(rec, {src, node, mute});
    node.port.onmessage = e => {
      const b = e.data; let p = 0;
      for (let i = 0; i < b.length; i++) { const v = Math.abs(b[i]); if (v > p) p = v; }
      rec.level = Math.max(p, rec.level * .85); if (p > 0) rec.anyNonZero = true;
      if (rec.capturing) { rec.blocks.push(b); rec.peak = Math.max(rec.peak, p); }
      else { rec.pre.push(b); while (rec.pre.length > Math.ceil(PRE_ROLL * rec.rate / b.length)) rec.pre.shift(); }
    };
    const meter = () => {
      if (S.rec !== rec) return;
      const bar = $('#meterBar'); if (bar) bar.style.width = `${Math.min(100, Math.sqrt(rec.level) * 120)}%`;
      const t = $('#recTime'); if (t && rec.started) t.textContent = fmt((performance.now() - rec.started) / 1000);
      rec.raf = requestAnimationFrame(meter);
    };
    meter();
    for (let n = COUNTDOWN; n > 0; n--) {
      if (S.rec !== rec) return;
      renderRec(null, n); updateButtons(); await sleep(1000);
    }
    if (S.rec !== rec) return;
    rec.blocks = rec.pre; rec.pre = [];   // keep ~0.3 s from before “go” so an early start isn't cut off
    rec.capturing = true; rec.started = performance.now();
    renderRec(); updateButtons();
    rec.limit = setTimeout(() => stopRecording(), MAX_TAKE * 1000);
    rec.silenceCheck = setTimeout(() => { if (S.rec === rec && !rec.anyNonZero) { rec.silent = true; renderRec(); } }, 1200);
    if (rec.mode === 'along') {
      await playChunk();
      if (S.rec === rec && !rec.stopping) rec.tail = setTimeout(() => stopRecording(), 700);
    }
  }
  function release(rec) {
    clearTimeout(rec.limit); clearTimeout(rec.tail); clearTimeout(rec.silenceCheck); cancelAnimationFrame(rec.raf);
    if (rec.node) { rec.node.port.onmessage = null; rec.node.disconnect(); }
    rec.src?.disconnect(); rec.mute?.disconnect();
    rec.stream?.getTracks().forEach(t => t.stop());
  }
  async function stopRecording(discard = false) {
    const rec = S.rec; if (!rec || rec.stopping) return;
    rec.stopping = true;
    if (rec.mode === 'along') stopPlayback();
    if (rec.capturing && !discard) await sleep(150);   // let the last block arrive
    release(rec); S.rec = null; updateButtons();
    const n = rec.blocks.reduce((s, b) => s + b.length, 0);
    if (discard || !rec.capturing || !n) { renderDraft(); return; }
    const data = new Float32Array(n); let o = 0;
    for (const b of rec.blocks) { data.set(b, o); o += b.length; }
    const buffer = {sampleRate: rec.rate, length: n, duration: n / rec.rate, numberOfChannels: 1, getChannelData: () => data};
    await processTake({blob: AudioLab.wav(buffer), buffer, mode: rec.mode, silent: !rec.anyNonZero});
  }
  function updateButtons() {
    const r = S.rec, b = $('#record');
    b.textContent = !r ? 'Record' : r.capturing ? 'Stop' : 'Cancel';
    for (const id of ['#play', '#prev', '#next', '#importAgain']) $(id).disabled = !!r;
    if (!r && S.source) { $('#prev').disabled = S.index === 0; $('#next').disabled = S.index === S.source.chunks.length - 1; }
    for (const el of document.querySelectorAll('input[name=mode]')) el.disabled = !!r;
  }
  function renderRec(status, count) {
    const r = S.rec, d = $('#draft');
    const meter = '<span class="meter"><span id="meterBar"></span></span> <span class="muted">mic level</span>';
    const silent = r.silent ? `<p class="warn">${esc(SILENT_MIC)}</p>` : '';
    if (status) d.innerHTML = `<p>${esc(status)}</p>`;
    else if (count) d.innerHTML = `<div class="row"><span class="countdown">${count}</span><span>${r.mode === 'along' ? 'Get ready. The reference starts on “go”.' : 'Get ready to speak.'}</span></div><div class="row">${meter}</div>`;
    else d.innerHTML = `<div class="row"><b class="warn">● Recording</b> <span id="recTime">0:00.0</span> ${meter}</div>
      <p class="muted">${r.mode === 'along' ? 'Speak along with the reference. Stops by itself after the phrase.' : 'Say the phrase, then press Stop.'}</p>${silent}`;
  }
  function showError(msg) { updateButtons(); $('#draft').innerHTML = `<p class="warn" role="alert">${esc(msg)}</p>`; }

  // ---------- takes and analysis ------------------------------------------
  function clearDraft() {
    if (voice?.kind === 'take') stopVoice();
    S.draft = null; if (!S.rec) $('#draft').innerHTML = '';
  }
  async function processTake(take, saved = null) {
    const key = `${S.source.key}#${S.index}`, n = saved ? null : (S.takeCount.get(key) || 0) + 1;
    if (n) S.takeCount.set(key, n);
    const x = {blob: take.blob, buffer: take.buffer, mode: take.mode, n, chunkIndex: S.index,
      status: 'analyzing', saved: saved?.id || null, silent: take.silent};
    S.draft = x; renderDraft();
    if (!x.buffer) {
      try { x.buffer = await decode(x.blob); } catch (e) { x.status = 'error'; x.error = `This take could not be decoded (${e.message}).`; return renderDraft(); }
    }
    x.duration = x.buffer.duration;
    let peak = 0; const ch = x.buffer.getChannelData(0); for (let i = 0; i < ch.length; i += 2) peak = Math.max(peak, Math.abs(ch[i]));
    x.quiet = peak < .02; if (peak === 0) x.silent = true;
    if (saved?.analysis) Object.assign(x, {take: saved.analysis, ref: saved.refAnalysis, feedback: saved.feedback, status: 'ready'});
    else await analyze(x);
    if (S.draft === x) { renderDraft(); renderLab(); }
  }
  async function analyze(x) {
    if (!S.source.buffer) { x.status = 'error'; x.error = 'The reference audio could not be decoded, so the take can’t be compared.'; return; }
    const [ref, take] = await Promise.all([refAnalysis(x.chunkIndex), Analysis.analyze(x.buffer)]);
    Object.assign(x, {ref, take, feedback: Analysis.compare(ref, take).feedback, status: 'ready'});
  }
  function renderDraft() {
    const x = S.draft, d = $('#draft');
    if (S.rec) return;
    if (!x) { d.innerHTML = ''; return; }
    const title = x.saved ? 'Saved take' : `Take ${x.n}`;
    const info = [x.mode === 'along' ? 'shadow along' : 'solo', x.duration && `${x.duration.toFixed(1)} s`,
      x.take?.model].filter(Boolean).join(' · ');
    if (x.status === 'error') { d.innerHTML = `<p><b>${title}</b></p><p class="warn">${esc(x.error)}</p><div class="row"><button data-act="retake">Retake</button></div>`; return; }
    const warns = [x.silent ? SILENT_MIC : x.quiet ? 'Very little sound was recorded. Move closer to the microphone or raise the input level, then retake.' : null].filter(Boolean);
    d.innerHTML = `<div class="row"><b>${title}</b><span class="muted">${esc(info)}</span></div>
      ${warns.map(w => `<p class="warn">${esc(w)}</p>`).join('')}
      <div class="row"><button data-act="playtake">Play take</button>
        ${x.saved ? '<span class="muted">Saved</span>' : `<button data-act="keep" ${!S.db || x.status !== 'ready' ? 'disabled' : ''}>Keep</button>`}
        <button data-act="retake">Retake</button><button data-act="discard">${x.saved ? 'Close' : 'Discard'}</button></div>
      ${x.status === 'analyzing' ? '<p class="muted">Comparing with the reference…</p>' : ''}
      ${!S.db && !x.saved ? `<p class="muted">${esc(S.dbError)} Takes can’t be kept.</p>` : ''}`;
  }
  async function keepDraft() {
    const x = S.draft; if (!x || x.saved || x.status !== 'ready') return;
    const c = S.source.chunks[x.chunkIndex];
    const rec = {id: `take-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, created: Date.now(), sourceKey: S.source.key,
      sourceTitle: S.source.title, chunkIndex: x.chunkIndex, text: c.text || `Phrase ${x.chunkIndex + 1}`, mode: x.mode,
      blob: x.blob, duration: x.duration, analysis: x.take, refAnalysis: x.ref, feedback: x.feedback};
    try {
      await saveSource(S.source);
      await store('takes', 'readwrite', os => os.put(rec));
      navigator.storage?.persist?.().catch(() => {});
      x.saved = rec.id; renderDraft(); refreshCount();
    } catch (e) { toast(e.name === 'QuotaExceededError' ? 'Browser storage is full. Delete saved takes and try again.' : `Could not save: ${e.message}`); }
  }
  function saveSource(s) {
    return store('sources', 'readwrite', os => os.put({key: s.key, kind: s.kind, title: s.title, blob: s.blob, chunks: s.chunks,
      duration: s.duration, segmenter: s.segmenter, created: s.created}));
  }
  function playTake() {
    const x = S.draft; if (!x?.buffer) return;
    if (voice?.kind === 'take') return stopVoice();
    const label = t => { const b = document.querySelector('[data-act="playtake"]'); if (b) b.textContent = t; };
    x.audioBuffer ||= toAudioBuffer(x.buffer);
    play(x.audioBuffer, 'take', 0, undefined, () => label('Play take'));
    label('Stop');
  }

  // ---------- analysis views --------------------------------------------------
  // Reference analysis per phrase, computed once (promise cached).
  function refAnalysis(i = S.index) {
    if (!S.refCache.has(i)) {
      const c = S.source.chunks[i];
      S.refCache.set(i, Analysis.analyze(S.source.buffer, c.start, c.end));
    }
    return S.refCache.get(i);
  }
  async function renderLab() {
    for (const t of document.querySelectorAll('.tabs .tab')) t.classList.toggle('active', t.dataset.tab === S.tab);
    const box = $('#labContent'); if (!S.source) return;
    if (S.tab === 'mouth') return renderMouth(box);
    if (!S.source.buffer) { box.innerHTML = '<p class="muted">The reference audio could not be decoded.</p>'; return; }
    const x = S.draft?.status === 'ready' && S.draft.chunkIndex === S.index ? S.draft : null, index = S.index, tab = S.tab;
    let ref = x?.ref;
    if (!ref) {
      const pending = refAnalysis();
      if (!box.querySelector('canvas')) box.innerHTML = '<p class="muted">Analyzing the reference…</p>';
      ref = await pending;
      if (S.index !== index || S.tab !== tab || (S.draft?.status === 'ready' && !x)) return;   // view changed meanwhile
    }
    const model = `Reference: ${esc(ref.model)}${x ? ` · Take: ${esc(x.take.model)}` : ''}`;
    const notes = x ? `<ul class="notes">${x.feedback.map(f => `<li>${esc(f)}</li>`).join('')}</ul>` : '<p class="muted">Record a take to compare.</p>';
    if (S.tab === 'pitch') {
      box.innerHTML = `<div class="row legend"><span class="r">━ reference</span>${x ? '<span class="k">╍ your take</span>' : ''}
        <span class="right"><button data-scale="hz" ${S.scale === 'hz' ? 'disabled' : ''}>Hz</button> <button data-scale="rel" ${S.scale === 'rel' ? 'disabled' : ''}>Relative</button></span></div>
        <canvas class="chart" id="pitchCanvas"></canvas>
        <p class="muted">${S.scale === 'hz' ? 'Pitch in Hz (log scale).' : 'Semitones from each speaker’s median, so different voices line up.'} Gaps are unvoiced sounds. ${model}</p>${notes}`;
      drawPitch(ref, x?.take);
    } else {
      box.innerHTML = `<p class="muted">Reference</p><canvas class="spec" id="specRef"></canvas>
        ${x ? '<p class="muted">Your take</p><canvas class="spec" id="specTake"></canvas>' : ''}
        <p class="muted">Log-mel spectrogram, same time and frequency scale for both; darker is louder relative to each clip’s peak. ${model}</p>${notes}`;
      const dur = Math.max(ref.duration, x?.take.duration || 0);
      drawSpec($('#specRef'), ref, dur); if (x) drawSpec($('#specTake'), x.take, dur);
    }
  }
  const tickStep = (dur, px) => [.1, .25, .5, 1, 2, 5, 10, 30, 60].find(st => px * st / dur >= 48) || 60;
  function canvasCtx(canvas) {
    const box = canvas.getBoundingClientRect(), dpr = devicePixelRatio || 1;
    canvas.width = Math.round(box.width * dpr); canvas.height = Math.round(box.height * dpr);
    const g = canvas.getContext('2d'); g.scale(dpr, dpr); return [g, box.width, box.height];
  }
  function drawPitch(ref, take) {
    const canvas = $('#pitchCanvas'); if (!canvas) return;
    const [g, W, H] = canvasCtx(canvas), L = 44, R = 6, T = 6, B = 20, pw = W - L - R, ph = H - T - B, rel = S.scale === 'rel';
    const med = a => { const v = a.pitch.map(p => p[1]).filter(Number.isFinite).sort((p, q) => p - q); return v.length ? v[v.length >> 1] : null; };
    // Single-frame blips are tracker noise, not intonation: hide voiced runs shorter than 3 frames.
    const clean = pts => pts.map(([t, f], i) => {
      if (f == null) return [t, null];
      let a = i, z = i; while (a > 0 && pts[a - 1][1] != null) a--; while (z < pts.length - 1 && pts[z + 1][1] != null) z++;
      return [t, z - a + 1 < 3 ? null : f];
    });
    const series = [ref, take].filter(Boolean).map(a => { const p = clean(a.pitch), m = med({pitch: p}); return p.map(([t, f]) => [t, f == null ? null : rel ? 12 * Math.log2(f / m) : Math.log2(f)]); });
    const vals = series.flat().map(p => p[1]).filter(v => v != null), dur = Math.max(ref.duration, take?.duration || 0);
    let lo, hi;
    if (rel) { const m = Math.max(6, ...vals.map(Math.abs)); lo = -Math.ceil(m / 2) * 2; hi = -lo; }
    else if (vals.length) { lo = Math.min(...vals) - .15; hi = Math.max(...vals) + .15; } else { lo = Math.log2(80); hi = Math.log2(400); }
    const X = t => L + t / dur * pw, Y = v => T + (1 - (v - lo) / (hi - lo)) * ph;
    g.font = '11px system-ui'; g.textBaseline = 'middle'; g.lineWidth = 1;
    const ticks = rel ? Array.from({length: 13}, (_, i) => -24 + i * 4).filter(v => v >= lo && v <= hi)
      : [60, 80, 100, 150, 200, 250, 300, 400, 500, 700].map(Math.log2).filter(v => v >= lo && v <= hi);
    for (const v of ticks) {
      g.fillStyle = css('--line'); g.fillRect(L, Y(v), pw, 1);
      g.fillStyle = css('--muted'); g.textAlign = 'right'; g.fillText(rel ? `${v > 0 ? '+' : ''}${v} st` : `${Math.round(2 ** v)} Hz`, L - 4, Y(v));
    }
    g.textAlign = 'center'; g.textBaseline = 'top';
    for (let t = 0, st = tickStep(dur, pw); t <= dur + 1e-6; t += st) g.fillText(`${+t.toFixed(2)} s`, X(t), H - B + 4);
    const colors = [css('--ref'), css('--take')];
    series.forEach((pts, k) => {
      g.strokeStyle = colors[k]; g.fillStyle = colors[k]; g.lineWidth = 2; g.setLineDash(k ? [5, 3] : []);
      let prev = null; g.beginPath();
      for (const [t, v] of pts) {
        if (v == null) { prev = null; continue; }
        if (prev != null && t - prev < .06) g.lineTo(X(t), Y(v)); else { g.moveTo(X(t), Y(v)); g.fillRect(X(t) - 1, Y(v) - 1, 2, 2); }
        prev = t;
      }
      g.stroke();
    });
    g.setLineDash([]);
  }
  function drawSpec(canvas, a, dur) {
    const [g, W, H] = canvasCtx(canvas), L = 44, B = 14, pw = W - L, ph = H - B, {time, hz, db} = a.spectrum, bands = hz.length, frames = time.length;
    const img = new ImageData(Math.max(1, frames), bands);
    for (let f = 0; f < bands; f++) for (let t = 0; t < frames; t++) {
      const v = Math.round(255 * Math.max(0, Math.min(1, (db[f][t] + 80) / 80)) ** 1.3), o = ((bands - 1 - f) * frames + t) * 4;
      img.data[o] = img.data[o + 1] = img.data[o + 2] = 255 - v; img.data[o + 3] = 255;
    }
    const off = document.createElement('canvas'); off.width = img.width; off.height = img.height; off.getContext('2d').putImageData(img, 0, 0);
    g.fillStyle = '#fff'; g.fillRect(L, 0, pw, ph);
    g.imageSmoothingEnabled = frames < pw; g.drawImage(off, L, 0, pw * a.duration / dur, ph);
    g.font = '10px system-ui'; g.fillStyle = css('--muted'); g.textAlign = 'right'; g.textBaseline = 'middle';
    for (const k of [250, 1000, 2000, 4000]) {
      let i = 0; for (let j = 0; j < bands; j++) if (Math.abs(hz[j] - k) < Math.abs(hz[i] - k)) i = j;
      g.fillText(k < 1000 ? `${k} Hz` : `${k / 1000} kHz`, L - 4, ph * (1 - (i + .5) / bands));
    }
    g.textAlign = 'center'; g.textBaseline = 'top';
    for (let t = 0, st = tickStep(dur, pw); t <= dur + 1e-6; t += st) g.fillText(`${+t.toFixed(2)} s`, Math.min(W - 14, L + t / dur * pw), ph + 2);
  }
  function renderMouth(box) {
    const c = chunk(), M = MouthGuide, readable = M.canRead(c.text), hits = readable ? M.forKana(c.text) : [];
    const inPhrase = new Map(hits.map(h => [h.id, h.examples]));
    if (!S.mouth || !M.sounds[S.mouth]) S.mouth = hits[0]?.id || 'a';
    const s = M.sounds[S.mouth], ex = inPhrase.get(S.mouth);
    box.innerHTML = `<p class="muted">Diagrams of target mouth shapes. Your mouth is not measured.${readable ? ' Bold sounds occur in this phrase.' : ''}</p>
      <div class="mouthSelect">${M.order.map(id => `<button data-sound="${id}" lang="ja" class="${id === S.mouth ? 'active' : ''}${inPhrase.has(id) ? ' inphrase' : ''}">${M.sounds[id].kana}</button>`).join('')}</div>
      <div class="mouthDiagram">${M.render(S.mouth)}<p><b>${esc(s.title)}</b><br>${esc(s.tip)}${ex ? `<br><span class="muted">In this phrase: <span lang="ja">${ex.map(esc).join('、')}</span></span>` : ''}</p></div>
      <p class="muted">Left: lips from the front. Right: side view, facing left.</p>`;
  }

  // ---------- saved takes --------------------------------------------------
  function stopLib() { if (voice?.kind === 'lib') stopVoice(); }
  async function showView(view) {
    S.view = view; stopLib();
    $('#studio').hidden = view !== 'studio'; $('#library').hidden = view !== 'library';
    $('#studioNav').classList.toggle('active', view === 'studio'); $('#libraryNav').classList.toggle('active', view === 'library');
    if (view === 'studio') { drawWave(); renderLab(); return; }
    stopVoice();
    const lib = $('#library');
    if (!S.db) { lib.innerHTML = `<p>${esc(S.dbError)} Saved takes need browser storage, which may be off in private windows.</p>`; return; }
    let takes; try { takes = (await allTakes()).sort((a, b) => b.created - a.created); } catch (e) { lib.innerHTML = `<p class="warn">Could not read storage: ${esc(e.message)}</p>`; return; }
    lib.innerHTML = takes.length ? takes.map(t => `<div class="libraryRow" data-id="${t.id}"><div class="grow"><span lang="ja">${esc(t.text)}</span><br>
        <span class="muted">${esc(t.sourceTitle)} · phrase ${t.chunkIndex + 1} · ${t.mode === 'along' ? 'shadow along' : 'solo'} · ${(t.duration || 0).toFixed(1)} s · ${new Date(t.created).toLocaleString()}</span></div>
        <button data-lplay>Play</button><button data-lopen>Open</button><button data-ldel>Delete</button></div>`).join('')
      : '<p class="muted">No saved takes yet.</p>';
  }
  async function libraryAction(e) {
    const row = e.target.closest('.libraryRow'), btn = e.target.closest('button'); if (!row || !btn) return;
    const take = await store('takes', 'readonly', os => os.get(row.dataset.id)).catch(() => null);
    if (!take) return toast('That take is no longer stored.');
    if (btn.hasAttribute('data-lplay')) {
      const same = voice?.kind === 'lib' && voice.id === take.id; stopVoice(); if (same) return;
      let buf; try { buf = await decode(take.blob); } catch (err) { return toast(`This take could not be played (${err.message}).`); }
      play(buf, 'lib', 0, undefined, () => { for (const b of document.querySelectorAll('[data-lplay]')) b.textContent = 'Play'; });
      voice.id = take.id; btn.textContent = 'Stop';
    } else if (btn.hasAttribute('data-ldel')) {
      if (!confirm('Delete this take?')) return;
      await store('takes', 'readwrite', os => os.delete(take.id)).catch(err => toast(`Delete failed: ${err.message}`));
      refreshCount(); showView('library');
    } else {
      try {
        if (S.source?.key !== take.sourceKey) {
          const src = await store('sources', 'readonly', os => os.get(take.sourceKey));
          if (!src) throw new Error('The recording this take belongs to is no longer stored. You can still play the take.');
          await setSource(src, take.chunkIndex);
        } else select(take.chunkIndex);
        showView('studio'); await processTake({blob: take.blob, mode: take.mode}, take);
      } catch (err) { toast(err.message); }
    }
  }

  // ---------- import ------------------------------------------------------
  function importStatus(msg, busy = false, skippable = false) {
    $('#importStatus').textContent = msg || '';
    $('#upload').disabled = busy; $('#skipAsr').hidden = !skippable;
  }
  async function finishImport(r, blob, buffer) {
    const rec = {key: `import:${Date.now()}`, kind: 'upload', title: r.title, blob, buffer, chunks: r.chunks,
      duration: r.duration, segmenter: r.segmenter, created: Date.now()};
    await setSource(rec, 0);
    importStatus('');
    if (r.note) toast(r.note, 12000);
    if (S.db) saveSource(rec).then(pruneSources).catch(() => toast('Imported, but it could not be stored for next time.'));
  }
  async function pruneSources() {
    const [sources, takes] = await Promise.all([store('sources', 'readonly', os => os.getAll()), allTakes()]);
    const used = new Set(takes.map(t => t.sourceKey));
    const spare = sources.filter(s => !used.has(s.key)).sort((a, b) => b.created - a.created).slice(3);
    if (spare.length) await store('sources', 'readwrite', os => { spare.forEach(s => os.delete(s.key)); });
  }

  // Whisper runs in a worker. Audio goes in as windows under 30 s, cut at pauses.
  let asrWorker = null, asrJob = 0, skipAsr = null;
  function transcribe(windows, onStatus) {
    const job = ++asrJob;
    asrWorker ||= new Worker(`asr-worker.js${V}`, {type: 'module'});
    return new Promise((resolve, reject) => {
      const files = new Map();
      skipAsr = () => { asrWorker.terminate(); asrWorker = null; resolve(null); };
      asrWorker.onerror = e => { asrWorker = null; reject(new Error(e.message || 'the transcription worker failed to start')); };
      asrWorker.onmessage = ({data: m}) => {
        if (m.job !== job) return;
        if (m.type === 'loading') onStatus(`Loading ${m.label}…`);
        else if (m.type === 'download') {
          files.set(m.file, [m.loaded || 0, m.total || 0]);
          let a = 0, z = 0; for (const [l, t] of files.values()) { a += l; z += t; }
          onStatus(`Downloading the transcription model (first time only): ${(a / 1048576).toFixed(0)} of ${(z / 1048576).toFixed(0)} MB`);
        } else if (m.type === 'ready') onStatus(`Transcribing with ${m.label}…`);
        else if (m.type === 'step') onStatus(`Transcribing… ${m.done} of ${m.total} sections`);
        else if (m.type === 'done') resolve(m);
        else if (m.type === 'error') reject(new Error(m.message));
      };
      asrWorker.postMessage({job, windows}, windows.map(w => w.audio.buffer));
    }).finally(() => { skipAsr = null; });
  }
  // Group pause-split chunks into windows of at most 28 s.
  function windowsFor(chunks, y16) {
    const out = []; let cur = null;
    for (const c of chunks) {
      if (cur && c.end - cur.start <= 28) cur.end = c.end; else { cur = {start: c.start, end: c.end}; out.push(cur); }
    }
    return out.map(w => ({offset: w.start, audio: y16.slice(Math.floor(w.start * 16000), Math.ceil(w.end * 16000))}));
  }
  // Words → practice phrases: break at sentence ends, pauses over 0.45 s, or 8 s.
  function phrasesFromWords(words, duration) {
    const rows = []; let run = [];
    const flush = () => {
      const text = run.map(w => w.text).join('').trim();
      if (text) rows.push({start: run[0].start, end: run.at(-1).end, text,
        words: run.filter(w => w.text.trim()).map(w => ({text: w.text.trim(), start: +w.start.toFixed(3), end: +w.end.toFixed(3)}))});
      run = [];
    };
    for (const w of [...words].sort((a, b) => a.start - b.start)) {
      const t0 = Math.max(w.start, rows.at(-1)?.end ?? 0, run.at(-1)?.end ?? 0), t1 = Math.min(duration, w.end);
      if (!w.text.trim() || t1 <= t0) continue;
      if (run.length && (t1 - run[0].start > 8 || t0 - run.at(-1).end > .45)) flush();
      run.push({text: w.text, start: t0, end: t1});
      if (/[。！？!?]\s*$/.test(w.text)) flush();
    }
    if (run.length) flush();
    rows.forEach((r, i) => {   // small playback margins so onsets and final morae aren't clipped
      r.start = +Math.max(i ? rows[i - 1].end : 0, r.start - .12).toFixed(3);
      r.end = +Math.min(i + 1 < rows.length ? rows[i + 1].start : duration, r.end + .15).toFixed(3);
    });
    return rows;
  }
  async function importFile(file) {
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) return importStatus('That file is larger than 100 MB.');
    const title = file.name.replace(/\.[^.]{1,5}$/, '');
    let buffer, pauses;
    try {
      importStatus('Decoding…', true);
      buffer = await decode(file);
      if (buffer.duration > MAX_IMPORT_SECONDS) throw new Error('use audio no longer than 10 minutes');
      pauses = AudioLab.split(buffer);
      if (!pauses.length) throw new Error('no speech was found');
    } catch (e) { return importStatus(`Could not import this file: ${e.message}. Try WAV, MP3, M4A or MP4.`); }
    const blob = AudioLab.wav(buffer);
    let chunks = pauses, segmenter = 'pauses', note = null;
    try {
      importStatus('Preparing transcription…', true, true);
      const y16 = await Analysis.to16k(buffer);
      const r = await transcribe(windowsFor(pauses, y16), msg => importStatus(msg, true, true));
      if (r) {
        const rows = phrasesFromWords(r.words, buffer.duration);
        if (rows.length) { chunks = rows; segmenter = r.label; } else note = 'Whisper found no Japanese speech, so the audio was split at pauses without a transcript.';
      }
    } catch (e) { note = `No transcript: ${e.message} The audio was split at pauses instead.`; }
    await finishImport({title, duration: buffer.duration, chunks, segmenter, note}, blob, buffer);
  }

  // ---------- wiring --------------------------------------------------------
  function wire() {
    // Start the audio engine on the first click or key press, so it is warm before anything plays.
    for (const ev of ['pointerdown', 'keydown']) addEventListener(ev, () => { try { engine(); } catch { /* no Web Audio */ } }, true);
    $('#play').onclick = () => (playing() ? stopPlayback() : playChunk());
    $('#record').onclick = () => (!S.rec ? startRecording() : S.rec.capturing ? stopRecording() : stopRecording(true));
    $('#prev').onclick = () => select(S.index - 1); $('#next').onclick = () => select(S.index + 1);
    $('#chunkList').onclick = e => { const b = e.target.closest('button'); if (b) select(+b.dataset.i); };
    $('#draft').onclick = e => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'playtake') playTake(); else if (act === 'keep') keepDraft(); else if (act === 'retake') startRecording(); else if (act === 'discard') clearDraft();
    };
    document.querySelector('.tabs').onclick = e => { const t = e.target.closest('.tab'); if (t) { S.tab = t.dataset.tab; renderLab(); } };
    $('#labContent').onclick = e => {
      const sc = e.target.closest('[data-scale]'), snd = e.target.closest('[data-sound]');
      if (sc) { S.scale = sc.dataset.scale; renderLab(); } if (snd) { S.mouth = snd.dataset.sound; renderLab(); }
    };
    $('#studioNav').onclick = () => showView('studio'); $('#libraryNav').onclick = () => showView('library');
    $('#library').onclick = libraryAction;
    $('#importAgain').onclick = () => { $('#importBox').hidden = !$('#importBox').hidden; };
    $('#upload').onchange = e => { const f = e.target.files[0]; e.target.value = ''; importFile(f); };
    $('#skipAsr').onclick = () => skipAsr?.();
    let raf = 0;
    new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { if (S.source && S.view === 'studio') { drawWave(playing() ? voicePos() : null); if (S.tab !== 'mouth') renderLab(); } }); }).observe($('main'));
    document.addEventListener('keydown', e => {
      if (e.target.closest('input, select, textarea') || e.metaKey || e.ctrlKey || e.altKey || S.view !== 'studio' || !S.source) return;
      if (e.key === ' ' && !e.target.closest('button')) { e.preventDefault(); $('#play').click(); }
      else if (e.key === 'r' || e.key === 'R') $('#record').click();
      else if (e.key === 'ArrowLeft') select(S.index - 1);
      else if (e.key === 'ArrowRight') select(S.index + 1);
    });
    addEventListener('pagehide', () => { if (S.rec) release(S.rec); });
  }

  async function init() {
    wire();
    try { S.db = await openDb(); } catch (e) { S.dbError = `Browser storage is unavailable (${e.message}).`; }
    refreshCount();
    importStatus('');
    if (!window.isSecureContext) toast('Recording needs a secure (https) page. Playback still works.');
    // Reopen the most recent import, if any.
    if (S.db) {
      try {
        const last = (await store('sources', 'readonly', os => os.getAll())).sort((a, b) => b.created - a.created)[0];
        if (last) await setSource(last);
      } catch { /* start empty */ }
    }
  }
  init();
})();
