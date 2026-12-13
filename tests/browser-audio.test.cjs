const test = require('node:test');
const assert = require('node:assert/strict');
global.window = {};
require('../static/browser-audio.js');
const {analyze, split, wav, compare, decode} = window.AudioLab;
function fixture(sr, secs, fn) {
  const data = Float32Array.from({length: Math.round(sr*secs)}, (_,i) => fn(i/sr));
  return {length:data.length,sampleRate:sr,duration:data.length/sr,numberOfChannels:1,getChannelData:() => data};
}
const tone = (f,t) => .45 * Math.sin(2*Math.PI*f*t);
for (const sr of [8000, 16000, 44100, 48000]) test(`F0 and spectrum in selected clip at ${sr} Hz`, () => {
  const f = 262, b = fixture(sr, .8, t => tone(t < .4 ? 147 : f,t));
  const a = analyze(b,.4,.8), spec = a.spectrum; assert.equal(a.duration,.4);
  const mid = a.pitch.filter(([t]) => t > .04 && t < .36);
  assert.ok(mid.every(([,v]) => Math.abs(v-f) < 2));
  assert.ok(spec.time.every(t => t >= 0 && t <= a.duration));
  assert.equal(spec.db.length,64); assert.equal(spec.hz.length,64);
  assert.ok(spec.db.every(row => row.length === spec.time.length && row.every(v => v >= -80 && v <= 0)));
  const column = spec.db.map(row => row[Math.floor(spec.time.length/2)]);
  assert.ok(Math.abs(spec.hz[column.indexOf(Math.max(...column))] - f) < 40);
  assert.ok(a.wave.every(p => p >= 0 && p < .46));
});
test('silence and unvoiced noise do not yield false pitch', () => {
  const silence = fixture(16000,.75,() => 0), a = analyze(silence); let state = 1;
  const noise = fixture(16000,.75, () => {state = (Math.imul(state,1664525) + 1013904223) >>> 0; return state/2**32-.5;});
  assert.equal(analyze(noise).pitch.filter(([,v]) => v !== null).length,0);
  assert.ok(a.pitch.every(([,v]) => v === null)); assert.ok(a.spectrum.db.every(row => row.every(v => v === -80)));
  assert.deepEqual(split(silence),[]); assert.match(compare(a,a).feedback.join(' '),/too little/i);
});
test('segmentation retains brief interior gaps and breaks between phrases', () => {
  const b = fixture(16000,3,t => (t>.1 && t<.65 || t>.8 && t<1.2 || t>2.1 && t<2.8) ? tone(200,t) : 0);
  const c = split(b); assert.equal(c.length,2); assert.ok(c[0].start <= .1 && c[0].end >= 1.2 && c[0].end < 1.5);
  assert.ok(c[1].start > 1.8 && c[1].start <= 2.1 && c[1].end >= 2.8 && c[1].end <= 3);
});
test('continuous speech is cut into bounded, nonoverlapping clips', () => {
  const c = split(fixture(16000,23,t => tone(200,t))); assert.ok(c.length >= 3);
  assert.equal(c[0].start,0); assert.equal(c.at(-1).end,23);
  for (let i = 0; i < c.length; i++) { assert.ok(c[i].end-c[i].start <= 10.0001); if(i) assert.equal(c[i].start,c[i-1].end); }
});
test('mono PCM16 WAV export uses the selected sample range', async () => {
  const b = fixture(8000,.1,t => t < .05 ? .5 : -.5), blob = wav(b,.045,.055);
  const v = new DataView(await blob.arrayBuffer()); assert.equal(v.getUint32(24,true),8000);
  assert.equal(v.byteLength,44+80*2); assert.equal(v.getInt16(44,true),16384); assert.equal(v.getInt16(v.byteLength-2,true),-16384);
  assert.throws(()=>wav(b,.1,0),RangeError);
});
test('decode releases its context even on an invalid file', async () => {
  let closed = false;
  window.AudioContext = class { decodeAudioData(){throw Error('Invalid audio');} async close(){closed=true;} };
  await assert.rejects(decode(new Blob(['not audio'])),/Invalid audio/); assert.ok(closed);
});
