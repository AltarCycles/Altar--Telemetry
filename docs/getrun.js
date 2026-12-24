/* Pulls a run file off the logger over its text console (firmware 0.3.1 and later, the 'get' command). No DOM, no network.
 *
 *   get <run> [offset] [count]  ->  ATLGET <name> <file size> <first offset> <end offset>          (decimal)
 *                                   D <offset hex8> <length hex4> <crc16 hex4> <base64>             one line per 1,536-byte chunk
 *                                   ATLEND <end offset>   |   ATLABORT <reason>   |   ATLERR <code> <offset>
 *
 * The logger drops console output when the host stops reading for 5 ms, so lines can go missing or arrive cut. Every chunk
 * carries its own offset and CRC-16; the receiver takes only the next expected byte range and asks again from the last good
 * byte for anything else. When lines keep going missing it asks for smaller pieces at a time (down to one chunk per request).
 *
 *   io = { write(string) -> Promise, setLineHandler(fn or null) }      lines arrive without their line ending or "> " prompt
 *   GetRun.download(io, runNumber, { onProgress, signal, crc16, match }) -> Promise<{ name, bytes: Uint8Array, restarts, requests, ms, reused? }>
 *     match(name, size, firstBytes) -> Uint8Array or null: a copy the caller already holds; when given, the download stops there and returns it
 *   GetRun.list(io) -> Promise<[{ name, run, size }]>
 */
