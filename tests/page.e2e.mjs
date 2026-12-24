// Run: node tests/page.e2e.mjs [screenshot folder]      Needs Playwright and Chrome (not part of the plain "node tests/*.test.mjs" set).
// Drives the real page at phone size against a made-up USB device that speaks the logger's console, so the page's own WebUSB code,
// its line handling, the download, the decode and the drawing all run. What it cannot show: how a real phone's USB timing behaves.
import { createRequire } from 'node:module';
import { readFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch (e) { ({ chromium } = require('/opt/npm-tools/node_modules/playwright')); }
const here = path.dirname(fileURLToPath(import.meta.url)), docs = path.join(here, '..', 'docs');
const shots = process.argv[2]; if (shots) mkdirSync(shots, { recursive: true });
const fixture = readFileSync(path.join(here, 'fixtures', 'RUN0002-bench.ATL'));
const BUILD = +/const BUILD = (\d+);/.exec(readFileSync(path.join(docs, 'sw.js'), 'utf8'))[1];
const fakeSrc = readFileSync(path.join(here, 'fake-logger.mjs'), 'utf8').replace('export function', 'function') + '\nwindow.fakeLogger = fakeLogger;';

const types = { '.html': 'text/html', '.js': 'text/javascript', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };
let serveBuild = null;       // when set, the server hands out the site as if that build had been published
const server = createServer((req, res) => {
  const f = path.join(docs, req.url === '/' ? 'index.html' : req.url.split('?')[0]);
  try {
    let b = readFileSync(f);
    if (serveBuild && /(index\.html|sw\.js)$/.test(f)) b = Buffer.from(b.toString('utf8').replace(/const BUILD = \d+;/, 'const BUILD = ' + serveBuild + ';').replace(/id="buildNo">\d+</, 'id="buildNo">' + serveBuild + '<'));
    res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream', 'cache-control': 'max-age=600' }); res.end(b);
  } catch (e) { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = 'http://127.0.0.1:' + server.address().port + '/';

// In the page: a USB device whose bulk endpoints are wired to the stand-in logger, with the real logger's output behaviour:
//  - each printed line goes out as its own short transfer, so it needs a read of its own waiting on the host
//  - with no read waiting, up to 256 bytes sit in the device's buffer; anything more is thrown away after 5 ms
// The device keeps its own clock: the page and this stand-in share one thread, so while the page's script is busy the stand-in
// cannot run either. Each read is stamped when the page asks for it, and a line counts as taken only by a read that was already
// waiting within 5 ms of the device starting to push that line. A read that turns up later is too late for it.
// arg.slowMs makes the page's own script slow (a busy wait every time text arrives), the way a phone's is.
function installFakeUsb(arg) {
  const fixtureB64 = arg.file, lossy = arg.lossy || {};
  const bin = atob(fixtureB64), file = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) file[i] = bin.charCodeAt(i);
  let fifo = '', dtr = false, pumping = false, opened = false;
  const reads = [], lines = [];
  window.__usb = { dropped: 0, maxWaiting: 0 };
  const tick = () => new Promise((res) => { const c = new MessageChannel(); c.port1.onmessage = () => res(); c.port2.postMessage(0); });
  const give = (resolve, text) => resolve({ status: 'ok', data: new DataView(new TextEncoder().encode(text).buffer) });
  let devClock = 0;
  async function pump() {
    if (pumping) return; pumping = true;
    while (lines.length) {
      const ln = lines.shift(), t = ln.t, start = Math.max(ln.at, devClock);
      for (;;) {
        if (reads.length && reads[0].at <= start + 5) { const r = reads.shift(); devClock = Math.max(start, r.at); give(r, fifo + t); fifo = ''; break; }
        if (fifo.length + t.length <= 256) { fifo += t; devClock = start; break; }
        if (performance.now() - start >= 5) { window.__usb.dropped++; devClock = start + 5; break; }
        await tick();
      }
      await tick();
    }
    pumping = false;
  }
  if (arg.slowMs) { const dec = TextDecoder.prototype.decode; TextDecoder.prototype.decode = function () { const t0 = performance.now(); while (performance.now() - t0 < arg.slowMs) { /* busy */ } return dec.apply(this, arguments); }; }
  if (typeof lossy.dropIf === 'string') lossy.dropIf = (0, eval)('(' + lossy.dropIf + ')');
  const logger = fakeLogger({ 1: file.subarray(0, 97280), 2: file }, Object.assign({ raw: (t) => { if (dtr) { lines.push({ t, at: performance.now() }); pump(); } }, newRunFile: file.subarray(0, 58368), chunkMs: 2 }, lossy));
  window.__logger = logger;
  const dev = {
    configuration: null,
    async open() { opened = true; },
    async selectConfiguration() {
      this.configuration = { interfaces: [
        { interfaceNumber: 0, alternates: [{ interfaceClass: 0x02, endpoints: [{ type: 'interrupt', direction: 'in', endpointNumber: 1 }] }] },
        { interfaceNumber: 1, alternates: [{ interfaceClass: 0x0A, endpoints: [{ type: 'bulk', direction: 'out', endpointNumber: 2 }, { type: 'bulk', direction: 'in', endpointNumber: 2 }] }] }] };
    },
    async claimInterface() {},
    async controlTransferOut(setup) { if (setup.request === 0x22) dtr = !!(setup.value & 1); return { status: 'ok' }; },
    transferIn(ep, len) {
      return new Promise((resolve, reject) => {
        if (!opened) { reject(new DOMException('The device was disconnected.', 'NetworkError')); return; }
        if (fifo.length) { const t = fifo; fifo = ''; give(resolve, t); return; }
        resolve.reject = reject; resolve.at = performance.now(); reads.push(resolve);
        if (reads.length > window.__usb.maxWaiting) window.__usb.maxWaiting = reads.length;
      });
    },
    async transferOut(ep, data) { await logger.write(new TextDecoder().decode(data)); return { status: 'ok' }; },
    async clearHalt() {},
    async close() { opened = false; while (reads.length) reads.shift().reject(new DOMException('The device was disconnected.', 'NetworkError')); }
  };
  Object.defineProperty(navigator, 'usb', { value: { requestDevice: async () => dev }, configurable: true });
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const errors = [];
async function open(lossy, slowMs) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, acceptDownloads: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36' });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  const outside = [];
  page.on('request', (r) => { if (!r.url().startsWith(url) && !r.url().startsWith('blob:')) outside.push(r.url()); });
  await page.addInitScript(fakeSrc);
  await page.addInitScript(installFakeUsb, { file: fixture.toString('base64'), lossy: lossy || null, slowMs: slowMs || 0 });
  await page.goto(url);
  return { page, ctx, outside };
}
const text = (page, sel) => page.locator(sel).innerText();
const shot = async (page, name) => { if (shots) await page.screenshot({ path: path.join(shots, name + '.png'), fullPage: true }); };

// ---- 1. connect: status parsed, no stray "unknown command", run list filled in, buttons match an idle logger ----
{
  const { page, ctx, outside } = await open();
  assert.match(await text(page, '#envBox'), /WebUSB, Android/);
  await shot(page, '1-start');
  await page.click('#btnConnect');
  try { await page.waitForFunction(() => document.querySelectorAll('#runList .runrow').length === 2, null, { timeout: 6000 }); }
  catch (e) { console.log('STATE', await text(page, '#state'), '\nLOG', await text(page, '#log'), '\nRUNS', await text(page, '#runList'), '\nERR', errors); throw e; }
  assert.equal(await text(page, '#state'), 'Connected (WebUSB)');
  assert.equal(await text(page, '#tBatt'), '92 % · 4.18 V'); assert.equal(await text(page, '#tSats'), '16'); assert.equal(await text(page, '#tFw'), '0.3.1');
  let raw = await text(page, '#log');
  assert.doesNotMatch(raw, /unknown command/);
  assert.match(await text(page, '#runList'), /Run 2\s*· 191 KB[\s\S]*Run 1\s*· 95 KB/);
  assert.equal(await page.isDisabled('#btnStop'), true); assert.equal(await page.isDisabled('#btnStart'), false);
  assert.equal(await page.isHidden('#recBox'), true);
  await shot(page, '2-connected');

  // ---- 2. start: one tap, the state is plain, Start cannot be tapped again; stop: the new run appears in the list ----
  await page.click('#btnStart');
  await page.waitForSelector('#recBox:not([hidden])');
  assert.match(await text(page, '#recBox'), /RECORDING RUN 3/);
  assert.equal(await page.isDisabled('#btnStart'), true); assert.equal(await text(page, '#btnStart'), 'RECORDING');
  assert.equal(await page.isDisabled('#btnStop'), false);
  assert.equal(await page.locator('#runList button[data-act=get]').first().isDisabled(), true, 'no downloads while recording');
  await page.waitForFunction(() => /0:01/.test(document.getElementById('recTime').textContent));
  await shot(page, '3-recording');
  await page.click('#btnStop');
  await page.waitForFunction(() => document.querySelectorAll('#runList .runrow').length === 3);
  assert.equal(await page.isHidden('#recBox'), true);
  assert.match(await text(page, '#runList'), /Run 3\s*· 57 KB/);
  assert.deepEqual(await page.evaluate(() => window.__logger.log.commands.filter((c) => c === 'start').length), 1);

  // ---- 3. live: bars move, the blocks stay out of the raw log; a command during live still works and live carries on ----
  await page.click('#btnLive');
  await page.waitForFunction(() => /%/.test(document.getElementById('vFork').textContent));
  await page.click('#btnStatus');
  await page.waitForTimeout(700);
  raw = await text(page, '#log');
  assert.doesNotMatch(raw, /codes CH0|pin mV|unknown command/);
  await page.waitForFunction(() => window.__logger.log.commands.filter((c) => c.startsWith('live')).length >= 2, null, { timeout: 8000 });

  // ---- 4. download run 2 (live is stopped first), decode, draw, read a value, save both files ----
  await page.locator('#runList button[aria-label="Download run 2"]').click();
  await page.waitForSelector('#runCard:not([hidden])', { timeout: 30000 });
  assert.equal(await text(page, '#rvTitle'), 'RUN0002'); assert.equal(await text(page, '#rvLen'), '20.0 s');
  assert.match(await text(page, '#rvFacts'), /Started 2026-12-20 15:44:48 UTC[\s\S]*19,994 samples at 1,000 per second/);
  assert.match(await text(page, '#winText'), /^Whole run, 20\.0 s\.$/);
  assert.match(await text(page, '#rvWarn'), /Not calibrated/);
  assert.match(await text(page, '#log'), /--- got RUN0002\.ATL: 195072 bytes in [\d.]+ s \([\d.]+ [KM]B\/s\), 0 retries, 1 request\(s\) ---/);
  assert.equal(await text(page, '#runList button[aria-label="View run 2"]'), 'VIEW');
  await page.waitForTimeout(600);
  // the trace is really drawn: both series colours are on the canvas
  const px = await page.evaluate(() => {
    const cv = document.getElementById('trace'), d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
    let rust = 0, ash = 0;
    for (let i = 0; i < d.length; i += 4) { if (d[i] > 150 && d[i + 1] > 60 && d[i + 1] < 120 && d[i + 2] < 80) rust++; if (d[i] > 180 && d[i + 1] > 180 && d[i + 2] > 180) ash++; }
    return { rust, ash, w: cv.width, h: cv.height };
  });
  assert.ok(px.rust > 500 && px.ash > 300, JSON.stringify(px));
  const box = await page.locator('#trace').boundingBox();
  await page.touchscreen.tap(box.x + box.width * 0.5, box.y + box.height * 0.5);
  assert.match(await text(page, '#readout'), /^\d+\.\d{3} s · FORK [\d.]+ % · SHOCK [\d.]+ %/);
  await shot(page, '4-run-view');

  // ---- 4b. zoom: the buttons halve the section around the cursor, slide it, and All brings the run back ----
  const colours = (id) => page.evaluate((cid) => {
    const cv = document.getElementById(cid), d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
    let rust = 0, ash = 0;
    for (let i = 0; i < d.length; i += 4) { if (d[i] > 150 && d[i + 1] > 60 && d[i + 1] < 120 && d[i + 2] < 80) rust++; if (d[i] > 180 && d[i + 1] > 180 && d[i + 2] > 180) ash++; }
    return { rust, ash };
  }, id);
  assert.equal(await page.isDisabled('#zOut'), true); assert.equal(await page.isDisabled('#zAll'), true);
  await page.click('#zIn');
  assert.match(await text(page, '#winText'), /^Section [45]\.\d\d to 1[45]\.\d\d s \(10\.00 s of 20\.0\)\.$/);   // halved around the cursor, which stays where it was on screen
  await page.click('#zIn'); await page.click('#zIn');
  assert.match(await text(page, '#winText'), /\(2\.50 s of 20\.0\)/);
  const before = await text(page, '#winText');
  await page.click('#zRight');
  assert.notEqual(await text(page, '#winText'), before);
  await page.click('#zLeft');
  assert.equal(await text(page, '#winText'), before);
  // two fingers spreading apart zoom in further, around the point between them
  const cdp = await ctx.newCDPSession(page);
  const cy = box.y + box.height / 2, cx = box.x + box.width / 2;
  const touch = (type, xs) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: xs.map((x, id) => ({ x, y: cy, id })) });
  await touch('touchStart', [cx - 30, cx + 30]);
  for (const d of [45, 60, 90, 120]) await touch('touchMove', [cx - d, cx + d]);
  await touch('touchEnd', []);
  const m1 = /\(([\d.]+) s of 20\.0\)/.exec(await text(page, '#winText'));
  assert.ok(m1 && +m1[1] > 0.5 && +m1[1] < 0.75, 'pinch took 2.5 s to about a quarter: ' + (m1 && m1[1]));
  await shot(page, '4b-zoomed');

  // ---- 4c. Travel, Speed and Track describe the section on screen; All puts the whole run back ----
  await page.click('#tabTravel');
  assert.match(await text(page, '#winText'), /These numbers cover this section only/);
  await page.click('#tabTraces'); await page.click('#zAll');
  assert.match(await text(page, '#winText'), /^Whole run, 20\.0 s\.$/);
  await page.click('#tabTravel');
  assert.match(await text(page, '#tblTravel'), /FORK\s+SHOCK\s+Deepest\s+98\.0 %\s+17\.0 %\s+Average\s+[\d.]+ %\s+16\.\d %/);
  let px2 = await colours('cTravel'); assert.ok(px2.rust > 300 && px2.ash > 300, 'travel bars drawn ' + JSON.stringify(px2));
  await shot(page, '4c-travel');
  await page.click('#tabSpeed');
  assert.match(await text(page, '#tblSpeed'), /Compression, fast \(95th percentile\)\s+\d+ %\/s\s+\d+ %\/s[\s\S]*Rebound, peak\s+\d+ %\/s/);
  px2 = await colours('cSpeed'); assert.ok(px2.rust > 300 && px2.ash > 300, 'speed bars drawn ' + JSON.stringify(px2));
  await shot(page, '4d-speed');
  await page.click('#tabTrack');
  assert.match(await text(page, '#tblTrack'), /Distance \(from GPS speed\)\s+\d+ ft\s+Top speed\s+32\.0 mph\s+Average speed\s+[\d.]+ mph\s+GPS fix\s+95 % of the time/);
  px2 = await colours('cTrack'); assert.ok(px2.rust > 500, 'track drawn ' + JSON.stringify(px2));
  const tb = await page.locator('#cTrack').boundingBox();
  await page.touchscreen.tap(tb.x + tb.width * 0.5, tb.y + tb.height * 0.2);
  assert.match(await text(page, '#trackRead'), /^[\d.]+ s · [\d.]+ mph · FORK [\d.]+ · SHOCK [\d.]+$/);
  await shot(page, '4e-track');
  await page.click('#tabTraces');
  assert.match(await text(page, '#readout'), /^\d+\.\d{3} s · FORK/, 'the moment picked on the track is the cursor in Traces');
  let [dl] = await Promise.all([page.waitForEvent('download'), page.click('#btnAtl')]);
  assert.equal(dl.suggestedFilename(), 'RUN0002_2026-12-20_1544Z.ATL');
  assert.ok(readFileSync(await dl.path()).equals(fixture), 'the saved .ATL is byte for byte the file on the card');
  [dl] = await Promise.all([page.waitForEvent('download'), page.click('#btnCsv')]);
  assert.equal(dl.suggestedFilename(), 'RUN0002_2026-12-20_1544Z.csv');
  const csv = readFileSync(await dl.path(), 'utf8').split('\n');
  assert.equal(csv[0], 'time_s,fork_mm,shock_mm,speed_mph,lat,lon'); assert.equal(csv.length, 19994 + 2);
  assert.equal(csv[1], '0.000,4.155,16.278,,,');

  // ---- 5. a file from the phone's storage opens the same view; a file that is not a log says so ----
  await page.setInputFiles('#fileIn', { name: 'RUN0002_2026-12-20_1544Z.ATL', mimeType: 'application/octet-stream', buffer: fixture.subarray(0, 100000) });
  await page.waitForFunction(() => /cut short/.test(document.getElementById('rvWarn').textContent));
  await page.setInputFiles('#fileIn', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello'.repeat(100)) });
  await page.waitForFunction(() => /did not decode: not an ATL log/.test(document.getElementById('runNote').textContent));

  // both are now kept on the phone: the downloaded run and the opened file
  await page.waitForFunction(() => document.querySelectorAll('#savedList .runrow').length === 2);
  assert.equal(await text(page, '#savedSum'), '2 runs · 288 KB');
  assert.match(await text(page, '#savedList'), /RUN0002 · 10\.3 s\n.*2026.* · 98 KB · cut short[\s\S]*RUN0002 · 20\.0 s\n.*2026.* · 191 KB\n/);
  await shot(page, '5-saved');

  // ---- 6. disconnect puts everything back ----
  await page.click('#btnConnect');
  await page.waitForFunction(() => document.getElementById('state').textContent === 'Disconnected');
  assert.equal(await page.isDisabled('#btnStart'), true); assert.equal(await text(page, '#btnConnect'), 'CONNECT LOGGER');

  // ---- 6b. reload: the runs are still there and open without the logger; delete takes two taps ----
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll('#savedList .runrow').length === 2);
  assert.equal(await page.isHidden('#runCard'), true);
  await page.locator('#savedList button[aria-label="View saved RUN0002.ATL"]').nth(1).click();
  await page.waitForSelector('#runCard:not([hidden])');
  assert.equal(await text(page, '#rvLen'), '20.0 s');
  const del = page.locator('#savedList button[aria-label="Delete saved RUN0002.ATL"]').nth(0);
  await del.click();
  assert.equal(await del.innerText(), 'SURE?');
  assert.equal(await page.locator('#savedList .runrow').count(), 2, 'one tap deletes nothing');
  await del.click();
  await page.waitForFunction(() => document.querySelectorAll('#savedList .runrow').length === 1);
  assert.equal(await text(page, '#savedSum'), '1 run · 191 KB');

  // ---- 6c. a run already on the phone is recognised from its first chunk and not fetched again ----
  await page.click('#btnConnect');
  await page.waitForFunction(() => document.querySelectorAll('#runList .runrow').length >= 2);
  await page.evaluate(() => { window.__logger.log.requests.length = 0; });
  await page.locator('#runList button[aria-label="Download run 2"]').click();
  await page.waitForFunction(() => /RUN0002\.ATL is already on this phone/.test(document.getElementById('log').textContent));
  assert.equal(await page.locator('#savedList .runrow').count(), 1);
  await page.click('#btnConnect');
  await page.waitForFunction(() => document.getElementById('state').textContent === 'Disconnected');

  // ---- 6d. no signal: the app still opens, and the saved run still opens ----
  await page.waitForFunction(() => /stored on this phone/.test(document.getElementById('appState').textContent));
  await ctx.setOffline(true);
  await page.reload();
  assert.equal(await text(page, '#buildNo'), String(BUILD));
  await page.waitForFunction(() => document.querySelectorAll('#savedList .runrow').length === 1);
  await page.locator('#savedList button[aria-label="View saved RUN0002.ATL"]').click();
  await page.waitForSelector('#runCard:not([hidden])');
  assert.match(await text(page, '#rvFacts'), /19,994 samples/);
  await page.click('#btnUpdate');
  // (Playwright's offline switch does not reach the browser's own fetch of sw.js, so this only shows that the button answers.)
  await page.waitForFunction(() => /Could not check|newest build/.test(document.getElementById('appNote').textContent), null, { timeout: 15000 });
  await shot(page, '6-offline');
  await ctx.setOffline(false);

  // ---- 6e. a newer build is published: the next visit picks it up and reloads into it by itself; the runs survive ----
  serveBuild = BUILD + 1;
  await page.reload();
  await page.waitForFunction((b) => document.getElementById('buildNo').textContent === b, String(BUILD + 1), { timeout: 20000 });
  await page.waitForFunction(() => document.querySelectorAll('#savedList .runrow').length === 1);
  // ... but never in the middle of a session with the logger: it waits for the disconnect
  await page.click('#btnConnect');
  await page.waitForFunction(() => document.querySelectorAll('#runList .runrow').length >= 2);
  serveBuild = BUILD + 2;
  await page.click('#btnUpdate');
  await page.waitForFunction(() => /loads when you disconnect/.test(document.getElementById('appNote').textContent), null, { timeout: 20000 });
  assert.equal(await text(page, '#buildNo'), String(BUILD + 1)); assert.equal(await text(page, '#state'), 'Connected (WebUSB)');
  await page.click('#btnConnect');
  await page.waitForFunction((b) => document.getElementById('buildNo').textContent === b, String(BUILD + 2), { timeout: 20000 });
  serveBuild = null;
  assert.deepEqual(outside, [], 'the page asked for nothing outside its own folder');
  await ctx.close();
}

// ---- 7. a link that loses lines: the download still ends with the exact file, and says how many retries it took ----
{
  const { page, ctx } = await open({ dropLine: 0.06, cutLine: 0.04, seed: 11 });
  await page.click('#btnConnect');
  await page.waitForFunction(() => document.querySelectorAll('#runList .runrow').length === 2);
  await page.locator('#runList button[aria-label="Download run 2"]').click();
  await page.waitForSelector('#runCard:not([hidden])', { timeout: 60000 });
  const m = /--- got RUN0002\.ATL: 195072 bytes in [\d.]+ s \([^)]*\), (\d+) retries, (\d+) request/.exec(await text(page, '#log'));
  assert.ok(m && +m[1] > 0, 'retries were needed and reported');
  assert.match(await text(page, '#rvFacts'), /19,994 samples/);
  // ---- 8. cancel part way: the logger's stream is stopped and the page is usable again ----
  await page.evaluate(() => { window.__logger.log.aborts = 0; });
  await page.locator('#runList button[aria-label="Download run 1"]').click();
  await page.waitForSelector('#dlBox:not([hidden])');
  await page.click('#btnCancel');
  await page.waitForFunction(() => /cancelled/.test(document.getElementById('runNote').textContent));
  assert.equal(await page.isHidden('#dlBox'), true); assert.equal(await page.isDisabled('#btnStatus'), false);
  assert.equal(await page.evaluate(() => window.__logger.lineBuffer()), '');
  await ctx.close();
}

