// Run: node tests/link.test.mjs   (no dependencies). Checks the console-text parsers in docs/index.html against real logger output.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const html = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'index.html'), 'utf8');
const src = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
const mod = { exports: {} };
new Function('module', src)(mod);
const { Parse } = mod.exports;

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
console.log('link tests passed');
