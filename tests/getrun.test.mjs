// Run: node tests/getrun.test.mjs   Checks the download receiver (docs/getrun.js) against a lossy stand-in for the logger's console.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { fakeLogger } from './fake-logger.mjs';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const ATL = require(path.join(here, '..', 'docs', 'atl.js'));
const GetRun = require(path.join(here, '..', 'docs', 'getrun.js'));
const whole = new Uint8Array(readFileSync(path.join(here, 'fixtures', 'RUN0002-bench.ATL')));
const file = whole.subarray(0, 1536 * 24 + 700);       // a short file keeps the lossy runs quick; the last chunk is a partial one
const fast = { firstLineMs: 60, lineMs: 40, quietMs: 15, abortMs: 80, endMs: 30, maxStall: 12 };
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const get = (io, run, extra = {}) => GetRun.download(io, run, { crc16: ATL.crc16, timing: fast, ...extra });

// the line parser, on lines copied from the prototype's console (firmware 0.3.1)
assert.deepEqual(GetRun.parseLine('ATLGET RUN0003.ATL 58368 0 58368'), { kind: 'get', name: 'RUN0003.ATL', size: 58368, first: 0, end: 58368 });
assert.deepEqual(GetRun.parseLine('D 00000600 0003 1A2B QVRM'), { kind: 'data', off: 1536, len: 3, crc: 0x1A2B, b64: 'QVRM' });
assert.equal(GetRun.parseLine('D 00000600 0003 1A2B QVR').kind, 'data');       // length and CRC catch a cut payload, not the pattern
assert.equal(GetRun.parseLine('D 0000060').kind, 'garbled');
assert.equal(GetRun.parseLine('D 00000600 0600 1A2B QVRMATLEND 58368').kind, 'garbled');
assert.deepEqual(GetRun.parseLine('ATLEND 58368'), { kind: 'end', off: 58368 });
assert.deepEqual(GetRun.parseLine('ATLABORT key'), { kind: 'abort', reason: 'key' });
assert.deepEqual(GetRun.parseLine('ATLERR 1 1536'), { kind: 'err', code: 1, off: 1536 });
assert.equal(GetRun.parseLine('stop the run first').kind, 'refused');
assert.equal(GetRun.parseLine("unknown command 'get' (try help)").kind, 'refused');
assert.equal(GetRun.parseLine('battery   : 4146 mV, 85 %').kind, 'other');

