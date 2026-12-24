/* Calibration over the logger's console (the firmware's 'cal' command). No DOM.
 *   cal show                          ->  "  key=value" per setting, then a note in brackets
 *   cal capture fork|shock zero|full  ->  "fork zero = 1262 (average of 100 readings; 'cal save' to keep)"   (takes half a second)
 *   cal set <key> <value>             ->  ok | unknown key | bad number | out of range
 *   cal save                          ->  saved ATL.CFG | save failed (no card?)
 * A capture or a set changes the logger's working copy at once (the next run uses it); only 'cal save' keeps it through a power-off.
 * Position is linear between the two captured codes, so any two positions work as long as the distance between them is known.
 *   io = { write(string) -> Promise, setLineHandler(fn or null) }, the same as getrun.js */
(function (root) {
'use strict';
const FULL = 65536;
const DEFAULTS = { fork_zero_code: '0', fork_full_code: '65536', fork_stroke_mm: '100.000', shock_zero_code: '0', shock_full_code: '65536', shock_stroke_mm: '100.000' };
const MIN_SPAN = 1000;       // codes between zero and full below which a calibration is refused: about 1.5 % of the pot's range

function CalError(message) { const e = new Error(message); e.name = 'CalError'; return e; }

// Send one command; resolve with the first line `pick` accepts (it returns a value other than undefined), or collect until quiet.
function ask(io, cmd, pick, opts) {
  opts = opts || {};
  const timeoutMs = opts.timeoutMs || 3000, quietMs = opts.quietMs || 0;
  return new Promise(function (res, rej) {
    const lines = []; let timer = null, done = false;
    const finish = function (fn, v) { if (done) return; done = true; clearTimeout(timer); io.setLineHandler(null); fn(v); };
    const arm = function (ms, onFire) { clearTimeout(timer); timer = setTimeout(onFire, ms); };
    const noAnswer = function () { finish(rej, CalError('The logger did not answer "' + cmd + '".')); };
    io.setLineHandler(function (l) {
      if (done) return;
      if (/^unknown command/.test(l)) { finish(rej, CalError('This logger\'s firmware does not have that command.')); return; }
      lines.push(l);
      if (pick) { let v; try { v = pick(l, lines); } catch (e) { finish(rej, e); return; } if (v !== undefined) { finish(res, v); return; } }
      if (quietMs) arm(quietMs, function () { finish(res, lines); });
    });
    arm(timeoutMs, quietMs ? function () { if (lines.length) finish(res, lines); else noAnswer(); } : noAnswer);
    Promise.resolve(io.write('\r' + cmd + '\r')).catch(function (e) { finish(rej, CalError('The cable link stopped: ' + e.message)); });
  });
}

// The logger's current settings: { values: { key: 'value' }, text: 'key=value\n...' } (text is in ATL.CFG form, for ATL.decode's override)
// The logger can lose part of a long printout (it drops output the host is slow to read), so a listing counts only when every
// expected setting and the closing note arrived; otherwise it is asked for again.
const NEED = ['fork_zero_code', 'fork_full_code', 'fork_stroke_mm', 'shock_zero_code', 'shock_full_code', 'shock_stroke_mm', 'wheel_f_circ_mm', 'wheel_f_ppr', 'wheel_r_circ_mm', 'wheel_r_ppr'];
async function show(io, opts) {
  let last = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const values = {}; let closed = false;
    try {
      await ask(io, 'cal show', function (l) {
        const m = /^\s*([a-z_]+)=(\S+)\s*$/.exec(l);
        if (m) { values[m[1]] = m[2]; return undefined; }
        if (/^\s*\(.*not saved until/.test(l)) { closed = true; return true; }       // the closing note
        return undefined;
      }, Object.assign({ quietMs: 500 }, opts));
    } catch (e) { last = e; if (/does not have that command/.test(e.message)) throw e; continue; }
    if (closed && NEED.every(function (k) { return /^\d+(\.\d+)?$/.test(values[k] || ''); })) return { values: values, text: textOf(values) };
    last = CalError('The logger\'s calibration listing kept arriving incomplete.');
  }
  throw last;
}
function textOf(values) { return Object.keys(values).map(function (k) { return k + '=' + values[k]; }).join('\n') + '\n'; }

// end: 'fork' | 'shock'; which: 'zero' | 'full'. Returns the captured code.
function capture(io, end, which, opts) {
  return ask(io, 'cal capture ' + end + ' ' + which, function (l) {
    const m = /(fork|shock) (zero|full) = (\d+) \(average/.exec(l);      // not anchored: the tail of a cut line may sit in front
    if (m) { if (m[1] !== end || m[2] !== which) throw CalError('The logger answered for a different setting.'); return +m[3]; }
    if (/^sampler not running/.test(l)) throw CalError('The logger is not sampling, so it cannot take a reading.');
    if (/^usage: cal/.test(l) || /^cal show \|/.test(l)) throw CalError('The logger did not accept the request.');
    return undefined;
  }, { timeoutMs: (opts && opts.timeoutMs) || 4000 });
}
function set(io, key, value, opts) {
  return ask(io, 'cal set ' + key + ' ' + value, function (l) {
    if (/^ok\s*$/.test(l)) return true;
    if (/^unknown key/.test(l)) throw CalError('The logger does not know the setting ' + key + '.');
    if (/^bad number/.test(l)) throw CalError('The logger could not read "' + value + '" as a number for ' + key + '.');
    if (/^out of range/.test(l)) throw CalError('"' + value + '" is out of range for ' + key + '.');
    return undefined;
  }, { timeoutMs: (opts && opts.timeoutMs) || 3000 });
}
function save(io, opts) {
  return ask(io, 'cal save', function (l) {
    if (/^saved ATL\.CFG/.test(l)) return true;
    if (/^save failed/.test(l)) throw CalError('The logger could not save (is the memory card in?).');
    return undefined;
  }, { timeoutMs: (opts && opts.timeoutMs) || 5000 });
}

// Is this end still at the logger's defaults (never calibrated)?
function isDefault(values, end) {
  return +values[end + '_zero_code'] === 0 && +values[end + '_full_code'] === FULL;
}
// Can these two codes and this distance make a calibration? { ok, spanPct, reversed, problem }
function check(zero, full, strokeMm) {
  const span = Math.abs(full - zero), out = { ok: false, spanPct: span / FULL * 100, reversed: full < zero, problem: null };
  if (!(zero >= 0) || !(full >= 0)) out.problem = 'Set both positions first.';
  else if (span < MIN_SPAN) out.problem = 'The pot read almost the same at both positions (' + out.spanPct.toFixed(1) + ' % of its range apart). Check it is plugged in and actually moved.';
  else if (!(strokeMm > 0)) out.problem = 'Enter the distance between the two positions in mm.';
  else if (strokeMm > 1000) out.problem = 'The distance must be 1000 mm or less.';
  else out.ok = true;
  return out;
}
// Position in mm for a raw code under a calibration (what the logger and the decoder compute)
function mmOf(code, zero, full, strokeMm) { return (code - zero) * strokeMm / (full - zero); }
// "160.5" and "160,5" both mean 160.5; anything else is NaN. At most three decimals reach the logger.
function parseMm(text) {
  const t = String(text == null ? '' : text).trim().replace(',', '.');
  return /^\d+(\.\d+)?$/.test(t) ? Math.round(parseFloat(t) * 1000) / 1000 : NaN;
}

const Cal = { ask: ask, show: show, capture: capture, set: set, save: save, isDefault: isDefault, check: check, mmOf: mmOf, parseMm: parseMm, textOf: textOf,
  FULL: FULL, MIN_SPAN: MIN_SPAN, DEFAULTS: DEFAULTS, CalError: CalError };
if (typeof module !== 'undefined' && module.exports) module.exports = Cal;
else root.Cal = Cal;
})(typeof globalThis !== 'undefined' ? globalThis : this);
