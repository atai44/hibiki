/* Local-only, dependency-free fallback. Analysis times are relative to the clip. */
(() => {
  'use strict';
  const RATE = 16000, FFT = 512, BANDS = 64, FLOOR = -80;
  const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
  const median = xs => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m-1] + s[m]) / 2; };
  const channels = buffer => Array.from({length: buffer.numberOfChannels}, (_, i) => buffer.getChannelData(i));
  const sample = (ch, i) => ch.length === 1 ? ch[0][i] : ch.reduce((s, c) => s + c[i], 0) / ch.length;
  function bounds(b, start = 0, end = b.duration) {
    if (!Number.isFinite(start) || !Number.isFinite(end)) throw new RangeError('Clip times must be finite.');
    const a = clamp(Math.round(start * b.sampleRate), 0, b.length), z = clamp(Math.round(end * b.sampleRate), 0, b.length);
    if (z <= a) throw new RangeError('Clip has no audio samples.');
    return [a, z];
  }
  async function decode(blob) {
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!Context) throw new Error('Audio decoding is unavailable in this browser.');
    const ctx = new Context();
    try { return await ctx.decodeAudioData(await blob.arrayBuffer()); }
    finally { await ctx.close(); }
  }

  // 20 ms RMS frames, adaptive quiet threshold, pause merging, and bounded practice units.
  function split(buffer) {
    const ch = channels(buffer), sr = buffer.sampleRate, step = Math.max(1, Math.round(.02 * sr));
    const energy = [], stride = Math.max(1, Math.floor(sr / 8000));
    for (let i = 0; i < buffer.length; i += step) {
      const stop = Math.min(i + step, buffer.length); let ss = 0, n = 0;
      for (let j = i; j < stop; j += stride) { const v = sample(ch, j); ss += v * v; n++; }
      energy.push(Math.sqrt(ss / n));
    }
    if (!energy.length) return [];
    const sorted = [...energy].sort((a,b) => a-b);
    const peak = sorted[sorted.length - 1], loud = Math.max(sorted[Math.floor(sorted.length * .95)], peak * .1);
    const threshold = Math.max(.0005, Math.min(loud * .27, Math.max(loud * .035, sorted[Math.floor(sorted.length * .15)] * 2.6)));
    const spans = []; let first = -1, last = -1;
    for (let i = 0; i <= energy.length; i++) {
      if (i < energy.length && energy[i] >= threshold) { if (first < 0) first = i; last = i; }
      else if (first >= 0 && (i === energy.length || i - last >= 23)) {
        if (last - first >= 4) spans.push([Math.max(0, first - 5), Math.min(energy.length, last + 7)]);
        first = -1;
      }
    }
    const chunks = [];
    for (const [begin, stop] of spans) {
      let left = begin;
      while (stop - left > 500) {
        let cut = left + 300;
        for (let i = cut + 1; i <= left + 425; i++) if (energy[i] < energy[cut]) cut = i;
        chunks.push({start:left * step / sr, end:cut * step / sr, text:''}); left = cut;
      }
      chunks.push({start:left * step / sr, end:Math.min(buffer.length, stop * step) / sr, text:''});
    }
    return chunks;
  }

  // Windowed-sinc resampling. Only requested frames are read, bounding work on long clips.
  function frameReader(ch, sr, a, z) {
    const phases = 128, radius = Math.max(8, Math.ceil(8 * sr / RATE)), taps = radius * 2;
    const cutoff = .94 * Math.min(1, RATE / sr), bank = new Float32Array(phases * taps);
    for (let p = 0; p < phases; p++) {
      let sum = 0;
      for (let k = 0; k < taps; k++) {
        const x = k - radius + 1 - p / phases, t = Math.PI * cutoff * x;
        const h = cutoff * (Math.abs(t) < 1e-8 ? 1 : Math.sin(t) / t) * (.5 + .5 * Math.cos(Math.PI * x / radius));
        bank[p * taps + k] = h; sum += h;
      }
      for (let k = 0; k < taps; k++) bank[p * taps + k] /= sum;
    }
    return (center, out) => {
      for (let i = 0; i < out.length; i++) {
        const src = a + (center + i - (out.length >> 1)) * sr / RATE, base = Math.floor(src);
        if (base < a || base >= z) { out[i] = 0; continue; }
        if (sr === RATE) { out[i] = sample(ch, base); continue; }
        const begin = base - radius + 1, offset = Math.floor((src - base) * phases) * taps;
        let value = 0;
        for (let k = Math.max(0, a - begin); k < Math.min(taps, z - begin); k++) value += sample(ch, begin + k) * bank[offset+k];
        out[i] = value;
      }
    };
  }

  // Cumulative mean normalized difference (YIN); an unsupported estimate stays null.
  function yin(frame, dec, cmnd) {
    const halfRate = RATE / 2, lo = Math.floor(halfRate / 700), hi = Math.ceil(halfRate / 60), n = 256;
    let power = 0;
    for (let i = 0; i < dec.length; i++) {
      const j = i*2; dec[i] = (frame[j] + 2*frame[j+1] + frame[j+2]) * .25; power += dec[i] ** 2;
    }
    if (power / dec.length < .001 ** 2) return null;
    let cumulative = 0; cmnd[0] = 1;
    for (let lag = 1; lag <= hi + 1; lag++) {
      // Center the pair of windows around the labelled instant for every lag.
      const first = (dec.length - n - lag) >> 1; let d = 0;
      for (let i = first; i < first+n; i++) { const e = dec[i] - dec[i+lag]; d += e*e; }
      cumulative += d; cmnd[lag] = cumulative > 0 ? d * lag / cumulative : 1;
    }
    for (let t = lo; t <= hi; t++) if (cmnd[t] < .16 && cmnd[t] <= cmnd[t-1] && cmnd[t] < cmnd[t+1]) {
      const l = cmnd[t-1], c = cmnd[t], r = cmnd[t+1], d = l+r-2*c;
      const f = halfRate / (t + (d > 0 ? clamp((l-r)/(2*d), -.5,.5) : 0));
      return f >= 60 && f <= 700 ? f : null;
    }
    return null;
  }
  const hann = Float64Array.from({length:FFT}, (_,i) => .5 - .5 * Math.cos(2*Math.PI*i/FFT));
  const bitrev = Uint16Array.from({length:FFT}, (_,i) => { let j = 0; for (let n = 1; n < FFT; n *= 2) { j = (j<<1) | (i&1); i >>= 1; } return j; });
  const cos = Float64Array.from({length:FFT/2}, (_,i) => Math.cos(-2*Math.PI*i/FFT));
  const sin = Float64Array.from({length:FFT/2}, (_,i) => Math.sin(-2*Math.PI*i/FFT));
  function powers(frame, re, im, power) {
    const pad = (frame.length - FFT) >> 1;
    for (let i = 0; i < FFT; i++) { re[bitrev[i]] = frame[i+pad] * hann[i]; im[bitrev[i]] = 0; }
    for (let span = 2; span <= FFT; span *= 2) {
      const half = span >> 1, stride = FFT / span;
      for (let i = 0; i < FFT; i += span) for (let j = 0; j < half; j++) {
        const a = i+j, b = a+half, c = cos[j*stride], s = sin[j*stride];
        const x = re[b]*c-im[b]*s, y = re[b]*s+im[b]*c;
        re[b] = re[a]-x; im[b] = im[a]-y; re[a] += x; im[a] += y;
      }
    }
    for (let k = 0; k < power.length; k++) power[k] = re[k]*re[k] + im[k]*im[k];
  }
  const mel = f => 2595 * Math.log10(1 + f / 700), hz = m => 700 * (10 ** (m/2595)-1);
  const edges = Array.from({length:BANDS+2}, (_,i) => hz(mel(60)+(mel(7600)-mel(60))*i/(BANDS+1)));
  const filters = Array.from({length:BANDS}, (_,i) => {
    const [lo, mid, hi] = edges.slice(i,i+3), taps = [];
    for (let k = Math.ceil(lo*FFT/RATE); k <= Math.floor(hi*FFT/RATE); k++) {
      const f = k*RATE/FFT, w = Math.min((f-lo)/(mid-lo),(hi-f)/(hi-mid)); if (w > 0) taps.push([k,w]);
    }
    return taps;
  });
  function analyze(buffer, start = 0, end = buffer.duration) {
    const [a,z] = bounds(buffer,start,end), ch = channels(buffer), sr = buffer.sampleRate, duration = (z-a)/sr;
    const read = frameReader(ch,sr,a,z), frames = Math.max(1, Math.min(600, Math.ceil(duration/.015)));
    const frame = new Float32Array(816), dec = new Float32Array(405), cmnd = new Float64Array(136);
    const re = new Float64Array(FFT), im = new Float64Array(FFT), power = new Float64Array(FFT/2+1);
    const pitch = [], time = [], db = filters.map(() => []); let maxEnergy = 0;
    for (let j = 0; j < frames; j++) {
      const t = duration * (j+.5) / frames; time.push(t); read(Math.round(t * RATE),frame);
      pitch.push([t,yin(frame,dec,cmnd)]); powers(frame,re,im,power);
      for (let i = 0; i < BANDS; i++) {
        let sum = 0; for (const [k,w] of filters[i]) sum += power[k]*w;
        db[i].push(sum); maxEnergy = Math.max(sum,maxEnergy);
      }
    }
    for (const row of db) for (let j = 0; j < frames; j++) row[j] = maxEnergy && row[j] ? Math.max(FLOOR, 10*Math.log10(row[j]/maxEnergy)) : FLOOR;
    const bins = Math.min(400, z-a), wave = Array.from({length:bins}, (_,i) => {
      const x = a+Math.floor((z-a)*i/bins), y = a+Math.floor((z-a)*(i+1)/bins), stride = Math.max(1,Math.floor((y-x)/2048));
      let peak = 0; for (let k = x; k < y; k += stride) peak = Math.max(peak,Math.abs(sample(ch,k))); return Math.min(1,peak);
    });
    return {duration,pitch,wave,spectrum:{time,hz:edges.slice(1,-1),db},model:'Browser YIN (local)'};
  }

  function compare(ref,take) {
    const feedback = [], ratio = take.duration / ref.duration;
    if (ratio > 1.25) feedback.push('Your clip is longer than the reference. Listen for held syllables and extra pauses.');
    if (ratio < .8) feedback.push('Your clip is shorter than the reference. Listen for long vowels and pauses you may have shortened.');
    // Compare coarse, time-normalized contours. Center each speaker in semitones.
    function contour(clip) {
      const slots = Array.from({length:12}, () => []), all = [];
      for (const [t,f] of clip.pitch) if (Number.isFinite(f) && f > 0) {
        const p = 12 * Math.log2(f); all.push(p); slots[clamp(Math.floor(t/clip.duration*slots.length),0,slots.length-1)].push(p);
      }
      if (all.length < 6 || all.length < .2*clip.pitch.length) return [];
      const center = median(all); return slots.map(xs => xs.length ? median(xs)-center : null);
    }
    const r = contour(ref), s = contour(take), gaps = [];
    for (let i = 0; i < r.length; i++) if (Number.isFinite(r[i]) && Number.isFinite(s[i])) gaps.push(Math.abs(s[i]-r[i]));
    if (gaps.length < 6) feedback.push('There is too little comparable voiced sound to compare the pitch shapes. Listen back or record again in a quieter space.');
    else if (median(gaps) > 2.5) feedback.push('The pitch shapes differ across the phrase. Listen to where the reference rises and falls, then repeat at a comfortable pitch.');
    else feedback.push('The broad pitch shapes are similar. Listen back for smaller differences in pitch and vowel length.');
    return {feedback};
  }
  function wav(buffer,start = 0,end = buffer.duration) {
    const [a,z] = bounds(buffer,start,end), ch = channels(buffer), data = new ArrayBuffer(44+(z-a)*2), v = new DataView(data);
    const str = (pos,text) => { for (let i=0;i<text.length;i++) v.setUint8(pos+i,text.charCodeAt(i)); };
    str(0,'RIFF'); v.setUint32(4,data.byteLength-8,true); str(8,'WAVE'); str(12,'fmt '); v.setUint32(16,16,true);
    v.setUint16(20,1,true); v.setUint16(22,1,true); v.setUint32(24,buffer.sampleRate,true); v.setUint32(28,2*buffer.sampleRate,true);
    v.setUint16(32,2,true); v.setUint16(34,16,true); str(36,'data'); v.setUint32(40,data.byteLength-44,true);
    for (let i=a;i<z;i++) { const x=clamp(sample(ch,i),-1,1); v.setInt16(44+(i-a)*2,Math.round(x*(x<0 ? 32768 : 32767)),true); }
    return new Blob([data],{type:'audio/wav'});
  }
  window.AudioLab = Object.freeze({decode,split,analyze,compare,wav});
})();