// 1. a clean link: one request, no restarts, bytes identical, and the result decodes
{
  const io = fakeLogger({ 3: file });
  const seen = [];
  const r = await get(io, 3, { onProgress: (p) => seen.push(p.got) });
  assert.ok(same(r.bytes, file)); assert.equal(r.restarts, 0); assert.equal(r.requests, 1); assert.equal(r.name, 'RUN0003.ATL');
  assert.equal(seen[seen.length - 1], file.length);
  assert.equal(io.lineBuffer(), '');
  const big = await get(fakeLogger({ 2: whole }), 2);
  assert.ok(same(big.bytes, whole)); assert.equal(big.name, 'RUN0002.ATL');
  const log = ATL.decode(big.bytes);
  assert.equal(log.stats.crc_errors, 0); assert.equal(log.stats.fast_samples, 19994);
}
// 2. lines dropped whole, lines cut and glued to the next one, at several rates and seeds: always the exact file
for (const [dropLine, cutLine, seeds] of [[0.03, 0, [1, 7, 99, 12345]], [0, 0.05, [1, 7, 99, 12345]], [0.15, 0.1, [1, 7, 99]], [0.4, 0.2, [5]]]) {
  for (const seed of seeds) {
    const io = fakeLogger({ 3: file }, { dropLine, cutLine, seed });
    const r = await get(io, 3, { timing: { ...fast, maxStall: 60 } });
    assert.ok(same(r.bytes, file), `drop ${dropLine} cut ${cutLine} seed ${seed}`);
    if (dropLine >= 0.15) assert.ok(r.restarts > 0);
    assert.equal(io.lineBuffer(), '', 'nothing left in the logger\'s line buffer');
  }
}
// 3. the very first line (ATLGET) lost, then the last line (ATLEND) lost
{
  let io = fakeLogger({ 3: file }, { dropNth: [1] });
  let r = await get(io, 3);
  assert.ok(same(r.bytes, file)); assert.equal(r.restarts, 1);
  const lastLine = Math.ceil(file.length / 1536) + 2;
  io = fakeLogger({ 3: file }, { dropNth: [lastLine] });
  r = await get(io, 3);
  assert.ok(same(r.bytes, file)); assert.equal(r.restarts, 0, 'all bytes were in: no need to ask again');
}
// 4. refusals end the download with a plain message and no retry storm
for (const [opts, re] of [[{ recordingAtStart: true }, /recording/], [{ oldFirmware: true }, /older than 0\.3\.1/], [{ recording: true }, /busy/]]) {
  const io = fakeLogger({ 3: file }, opts);
  await assert.rejects(get(io, 3), (e) => e.name === 'GetError' && e.code === 'refused' && re.test(e.message));
  assert.equal(io.log.requests.length, 1);
}
await assert.rejects(get(fakeLogger({ 3: file }), 9), /cannot open/);
// 5. one card read error is retried; the file still arrives whole
{
  const io = fakeLogger({ 3: file }, { readErrorAt: 1536 * 4 });
  const r = await get(io, 3);
  assert.ok(same(r.bytes, file)); assert.equal(r.restarts, 1);
}
// 6. a logger that never answers: gives up, says so
{
  const dead = { setLineHandler() {}, async write() {} };
  await assert.rejects(get(dead, 3, { timing: { ...fast, firstLineMs: 30, maxStall: 3 } }), (e) => e.code === 'stalled');
}
// 7. cancel stops the logger's stream and leaves its line buffer clean
{
  const io = fakeLogger({ 3: file });
  const ctl = new AbortController();
  const p = get(io, 3, { signal: ctl.signal, onProgress: (x) => { if (x.got > 6000) ctl.abort(); } });
  await assert.rejects(p, (e) => e.code === 'cancelled');
  assert.equal(io.log.aborts, 1); assert.equal(io.lineBuffer(), '');
}
// 8. the run list: newest first, other files ignored, no card reported; a listing with a lost line is not believed
{
  const t = { timing: { firstMs: 100, quietMs: 30 } };
  assert.deepEqual(await GetRun.list(fakeLogger({ 1: file.subarray(0, 10), 3: file }, { extraFiles: true }), t),
    [{ name: 'RUN0003.ATL', run: 3, size: file.length }, { name: 'RUN0001.ATL', run: 1, size: 10 }]);
  assert.deepEqual(await GetRun.list(fakeLogger({}), t), []);
  await assert.rejects(GetRun.list(fakeLogger({}, { noCard: true }), t), /no memory card/);
  const io = fakeLogger({ 1: file.subarray(0, 10), 2: file.subarray(0, 20), 3: file }, { dropNth: [2] });   // the first listing loses run 2
  assert.deepEqual((await GetRun.list(io, t)).map((r) => r.run), [3, 2, 1]);
  assert.equal(io.log.commands.filter((c) => c === 'ls').length, 3, 'asked until two listings agreed');
}
// 9. a file the caller already holds is recognised from its first chunk: the stream is stopped, nothing more is fetched
{
  const io = fakeLogger({ 2: whole });
  let asked = 0;
  const r = await get(io, 2, { match: async (name, size, first) => { asked++; assert.equal(name, 'RUN0002.ATL'); assert.equal(size, whole.length); assert.equal(first.length, 1536); return whole; } });
  assert.equal(r.reused, true); assert.ok(same(r.bytes, whole)); assert.equal(asked, 1); assert.equal(io.log.aborts, 1); assert.equal(io.lineBuffer(), '');
  const other = whole.slice(); other[2000] ^= 1;      // same name and size, different file: not ours, so the whole file comes down
  const r2 = await get(fakeLogger({ 2: whole }), 2, { match: async (n, sz, first) => (first.every((v, i) => v === other[i]) && false) || null });
  assert.equal(r2.reused, undefined); assert.ok(same(r2.bytes, whole));
}
console.log('getrun tests passed');
