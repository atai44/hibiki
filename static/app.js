/* Hibiki studio controller. Depends on AudioLab (browser-audio.js), Icons, MouthGuide. */
(() => {
  'use strict';
  const $ = s => document.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const fmt = t => { t = Math.max(0, t || 0); const m = Math.floor(t / 60), s = t - m * 60; return `${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`; };
  const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const MAX_TAKE = 30, MAX_IMPORT_BYTES = 100 * 1024 ** 2, MAX_IMPORT_SECONDS = 600;
  const DEMO_KEY = 'demo:cafe';

  const S = {
    caps: null, source: null, index: 0, mode: 'along', tab: 'pitch', scale: 'hz', mouth: null,
    refCache: new Map(), rec: null, draft: null, takeCount: new Map(), db: null, dbError: null, view: 'studio',
  };

  // ---------- UI helpers -------------------------------------------------
  let toastTimer;
  function toast(message, ms = 5200) {
    const el = $('#toast'); el.textContent = message; el.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, ms);
  }
  function button(icon, label, cls = 'outline', attrs = '') {
    return `<button class="${cls}" ${attrs}>${icon ? `<i data-i="${icon}"></i>` : ''}${esc(label)}</button>`;
  }
  async function api(path, opts = {}) {
    let res;
    try { res = await fetch(path, opts); } catch { throw new Error('The local Hibiki server is not reachable. Is server.py still running?'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || `Server error ${res.status}`), {status: res.status});
    return data;
  }

  // ---------- IndexedDB --------------------------------------------------
  function openDb() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error('This browser has no IndexedDB.'));
      const req = indexedDB.open('hibiki', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('takes', {keyPath: 'id'}).createIndex('created', 'created');
        db.createObjectStore('sources', {keyPath: 'key'});
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Storage could not open.'));
      req.onblocked = () => reject(new Error('Storage is blocked by another Hibiki tab.'));
    });
  }
  function store(name, mode, fn) {
    if (!S.db) return Promise.reject(new Error(S.dbError || 'Storage is unavailable.'));
    return new Promise((resolve, reject) => {
      const tx = S.db.transaction(name, mode), os = tx.objectStore(name);
      let out; const req = fn(os); if (req) req.onsuccess = () => { out = req.result; };
      tx.oncomplete = () => resolve(out);
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('Storage write failed.'));
    });
  }
  const allTakes = () => store('takes', 'readonly', os => os.getAll());
  async function refreshCount() {
    try { $('#savedCount').textContent = (await store('takes', 'readonly', os => os.count())) ?? 0; }
    catch { $('#savedCount').textContent = '–'; }
  }

  // ---------- source & chunks -------------------------------------------
  const audio = new Audio(); audio.preload = 'auto';
  const takeAudio = new Audio();
  let playEnd = null, playRaf = 0, playResolve = null;

  async function setSource(src, index = 0) {
    stopPlayback(); await stopRecording(true); clearDraft();
    if (S.source?.ownUrl) URL.revokeObjectURL(S.source.audioUrl);
    S.source = src; S.refCache.clear(); S.index = Math.min(index, src.chunks.length - 1);
    audio.src = src.audioUrl;
    $('#sourceTag').textContent = src.tag;
    $('#sourceTitle').textContent = src.title;
    $('#sourceMeta').textContent = src.meta;
    $('#sourceNote').innerHTML = src.note || '';
    $('#chunkCount').textContent = src.chunks.length;
    if (!src.buffer) {
      try { src.buffer = await AudioLab.decode(src.blob); }
      catch (e) { toast(`Could not decode the source audio: ${e.message}`); }
    }
    renderChunks(); select(S.index);
  }

  async function loadDemo(index = 0) {
    const lesson = JSON.parse($('#demoData').textContent);
    const [blob, analyses] = await Promise.all([
      fetch('/static/demo/lesson.wav').then(r => { if (!r.ok) throw new Error('lesson audio missing'); return r.blob(); }),
      fetch('/static/demo/analyses.json').then(r => r.ok ? r.json() : null).catch(() => null),
    ]);
    const total = lesson.chunks.at(-1).end;
    await setSource({
      key: DEMO_KEY, kind: 'demo', tag: 'STARTER LESSON', title: lesson.title, blob,
      audioUrl: URL.createObjectURL(blob), ownUrl: true, chunks: lesson.chunks, analyses,
      meta: `${lesson.chunks.length} phrases · ${fmt(total)} · ${lesson.voice}`,
      note: 'Synthesized with Open JTalk and HTS Voice “Mei” © 2009–2013 Nagoya Institute of Technology, '
        + '<a href="https://creativecommons.org/licenses/by/3.0/" target="_blank" rel="noopener">CC BY 3.0</a>. '
        + 'Lesson audio under the same license; the voice’s authors do not endorse it. '
        + '<a href="/static/demo/CREDITS.md" target="_blank">Credits</a>',
    }, index);
  }

  function importedSource(rec) {
    const url = URL.createObjectURL(rec.blob);
    const how = rec.segmenter === 'whisper' ? 'Phrases and text from Whisper (predicted)' :
      rec.segmenter === 'browser' ? 'Split by pauses in this browser' : 'Split by pauses on the local server';
    return {
      key: rec.key, kind: rec.kind, tag: rec.kind === 'link' ? 'VIDEO IMPORT' : 'UPLOAD', title: rec.title, blob: rec.blob,
      audioUrl: url, ownUrl: true, chunks: rec.chunks, buffer: rec.buffer,
      meta: `${rec.chunks.length} phrases · ${fmt(rec.duration)} · ${how}`,
      note: 'Imported for personal practice. Phrase boundaries are approximate; use speech you have permission to use.',
    };
  }

  function chunkLabel(c, i) { return c.text || `Phrase ${i + 1}`; }
  function peaks(buffer, start, end, n) {
    const out = new Array(n).fill(0); if (!buffer) return out;
    const data = buffer.getChannelData(0), a = Math.floor(start * buffer.sampleRate), z = Math.min(data.length, Math.floor(end * buffer.sampleRate));
    const span = Math.max(1, (z - a) / n);
    for (let i = 0; i < n; i++) {
      const x = a + Math.floor(i * span), y = Math.min(z, a + Math.floor((i + 1) * span)), step = Math.max(1, Math.floor((y - x) / 400));
      let p = 0; for (let k = x; k < y; k += step) p = Math.max(p, Math.abs(data[k])); out[i] = p;
    }
    const m = Math.max(...out, 1e-6); return out.map(v => v / m);
  }
  function renderChunks() {
    const src = S.source;
    $('#chunkList').innerHTML = src.chunks.map((c, i) => {
      const bars = peaks(src.buffer, c.start, c.end, 10).map((v, k) => `<rect x="${k * 4}" y="${9 - v * 8}" width="2.4" height="${Math.max(1, v * 16)}" rx="1"/>`).join('');
      return `<button class="chunk" data-i="${i}" aria-label="Phrase ${i + 1}"><span class="num">${String(i + 1).padStart(2, '0')}</span>
        <span class="chunkBody"><b ${c.text ? 'lang="ja"' : ''}>${esc(chunkLabel(c, i))}</b><small>${esc(c.romaji || `${fmt(c.start)} – ${fmt(c.end)}`)}</small></span>
        <svg class="miniwave" width="40" height="18" viewBox="0 0 40 18" fill="currentColor" aria-hidden="true">${bars}</svg></button>`;
    }).join('');
  }

  function select(i) {
    const src = S.source; if (!src || S.rec) return;
    stopPlayback(); clearDraft();
    S.index = Math.max(0, Math.min(src.chunks.length - 1, i));
    const c = src.chunks[S.index];
    for (const el of document.querySelectorAll('.chunk')) el.classList.toggle('active', +el.dataset.i === S.index);
    document.querySelector('.chunk.active')?.scrollIntoView({block: 'nearest', inline: 'nearest'});
    const phrase = $('#phrase'); phrase.textContent = chunkLabel(c, S.index);
    phrase.lang = c.text ? 'ja' : 'en'; phrase.classList.toggle('untitled', !c.text);
    $('#roman').textContent = c.romaji || (c.text ? '' : 'No transcript · listen and echo the sound');
    $('#translation').textContent = c.translation || '';
    $('#position').textContent = `${S.index + 1} / ${src.chunks.length}`;
    $('#prev').disabled = S.index === 0; $('#next').disabled = S.index === src.chunks.length - 1;
    S.mouth = null; updateClock(c.start); drawWave(); renderLab();
  }
  const chunk = () => S.source.chunks[S.index];

  // ---------- playback ---------------------------------------------------
  function drawWave(cursor = null) {
    const canvas = $('#wave'), box = canvas.getBoundingClientRect(), dpr = devicePixelRatio || 1;
    canvas.width = Math.round(box.width * dpr); canvas.height = Math.round(box.height * dpr);
    const g = canvas.getContext('2d'), w = canvas.width, h = canvas.height; g.clearRect(0, 0, w, h);
    if (!S.source) return;
    const c = chunk(), n = Math.max(30, Math.floor(box.width / 4));
    let p = peaks(S.source.buffer, c.start, c.end, n);
    if (!S.source.buffer && S.source.analyses?.[S.index]) p = S.source.analyses[S.index].wave.filter((_, k, a) => k % Math.ceil(a.length / n) === 0);
    const frac = cursor == null ? 0 : (cursor - c.start) / (c.end - c.start);
    const bw = w / p.length;
    p.forEach((v, k) => {
      const bh = Math.max(2 * dpr, v * (h - 10 * dpr));
      g.fillStyle = (k + .5) / p.length <= frac ? css('--accent') : css('--green');
      g.globalAlpha = (k + .5) / p.length <= frac ? .95 : .55;
      g.fillRect(k * bw + bw * .2, (h - bh) / 2, bw * .6, bh);
    });
    g.globalAlpha = 1;
    if (cursor != null) { g.fillStyle = css('--accent'); g.fillRect(frac * w - dpr, 0, 2 * dpr, h); }
  }
  function updateClock(t) { const c = chunk(); $('#clock').textContent = `${fmt(t - c.start)} / ${fmt(c.end - c.start)}`; }
  function setPlayButton(playing) {
    $('#play').innerHTML = playing ? '<i data-i="pause"></i> Stop' : '<i data-i="play"></i> Play reference'; Icons.paint($('#play'));
  }
  function playChunk() {
    stopPlayback(); takeAudio.pause();
    const c = chunk(); playEnd = c.end;
    audio.playbackRate = +$('#speed').value; audio.preservesPitch = audio.mozPreservesPitch = audio.webkitPreservesPitch = true;
    audio.currentTime = c.start;
    return new Promise(resolve => {
      playResolve = resolve;
      audio.play().then(() => {
        setPlayButton(true);
        const tick = () => {
          if (audio.currentTime >= playEnd || audio.ended) return stopPlayback();
          updateClock(audio.currentTime); drawWave(audio.currentTime); playRaf = requestAnimationFrame(tick);
        };
        tick();
      }).catch(e => { toast(`Playback failed: ${e.message}`); stopPlayback(); });
    });
  }
  function stopPlayback() {
    cancelAnimationFrame(playRaf); playEnd = null;
    if (!audio.paused) audio.pause();
    setPlayButton(false);
    if (S.source) { updateClock(chunk().start); drawWave(); }
    const r = playResolve; playResolve = null; r?.();
  }

  // ---------- recording --------------------------------------------------
  function micError(e) {
    if (!window.isSecureContext) return 'Recording needs a secure page. Open Hibiki at http://localhost or over HTTPS.';
    switch (e?.name) {
      case 'NotAllowedError': case 'SecurityError': return 'Microphone access was blocked. Allow the microphone in your browser’s site settings, then press Record again.';
      case 'NotFoundError': case 'OverconstrainedError': return 'No microphone was found. Connect one and try again.';
      case 'NotSupportedError': return 'This browser could not ask for microphone permission here. Check the site’s microphone setting or try another browser.';
      case 'NotReadableError': case 'AbortError': return 'The microphone is busy or unavailable. Close other apps using it and try again.';
      default: return `The microphone could not start${e?.message ? `: ${e.message}` : '.'}`;
    }
  }
  function recordMime() {
    for (const t of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'])
      if (MediaRecorder.isTypeSupported?.(t)) return t;
    return '';
  }
  async function startRecording() {
    if (S.rec || !S.source) return;
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder || !window.isSecureContext) {
      return showDraftError(micError({name: window.isSecureContext ? 'NotSupported' : 'SecurityError',
        message: window.isSecureContext ? 'this browser cannot record audio' : ''}));
    }
    stopPlayback(); takeAudio.pause(); clearDraft();
    const mode = S.mode, rec = {mode, parts: [], started: 0, stopping: null};
    S.rec = rec; renderRecording('Waiting for microphone permission…');
    try {
      rec.stream = await navigator.mediaDevices.getUserMedia({audio: {channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true}});
    } catch (e) { S.rec = null; return showDraftError(micError(e)); }
    if (S.rec !== rec) { rec.stream.getTracks().forEach(t => t.stop()); return; }
    try {
      const mime = recordMime();
      rec.recorder = new MediaRecorder(rec.stream, mime ? {mimeType: mime} : undefined);
    } catch (e) { release(rec); S.rec = null; return showDraftError(`Recording could not start: ${e.message}`); }
    rec.recorder.ondataavailable = e => { if (e.data.size) rec.parts.push(e.data); };
    rec.done = new Promise(r => { rec.recorder.onstop = r; });
    startMeter(rec);
    rec.recorder.start(250); rec.started = performance.now();
    rec.limit = setTimeout(() => stopRecording(), MAX_TAKE * 1000);
    renderRecording();
    if (mode === 'along') {
      await playChunk();
      if (S.rec === rec && !rec.stopping) rec.tail = setTimeout(() => stopRecording(), 700);
    }
  }
  function startMeter(rec) {
    try {
      rec.ctx = new (window.AudioContext || window.webkitAudioContext)();
      const an = rec.ctx.createAnalyser(); an.fftSize = 1024; rec.ctx.createMediaStreamSource(rec.stream).connect(an);
      const buf = new Float32Array(an.fftSize);
      const loop = () => {
        if (S.rec !== rec) return;
        an.getFloatTimeDomainData(buf); let p = 0; for (const v of buf) p = Math.max(p, Math.abs(v));
        const bar = $('#meterBar'); if (bar) bar.style.width = `${Math.min(100, Math.sqrt(p) * 110)}%`;
        const t = $('#recTime'); if (t) t.textContent = fmt((performance.now() - rec.started) / 1000);
        rec.raf = requestAnimationFrame(loop);
      };
      loop();
    } catch { /* meter is decorative */ }
  }
  function release(rec) {
    clearTimeout(rec.limit); clearTimeout(rec.tail); cancelAnimationFrame(rec.raf);
    rec.stream?.getTracks().forEach(t => t.stop());
    rec.ctx?.close().catch(() => {});
  }
  async function stopRecording(discard = false) {
    const rec = S.rec; if (!rec) return;
    if (rec.stopping) return rec.stopping;
    rec.stopping = (async () => {
      if (rec.mode === 'along') stopPlayback();
      if (rec.recorder?.state === 'recording') { rec.recorder.stop(); await rec.done; }
      release(rec); S.rec = null; updateRecordButton();
      if (discard || !rec.parts.length) { renderDraft(); return; }
      await processTake(new Blob(rec.parts, {type: rec.recorder.mimeType || rec.parts[0].type}), rec.mode);
    })();
    updateRecordButton();
    return rec.stopping;
  }
  function updateRecordButton() {
    const b = $('#record'), on = !!S.rec;
    b.innerHTML = on ? '<i data-i="stop"></i> Stop' : '<i data-i="mic"></i> Record take';
    b.classList.toggle('recording', on); Icons.paint(b);
    for (const id of ['#play', '#prev', '#next', '#along', '#solo', '#importOpen']) $(id).disabled = on || (id === '#prev' && S.index === 0) || (id === '#next' && S.source && S.index === S.source.chunks.length - 1);
  }
  function renderRecording(status) {
    updateRecordButton();
    const d = $('#draft'); d.hidden = false;
    d.innerHTML = `<div class="draftrow"><span class="recDot"></span><b>${status ? esc(status) : S.rec.mode === 'along' ? 'Recording · shadow along' : 'Recording · solo'}</b>
      <span id="recTime" class="mono">0:00.0</span><span class="meter"><span id="meterBar"></span></span>${status ? '' : button('stop', 'Stop', 'outline', 'data-act="stop"')}</div>
      <p class="fine">${S.rec.mode === 'along' ? 'Speak with the reference. Wear headphones so the reference isn’t recorded with you. Stops automatically after the phrase.'
        : 'Say the phrase from memory, then press Stop.'} Limit ${MAX_TAKE} s.</p>`;
    Icons.paint(d);
  }

  // ---------- takes & analysis -------------------------------------------
  function clearDraft() {
    takeAudio.pause();
    if (S.draft?.url) URL.revokeObjectURL(S.draft.url);
    S.draft = null; renderDraft();
  }
  function showDraftError(message) {
    updateRecordButton(); const d = $('#draft'); d.hidden = false;
    d.innerHTML = `<div class="draftrow error" role="alert"><i data-i="alert"></i><span>${esc(message)}</span></div>`;
    Icons.paint(d); toast(message);
  }
  async function processTake(blob, mode, saved = null) {
    const key = `${S.source.key}#${S.index}`, n = saved ? null : (S.takeCount.get(key) || 0) + 1;
    if (n) S.takeCount.set(key, n);
    const draft = {blob, url: URL.createObjectURL(blob), mode, n, status: 'analyzing', chunkIndex: S.index, saved: saved?.id || null};
    S.draft = draft; renderDraft();
    try { draft.buffer = await AudioLab.decode(blob); }
    catch (e) { draft.status = 'error'; draft.error = `The recording could not be decoded (${e.message}). Try again.`; renderDraft(); return; }
    draft.duration = draft.buffer.duration;
    let peak = 0; const ch = draft.buffer.getChannelData(0); for (let i = 0; i < ch.length; i += 4) peak = Math.max(peak, Math.abs(ch[i]));
    draft.quiet = peak < .02;
    if (saved?.analysis) {
      Object.assign(draft, {take: saved.analysis, ref: saved.refAnalysis, feedback: saved.feedback, phones: saved.phones, engine: saved.engine, status: 'ready'});
    } else await analyzeDraft(draft);
    if (S.draft === draft) { renderDraft(); renderLab(); }
  }
  async function analyzeDraft(draft) {
    const c = S.source.chunks[draft.chunkIndex];
    if (S.caps?.analysis?.available && S.source.buffer) {
      try {
        const form = new FormData();
        form.append('take', AudioLab.wav(draft.buffer), 'take.wav');
        form.append('reference', AudioLab.wav(S.source.buffer, c.start, c.end), 'reference.wav');
        const pre = S.source.analyses?.[draft.chunkIndex];
        if (pre) form.append('reference_analysis', new Blob([JSON.stringify(pre)], {type: 'application/json'}), 'reference.json');
        const r = await api('/api/feedback', {method: 'POST', body: form});
        Object.assign(draft, {take: r.take, ref: r.reference, feedback: r.feedback, phones: r.phones, engine: 'server', status: 'ready'});
        S.refCache.set(draft.chunkIndex, {analysis: r.reference, engine: 'server'});
        return;
      } catch (e) { draft.fallback = `Server analysis failed (${e.message}). Showing offline browser analysis instead.`; }
    }
    if (!S.source.buffer) { draft.status = 'error'; draft.error = 'The reference audio is not decoded, so the take cannot be compared.'; return; }
    const ref = AudioLab.analyze(S.source.buffer, c.start, c.end), take = AudioLab.analyze(draft.buffer);
    Object.assign(draft, {ref, take, feedback: AudioLab.compare(ref, take).feedback, phones: null, engine: 'browser', status: 'ready'});
  }
  function renderDraft() {
    const d = $('#draft'), x = S.draft;
    if (S.rec) return;
    if (!x) { d.hidden = true; d.innerHTML = ''; updateRecordButton(); return; }
    d.hidden = false;
    const head = `<span class="over">${x.saved ? 'SAVED TAKE' : `TAKE ${x.n}`} · ${x.mode === 'along' ? 'SHADOW ALONG' : 'SOLO'}${x.duration ? ` · ${x.duration.toFixed(2)} S` : ''}</span>`;
    if (x.status === 'error') { d.innerHTML = `${head}<div class="draftrow error" role="alert"><i data-i="alert"></i><span>${esc(x.error)}</span></div><div class="draftactions">${button('retake', 'Retake', 'outline', 'data-act="retake"')}</div>`; Icons.paint(d); return; }
    const engine = x.engine === 'server' ? 'Neural analysis · local server' : x.engine === 'browser' ? 'Offline analysis · this browser' : 'Analyzing…';
    const warn = [x.quiet && 'We barely heard anything. Check the microphone input or move closer, then retake.', x.fallback].filter(Boolean);
    d.innerHTML = `<div class="draftrow">${head}<span class="chip enginechip">${esc(engine)}</span></div>
      ${warn.map(w => `<div class="draftrow warn"><i data-i="alert"></i><span>${esc(w)}</span></div>`).join('')}
      <div class="draftactions">${button('play', 'Play take', 'outline', 'data-act="playtake"')}
        ${x.saved ? '<span class="fine savedmark">Kept in this browser</span>' : button('save', 'Keep take', 'accent', `data-act="keep" ${!S.db ? 'disabled title="Storage unavailable"' : x.status !== 'ready' ? 'disabled' : ''}`)}
        ${button('retake', 'Retake', 'outline', 'data-act="retake"')}${button('trash', x.saved ? 'Close' : 'Discard', 'quietbtn', 'data-act="discard"')}</div>
      ${x.status === 'analyzing' ? '<p class="fine">Comparing with the reference…</p>' : x.feedback?.length ? `<p class="fine">${esc(x.feedback[0])} <a href="#" data-act="tolab">See the sound lab.</a></p>` : ''}
      ${!S.db && !x.saved ? `<p class="fine">${esc(S.dbError || 'Storage unavailable')} Takes can’t be kept.</p>` : ''}`;
    Icons.paint(d); updateRecordButton();
  }
  async function keepDraft() {
    const x = S.draft; if (!x || x.saved || x.status !== 'ready') return;
    const c = S.source.chunks[x.chunkIndex];
    const rec = {id: `take-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, created: Date.now(), sourceKey: S.source.key,
      sourceTitle: S.source.title, chunkIndex: x.chunkIndex, text: chunkLabel(c, x.chunkIndex), romaji: c.romaji || '', mode: x.mode,
      blob: x.blob, mime: x.blob.type, duration: x.duration, analysis: x.take, refAnalysis: x.ref, feedback: x.feedback, phones: x.phones, engine: x.engine};
    try {
      if (S.source.kind !== 'demo') await saveSource();
      await store('takes', 'readwrite', os => os.put(rec));
      navigator.storage?.persist?.().catch(() => {});
      x.saved = rec.id; renderDraft(); refreshCount(); toast('Take kept in this browser.');
    } catch (e) {
      toast(e.name === 'QuotaExceededError' ? 'Browser storage is full. Delete saved takes and try again.' : `Could not keep the take: ${e.message}`);
    }
  }
  async function saveSource() {
    const s = S.source;
    await store('sources', 'readwrite', os => os.put({key: s.key, kind: s.kind, title: s.title, blob: s.blob, chunks: s.chunks,
      duration: s.buffer?.duration || s.chunks.at(-1).end, segmenter: s.segmenter, created: s.created || Date.now()}));
  }
  function playTake() {
    const x = S.draft; if (!x) return;
    stopPlayback(); takeAudio.src = x.url; takeAudio.play().catch(e => toast(`Playback failed: ${e.message}`));
  }

  // ---------- sound lab --------------------------------------------------
  function refAnalysis() {
    if (S.draft?.ref && S.draft.chunkIndex === S.index) return {analysis: S.draft.ref, engine: S.draft.engine};
    const cached = S.refCache.get(S.index); if (cached) return cached;
    const pre = S.source?.analyses?.[S.index];
    let out = null;
    if (pre) out = {analysis: pre, engine: 'precomputed'};
    else if (S.source?.buffer) { const c = chunk(); out = {analysis: AudioLab.analyze(S.source.buffer, c.start, c.end), engine: 'browser'}; }
    if (out) S.refCache.set(S.index, out);
    return out;
  }
  const engineText = e => ({server: 'neural, local server', precomputed: 'neural, precomputed', browser: 'offline, this browser'}[e] || e);
  function renderLab() {
    for (const t of document.querySelectorAll('.tab')) { t.classList.toggle('active', t.dataset.tab === S.tab); t.setAttribute('aria-pressed', t.dataset.tab === S.tab); }
    const box = $('#labContent'); if (!S.source) { box.innerHTML = '<p class="note">Loading…</p>'; return; }
    if (S.tab === 'mouth') return renderMouth(box);
    const ref = refAnalysis(), x = S.draft?.status === 'ready' && S.draft.chunkIndex === S.index ? S.draft : null;
    if (!ref) { box.innerHTML = '<p class="note">The reference audio is still decoding.</p>'; return; }
    const models = `Reference: ${esc(ref.analysis.model)} (${engineText(ref.engine)})${x ? ` · Take: ${esc(x.take.model)} (${engineText(x.engine)})` : ''}`;
    const tips = x ? `<ul class="tips">${x.feedback.map(f => `<li>${esc(f)}</li>`).join('')}</ul>` : `<p class="tips empty">Record a take to overlay your ${S.tab === 'pitch' ? 'contour' : 'sound profile'} and get comparison notes.</p>`;
    if (S.tab === 'pitch') {
      box.innerHTML = `<div class="charthdr"><strong>Pitch contour</strong><div class="legend"><span><i class="key"></i>Reference</span>${x ? '<span><i class="key take"></i>Your take</span>' : ''}
        <span class="seg" role="group" aria-label="Pitch scale"><button data-scale="hz" class="${S.scale === 'hz' ? 'on' : ''}">Hz</button><button data-scale="rel" class="${S.scale === 'rel' ? 'on' : ''}">Relative</button></span></div></div>
        <canvas class="pitchchart" id="pitchCanvas" role="img" aria-label="Pitch contour chart"></canvas>
        <p class="note">${S.scale === 'hz' ? 'Fundamental frequency on a log scale.' : 'Semitones from each speaker’s own median pitch, so different voice ranges line up.'} Gaps are unvoiced or unreliable frames. Each clip’s time starts at 0.</p>
        <p class="model">${models}</p>${tips}`;
      drawPitch(ref.analysis, x?.take);
    } else {
      box.innerHTML = `<div class="charthdr"><strong>Sound profile</strong><div class="legend"><span>log-mel energy, dB re. each clip’s peak</span><span class="ramp"></span><span>−80 … 0</span></div></div>
        <div class="speclabel">Reference</div><canvas class="spec" id="specRef" role="img" aria-label="Reference log-mel spectrogram"></canvas>
        <div class="speclabel">${x ? 'Your take' : 'Your take · not recorded yet'}</div>${x ? '<canvas class="spec" id="specTake" role="img" aria-label="Your take log-mel spectrogram"></canvas>' : ''}
        <p class="note">Same time and frequency scales for both clips. Each is normalized to its own loudest point, so brightness doesn’t compare recording volume. Dark bands at the bottom show voicing; bursts at the top show consonants such as s, sh and ts.</p>
        <p class="model">${models}</p>${tips}${phonesBlock(x)}`;
      const dur = Math.max(ref.analysis.duration, x?.take.duration || 0);
      drawSpec($('#specRef'), ref.analysis, dur); if (x) drawSpec($('#specTake'), x.take, dur);
    }
    Icons.paint(box);
  }
  function phonesBlock(x) {
    if (!x) return '';
    if (x.phones?.feedback) return `<div class="phones"><b>Japanese sound recognizer (experimental)</b><ul>${x.phones.feedback.map(f => `<li>${esc(f)}</li>`).join('')}</ul><p class="fine">A model trained on native speech heard both clips separately. Differences are prompts to listen, not grades.</p></div>`;
    return `<p class="fine">Individual sounds were not scored${S.caps?.phones?.enabled ? '' : ' (the optional phone recognizer is off; see PHONES.md)'}.</p>`;
  }
  const tickStep = (dur, px) => [.1, .25, .5, 1, 2, 5, 10, 30, 60].find(st => px * st / dur >= 48) || 60;
  function canvasCtx(canvas) {
    const box = canvas.getBoundingClientRect(), dpr = devicePixelRatio || 1;
    canvas.width = Math.round(box.width * dpr); canvas.height = Math.round(box.height * dpr);
    const g = canvas.getContext('2d'); g.scale(dpr, dpr); return [g, box.width, box.height];
  }
  function drawPitch(ref, take) {
    const canvas = $('#pitchCanvas'); if (!canvas) return;
    const [g, W, H] = canvasCtx(canvas), L = 40, R = 8, T = 8, B = 22, pw = W - L - R, ph = H - T - B;
    const rel = S.scale === 'rel', med = a => { const v = a.pitch.map(p => p[1]).filter(Number.isFinite).sort((p, q) => p - q); return v.length ? v[v.length >> 1] : null; };
    const series = [ref, take].filter(Boolean).map(a => { const m = med(a); return a.pitch.map(([t, f]) => [t, f == null ? null : rel ? 12 * Math.log2(f / m) : Math.log2(f)]); });
    const vals = series.flat().map(p => p[1]).filter(v => v != null);
    const dur = Math.max(ref.duration, take?.duration || 0);
    let lo, hi;
    if (rel) { const m = Math.max(6, ...vals.map(Math.abs)); lo = -Math.ceil(m / 2) * 2; hi = -lo; }
    else if (vals.length) { lo = Math.min(...vals) - .15; hi = Math.max(...vals) + .15; } else { lo = Math.log2(80); hi = Math.log2(400); }
    const X = t => L + t / dur * pw, Y = v => T + (1 - (v - lo) / (hi - lo)) * ph;
    g.font = '10px ' + css('--mono'); g.textBaseline = 'middle'; g.lineWidth = 1;
    const ticks = rel ? Array.from({length: 13}, (_, i) => -24 + i * 4).filter(v => v >= lo && v <= hi)
      : [60, 80, 100, 150, 200, 250, 300, 400, 500, 700].map(Math.log2).filter(v => v >= lo && v <= hi);
    for (const v of ticks) {
      g.strokeStyle = css('--grid'); g.beginPath(); g.moveTo(L, Y(v)); g.lineTo(W - R, Y(v)); g.stroke();
      g.fillStyle = css('--muted'); g.textAlign = 'right'; g.fillText(rel ? `${v > 0 ? '+' : ''}${v} st` : `${Math.round(2 ** v)} Hz`, L - 4, Y(v));
    }
    const step = tickStep(dur, pw); g.textAlign = 'center'; g.textBaseline = 'top';
    for (let t = 0; t <= dur + 1e-6; t += step) { g.fillStyle = css('--muted'); g.fillText(`${+t.toFixed(2)} s`, X(t), H - B + 6); g.fillRect(X(t), H - B, 1, 3); }
    const colors = [css('--green'), css('--accent')];
    series.forEach((pts, k) => {
      g.strokeStyle = colors[k]; g.lineWidth = k ? 2 : 2.4; g.setLineDash(k ? [5, 3] : []); g.lineJoin = 'round';
      let prev = null; g.beginPath();
      for (const [t, v] of pts) {
        if (v == null) { prev = null; continue; }
        // break the line across gaps longer than ~3 frames, even if neither end is null
        if (prev && t - prev < .06) g.lineTo(X(t), Y(v)); else { g.moveTo(X(t), Y(v)); g.fillStyle = colors[k]; g.fillRect(X(t) - 1, Y(v) - 1, 2, 2); }
        prev = t;
      }
      g.stroke();
    });
    g.setLineDash([]);
  }
  const RAMP = [[17, 24, 39], [33, 74, 108], [37, 131, 120], [122, 181, 76], [246, 213, 92]];
  function colour(db) {
    const x = Math.max(0, Math.min(1, (db + 80) / 80)) * (RAMP.length - 1), i = Math.min(RAMP.length - 2, Math.floor(x)), f = x - i;
    return RAMP[i].map((c, k) => Math.round(c + (RAMP[i + 1][k] - c) * f));
  }
  function drawSpec(canvas, a, dur) {
    const [g, W, H] = canvasCtx(canvas), L = 40, B = 16, pw = W - L, ph = H - B;
    const {time, hz, db} = a.spectrum, bands = hz.length, frames = time.length;
    const img = g.createImageData(Math.max(1, frames), bands);
    for (let f = 0; f < bands; f++) for (let t = 0; t < frames; t++) {
      const [r, gr, b] = colour(db[f][t]), o = ((bands - 1 - f) * frames + t) * 4;
      img.data[o] = r; img.data[o + 1] = gr; img.data[o + 2] = b; img.data[o + 3] = 255;
    }
    const off = document.createElement('canvas'); off.width = img.width; off.height = img.height; off.getContext('2d').putImageData(img, 0, 0);
    g.fillStyle = `rgb(${RAMP[0]})`; g.fillRect(L, 0, pw, ph);
    g.imageSmoothingEnabled = frames < pw; g.drawImage(off, L, 0, pw * a.duration / dur, ph);
    g.font = '9px ' + css('--mono'); g.fillStyle = css('--muted'); g.textAlign = 'right'; g.textBaseline = 'middle';
    for (const k of [250, 1000, 2000, 4000, 7000]) {
      let i = 0; for (let j = 0; j < bands; j++) if (Math.abs(hz[j] - k) < Math.abs(hz[i] - k)) i = j;
      g.fillText(k < 1000 ? `${k} Hz` : `${k / 1000} k`, L - 4, Math.max(6, ph * (1 - (i + .5) / bands)));
    }
    g.textAlign = 'center'; g.textBaseline = 'top';
    const step = tickStep(dur, pw);
    for (let t = 0; t <= dur + 1e-6; t += step) g.fillText(`${+t.toFixed(2)}`, Math.min(W - 10, L + t / dur * pw), ph + 3);
  }
  function renderMouth(box) {
    const c = chunk(), M = MouthGuide, source = c.kana || c.text, readable = M.canRead(source), hits = readable ? M.forKana(source) : [];
    const inPhrase = new Map(hits.map(h => [h.id, h.examples]));
    if (!S.mouth || !M.sounds[S.mouth]) S.mouth = hits[0]?.id || 'a';
    const s = M.sounds[S.mouth], ex = inPhrase.get(S.mouth);
    box.innerHTML = `<p class="banner"><i data-i="alert"></i> Target illustrations only. Hibiki listens to audio; it does not see or measure your mouth.</p>
      <p class="note">${readable ? 'Sounds found in this phrase are marked ●. Choose one to see its target shape.' : 'This phrase has no kana reading, so sounds can’t be linked to it. Browse the guide below.'}</p>
      <div class="mouthSelect" role="group" aria-label="Sound">${M.order.map(id => `<button data-sound="${id}" class="${id === S.mouth ? 'active' : ''}${inPhrase.has(id) ? ' inphrase' : ''}" aria-pressed="${id === S.mouth}"><span lang="ja">${M.sounds[id].kana}</span>${inPhrase.has(id) ? ' ●' : ''}</button>`).join('')}</div>
      <div class="mouthDiagram">${M.render(S.mouth)}<p><b>${esc(s.title)} <span lang="ja">${s.kana}</span></b>${esc(s.tip)}
        ${ex ? `<span class="examples">In this phrase: <span lang="ja">${ex.map(esc).join('、')}</span></span>` : ''}</p></div>
      <p class="fine">Left: lips from the front. Right: simplified side view, facing left (lips, teeth, tongue in colour). Shapes are typical targets for standard Japanese; speakers vary.</p>`;
    Icons.paint(box);
  }

  // ---------- library ----------------------------------------------------
  let libAudio = null, libUrl = null;
  function stopLib() { libAudio?.pause(); if (libUrl) URL.revokeObjectURL(libUrl); libAudio = libUrl = null; document.querySelectorAll('[data-lplay]').forEach(b => { b.innerHTML = '<i data-i="play"></i> Play'; }); Icons.paint($('#library')); }
  async function showView(view) {
    S.view = view; stopLib();
    $('#studio').hidden = view !== 'studio'; $('#library').hidden = view !== 'library';
    $('#studioNav').classList.toggle('selected', view === 'studio'); $('#libraryNav').classList.toggle('selected', view === 'library');
    $('.mast').hidden = view !== 'studio';
    if (view === 'studio') { drawWave(); renderLab(); return; }
    stopPlayback(); takeAudio.pause();
    const lib = $('#library');
    if (!S.db) { lib.innerHTML = `<h2>Saved takes</h2><p class="empty">${esc(S.dbError || 'Storage unavailable.')} Kept takes need browser storage (IndexedDB), which may be off in private windows.</p>`; return; }
    let takes; try { takes = (await allTakes()).sort((a, b) => b.created - a.created); }
    catch (e) { lib.innerHTML = `<h2>Saved takes</h2><p class="empty">Could not read storage: ${esc(e.message)}</p>`; return; }
    let usage = '';
    try { const est = await navigator.storage?.estimate?.(); if (est?.usage != null) usage = `${(est.usage / 1048576).toFixed(1)} MB used in this browser`; } catch {}
    lib.innerHTML = `<h2>Saved takes</h2><p class="fine">${takes.length} kept ${takes.length === 1 ? 'take' : 'takes'}${usage ? ` · ${usage}` : ''}. Stored only in this browser.</p>
      ${takes.length ? takes.map(t => `<div class="libraryRow" data-id="${t.id}"><b><span ${/[぀-鿿]/.test(t.text) ? 'lang="ja"' : ''}>${esc(t.text)}</span>
        <small>${esc(t.sourceTitle)} · phrase ${t.chunkIndex + 1} · ${t.mode === 'along' ? 'shadow along' : 'solo'} · ${(t.duration || 0).toFixed(1)} s · ${new Date(t.created).toLocaleString()}</small></b>
        ${button('play', 'Play', 'outline', 'data-lplay')}${button('open', 'Open in studio', 'outline', 'data-lopen')}${button('trash', 'Delete', 'quietbtn', 'data-ldel')}</div>`).join('')
        : '<p class="empty">No kept takes yet. Record a phrase in the studio and press “Keep take”.</p>'}`;
    Icons.paint(lib);
  }
  async function libraryAction(e) {
    const row = e.target.closest('.libraryRow'), btn = e.target.closest('button'); if (!row || !btn) return;
    const take = await store('takes', 'readonly', os => os.get(row.dataset.id)).catch(() => null);
    if (!take) return toast('That take is no longer stored.');
    if (btn.hasAttribute('data-lplay')) {
      const wasThis = libAudio && libAudio.dataset?.id === take.id; stopLib(); if (wasThis) return;
      libUrl = URL.createObjectURL(take.blob); libAudio = new Audio(libUrl); libAudio.dataset.id = take.id;
      libAudio.onended = stopLib; btn.innerHTML = '<i data-i="stop"></i> Stop'; Icons.paint(btn);
      libAudio.play().catch(err => { toast(`Playback failed: ${err.message}`); stopLib(); });
    } else if (btn.hasAttribute('data-ldel')) {
      if (!confirm(`Delete this take of “${take.text}”?`)) return;
      await store('takes', 'readwrite', os => os.delete(take.id)).catch(err => toast(`Delete failed: ${err.message}`));
      refreshCount(); showView('library');
    } else if (btn.hasAttribute('data-lopen')) {
      try { await openSaved(take); } catch (err) { toast(err.message); }
    }
  }
  async function openSaved(take) {
    if (S.source?.key !== take.sourceKey) {
      if (take.sourceKey === DEMO_KEY) await loadDemo(take.chunkIndex);
      else {
        const rec = await store('sources', 'readonly', os => os.get(take.sourceKey));
        if (!rec) throw new Error('The source recording for this take is no longer stored. You can still play the take.');
        await setSource(importedSource(rec), take.chunkIndex);
      }
    } else select(take.chunkIndex);
    showView('studio');
    await processTake(take.blob, take.mode, take);
  }

  // ---------- import -----------------------------------------------------
  function importStatus(msg, busy = false) {
    const el = $('#importStatus'); el.innerHTML = msg ? `${busy ? '<span class="spinner"></span>' : ''}${esc(msg)}` : '';
    for (const b of document.querySelectorAll('#importDialog button, #importDialog input')) if (!b.classList.contains('close')) b.disabled = busy;
    if (!busy) $('#url').disabled = $('#linkForm button').disabled = !S.caps?.link?.available;
  }
  async function finishImport(result, blob, buffer) {
    const rec = {key: `import:${Date.now()}`, kind: result.kind, title: result.title, blob, chunks: result.chunks.map(c => ({...c, text: c.text || ''})),
      duration: result.duration, segmenter: result.segmenter, buffer, created: Date.now()};
    const src = importedSource(rec); src.segmenter = rec.segmenter; src.created = rec.created;
    await setSource(src, 0);
    if (S.db) saveSource().then(pruneSources).catch(() => toast('The import works now but could not be stored for later.'));
    $('#importDialog').close(); importStatus('');
    toast(`Imported ${rec.chunks.length} phrases.`);
  }
  async function pruneSources() {
    const [sources, takes] = await Promise.all([store('sources', 'readonly', os => os.getAll()), allTakes()]);
    const used = new Set(takes.map(t => t.sourceKey));
    const spare = sources.filter(s => !used.has(s.key) && s.key !== S.source?.key).sort((a, b) => b.created - a.created).slice(3);
    if (spare.length) await store('sources', 'readwrite', os => { spare.forEach(s => os.delete(s.key)); });
  }
  async function importFile(file) {
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) return importStatus('That file is larger than 100 MiB. Trim it and try again.');
    if (S.caps?.upload?.available) {
      importStatus('Uploading and decoding on the local server…', true);
      try {
        const form = new FormData(); form.append('name', file.name); form.append('file', file);
        const r = await api('/api/import/upload', {method: 'POST', body: form});
        importStatus('Loading phrases…', true);
        const blob = await fetch(r.audio).then(x => { if (!x.ok) throw new Error('Decoded audio is missing.'); return x.blob(); });
        return await finishImport(r, blob, await AudioLab.decode(blob));
      } catch (e) {
        if (e.status && e.status < 500) return importStatus(e.message);
        importStatus(`${e.message} Trying this browser instead…`, true);
      }
    }
    try {
      importStatus('Decoding in this browser…', true);
      const buffer = await AudioLab.decode(file);
      if (buffer.duration > MAX_IMPORT_SECONDS) throw new Error('Use audio no longer than 10 minutes.');
      const chunks = AudioLab.split(buffer);
      if (!chunks.length) throw new Error('No audible phrases detected. Try a recording with clearer speech.');
      const blob = AudioLab.wav(buffer);
      await finishImport({kind: 'upload', title: file.name.replace(/\.[^.]{1,5}$/, ''), duration: buffer.duration, chunks, segmenter: 'browser'}, blob, buffer);
    } catch (e) { importStatus(`Could not import this file: ${e.message}`); }
  }
  async function importLink(url) {
    if (!S.caps?.link?.available) return importStatus('Link import needs the local server with FFmpeg and yt-dlp installed. Upload a file instead.');
    importStatus('Fetching audio from the video… this can take a minute.', true);
    try {
      const r = await api('/api/import/link', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({url})});
      importStatus('Loading phrases…', true);
      const blob = await fetch(r.audio).then(x => x.blob());
      await finishImport(r, blob, await AudioLab.decode(blob));
    } catch (e) { importStatus(e.message); }
  }

  // ---------- wiring -----------------------------------------------------
  function setMode(mode) {
    S.mode = mode;
    for (const [id, m] of [['#along', 'along'], ['#solo', 'solo']]) { $(id).classList.toggle('on', m === mode); $(id).setAttribute('aria-pressed', m === mode); }
  }
  function wire() {
    Icons.paint();
    $('#play').onclick = () => (playEnd != null ? stopPlayback() : playChunk());
    $('#record').onclick = () => (S.rec ? stopRecording() : startRecording());
    $('#prev').onclick = () => select(S.index - 1); $('#next').onclick = () => select(S.index + 1);
    $('#chunkList').onclick = e => { const b = e.target.closest('.chunk'); if (b) select(+b.dataset.i); };
    $('#along').onclick = () => setMode('along'); $('#solo').onclick = () => setMode('solo');
    $('#speed').onchange = () => { audio.playbackRate = +$('#speed').value; };
    $('#draft').onclick = e => {
      const act = e.target.closest('[data-act]')?.dataset.act; if (!act) return; e.preventDefault();
      if (act === 'stop') stopRecording(); else if (act === 'playtake') playTake(); else if (act === 'keep') keepDraft();
      else if (act === 'retake') startRecording(); else if (act === 'discard') clearDraft();
      else if (act === 'tolab') document.querySelector('.lab').scrollIntoView({behavior: 'smooth'});
    };
    document.querySelector('.tabs').onclick = e => { const t = e.target.closest('.tab'); if (t) { S.tab = t.dataset.tab; renderLab(); } };
    $('#labContent').onclick = e => {
      const sc = e.target.closest('[data-scale]'), snd = e.target.closest('[data-sound]');
      if (sc) { S.scale = sc.dataset.scale; renderLab(); } if (snd) { S.mouth = snd.dataset.sound; renderLab(); }
    };
    $('#studioNav').onclick = () => showView('studio'); $('#libraryNav').onclick = () => showView('library');
    $('#library').onclick = libraryAction;
    $('#guide').onclick = () => $('#guideDialog').showModal();
    $('#importOpen').onclick = () => { importStatus(''); $('#importDialog').showModal(); };
    for (const b of document.querySelectorAll('dialog .close')) b.onclick = () => b.closest('dialog').close();
    for (const d of document.querySelectorAll('dialog')) d.addEventListener('click', e => { if (e.target === d) d.close(); });
    $('#upload').onchange = e => { const f = e.target.files[0]; e.target.value = ''; importFile(f); };
    const drop = $('#drop');
    drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); }; drop.ondragleave = () => drop.classList.remove('over');
    drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); importFile(e.dataTransfer.files[0]); };
    $('#linkForm').onsubmit = e => { e.preventDefault(); importLink($('#url').value.trim()); };
    $('#restore').onclick = async () => { $('#importDialog').close(); if (S.source?.key !== DEMO_KEY) await loadDemo(); };
    takeAudio.onerror = () => toast('This take could not be played in this browser.');
    let resizeRaf = 0;
    new ResizeObserver(() => { cancelAnimationFrame(resizeRaf); resizeRaf = requestAnimationFrame(() => { if (S.source && S.view === 'studio') { drawWave(playEnd != null ? audio.currentTime : null); if (S.tab !== 'mouth') renderLab(); } }); }).observe(document.querySelector('.workspace'));
    matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => { drawWave(); renderLab(); });
    document.addEventListener('keydown', e => {
      if (e.target.closest('input, select, textarea, dialog') || e.metaKey || e.ctrlKey || e.altKey || S.view !== 'studio') return;
      if (e.key === ' ' && !e.target.closest('button')) { e.preventDefault(); $('#play').click(); }
      else if (e.key === 'r' || e.key === 'R') $('#record').click();
      else if (e.key === 'ArrowLeft' && !S.rec) select(S.index - 1);
      else if (e.key === 'ArrowRight' && !S.rec) select(S.index + 1);
    });
    addEventListener('pagehide', () => { if (S.rec) release(S.rec); });
  }

  async function init() {
    wire(); setMode('along');
    const [caps, db] = await Promise.allSettled([api('/api/status'), openDb()]);
    S.caps = caps.status === 'fulfilled' ? caps.value : null;
    if (db.status === 'fulfilled') S.db = db.value; else { S.dbError = `Browser storage is unavailable (${db.reason?.message || 'unknown error'}).`; toast(`${S.dbError} Takes can’t be kept.`); }
    refreshCount();
    const c = S.caps;
    $('#linkNote').textContent = !c ? 'Server unavailable: uploads are decoded and split in this browser; links are disabled.'
      : !c.link.available ? 'Link import is unavailable on this server (needs FFmpeg and yt-dlp). Upload a file instead.' : c.link.note;
    $('#url').disabled = $('#linkForm button').disabled = !c?.link?.available;
    if (!window.isSecureContext) toast('Recording needs http://localhost or HTTPS. Playback still works.');
    try { await loadDemo(); }
    catch (e) { $('#sourceMeta').textContent = `Could not load the starter lesson: ${e.message}`; toast('The starter lesson failed to load. Import audio to practice.'); }
  }
  init();
})();
