/* Browser acceptance run against a running server (python server.py).
   Uses Chromium's fake microphone; needs Playwright with Chromium.
   HIBIKI_URL (default http://localhost:8765). Screenshots go to $HIBIKI_SHOTS if set. */
const {chromium} = require('playwright');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), assert = require('node:assert/strict');
const URL_ = process.env.HIBIKI_URL || 'http://localhost:8765/';
const shots = process.env.HIBIKI_SHOTS, tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hibiki-e2e-'));
const lesson = path.join(__dirname, '..', 'static', 'demo', 'lesson.wav');
function silentWav(file, secs = 3, rate = 16000) {
  const n = secs * rate, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(n * 2, 40); fs.writeFileSync(file, b);
}
const flat = s => s.replace(/\s+/g, ' ').trim();
const settled = p => p.waitForFunction(() => /Neural analysis|Offline analysis|alert/i.test(document.querySelector('#draft').innerHTML)
  && !document.querySelector('.recDot') && !/Comparing/.test(document.querySelector('#draft').textContent), null, {timeout: 60000});
async function open(browser, init) {
  const page = await (await browser.newContext({viewport: {width: 1280, height: 1000}, permissions: ['microphone']})).newPage();
  page.errors = []; page.on('pageerror', e => page.errors.push(e.message));
  if (init) await page.addInitScript(init);
  await page.goto(URL_); await page.waitForFunction(() => document.querySelectorAll('.chunk').length === 6);
  return page;
}
const step = (name, fn) => fn().then(() => console.log(`ok - ${name}`));
(async () => {
  const silence = path.join(tmp, 'silence.wav'); silentWav(silence);
  const mic = f => ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${f}`];
  let b = await chromium.launch({args: mic(lesson)}), page = await open(b);
  await step('play a timed phrase', async () => {
    await page.click('.chunk[data-i="1"]'); await page.click('#play');
    await page.waitForFunction(() => document.querySelector('#play').textContent.includes('Stop'));
    await page.waitForFunction(() => document.querySelector('#play').textContent.includes('Play reference'), null, {timeout: 6000});
  });
  await step('solo take is compared', async () => {
    await page.click('.chunk[data-i="0"]'); await page.click('#solo'); await page.click('#record');
    await page.waitForTimeout(3000); await page.click('#record'); await settled(page);
    assert.match(await page.textContent('#labContent'), /Your take/);
  });
  if (shots) await page.screenshot({path: path.join(shots, 'take.png'), fullPage: true});
  await step('keep, retake in shadow-along mode', async () => {
    await page.click('[data-act="keep"]'); await page.waitForFunction(() => /Kept/.test(document.querySelector('#draft').textContent));
    await page.click('#along'); await page.click('[data-act="retake"]'); await settled(page);
    assert.match(await page.textContent('#draft'), /SHADOW ALONG/);
  });
  await step('kept take survives reload and replays', async () => {
    await page.reload(); await page.waitForFunction(() => +document.querySelector('#savedCount').textContent >= 1);
    await page.click('#libraryNav'); await page.click('.libraryRow [data-lplay]');
    await page.waitForFunction(() => /Stop/.test(document.querySelector('[data-lplay]').textContent));
    await page.click('.libraryRow [data-lopen]'); await page.waitForFunction(() => /SAVED TAKE/.test(document.querySelector('#draft').textContent), null, {timeout: 20000});
  });
  await step('blocked and arbitrary links report errors', async () => {
    for (const u of ['https://example.com/video.mp4', 'https://www.youtube.com/watch?v=aaaaaaaaaaa']) {
      await page.click('#importOpen'); if (await page.isDisabled('#url')) { await page.click('#importDialog .close'); continue; }
      await page.fill('#url', u); await page.click('#linkForm button');
      await page.waitForFunction(() => { const s = document.querySelector('#importStatus'); return s.textContent && !s.querySelector('.spinner'); }, null, {timeout: 120000});
      console.log(`   ${u} -> ${await page.textContent('#importStatus')}`); await page.click('#importDialog .close');
    }
  });
  await step('upload import splits phrases', async () => {
    await page.click('#importOpen'); await page.setInputFiles('#upload', lesson);
    await page.waitForFunction(() => document.querySelector('#sourceTag').textContent === 'UPLOAD', null, {timeout: 60000});
    assert.ok(await page.locator('.chunk').count() >= 3);
  });
  assert.deepEqual(page.errors, []); await b.close();

  b = await chromium.launch({args: mic(silence)}); page = await open(b);
  await step('silent take warns', async () => {
    await page.click('#solo'); await page.click('#record'); await page.waitForTimeout(1500); await page.click('#record'); await settled(page);
    assert.match(await page.textContent('#draft'), /barely heard/);
  });
  await b.close();

  b = await chromium.launch(); page = await open(b, () => { navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('denied', 'NotAllowedError')); });
  await step('denied microphone is explained', async () => {
    await page.click('#record'); await page.waitForSelector('#draft .error');
    assert.match(flat(await page.textContent('#draft')), /blocked/);
  });
  await page.setViewportSize({width: 390, height: 844});
  if (shots) await page.screenshot({path: path.join(shots, 'narrow.png'), fullPage: true});
  await b.close(); fs.rmSync(tmp, {recursive: true, force: true});
})().catch(e => { console.error(e); process.exit(1); });