// ---- 9. the logger refuses to start: the reason is shown, Start is usable again ----
{
  const { page, ctx } = await open({ startRefusal: 'no card' });
  await page.click('#btnConnect');
  await page.waitForFunction(() => document.querySelectorAll('#runList .runrow').length === 2);
  await page.click('#btnStart');
  await page.waitForFunction(() => /refused to start: no card/.test(document.getElementById('cmdNote').textContent));
  assert.equal(await page.isDisabled('#btnStart'), false);
  await shot(page, '7-refused');
  await ctx.close();
}

// ---- 10. calibration: two positions and a distance for the fork, saved on the logger; then lent to a run recorded before it ----
{
  const { page, ctx } = await open({ pot: { fork: 1262, shock: 10798 } });
  assert.equal(await text(page, '#calState'), 'Connect the logger to calibrate.');
  await page.click('#btnConnect');
  await page.waitForSelector('#calBody:not([hidden])');
  assert.equal(await text(page, '#calForkNow'), 'FORK: not calibrated'); assert.equal(await text(page, '#calShockNow'), 'SHOCK: not calibrated');
  const saves = () => page.evaluate(() => window.__logger.log.saves);
  await page.click('#btnCalSave');
  await page.waitForFunction(() => /Nothing to save/.test(document.getElementById('calNote').textContent));
  await page.click('#btnForkZ');
  await page.waitForFunction(() => document.getElementById('calForkZ').textContent === '1,262');
  // the pot was not moved: the second position reads the same, and the app refuses to build a calibration on it
  await page.click('#btnForkF');
  await page.waitForFunction(() => /almost the same at both positions/.test(document.getElementById('calNote').textContent));
  await page.fill('#inForkMm', '160');
  await page.click('#btnCalSave');
  await page.waitForFunction(() => /^Fork: .*almost the same.* Nothing was saved\.$/.test(document.getElementById('calNote').textContent));
  assert.equal(await saves(), 0);
  // now it is moved to the other end
  await page.evaluate(() => window.__logger.setPot('fork', 64203));
  await page.click('#btnForkF');
  await page.waitForFunction(() => document.getElementById('calForkF').textContent === '64,203');
  assert.match(await text(page, '#calNote'), /moved 96 % of its range/);
  await page.fill('#inForkMm', '');
  await page.click('#btnCalSave');
  await page.waitForFunction(() => /^Fork: Enter the distance.* Nothing was saved\.$/.test(document.getElementById('calNote').textContent));
  assert.equal(await saves(), 0);
  await page.fill('#inForkMm', '160');
  await page.click('summary'); await page.fill('#in_wheel_f_circ_mm', '2325');
  await shot(page, '8-calibrate');
  await page.click('#btnCalSave');
  await page.waitForFunction(() => /Saved on the logger/.test(document.getElementById('calNote').textContent));
  assert.equal(await text(page, '#calForkNow'), 'FORK: 160 mm between codes 1,262 and 64,203'); assert.equal(await text(page, '#calShockNow'), 'SHOCK: not calibrated');
  const kept = await page.evaluate(() => window.__logger.cal().saved);
  assert.deepEqual([kept.fork_zero_code, kept.fork_full_code, kept.fork_stroke_mm, kept.shock_full_code, kept.wheel_f_circ_mm], [1262, 64203, '160.000', 65536, 2325]);
  assert.equal(await saves(), 1); assert.equal(await text(page, '#calForkZ'), 'not set'); assert.equal(await page.inputValue('#inForkMm'), '');
  assert.match(await text(page, '#log'), /--- calibration saved: fork 160 mm between codes 1,262 and 64,203; shock not calibrated ---/);
  // no calibrating in the middle of a run
  await page.click('#btnStart');
  await page.waitForFunction(() => document.getElementById('calState').textContent === 'Stop the run to calibrate.');
  assert.equal(await page.isDisabled('#btnForkZ'), true); assert.equal(await page.isDisabled('#btnCalSave'), true);
  await page.click('#btnStop');
  await page.waitForFunction(() => document.getElementById('calState').textContent === 'On the logger now:');

  // a run recorded before this (the fixture is uncalibrated) can borrow it: the fork turns into millimetres, the shock stays as it was
  await page.locator('#runList button[aria-label="Download run 2"]').click();
  await page.waitForSelector('#runCard:not([hidden])', { timeout: 30000 });
  assert.match(await text(page, '#calOfferText'), /recorded before the fork was calibrated[\s\S]*only right if the pot has not been moved/);
  assert.match(await text(page, '#rvWarn'), /^Not calibrated/);
  await page.click('#btnCalApply');
  await page.waitForFunction(() => /Shown with the logger's current calibration/.test(document.getElementById('rvWarn').textContent));
  assert.match(await text(page, '#rvWarn'), /The shock is not calibrated/);
  assert.equal(await text(page, '#pTraces .rvUnit'), '% of travel (fork), pot range (shock)');
  const box = await page.locator('#trace').boundingBox();
  await page.touchscreen.tap(box.x + box.width * 0.5, box.y + box.height * 0.5);
  assert.match(await text(page, '#readout'), /FORK [\d.]+ mm · SHOCK [\d.]+ %/);
  await page.click('#tabTravel');
  assert.match(await text(page, '#tblTravel'), /Deepest\s+160\.0 mm \(100 %\)\s+17\.0 %/);
  await page.click('#tabSpeed');
  assert.match(await text(page, '#speedNote'), /shock is not calibrated, so it is left off this chart/);
  assert.match(await text(page, '#tblSpeed'), /Compression, peak\s+\d+ mm\/s\s+\d+ %\/s/);
  await shot(page, '9-lent-calibration');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#btnCsv')]);
  const row = readFileSync(await dl.path(), 'utf8').split('\n')[1].split(',');
  assert.ok(Math.abs(+row[1] - (0.04155 * 65536 - 1262) * 160 / (64203 - 1262)) < 0.02, 'the saved CSV is in mm too: ' + row[1]);
  assert.equal(row[2], '16.278', 'the shock column is untouched');
  await page.click('#tabTraces'); await page.click('#btnCalApply');
  await page.waitForFunction(() => /^Not calibrated/.test(document.getElementById('rvWarn').textContent));
  assert.equal(await text(page, '#btnCalApply'), 'APPLY THE CURRENT CALIBRATION');
  await page.click('#btnConnect');
  await page.waitForFunction(() => document.getElementById('calState').textContent === 'Connect the logger to calibrate.');
  assert.equal(await page.isHidden('#calBody'), true);
  await ctx.close();
}

// ---- 11. a slow phone: the page's script takes 12 ms over every piece of text, far past the logger's 5 ms patience.
//          Reads are kept queued in the browser, so nothing is lost: status, the run list and the calibration all arrive whole. ----
{
  const { page, ctx } = await open({ pot: { fork: 1262, shock: 10798 } }, 12);
  await page.click('#btnConnect');
  await page.waitForSelector('#calBody:not([hidden])', { timeout: 20000 });
  const usb = await page.evaluate(() => window.__usb);
  assert.equal(usb.dropped, 0, 'the logger had to throw output away: ' + JSON.stringify(usb));
  assert.ok(usb.maxWaiting >= 16, 'reads kept waiting: ' + usb.maxWaiting);
  assert.equal(await text(page, '#tBatt'), '92 % · 4.18 V'); assert.equal(await text(page, '#tSats'), '16');
  assert.equal(await page.locator('#runList .runrow').count(), 2);
  assert.equal(await page.evaluate(() => window.__logger.log.commands.filter((c) => c === 'status').length), 1, 'status was whole the first time');
  assert.equal(await page.evaluate(() => window.__logger.log.commands.filter((c) => c === 'cal show').length), 1);
  await page.click('#btnForkZ');
  await page.waitForFunction(() => document.getElementById('calForkZ').textContent === '1,262');
  assert.equal((await page.evaluate(() => window.__usb)).dropped, 0);
  // A download at this speed is a different matter: 12 ms per chunk, sustained, is slower than the logger sends, so chunks are
  // lost. The download asks again from the last good byte and still ends with the exact file.
  await page.locator('#runList button[aria-label="Download run 2"]').click();
  await page.waitForSelector('#runCard:not([hidden])', { timeout: 120000 });
  await page.waitForFunction(() => /--- got RUN0002\.ATL: 195072 bytes/.test(document.getElementById('log').textContent));
  assert.match(await text(page, '#rvFacts'), /19,994 samples/);
  await ctx.close();
}

// ---- 12. and when lines are lost anyway: status and the calibration listing are asked for again, never half believed;
//          a cut line does not swallow the next answer; live lines stay out of the log ----
{
  const { page, ctx } = await open({ pot: { fork: 37286, shock: 9199 }, dropIf: function (l) {
    // lose the 'run' line of the first status, and everything from shock_full_code on in the first calibration listing
    const seen = window.__seen || (window.__seen = {});
    if (/^run\s+:/.test(l) && !seen.run) { seen.run = 1; return true; }
    if (/shock_full_code/.test(l) && !seen.cal) { seen.cal = 1; seen.cut = 9; return true; }
    if (seen.cut > 0 && /=|not saved until/.test(l)) { seen.cut--; return true; }
    return false;
  }.toString() });
  await page.click('#btnConnect');
  await page.waitForSelector('#calBody:not([hidden])', { timeout: 20000 });
  assert.equal(await page.evaluate(() => window.__logger.log.commands.filter((c) => c === 'status').length), 2);
  assert.equal(await page.evaluate(() => window.__logger.log.commands.filter((c) => c === 'cal show').length), 2);
  assert.equal(await page.isDisabled('#btnStart'), false, 'the recording state is known, so Start works');
  assert.equal(await text(page, '#calShockNow'), 'SHOCK: not calibrated');
  await page.waitForFunction(() => /status came back incomplete, asking again/.test(document.getElementById('log').textContent));
  await page.click('#btnLive');
  await page.waitForFunction(() => /%/.test(document.getElementById('vFork').textContent));
  await page.click('#btnForkZ');
  await page.waitForFunction(() => document.getElementById('calForkZ').textContent === '37,286');
  await page.waitForTimeout(400);
  assert.doesNotMatch(await text(page, '#log'), /codes CH0|pin mV|brake F|did not answer/);
  await ctx.close();
}

await browser.close(); server.close();
assert.deepEqual(errors, [], 'no page errors');
console.log('page test passed');
