// Run: node tests/atl.test.mjs   Checks the JavaScript log decoder (docs/atl.js) against output of the firmware repo's Python decoder
// (tools/atl_decode.py) for the same file. The fixture is a 20 s bench recording from the prototype (20 Dec 2026, one pot on the fork
// input, wiring known to be intermittent) with its GPS position and speed replaced by a made-up loop around 35.0, -82.0, because
// this repository is public and a real run says where it was recorded.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const ATL = require(path.join(here, '..', 'docs', 'atl.js'));
const file = new Uint8Array(readFileSync(path.join(here, 'fixtures', 'RUN0002-bench.ATL')));

// number formatting matches Python's "%.Nf" (ties to even on exact halves, which toFixed alone gets wrong)
assert.equal(ATL.fixed(0.5, 0), '0'); assert.equal(ATL.fixed(1.5, 0), '2'); assert.equal(ATL.fixed(2.5, 0), '2');
assert.equal(ATL.fixed(0.125, 2), '0.12'); assert.equal(ATL.fixed(0.375, 2), '0.38'); assert.equal(ATL.fixed(-0.125, 2), '-0.12'); assert.equal(ATL.fixed(-0.5, 0), '-0'); assert.equal(ATL.fixed(0.0625, 3), '0.062');
assert.equal(ATL.fixed(4.154968261718750, 3), '4.155'); assert.equal(ATL.fixed(0, 3), '0.000'); assert.equal(ATL.fixed(19.993, 3), '19.993');
assert.equal(ATL.fixed(0.0005, 3), '0.001');          // 0.0005 is just above the half in binary; Python prints 0.001 too
assert.equal(ATL.crc16(new TextEncoder().encode('123456789'), 0, 9), 0x29B1);
assert.equal(ATL.crc32(new TextEncoder().encode('123456789'), 0, 9), 0xCBF43926);

const log = ATL.decode(file);
const info = ATL.info(log);
assert.equal(info.run, 2); assert.equal(info.format, 3); assert.equal(info.firmware, '0.3.0'); assert.equal(info.board, 'carrier_v2');
assert.equal(info.frames, 1065); assert.equal(info.crcErrors, 0); assert.equal(info.fastSamples, 19994); assert.equal(info.lost, 0);
assert.equal(info.cleanEnd, true); assert.equal(info.calibrated, false); assert.equal(info.startUtc, '2026-12-20 15:44:48');
assert.ok(Math.abs(info.seconds - 19.994) < 1e-9);

// the CSV: every 50th row compared in full with the Python decoder's file, the whole thing by its SHA-256
const want50 = readFileSync(path.join(here, 'fixtures', 'RUN0002-bench.every50.csv'), 'utf8');
assert.equal(ATL.csv(log, { decimate: 50 }), want50);
const full = ATL.csv(log);
assert.equal(full.length, 2126979);
assert.equal(createHash('sha256').update(full).digest('hex'), '395a36bae833026921427dad4362339babfc5682a389fdc00656276cf9415004');
// the six-column version is the same rows, first six fields
const basic = ATL.csv(log, { basic: true, decimate: 50 }).split('\n'), wantRows = want50.split('\n');
assert.equal(basic.length, wantRows.length);
basic.forEach((l, i) => assert.equal(l, wantRows[i].split(',').slice(0, 6).join(',')));

// plotting columns agree with the CSV
const c = ATL.columns(log, 50);
assert.equal(c.n, wantRows.length - 2);
const r7 = wantRows[8].split(',');
assert.ok(Math.abs(c.t[7] - +r7[0]) < 1e-6 && Math.abs(c.fork[7] - +r7[1]) < 1e-3 && Math.abs(c.shock[7] - +r7[2]) < 1e-3);
assert.ok(Number.isNaN(c.speed[0]), 'no GPS fix at the start of this run');

// a calibration override changes the scaling (same keys as the logger's ATL.CFG)
const cal = ATL.decode(file, 'fork_zero_code = 1260\nfork_full_code=64275\nfork_stroke_mm = 160\n# comment\n');
assert.equal(cal.header.cal.fork_stroke_um, 160000);
const cc = ATL.columns(cal, 50);
assert.ok(Math.abs(cc.fork[7] - ((c.fork[7] / 100 * 65536) - 1260) * 160 / (64275 - 1260)) < 0.01);
assert.equal(ATL.info(cal).calibrated, true);

// damaged and cut files still decode, and say what was wrong
const bad = file.slice(); bad[log.header.header_len + 300] ^= 0x55;
const b = ATL.decode(bad);
assert.equal(b.stats.crc_errors >= 1, true); assert.ok(b.stats.fast_samples < 19994 && b.stats.fast_samples > 19900);
const cut = ATL.decode(file.subarray(0, 100000));
assert.equal(ATL.info(cut).cleanEnd, false); assert.ok(cut.stats.fast_samples > 9000);
assert.ok(ATL.csv(cut, { decimate: 100 }).length > 1000);
assert.throws(() => ATL.decode(new Uint8Array(500)), /not an ATL log/);
const hdr = file.slice(); hdr[20] ^= 1;
assert.throws(() => ATL.decode(hdr), /header CRC mismatch/);
console.log('atl tests passed');
