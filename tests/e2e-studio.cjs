/* Browser acceptance run against a running server (python server.py).
   Uses Chromium's fake microphone; needs Playwright with Chromium.
   HIBIKI_URL (default http://localhost:8765). Screenshots go to $HIBIKI_SHOTS if set. */
const {chromium} = require('playwright');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), assert = require('node:assert/strict');
const URL_ = process.env.HIBIKI_URL || 'http://localhost:8765/';
const shots = process.env.HIBIKI_SHOTS, tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hibiki-e2e-'));
const fixture = path.join(__dirname, 'fixtures', 'lesson.wav');
const lesson = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'lesson.json'), 'utf8'));

function silentWav(file, secs = 4, rate = 16000) {
  const n = secs * rate, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(n * 2, 40); fs.writeFileSync(file, b);
}
// A transcript with word timings, as the server returns when Whisper is installed.
// Word times here are spread evenly over each phrase; only the UI is under test.
function whisperLike() {
  const chunks = lesson.chunks.map(c => {
    const parts = c.text.match(/[^をでは]+[をでは]?/g), span = (c.end - c.start) / parts.length;
    return {start: c.start, end: c.end, text: c.text, words: parts.map((w, i) => ({text: w, start: c.start + i * span, end: c.start + (i + 1) * span}))};
  });
  return {id: 'x', audio: '/test-fixture.wav', duration: 10.9, title: 'Café', kind: 'upload', chunks, note: null, segmenter: 'whisper'};
}
const settled = p => p.waitForFunction(() => { const d = document.querySelector('#draft').textContent; return /Take|Saved take|blocked|silence|could not/i.test(d) && !/Comparing|Recording|Get ready|Waiting/.test(d); }, null, {timeout: 60000});
async function open(browser, {init, mockImport} = {}) {
  const ctx = await browser.newContext({viewport: {width: 1100, height: 1000}, permissions: ['microphone']});
  const page = await ctx.newPage(); page.errors = [];
  page.on('pageerror', e => page.errors.push(e.message));
  if (init) await page.addInitScript(init);
  if (mockImport) {
    await page.route('**/api/import/upload', r => r.fulfill({json: whisperLike()}));
    await page.route('**/test-fixture.wav', r => r.fulfill({path: fixture, contentType: 'audio/wav'}));
  }
  await page.goto(URL_);
  return page;
}
const step = (name, fn) => fn().then(() => console.log(`ok - ${name}`));
const mic = f => ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${f}`];

(async () => {
  const silence = path.join(tmp, 'silence.wav'); silentWav(silence);
  let b = await chromium.launch({args: mic(fixture)}), page = await open(b, {mockImport: true});

  await step('starts with upload only', async () => {
    assert.ok(await page.isVisible('#upload')); assert.ok(await page.isHidden('#practice'));
  });
  await step('import shows phrases with transcript', async () => {
    await page.setInputFiles('#upload', fixture);
    await page.waitForSelector('#practice:not([hidden])');
    assert.equal(await page.locator('#chunkList li').count(), 6);
    assert.equal(await page.textContent('#phrase'), lesson.chunks[0].text);
  });
  await step('karaoke highlights words during playback', async () => {
    await page.click('#play'); await page.waitForTimeout(900);
    const [sung, total] = await page.evaluate(() => [document.querySelectorAll('#phrase .w.sung').length, document.querySelectorAll('#phrase .w').length]);
    assert.ok(sung >= 1 && sung < total + 1, `sung ${sung}/${total}`);
    if (shots) await page.screenshot({path: path.join(shots, 'karaoke.png'), fullPage: true});
    await page.waitForFunction(() => document.querySelector('#play').textContent === 'Play', null, {timeout: 6000});
    assert.equal(await page.locator('#phrase.karaoke').count(), 0);
  });
  await step('solo take: countdown, raw capture, server comparison', async () => {
    await page.check('input[value=solo]'); await page.click('#record');
    await page.waitForSelector('.countdown'); assert.equal(await page.textContent('#record'), 'Cancel');
    await page.waitForFunction(() => /Recording/.test(document.querySelector('#draft').textContent), null, {timeout: 6000});
    assert.equal(await page.textContent('#record'), 'Stop');
    await page.waitForTimeout(2500); await page.click('#record'); await settled(page);
    const d = await page.textContent('#draft');
    assert.match(d, /Take 1/); assert.match(d, /local server/); assert.doesNotMatch(d, /silence|little sound/);
    assert.match(await page.textContent('#labContent'), /your take/);
  });
  if (shots) await page.screenshot({path: path.join(shots, 'take.png'), fullPage: true});
  await step('cancel during countdown records nothing', async () => {
    await page.click('#record'); await page.waitForSelector('.countdown'); await page.click('#record');
    await page.waitForFunction(() => document.querySelector('#record').textContent === 'Record');
    assert.equal(await page.textContent('#draft'), '');
  });
  await step('shadow-along take plays reference and stops itself', async () => {
    await page.check('input[value=along]'); await page.click('#record');
    await page.waitForFunction(() => document.querySelector('#phrase.karaoke'), null, {timeout: 8000});
    await settled(page); assert.match(await page.textContent('#draft'), /shadow along/);
  });
  await step('keep, reload, reopen and replay', async () => {
    await page.click('[data-act="keep"]'); await page.waitForFunction(() => /Saved/.test(document.querySelector('#draft').textContent));
    await page.reload(); await page.waitForSelector('#practice:not([hidden])');
    assert.equal(await page.textContent('#savedCount'), '1');
    await page.click('#libraryNav'); await page.click('[data-lplay]');
    await page.waitForFunction(() => document.querySelector('[data-lplay]').textContent === 'Stop');
    await page.click('[data-lopen]'); await settled(page); assert.match(await page.textContent('#draft'), /Saved take/);
  });
  assert.deepEqual(page.errors, []); await b.close();

  b = await chromium.launch({args: mic(fixture)}); page = await open(b);
  await step('real upload through the server', async () => {
    await page.setInputFiles('#upload', fixture);
    await page.waitForSelector('#practice:not([hidden])', {timeout: 120000});
    console.log(`   ${await page.textContent('#sourceMeta')}`);
    assert.ok(await page.locator('#chunkList li').count() >= 3);
  });
  await b.close();

  b = await chromium.launch({args: mic(silence)}); page = await open(b, {mockImport: true});
  await step('silent microphone is explained', async () => {
    await page.setInputFiles('#upload', fixture); await page.waitForSelector('#practice:not([hidden])');
    await page.check('input[value=solo]'); await page.click('#record');
    await page.waitForFunction(() => /pure silence/.test(document.querySelector('#draft').textContent), null, {timeout: 10000});
    await page.click('#record'); await settled(page);
  });
  await b.close();

  b = await chromium.launch();
  page = await open(b, {mockImport: true, init: () => { navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('denied', 'NotAllowedError')); }});
  await step('denied microphone is explained', async () => {
    await page.setInputFiles('#upload', fixture); await page.waitForSelector('#practice:not([hidden])');
    await page.click('#record'); await page.waitForSelector('#draft [role=alert]');
    assert.match(await page.textContent('#draft'), /blocked/);
  });
  await page.setViewportSize({width: 390, height: 844});
  if (shots) await page.screenshot({path: path.join(shots, 'narrow.png'), fullPage: true});
  await b.close(); fs.rmSync(tmp, {recursive: true, force: true});
})().catch(e => { console.error(e); process.exit(1); });
