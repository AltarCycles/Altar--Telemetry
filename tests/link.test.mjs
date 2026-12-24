// Run: node tests/link.test.mjs   (no dependencies). Checks the console-text parsers in docs/index.html against real logger output.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const html = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'index.html'), 'utf8');
const src = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
const mod = { exports: {} };
new Function('module', src)(mod);
const { Parse, envelope, seriesRange } = mod.exports;

// one build number in three places: the page header, the page script, the offline copy's cache name
const swSrc = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'sw.js'), 'utf8');
const b1 = /id="buildNo">(\d+)</.exec(html)[1], b2 = /const BUILD = (\d+);/.exec(src)[1], b3 = /const BUILD = (\d+);/.exec(swSrc)[1];
assert.ok(b1 === b2 && b2 === b3, `build numbers differ: header ${b1}, page ${b2}, sw.js ${b3}`);
// every file the page loads is in the offline list
const files = /const FILES = \[([^\]]*)\]/.exec(swSrc)[1];
for (const m of html.matchAll(/(?:src|href)="([^"#:]+)"/g)) assert.ok(files.includes("'" + m[1] + "'"), m[1] + ' is not in sw.js FILES');

// lines copied from the prototype's console, firmware 0.3.1, 20 and 23 Dec 2026
assert.deepEqual(Parse.codes('> codes CH0 fork 3451 CH1 shock 10694 CH2 brF 253 CH3 brR 136 | CH4 11406 CH5 11377 CH6 11325 CH7 11345'),
  { fork: 3451, shock: 10694, brakeF: 253, brakeR: 136 });
assert.equal(Parse.codes('  pin mV: CH0 75 CH1 543 CH2 13 CH3 6 | CH4 781'), null);
assert.deepEqual(Parse.battery('battery   : 4146 mV, 85 %, usb console open, charger state not readable on this board'), { mv: 4146, pct: 85 });
assert.equal(Parse.sats('gps       : u-blox DDC on the Qwiic bus (I2C 0x42), cfg ok, fix yes, sats 15, pvt frames 2866479, bytes 286650850'), 15);
assert.equal(Parse.sats('gps       : NOT CONNECTED (no answer from the module at I2C address 0x42)'), null);
assert.equal(Parse.firmware('ATL-1 firmware 0.3.1, log format v3, built Dec 20 2026 10:56:08'), '0.3.1');
assert.equal(Parse.run('run       : idle, last run 3'), 'idle, last run 3');
assert.equal(Parse.run('recording run 4'), 'recording run 4');
assert.equal(Parse.run('run 4 closed (console) in 11 ms'), 'idle, last run 4');
assert.equal(Parse.pct(0), 0); assert.equal(Parse.pct(65535), 100); assert.equal(Parse.pct(70000), 100);
assert.ok(Math.abs(Parse.pct(64203) - 97.97) < 0.01);

// the splitter: chunks cut anywhere, CR LF / LF / CR endings, prompt stripped, partial line held back
const sp = Parse.splitter();
assert.deepEqual(sp('state     : rea'), []);
assert.deepEqual(sp('dy\r\nuptime    : 10 s\r\n> '), ['state     : ready', 'uptime    : 10 s']);
assert.deepEqual(sp('codes CH0 fork 1 CH1 shock 2 CH2 brF 3 CH3 brR 4\r\n'), ['codes CH0 fork 1 CH1 shock 2 CH2 brF 3 CH3 brR 4']);
assert.deepEqual(sp('a\nb\rc'), ['a', 'b']);

// recording state, from every line that tells it
assert.deepEqual(Parse.rec('recording run 4'), { on: true, run: 4, fresh: true });
assert.deepEqual(Parse.rec('run       : recording run 4'), { on: true, run: 4, fresh: false });
assert.deepEqual(Parse.rec('run       : idle, last run 3'), { on: false, run: 3, fresh: false });
assert.deepEqual(Parse.rec('run 4 closed (console) in 7 ms'), { on: false, run: 4, fresh: true });
assert.deepEqual(Parse.rec('not recording'), { on: false, run: null, fresh: false });
assert.deepEqual(Parse.rec('refused: already recording'), { on: true, run: null, fresh: false });
assert.equal(Parse.rec('state     : recording'), null);
assert.equal(Parse.refused('refused: no card'), 'no card'); assert.equal(Parse.refused('start refused: low battery'), 'low battery'); assert.equal(Parse.refused('recording run 4'), null);
assert.equal(Parse.clock(0), '0:00'); assert.equal(Parse.clock(75.9), '1:15'); assert.equal(Parse.clock(600), '10:00');
assert.equal(Parse.kb(900), '900 B'); assert.equal(Parse.kb(58368), '57 KB'); assert.equal(Parse.kb(1536), '1.5 KB'); assert.equal(Parse.kb(5800000), '5.5 MB');
assert.equal(Parse.saveName('RUN0005.ATL', '2026-12-23 23:41:10'), 'RUN0005_2026-12-23_2341Z'); assert.equal(Parse.saveName('RUN0005.ATL', null), 'RUN0005');

// the trace envelope keeps a one-sample spike and leaves gaps as gaps
const v = new Float32Array(1000).fill(10); v[500] = 99; v[10] = NaN;
const e = envelope(v, 0, 1000, 100);
assert.equal(e.hi[50], 99); assert.equal(e.lo[50], 10); assert.equal(e.hi[49], 10);
assert.ok(Number.isNaN(envelope(new Float32Array(10).fill(NaN), 0, 10, 5).lo[0]));
const z = envelope(v, 490, 510, 20); assert.equal(z.hi[10], 99); assert.equal(z.lo[10], 99); assert.equal(z.hi[9], 10);     // zoomed to 20 samples, one per column
assert.deepEqual(seriesRange(v, 0, 1000), { lo: 10, hi: 99 }); assert.deepEqual(seriesRange(v, 0, 400), { lo: 10, hi: 10 }); assert.equal(seriesRange(new Float32Array(3).fill(NaN), 0, 3), null);

// a cut line is handed back by flush, the prompt alone is not; the next answer then stands on its own
const sp2 = Parse.splitter();
assert.deepEqual(sp2('  shock_zero_code=0\r\n  shock_full_code'), ['  shock_zero_code=0']);
assert.equal(sp2.flush(), '  shock_full_code');
assert.deepEqual(sp2("fork zero = 37286 (average of 100 readings; 'cal save' to keep)\r\n> "), ["fork zero = 37286 (average of 100 readings; 'cal save' to keep)"]);
assert.equal(sp2.flush(), '');
// the live printout as the phone showed it on 23 Dec 2026, negative travel included
assert.ok(Parse.liveNoise('  fork -5.638 mm (ratio 38250), shock 14.037 mm (ratio 9199), brake sensor F 21 mV R 9 mV (CH2/CH3 pin x 3/2, only if the sensors are powered)'));
assert.ok(Parse.liveNoise('  pin mV: CH0 75 CH1 543') && Parse.liveNoise('(live stopped)') && Parse.liveNoise('(240 line(s) at 2 Hz; press any key to stop)'));
assert.ok(!Parse.liveNoise("fork zero = 37286 (average of 100 readings; 'cal save' to keep)") && !Parse.liveNoise('battery   : 4178 mV, 92 %'));
console.log('link tests passed');
