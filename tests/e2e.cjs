/* Browser acceptance run for the static site.
   node tests/e2e.cjs        (needs Playwright + Chromium, and npm packages in $HIBIKI_LIBS:
                              onnxruntime-web@1.31.1 at $HIBIKI_LIBS/ort/package, @huggingface/transformers)
   Serves web/ on localhost, maps the CDN libraries to local copies, and uses Chromium's fake microphone.
   Transcription runs twice: with a stand-in Whisper (word timings, karaoke) and with the real
   transformers.js but no reachable model host (fallback to pause splitting). */
const {chromium} = require('playwright');
const http = require('node:http'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), assert = require('node:assert/strict');
const ROOT = path.join(__dirname, '..', 'web'), LIBS = process.env.HIBIKI_LIBS;
const fixture = path.join(__dirname, 'fixtures', 'lesson.wav'), shots = process.env.HIBIKI_SHOTS;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hibiki-e2e-'));
const TYPES = {'.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.onnx': 'application/octet-stream', '.wasm': 'application/wasm'};

const FAKE_WHISPER = `
export const env = {};
export async function pipeline(task, id) {
  if (id.includes('turbo') || id.includes('small')) throw new Error('model not available');   // exercise the fallback list
  return async audio => {
    if (audio.length === 16000) return {text: '', chunks: []};
    const d = audio.length / 16000, words = ['ホット', 'コーヒー。', 'ミルク', 'ください。', 'カード', 'です。', 'ごちそう', 'さま。'];
    return {text: words.join(''), chunks: words.map((w, i) => ({text: w, timestamp: [i * d / 8, (i + 1) * d / 8]}))};
  };
}`;

