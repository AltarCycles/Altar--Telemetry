// Run: node tests/cal.test.mjs   Checks the calibration helper (docs/cal.js) against the stand-in logger, and its numbers against the decoder.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { fakeLogger } from './fake-logger.mjs';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const ATL = require(path.join(here, '..', 'docs', 'atl.js'));
const Cal = require(path.join(here, '..', 'docs', 'cal.js'));
const q = { timeoutMs: 150, quietMs: 40 };

// the checks that stop a useless calibration
assert.equal(Cal.check(1260, 64275, 160).ok, true); assert.equal(Cal.check(64275, 1260, 160).reversed, true); assert.equal(Cal.check(64275, 1260, 160).ok, true);
assert.match(Cal.check(1490, 1500, 160).problem, /almost the same/); assert.match(Cal.check(1260, 64275, NaN).problem, /Enter the distance/);
assert.match(Cal.check(1260, 64275, 1200).problem, /1000 mm or less/); assert.match(Cal.check(NaN, 64275, 160).problem, /Set both/);
assert.equal(Cal.parseMm('160'), 160); assert.equal(Cal.parseMm(' 57,5 '), 57.5); assert.equal(Cal.parseMm('57.1234'), 57.123);
assert.ok(Number.isNaN(Cal.parseMm('')) && Number.isNaN(Cal.parseMm('16o')) && Number.isNaN(Cal.parseMm('-5')) && Number.isNaN(Cal.parseMm('1e3')));
assert.equal(Cal.mmOf(1260, 1260, 64275, 160), 0); assert.equal(Cal.mmOf(64275, 1260, 64275, 160), 160);
assert.ok(Math.abs(Cal.mmOf(32767.5, 1260, 64275, 160) - 80) < 1e-9); assert.equal(Cal.mmOf(1260, 64275, 1260, 160), 160);   // a pot mounted the other way round

// show: every setting, in the form the decoder takes as an override
{
  const io = fakeLogger({});
  const c = await Cal.show(io, q);
  assert.equal(c.values.fork_zero_code, '0'); assert.equal(c.values.fork_stroke_mm, '100.000'); assert.equal(c.values.wheel_f_circ_mm, '2290'); assert.equal(c.values.gps_port, 'ddc');
  assert.equal(Cal.isDefault(c.values, 'fork'), true); assert.match(c.text, /^fork_zero_code=0\nfork_full_code=65536\nfork_stroke_mm=100\.000\n/);
}
// the whole routine for a fork: two captures, the distance, save; the shock is left alone
{
  const io = fakeLogger({}, { pot: { fork: 1262, shock: 10798 } });
  assert.equal(await Cal.capture(io, 'fork', 'zero', q), 1262);
  io.setPot('fork', 64203);
  assert.equal(await Cal.capture(io, 'fork', 'full', q), 64203);
  await Cal.set(io, 'fork_stroke_mm', '160', q);
  assert.equal(io.cal().saved.fork_full_code, 65536, 'nothing is kept until save');
  await Cal.save(io, q);
  const c = await Cal.show(io, q);
  assert.deepEqual([c.values.fork_zero_code, c.values.fork_full_code, c.values.fork_stroke_mm], ['1262', '64203', '160.000']);
  assert.equal(Cal.isDefault(c.values, 'fork'), false); assert.equal(Cal.isDefault(c.values, 'shock'), true);
  assert.deepEqual(io.cal().saved, io.cal().working); assert.equal(io.log.saves, 1); assert.equal(io.lineBuffer(), '');
  // that calibration applied to the fixture run gives millimetres: the pot's top reading, code 64203, is the full 160 mm
  const file = new Uint8Array(readFileSync(path.join(here, 'fixtures', 'RUN0002-bench.ATL')));
  const log = ATL.decode(file, c.text), info = ATL.info(log), cols = ATL.columns(log, 10);
  assert.equal(info.calibrated, true); assert.equal(info.calFork, true); assert.equal(info.calShock, false);
  let mx = -Infinity; for (let i = 0; i < cols.n; i++) if (cols.fork[i] > mx) mx = cols.fork[i];
  assert.ok(Math.abs(mx - 160) < 0.5, 'deepest fork reading ' + mx);
  const plain = ATL.info(ATL.decode(file)); assert.equal(plain.calibrated, false); assert.equal(plain.calFork, false);
}
// refusals come back as plain sentences
{
  const io = fakeLogger({});
  await assert.rejects(Cal.set(io, 'fork_stroke_mm', '0', q), /out of range/);
  await assert.rejects(Cal.set(io, 'fork_stroke_mm', 'abc', q), /could not read "abc"/);
  await assert.rejects(Cal.set(io, 'fork_colour', '3', q), /does not know the setting fork_colour/);
  await assert.rejects(Cal.set(io, 'wheel_f_circ_mm', '100', q), /out of range/);
  await Cal.set(io, 'wheel_f_circ_mm', '2325', q); await Cal.set(io, 'wheel_r_ppr', '6', q);
  await assert.rejects(Cal.save(fakeLogger({}, { noCard: true }), q), /could not save/);
  await assert.rejects(Cal.capture(fakeLogger({}, { samplerOff: true }), 'fork', 'zero', q), /not sampling/);
  await assert.rejects(Cal.show(fakeLogger({}, { noCal: true }), q), /does not have that command/);
  await assert.rejects(Cal.capture({ setLineHandler() {}, async write() {} }, 'fork', 'zero', q), /did not answer/);
}
// a live printout running when the command goes out is stopped by the leading carriage return, not mistaken for an answer
{
  const io = fakeLogger({}, { pot: { fork: 5000, shock: 6000 } });
  await io.write('\rlive 240\r');
  assert.equal(await Cal.capture(io, 'shock', 'zero', q), 6000);
}
// what the phone showed on 23 Dec 2026: the listing cut off part way, then the next answer glued onto the cut line
{
  const io = fakeLogger({}, { dropNth: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14] });      // first 'cal show': everything after shock_zero_code is lost
  const c = await Cal.show(io, q);
  assert.equal(c.values.shock_full_code, '65536'); assert.equal(c.values.wheel_r_ppr, '1');
  assert.equal(io.log.commands.filter((x) => x === 'cal show').length, 2, 'the cut listing was not accepted; it was asked for again');
  const never = fakeLogger({}, { dropIf: (l) => /shock_full_code/.test(l) });        // that one line never gets through
  await assert.rejects(Cal.show(never, q), /kept arriving incomplete/);
  assert.equal(never.log.commands.filter((x) => x === 'cal show').length, 4);
  // a capture answer with the tail of a cut line in front of it is still read
  let h = null; const glued = { setLineHandler(fn) { h = fn; }, async write() { setTimeout(() => h && h("  shock_full_codefork zero = 37286 (average of 100 readings; 'cal save' to keep)"), 0); } };
  assert.equal(await Cal.capture(glued, 'fork', 'zero', q), 37286);
}
console.log('cal tests passed');