(function (root) {
'use strict';

const CHUNK = 1536;
const ABORT_KEYS = 'x\x7F';     // 'x' stops a download in progress; if none is running the delete that follows takes the 'x' back out of the logger's line buffer
const REFUSALS = [
  [/^stop the run first/, 'The logger is recording. Stop the run, then download.'],
  [/^parked:/, 'The logger is parked (power-off requested). Press its button first.'],
  [/^no card/, 'The logger reports no memory card.'],
  [/^cannot open (\S+)/, 'The logger cannot open that run file.'],
  [/^usage: get/, 'The logger did not accept the request.'],
  [/^unknown command 'get'/, 'This logger\'s firmware is older than 0.3.1 and has no download command.']
];

function GetError(message, code) { const e = new Error(message); e.name = 'GetError'; e.code = code || 'failed'; return e; }

function b64ToBytes(s) {
  if (typeof atob === 'function') {
    const bin = atob(s), out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(s, 'base64'));
}

// One console line -> what it is. Pure; the tests feed it real lines.
function parseLine(l) {
  let m = /^ATLGET (\S+) (\d+) (\d+) (\d+)$/.exec(l);
  if (m) return { kind: 'get', name: m[1], size: +m[2], first: +m[3], end: +m[4] };
  m = /^D ([0-9A-F]{8}) ([0-9A-F]{4}) ([0-9A-F]{4}) ([A-Za-z0-9+/]*={0,2})$/.exec(l);
  if (m) return { kind: 'data', off: parseInt(m[1], 16), len: parseInt(m[2], 16), crc: parseInt(m[3], 16), b64: m[4] };
  if (/^D /.test(l)) return { kind: 'garbled' };
  m = /^ATLEND (\d+)$/.exec(l);
  if (m) return { kind: 'end', off: +m[1] };
  m = /^ATLABORT (\S+)/.exec(l);
  if (m) return { kind: 'abort', reason: m[1] };
  m = /^ATLERR (-?\d+) (\d+)/.exec(l);
  if (m) return { kind: 'err', code: +m[1], off: +m[2] };
  for (const r of REFUSALS) if (r[0].test(l)) return { kind: 'refused', message: r[1] };
  if (/ATLGET|ATLEND|ATLABORT|ATLERR/.test(l)) return { kind: 'garbled' };     // a marker glued onto a cut line
  return { kind: 'other' };
}

function lineQueue(io) {
  const q = []; let wake = null;
  io.setLineHandler(function (l) { q.push(l); if (wake) { const w = wake; wake = null; w(); } });
  return {
    // next line, or null after `ms` with nothing
    next: function (ms) {
      if (q.length) return Promise.resolve(q.shift());
      return new Promise(function (res) {
        const t = setTimeout(function () { wake = null; res(null); }, ms);
        wake = function () { clearTimeout(t); res(q.shift()); };
      });
    },
    close: function () { io.setLineHandler(null); if (wake) { const w = wake; wake = null; q.push(null); w(); } }
  };
}

async function download(io, run, opts) {
  opts = opts || {};
  const crc16 = opts.crc16 || (root.ATL && root.ATL.crc16);
  if (!crc16) throw GetError('crc16 function missing');
  const T = Object.assign({ firstLineMs: 2500, lineMs: 1500, quietMs: 250, abortMs: 1200, endMs: 300, maxStall: 12 }, opts.timing || {});
  const onProgress = opts.onProgress || function () {};
  const signal = opts.signal;
  const t0 = Date.now();
  const q = lineQueue(io);
  let name = null, size = null, buf = null, got = 0, restarts = 0, requests = 0, stall = 0, readErrors = 0;
  let window = Infinity;          // chunks per request; shrinks when lines go missing
  let asked = false;

  const cancelled = function () { return signal && signal.aborted; };
  // stop whatever the logger is sending and let stale lines drain
  async function quiet() {
    try { await io.write(ABORT_KEYS); } catch (e) { throw GetError('The cable link stopped: ' + e.message, 'link'); }
    const until = Date.now() + T.abortMs;
    for (;;) {
      const l = await q.next(T.quietMs);
      if (l === null) return;
      if (parseLine(l).kind === 'abort' || Date.now() > until) { await q.next(60); return; }
    }
  }

  try {
    for (;;) {
      if (cancelled()) { await quiet(); throw GetError('Download cancelled.', 'cancelled'); }
      if (size !== null && got >= size) break;
      if (stall > T.maxStall) throw GetError('The download keeps stalling at byte ' + got + '. Check the cable and try again.', 'stalled');

      const count = window === Infinity ? '' : ' ' + (window * CHUNK);
      requests++;
      try { await io.write('get ' + run + ' ' + got + count + '\r'); } catch (e) { throw GetError('The cable link stopped: ' + e.message, 'link'); }

      // 1. the ATLGET header
      let started = false, fault = null, segEnd = 0;
      const headerBy = Date.now() + T.firstLineMs;
      while (!started && !fault) {
        const l = await q.next(Math.max(1, headerBy - Date.now()));
        if (l === null) { fault = 'no answer'; break; }
        const p = parseLine(l);
        if (p.kind === 'refused') throw GetError(p.message, 'refused');
        if (p.kind === 'abort' && p.reason === 'busy') throw GetError('The logger is busy (recording or self-test). Stop the run, then download.', 'refused');
        if (p.kind === 'get') {
          if (size !== null && (p.size !== size || p.name !== name)) throw GetError('The file changed on the logger during the download.', 'changed');
          if (size === null) { name = p.name; size = p.size; buf = new Uint8Array(size); onProgress({ name: name, size: size, got: 0, restarts: 0 }); }
          if (p.first !== got || p.end > size || p.end < p.first) { fault = 'wrong range'; break; }
          started = true; segEnd = p.end;
        }
        else if (p.kind === 'data' || p.kind === 'garbled') { fault = 'missed the start'; break; }   // the ATLGET line itself went missing
        if (!started && Date.now() > headerBy) fault = 'no answer';
      }

      // 2. the chunks, in order
      let before = got;
      while (started && !fault) {
        if (cancelled()) break;
        const l = await q.next(T.lineMs);
        if (l === null) { fault = 'went quiet'; break; }
        const p = parseLine(l);
        if (p.kind === 'data') {
          if (p.off !== got) { fault = 'missing lines'; break; }
          let bytes;
          try { bytes = b64ToBytes(p.b64); } catch (e) { fault = 'cut line'; break; }
          if (bytes.length !== p.len || p.len === 0 || got + p.len > size || crc16(bytes, 0, bytes.length) !== p.crc) { fault = 'damaged line'; break; }
          buf.set(bytes, got); got += p.len;
          onProgress({ name: name, size: size, got: got, restarts: restarts });
          if (opts.match && !asked && (got >= CHUNK || got >= size)) {
            // The first chunk holds the file header (run number, start time, CRC): enough to tell whether the caller already has this file.
            asked = true;
            let known = null;
            try { known = await opts.match(name, size, buf.subarray(0, got)); } catch (e) {}
            if (known && known.length === size) { await quiet(); return { name: name, bytes: known, restarts: restarts, requests: requests, ms: Date.now() - t0, reused: true }; }
          }
          if (got >= segEnd) { await q.next(T.endMs); break; }      // every byte asked for is in: the ATLEND line is a formality, lost or not
        } else if (p.kind === 'end') {
          if (p.off !== got) fault = 'missing lines';
          break;
        } else if (p.kind === 'garbled') { fault = 'cut line'; break; }
        else if (p.kind === 'abort') { if (p.reason === 'busy') throw GetError('The logger is busy (recording or self-test). Stop the run, then download.', 'refused'); fault = 'stopped'; break; }
        else if (p.kind === 'err') { if (++readErrors > 3) throw GetError('The logger cannot read its memory card (error ' + p.code + ' at byte ' + p.off + ').', 'card'); fault = 'card read error'; break; }
        else if (p.kind === 'refused') throw GetError(p.message, 'refused');
        // anything else (a stray status line) is ignored
      }

      if (fault) {
        restarts++;
        stall = got > before ? 0 : stall + 1;
        // lines went missing: ask for less at a time. 32 chunks, then 8, 2, 1.
        if (fault !== 'no answer' || stall > 1) window = window === Infinity ? 32 : Math.max(1, Math.floor(window / 4));
        await quiet();
      } else stall = 0;
    }
    if (got !== size) throw GetError('Download ended at ' + got + ' of ' + size + ' bytes.', 'short');
    return { name: name, bytes: buf, restarts: restarts, requests: requests, ms: Date.now() - t0 };
  } finally { q.close(); }
}

// 'ls' has no end marker: take lines until the console goes quiet.
async function listOnce(io, T) {
  const q = lineQueue(io), out = [];
  try {
    await io.write('\rls\r');
    let wait = T.firstMs;
    for (;;) {
      const l = await q.next(wait);
      if (l === null) break;
      if (/^no card/.test(l)) throw GetError('The logger reports no memory card.', 'refused');
      const m = /^\s*(RUN(\d{4})\.ATL)\s+(\d+) bytes\s*$/.exec(l);
      if (m) { out.push({ name: m[1], run: +m[2], size: +m[3] }); wait = T.quietMs; }
      else if (/\S/.test(l)) wait = T.quietMs;
    }
  } finally { q.close(); }
  out.sort(function (a, b) { return b.run - a.run; });
  return out;
}
// The logger can lose lines of a printout, and a short list looks just like a complete one. So the list is asked for until two
// answers in a row are the same (normally the first two), up to five times.
async function list(io, opts) {
  const T = Object.assign({ firstMs: 2500, quietMs: 300 }, (opts || {}).timing || {});
  const key = function (l) { return l.map(function (r) { return r.name + ':' + r.size; }).join(','); };
  let prev = await listOnce(io, T);
  for (let k = 0; k < 4; k++) {
    const cur = await listOnce(io, T);
    if (key(cur) === key(prev)) return cur;
    prev = cur.length >= prev.length ? cur : prev;
  }
  return prev;
}

const GetRun = { download: download, list: list, parseLine: parseLine, GetError: GetError, CHUNK: CHUNK, ABORT_KEYS: ABORT_KEYS };
if (typeof module !== 'undefined' && module.exports) module.exports = GetRun;
else root.GetRun = GetRun;
})(typeof globalThis !== 'undefined' ? globalThis : this);