function silentWav(file, secs = 4, rate = 16000) {
  const n = secs * rate, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(n * 2, 40); fs.writeFileSync(file, b);
}
function serve() {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      const p = path.join(ROOT, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/\/$/, '/index.html'));
      if (!p.startsWith(ROOT) || !fs.existsSync(p)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, {'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream'}); fs.createReadStream(p).pipe(res);
    }).listen(0, '127.0.0.1', () => resolve(srv));
  });
}
async function open(browser, url, {fakeWhisper = true, init} = {}) {
  const ctx = await browser.newContext({viewport: {width: 1100, height: 1000}, permissions: ['microphone']});
  await ctx.route('https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/**', r =>
    r.fulfill({path: path.join(LIBS, 'ort/package/dist', path.basename(new URL(r.request().url()).pathname))}));
  await ctx.route('https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/**', r => fakeWhisper
    ? r.fulfill({body: FAKE_WHISPER, contentType: 'text/javascript'})
    : r.fulfill({path: path.join(LIBS, 'node_modules/@huggingface/transformers/dist', path.basename(new URL(r.request().url()).pathname))}));
  const page = await ctx.newPage(); page.errors = [];
  page.on('pageerror', e => page.errors.push(e.message));
  if (init) await page.addInitScript(init);
  await page.goto(url);
  return page;
}
const settled = p => p.waitForFunction(() => { const d = document.querySelector('#draft').textContent; return /Take|Saved take|blocked|silence|could not/i.test(d) && !/Comparing|Recording|Get ready|Waiting/.test(d); }, null, {timeout: 60000});
const imported = p => p.waitForSelector('#practice:not([hidden])', {timeout: 180000});
const step = (name, fn) => fn().then(() => console.log(`ok - ${name}`));
const mic = f => ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${f}`];

(async () => {
  assert.ok(LIBS, 'set HIBIKI_LIBS');
  const srv = await serve(), url = `http://127.0.0.1:${srv.address().port}/`;
  const silence = path.join(tmp, 'silence.wav'); silentWav(silence);
  let b = await chromium.launch({args: mic(fixture)}), page = await open(b, url);

  await step('starts with upload only', async () => {
    assert.ok(await page.isVisible('#upload')); assert.ok(await page.isHidden('#practice'));
  });
  await step('import transcribes into phrases with word timings', async () => {
    await page.setInputFiles('#upload', fixture); await imported(page);
    assert.match(await page.textContent('#sourceMeta'), /transcribed with Whisper base/);
    assert.ok(await page.locator('#chunkList li').count() >= 3);
    assert.equal(await page.locator('#phrase .w').count(), 2);
  });
  await step('karaoke highlights words during playback', async () => {
    await page.click('#play'); await page.waitForTimeout(700);
    const sung = await page.locator('#phrase .w.sung').count();
    assert.ok(sung >= 1 && sung <= 2, `sung ${sung}`);
    if (shots) await page.screenshot({path: path.join(shots, 'web-karaoke.png'), fullPage: true});
    await page.waitForFunction(() => document.querySelector('#play').textContent === 'Play', null, {timeout: 8000});
    assert.equal(await page.locator('#phrase.karaoke').count(), 0);
  });
  await step('reference pitch comes from SwiftF0', async () => {
    await page.waitForFunction(() => /SwiftF0/.test(document.querySelector('#labContent').textContent), null, {timeout: 20000});
  });
  await step('solo take: countdown, capture, comparison', async () => {
    await page.check('input[value=solo]'); await page.click('#record');
    await page.waitForSelector('.countdown'); assert.equal(await page.textContent('#record'), 'Cancel');
    await page.waitForFunction(() => /Recording/.test(document.querySelector('#draft').textContent), null, {timeout: 6000});
    await page.waitForTimeout(2500); await page.click('#record'); await settled(page);
    const d = await page.textContent('#draft');
    assert.match(d, /Take 1/); assert.match(d, /SwiftF0/); assert.doesNotMatch(d, /silence|little sound/);
    const lab = await page.textContent('#labContent');
    assert.match(lab, /your take/); assert.match(lab, /Pacing|Too little|too few/);
    console.log('   ' + lab.replace(/\s+/g, ' ').match(/Pacing[^.]*\./)?.[0]);
    await page.click('[data-act="playtake"]');
    await page.waitForFunction(() => document.querySelector('[data-act="playtake"]').textContent === 'Stop');
    await page.waitForFunction(() => document.querySelector('[data-act="playtake"]').textContent === 'Play take', null, {timeout: 8000});
  });
  if (shots) await page.screenshot({path: path.join(shots, 'web-take.png'), fullPage: true});
  await step('shadow-along take plays reference and stops itself', async () => {
    await page.check('input[value=along]'); await page.click('#record');
    await page.waitForFunction(() => document.querySelector('#phrase.karaoke'), null, {timeout: 8000});
    await settled(page); assert.match(await page.textContent('#draft'), /shadow along/);
  });
  await step('keep, reload, reopen and replay', async () => {
    await page.click('[data-act="keep"]'); await page.waitForFunction(() => /Saved/.test(document.querySelector('#draft').textContent));
    await page.reload(); await imported(page);
    assert.equal(await page.textContent('#savedCount'), '1');
    assert.equal(await page.locator('#phrase .w').count(), 2);
    await page.click('#libraryNav'); await page.click('[data-lplay]');
    await page.waitForFunction(() => document.querySelector('[data-lplay]').textContent === 'Stop');
    await page.click('[data-lopen]'); await settled(page); assert.match(await page.textContent('#draft'), /Saved take/);
  });
  assert.deepEqual(page.errors, []); await b.close();

  b = await chromium.launch({args: mic(fixture)}); page = await open(b, url, {fakeWhisper: false});
  await step('real transformers.js without a model host falls back to pauses', async () => {
    await page.setInputFiles('#upload', fixture); await imported(page);
    assert.match(await page.textContent('#sourceMeta'), /split at pauses/);
    console.log('   toast: ' + (await page.textContent('#toast')).slice(0, 160));
  });
  await b.close();

  b = await chromium.launch({args: mic(silence)}); page = await open(b, url);
  await step('silent microphone is explained', async () => {
    await page.setInputFiles('#upload', fixture); await imported(page);
    await page.check('input[value=solo]'); await page.click('#record');
    await page.waitForFunction(() => /pure silence/.test(document.querySelector('#draft').textContent), null, {timeout: 10000});
    await page.click('#record'); await settled(page);
  });
  await b.close();

  b = await chromium.launch();
  page = await open(b, url, {init: () => { navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('denied', 'NotAllowedError')); }});
  await step('denied microphone is explained', async () => {
    await page.setInputFiles('#upload', fixture); await imported(page);
    await page.click('#record'); await page.waitForSelector('#draft [role=alert]');
    assert.match(await page.textContent('#draft'), /blocked/);
  });
  await page.setViewportSize({width: 390, height: 844});
  if (shots) await page.screenshot({path: path.join(shots, 'web-narrow.png'), fullPage: true});
  await b.close(); srv.close(); fs.rmSync(tmp, {recursive: true, force: true});
})().catch(e => { console.error(e); process.exit(1); });
