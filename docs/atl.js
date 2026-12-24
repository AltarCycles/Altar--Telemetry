/* Altar logger file decoder (.ATL, log format v1 to v3). A line-for-line port of the firmware repo's tools/atl_decode.py:
 * the tests compare its CSV with the Python decoder's, byte for byte. Pure functions, no DOM, no network.
 *   const log = ATL.decode(uint8Array [, cfgText]);     header, integrity counts, events
 *   ATL.csv(log [, {decimate, basic}])                   the same CSV the Python tool writes (basic: the six workspace columns)
 *   ATL.columns(log [, decimate])                        typed arrays for plotting: t, fork, shock, speed, lat, lon, brakeF, brakeR, battery
 * Only the carrier v2 path (format v3, ratiometric reference) has been checked against real logs. */
(function (root) {
'use strict';

const SYNC = 0xA7;
const T_FAST = 1, T_SLOW = 2, T_IMU = 3, T_GPS = 4, T_WHEEL = 5, T_EVENT = 6, T_BATT = 7, T_END = 0x7F;
const EV_NAMES = { 1: 'run_start', 2: 'run_stop', 3: 'mark', 4: 'overrun', 5: 'low_batt', 6: 'crit_batt', 7: 'card_err', 8: 'usb', 9: 'rail_fault',
  10: 'power_off', 11: 'gps_fix', 12: 'wdt_reset', 13: 'pot_fault', 14: 'resumed_after_watchdog', 15: 'tick_over_110us', 16: 'adc_channel_id_error' };
const FIXED_V1 = 150, FIXED_V2 = 170;
const BOARD_NAMES = { 0: 'unknown (ATL-1 assumed)', 1: 'atl1_a3', 2: 'carrier_v2' };
const REF_RATIOMETRIC = 0x01, REF_POT_SUPPLY_CH = 0x02, NO_CHANNEL = 0xFF;
const SENSOR_SUPPLY_ASSUMED_V = 5.0, LP_SHIFT = 3;
const ACC_MG_PER_LSB_PER_G = 0.0305, GYRO_MDPS_PER_LSB_PER_DPS = 0.035, MPS_TO_MPH = 2.2369362920544;
const WHEEL_TIMEOUT_US = 3000000, GPS_STALE_US = 2000000;
const CSV_COLUMNS = ['time_s', 'fork_mm', 'shock_mm', 'speed_mph', 'lat', 'lon', 'brake_f', 'brake_r', 'temp1_c', 'temp2_c',
  'wheel_f_mph', 'wheel_r_mph', 'ax', 'ay', 'az', 'gx', 'gy', 'gz', 'battery_pct', 'marker'];
const CARRIER_EXTRA_COLUMNS = ['ain4_v', 'ain5_v', 'ain6_v', 'ain7_v'];
const MAGIC = [0x41, 0x54, 0x4C, 0x31, 0x0D, 0x0A, 0x1A, 0x0A];   // "ATL1\r\n\x1a\n"

function LogError(msg) { const e = new Error(msg); e.name = 'LogError'; return e; }

// ---- checksums ----
const CRC32_T = (function () {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c >>> 0; }
  return t;
})();
function crc32(u8, a, b) { let c = 0xFFFFFFFF; for (let i = a; i < b; i++) c = CRC32_T[(c ^ u8[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
const CRC16_T = (function () {
  const t = new Uint16Array(256);
  for (let n = 0; n < 256; n++) { let c = n << 8; for (let k = 0; k < 8; k++) c = (c & 0x8000) ? ((c << 1) ^ 0x1021) : (c << 1); t[n] = c & 0xFFFF; }
  return t;
})();
// CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF, no reflection): the log's frame CRC and the download protocol's chunk CRC
function crc16(u8, a, b, init) { let c = init === undefined ? 0xFFFF : init; for (let i = a; i < b; i++) c = ((c << 8) & 0xFFFF) ^ CRC16_T[((c >> 8) ^ u8[i]) & 0xFF]; return c; }

// ---- number formatting that matches Python's "%.Nf" (round half to even on exact ties; toFixed rounds those up) ----
function roundHalfEven(x) {
  const f = Math.floor(x), d = x - f;
  if (d < 0.5) return f;
  if (d > 0.5) return f + 1;
  return (f % 2 === 0) ? f : f + 1;
}
function fixed(v, digits) {
  // toFixed works on the exact value of the double and differs from Python only on an exact tie, where it rounds up.
  // v is an exact tie at this many digits when v * 2^(digits+1) is an odd integer (then v * 10^digits = that * 5^digits / 2).
  const q = Math.abs(v) * Math.pow(2, digits + 1);
  if (Number.isInteger(q) && q % 2 === 1) {
    const num = q * Math.pow(5, digits);
    if (num < 9007199254740992) {
      const lo = (num - 1) / 2, n = (lo % 2 === 0) ? lo : lo + 1;
      let t = String(n);
      if (digits > 0) { while (t.length <= digits) t = '0' + t; t = t.slice(0, t.length - digits) + '.' + t.slice(t.length - digits); }
      return (v < 0 ? '-' : '') + t;
    }
  }
  return (Object.is(v, -0) ? '-' : '') + v.toFixed(digits);
}
function fmt(v, digits) { return (v === null || v === undefined) ? '' : fixed(v, digits); }

// ---- little-endian readers ----
function u16(d, o) { return d[o] | (d[o + 1] << 8); }
function i16(d, o) { const v = u16(d, o); return v & 0x8000 ? v - 0x10000 : v; }
function u32(d, o) { return (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0; }
function i32(d, o) { return d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24); }
function u64(d, o) { return u32(d, o) + u32(d, o + 4) * 4294967296; }     // microsecond timestamps: exact up to 2^53
function cstr(d, a, b) { let s = ''; for (let i = a; i < b && d[i] !== 0; i++) s += d[i] < 128 ? String.fromCharCode(d[i]) : '\uFFFD'; return s; }
function ascii(d, a, b) { let s = ''; for (let i = a; i < b; i++) s += d[i] < 128 ? String.fromCharCode(d[i]) : '\uFFFD'; return s; }

function parseHeader(d) {
  if (d.length < FIXED_V1 + 4) throw LogError('not an ATL log (bad magic)');
  for (let i = 0; i < 8; i++) if (d[i] !== MAGIC[i]) throw LogError('not an ATL log (bad magic)');
  const ver = u16(d, 8), hlen = u16(d, 10), run = u32(d, 12);
  if (ver !== 1 && ver !== 2 && ver !== 3) throw LogError('unsupported format version ' + ver);
  const FIXED = ver === 1 ? FIXED_V1 : FIXED_V2;
  if (hlen < FIXED + 4 || hlen > d.length) throw LogError('bad header length ' + hlen);
  if (u32(d, hlen - 4) !== crc32(d, 0, hlen - 4)) throw LogError('header CRC mismatch');
  const h = { format_version: ver, header_len: hlen, run_number: run };
  h.fw_version = d[16] + '.' + d[17] + '.' + d[18];
  h.fw_string = cstr(d, 20, 44);
  h.adc_raw_hz = u16(d, 44); h.fast_hz = u16(d, 46); h.slow_hz_per_ch = u16(d, 48); h.imu_hz = u16(d, 50); h.imu_odr_hz = u16(d, 52); h.gps_hz = u16(d, 54);
  h.fast_avg_n = d[56]; h.start_valid = d[57]; h.start_year = u16(d, 58);
  h.start_month = d[60]; h.start_day = d[61]; h.start_hour = d[62]; h.start_min = d[63]; h.start_sec = d[64];
  h.start_mono_ms = u32(d, 66);
  h.n_fast = d[70]; h.n_slow = d[71];
  h.fast_ch = [d[72], d[73], d[74], d[75]];
  h.slow_ch = [d[76], d[77], d[78], d[79]];
  h.vref_mv = u16(d, 80); h.adc_full_scale = u32(d, 82);
  h.div_num = d[86]; h.div_den = d[87];
  h.ntc_pullup_ohm = u32(d, 88); h.ntc_r25_ohm = u32(d, 92);
  h.pot_supply_ch = d[96]; h.sens5v_ch = d[97];
  h.accel_fs_g = u16(d, 98); h.gyro_fs_dps = u16(d, 100); h.ntc_table_id = u16(d, 102);
  const cal = {
    fork_zero: u32(d, 104), fork_full: u32(d, 108), fork_stroke_um: u32(d, 112), shock_zero: u32(d, 116), shock_full: u32(d, 120), shock_stroke_um: u32(d, 124),
    wheel_f_circ_mm: u32(d, 128), wheel_r_circ_mm: u32(d, 132), wheel_f_ppr: u16(d, 136), wheel_r_ppr: u16(d, 138), brake_xtalk_ppm: i32(d, 140)
  };
  h.fast_delay_us = u32(d, 144);
  let cfgLen;
  if (ver === 1) { h.adc_model = 'ADS8344 (implied, v1 file)'; h.adc_pipeline = 0; h.adc_bits = 16; cfgLen = u16(d, 148); }
  else { h.adc_model = cstr(d, 148, 164); h.adc_pipeline = d[164]; h.adc_bits = d[165]; cfgLen = u16(d, 168); }
  h.board_id = ver >= 3 ? d[166] : 0;
  h.ref_flags = ver >= 3 ? d[167] : (h.pot_supply_ch !== NO_CHANNEL ? REF_POT_SUPPLY_CH : 0);
  h.board_name = BOARD_NAMES[h.board_id] !== undefined ? BOARD_NAMES[h.board_id] : 'board id ' + h.board_id;
  h.has_pot_supply = h.pot_supply_ch !== NO_CHANNEL && (ver < 3 || !!(h.ref_flags & REF_POT_SUPPLY_CH));
  h.has_5v_monitor = h.sens5v_ch !== NO_CHANNEL;
  h.has_ntc = h.ntc_pullup_ohm !== 0;
  if (hlen !== FIXED + cfgLen + 4) throw LogError('header length inconsistent with config text length');
  h.cal = cal;
  h.cfg_text = ascii(d, FIXED, FIXED + cfgLen);
  return h;
}

// Calls fn(type, payloadOffset, payloadLen) per valid frame. Skips garbage and zero padding, resynchronises on CRC failure.
function eachFrame(d, pos, stats, fn) {
  const n = d.length;
  let i = pos;
  while (i < n) {
    if (d[i] !== SYNC) { if (d[i] !== 0) stats.skipped_bytes++; i++; continue; }
    if (i + 4 > n) { stats.truncated_tail = true; break; }
    const ln = d[i + 2] | (d[i + 3] << 8);
    if (ln > 1024 || i + ln + 6 > n) { if (ln <= 1024) stats.truncated_tail = true; stats.skipped_bytes++; i++; continue; }
    if (crc16(d, i + 1, i + 4 + ln) !== (d[i + 4 + ln] | (d[i + 5 + ln] << 8))) { stats.crc_errors++; stats.skipped_bytes++; i++; continue; }
    fn(d[i + 1], i + 4, ln);
    i += ln + 6;
  }
}

// BEGIN NTC TABLE (generated by tools/gen_ntc.py in the firmware repo)
const NTC_TMIN_C = -40;
const NTC_R_OHM = [
  414841, 385645, 358727, 333892, 310964, 289784, 270206, 252097, 235338, 219817,
  205435, 192101, 179730, 168248, 157582, 147671, 138456, 129882, 121902, 114469,
  107543, 101085, 95062, 89440, 84191, 79287, 74703, 70416, 66406, 62652,
  59136, 55842, 52754, 49858, 47142, 44591, 42197, 39947, 37832, 35844,
  33973, 32213, 30556, 28995, 27524, 26138, 24831, 23597, 22433, 21335,
  20297, 19316, 18389, 17513, 16684, 15900, 15158, 14455, 13789, 13158,
  12560, 11993, 11455, 10944, 10460, 10000, 9563, 9148, 8754, 8379,
  8022, 7683, 7360, 7053, 6760, 6482, 6216, 5963, 5722, 5492,
  5273, 5063, 4864, 4673, 4491, 4317, 4151, 3992, 3840, 3695,
  3557, 3424, 3297, 3175, 3059, 2948, 2841, 2739, 2641, 2547,
  2457, 2370, 2287, 2208, 2132, 2058, 1988, 1921, 1856, 1794,
  1734, 1676, 1621, 1568, 1517, 1467, 1420, 1375, 1331, 1289,
  1248, 1209, 1171, 1135, 1100, 1066, 1034, 1002, 972, 943,
  915, 888, 861, 836, 812, 788, 765, 743, 722, 702,
  682, 663, 644, 626, 609, 592, 576, 560, 545, 530,
  516, 502, 489, 476, 463, 451, 439, 428, 417, 406,
  396, 386, 376, 367, 358, 349
];
// END NTC TABLE
function ntcTempC(code, pullup) {
  if (code >= 65000 || code <= 20) return null;
  const r = Math.floor((pullup * code) / (65536 - code));
  const last = NTC_R_OHM.length - 1;
  if (r > NTC_R_OHM[0] || r < NTC_R_OHM[last]) return null;
  let lo = 0, hi = last;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (NTC_R_OHM[mid] >= r) lo = mid; else hi = mid; }
  const span = NTC_R_OHM[lo] - NTC_R_OHM[hi];
  const fracMc = Math.floor(((NTC_R_OHM[lo] - r) * 1000 + Math.floor(span / 2)) / span);
  return ((NTC_TMIN_C + lo) * 1000 + fracMc) / 1000.0;
}

// Integer exponential low-pass (state in Q8), initialised with the first value; mirrors src/logic/lowpass.h
function lowpass(values) {
  const out = []; let st = null;
  for (const x of values) {
    if (st === null) st = x * 256; else st += Math.floor((x * 256 - st) / (1 << LP_SHIFT));
    out.push(Math.floor((st + 128) / 256));
  }
  return out;
}

// true = meas + k * (meas - prev), k = ppm / 1e6, rounded half away from zero, clamped to 0..65535 (same as cal_xtalk_correct)
function xtalkCorrect(meas, prev, ppm) {
  const dd = (meas - prev) * ppm;
  const adj = dd >= 0 ? Math.floor((dd + 500000) / 1000000) : -Math.floor((-dd + 500000) / 1000000);
  return Math.max(0, Math.min(65535, meas + adj));
}

// Time-ordered (t_us, value) list with a monotone cursor for "latest at or before t" lookups
function Series() { this.t = []; this.v = []; this.i = -1; }
Series.prototype.add = function (t, v) { this.t.push(t); this.v.push(v); };
Series.prototype.sort = function () {
  const order = this.t.map(function (_, k) { return k; }), t = this.t, v = this.v;
  order.sort(function (a, b) { return t[a] - t[b] || a - b; });
  this.t = order.map(function (k) { return t[k]; }); this.v = order.map(function (k) { return v[k]; });
};
Series.prototype.at = function (t) {      // advances the cursor; returns true when there is a sample at or before t (read this.i)
  while (this.i + 1 < this.t.length && this.t[this.i + 1] <= t) this.i++;
  return this.i >= 0;
};
Series.prototype.interp = function (t) {  // linear interpolation of a scalar series; holds the ends
  if (!this.at(t)) return this.v.length ? this.v[0] : null;
  const j = this.i + 1;
  if (j >= this.t.length) return this.v[this.i];
  const t0 = this.t[this.i], t1 = this.t[j];
  if (t1 === t0) return this.v[this.i];
  return this.v[this.i] + (this.v[j] - this.v[this.i]) * (t - t0) / (t1 - t0);
};

// Apply ATL.CFG overrides to the header calibration (same keys as the firmware)
function parseCfgText(text, cal) {
  const keymap = { fork_zero_code: 'fork_zero', fork_full_code: 'fork_full', shock_zero_code: 'shock_zero', shock_full_code: 'shock_full',
    wheel_f_circ_mm: 'wheel_f_circ_mm', wheel_r_circ_mm: 'wheel_r_circ_mm', wheel_f_ppr: 'wheel_f_ppr', wheel_r_ppr: 'wheel_r_ppr', brake_xtalk_ppm: 'brake_xtalk_cfg_ppm' };
  delete cal.brake_xtalk_cfg_ppm;
  text.split(/\r\n|\n|\r/).forEach(function (raw) {
    const line = raw.trim();
    if (!line || line[0] === '#' || line.indexOf('=') < 0) return;
    const p = line.indexOf('='), k = line.slice(0, p).trim(), v = line.slice(p + 1).trim();
    if (Object.prototype.hasOwnProperty.call(keymap, k)) { const n = parseInt(v, 10); if (!isFinite(n)) throw LogError('bad number for ' + k); cal[keymap[k]] = n; }
    else if (k === 'brake_xtalk_enable') cal.brake_xtalk_enable = parseInt(v, 10);
    else if (k === 'fork_stroke_mm' || k === 'shock_stroke_mm') cal[k.replace('_mm', '_um')] = roundHalfEven(parseFloat(v) * 1000);
  });
  if (cal.brake_xtalk_enable) cal.brake_xtalk_ppm = cal.brake_xtalk_cfg_ppm !== undefined ? cal.brake_xtalk_cfg_ppm : (cal.brake_xtalk_ppm || 0);
  else if (cal.brake_xtalk_enable !== undefined) cal.brake_xtalk_ppm = 0;
}

function potMm(code, supply, zero, full, strokeUm) {
  if (supply === null || supply < 1000 || zero === full) return null;
  const ratio = code * 65536.0 / supply;
  return (ratio - zero) * strokeUm / (full - zero) / 1000.0;
}

function decode(d, calOverride) {
  const stats = { skipped_bytes: 0, crc_errors: 0, truncated_tail: false, frames: 0, end: null, fast_samples: 0, events: [], unknown_frames: 0 };
  const h = parseHeader(d);
  if (calOverride) parseCfgText(calOverride, h.cal);
  const slow = [], imu = [], gps = [], batt = [], events = [], fastFrames = [];
  const wheel = [new Series(), new Series()];
  eachFrame(d, h.header_len, stats, function (typ, off, ln) {
    stats.frames++;
    if (typ === T_FAST) {
      const seq = u32(d, off), cnt = u16(d, off + 4);
      if (ln === 6 + cnt * 8) { fastFrames.push([seq, off + 6, cnt]); stats.fast_samples += cnt; }
    } else if (typ === T_SLOW) {
      const cnt = u16(d, off);
      if (ln === 2 + cnt * 16) for (let k = 0; k < cnt; k++) { const o = off + 2 + k * 16; slow.push([u64(d, o), [u16(d, o + 8), u16(d, o + 10), u16(d, o + 12), u16(d, o + 14)]]); }
    } else if (typ === T_IMU) {
      const t0 = u64(d, off), t1 = u64(d, off + 8), cnt = u16(d, off + 16);
      if (ln === 18 + cnt * 12 && cnt) for (let k = 0; k < cnt; k++) {
        const o = off + 18 + k * 12, t = cnt === 1 ? t0 : t0 + (t1 - t0) * k / (cnt - 1);
        imu.push([t, [i16(d, o), i16(d, o + 2), i16(d, o + 4), i16(d, o + 6), i16(d, o + 8), i16(d, o + 10)]]);
      }
    } else if (typ === T_GPS) {
      if (ln === 53) {
        const flags = d[off + 21], fix = d[off + 20];
        gps.push([u64(d, off), { fix: !!(flags & 1) && fix >= 2, lat: i32(d, off + 23) * 1e-7, lon: i32(d, off + 27) * 1e-7, gs_mps: i32(d, off + 35) / 1000.0, nsv: d[off + 22], valid: d[off + 19],
          utc: [u16(d, off + 12), d[off + 14], d[off + 15], d[off + 16], d[off + 17], d[off + 18]] }]);
      }
    } else if (typ === T_WHEEL) {
      const cnt = d[off];
      if (ln === 1 + cnt * 13) for (let k = 0; k < cnt; k++) { const o = off + 1 + k * 13, w = d[o + 8]; if (w === 0 || w === 1) wheel[w].add(u64(d, o), u32(d, o + 9)); }
    } else if (typ === T_EVENT) {
      if (ln === 13) events.push([u64(d, off), d[off + 8], i32(d, off + 9)]);
    } else if (typ === T_BATT) {
      if (ln === 13) batt.push([u64(d, off), { mv: u16(d, off + 8), pct: u16(d, off + 10) / 256.0, status: d[off + 12] }]);
    } else if (typ === T_END) {
      if (ln === 24) stats.end = { t_us: u64(d, off), fast_samples: u32(d, off + 8), fast_lost: u32(d, off + 12), overrun_events: u32(d, off + 16), imu_samples: u32(d, off + 20) };
    } else stats.unknown_frames++;
  });
  fastFrames.sort(function (a, b) { return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]; });
  stats.events = events;
  return { data: d, header: h, stats: stats, fastFrames: fastFrames, series: { slow: slow, imu: imu, gps: gps, batt: batt, wheel: wheel, events: events } };
}

/* Walks the log one 1 kHz row at a time (after `decimate`) and calls onRow(r) with a reused object:
 * t_us, fork, shock, speed, lat, lon, bf, br, temp1, temp2, wf, wr, imu[6], pct, mark (string), ain[4]. null = no valid data. */
function walk(log, decimate, onRow) {
  const d = log.data, h = log.header, cal = h.cal, S = log.series;
  decimate = Math.max(1, decimate || 1);
  const sup = new Series(), v5 = new Series(), t1 = new Series(), t2 = new Series();
  const slowIdx = {}; h.slow_ch.forEach(function (ch, k) { slowIdx[ch] = k; });
  const sidx = function (ch, dflt) { return slowIdx[ch] !== undefined ? slowIdx[ch] : dflt; };
  const carrier = !h.has_pot_supply;
  const ain = [new Series(), new Series(), new Series(), new Series()];
  S.slow.forEach(function (e) {
    const t = e[0], codes = e[1];
    if (h.has_pot_supply) sup.add(t, codes[slowIdx[h.pot_supply_ch]]);
    if (h.has_5v_monitor) v5.add(t, codes[slowIdx[h.sens5v_ch]]);
    t1.add(t, codes[sidx(4, 0)]); t2.add(t, codes[sidx(5, 1)]);
    if (carrier) for (let k = 0; k < 4; k++) ain[k].add(t, codes[sidx(4 + k, k)]);
  });
  [sup, v5, t1, t2].concat(ain).forEach(function (s) { s.sort(); });
  sup.v = lowpass(sup.v);
  const vrefV = h.vref_mv / 1000.0;
  const fullScale = h.adc_full_scale || 65536;
  const fastIdx = {}; h.fast_ch.forEach(function (ch, k) { fastIdx[ch] = k; });
  const fidx = function (ch, dflt) { return fastIdx[ch] !== undefined ? fastIdx[ch] : dflt; };
  const pFork = fidx(0, 0), pShock = fidx(1, 1), pBf = fidx(2, 2), pBr = fidx(3, 3);
  const gps = new Series(); S.gps.forEach(function (e) { gps.add(e[0], e[1]); }); gps.sort();
  const imu = new Series(); S.imu.forEach(function (e) { imu.add(e[0], e[1]); }); imu.sort();
  const batt = new Series(); S.batt.forEach(function (e) { batt.add(e[0], e[1]); }); batt.sort();
  const wheels = [[S.wheel[0], cal.wheel_f_circ_mm, cal.wheel_f_ppr], [S.wheel[1], cal.wheel_r_circ_mm, cal.wheel_r_ppr]];
  wheels.forEach(function (w) { w[0].i = -1; w[0].sort(); });
  const marks = S.events.filter(function (e) { return e[1] === 3; }).map(function (e) { return [e[0], e[2]]; }).sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
  let markI = 0;
  const fastHz = h.fast_hz || 1000;
  // every fast record by index, so a row can take the record `shift` later (FIR group delay): 4 codes each, plus a presence flag
  let lastIdx = 0, any = false;
  log.fastFrames.forEach(function (f) { if (f[2] > 0) { any = true; if (f[0] + f[2] - 1 > lastIdx) lastIdx = f[0] + f[2] - 1; } });
  const have = new Uint8Array(lastIdx + 1), fast = new Uint16Array((lastIdx + 1) * 4);
  log.fastFrames.forEach(function (f) {
    for (let k = 0; k < f[2]; k++) { const ix = f[0] + k, o = f[1] + k * 8; have[ix] = 1; fast[ix * 4] = u16(d, o); fast[ix * 4 + 1] = u16(d, o + 2); fast[ix * 4 + 2] = u16(d, o + 4); fast[ix * 4 + 3] = u16(d, o + 6); }
  });
  if (!any) lastIdx = 0;
  const shift = roundHalfEven((h.fast_delay_us || 0) * fastHz / 1e6);
  const xt = cal.brake_xtalk_ppm || 0;
  const scale = carrier ? (h.div_num ? vrefV / fullScale * h.div_den / h.div_num / SENSOR_SUPPLY_ASSUMED_V : null) : null;
  const aS = h.accel_fs_g * ACC_MG_PER_LSB_PER_G / 1000.0, gS = h.gyro_fs_dps * GYRO_MDPS_PER_LSB_PER_DPS / 1000.0;
  const r = { t_us: 0, fork: null, shock: null, speed: null, lat: null, lon: null, bf: null, br: null, temp1: null, temp2: null, wf: null, wr: null,
    imu: [null, null, null, null, null, null], pct: null, mark: '', ain: [null, null, null, null], carrier: carrier };
  let rowN = 0;
  for (const f of log.fastFrames) {
    for (let k = 0; k < f[2]; k++) {
      if ((rowN % decimate) !== 0) { rowN++; continue; }
      rowN++;
      const idx = f[0] + k;
      const tUs = Math.floor(idx * 1000000 / fastHz);
      let ci = Math.min(idx + shift, lastIdx);
      if (!have[ci]) ci = idx;                       // gap in the fast stream (lost records): no aligned sample for this row
      const cFork = fast[ci * 4 + pFork], cShock = fast[ci * 4 + pShock], cBf = fast[ci * 4 + pBf], cBr = fast[ci * 4 + pBr];
      const supply = carrier ? fullScale : sup.interp(tUs);
      r.t_us = tUs;
      r.fork = potMm(cFork, supply, cal.fork_zero, cal.fork_full, cal.fork_stroke_um);
      r.shock = potMm(cShock, supply, cal.shock_zero, cal.shock_full, cal.shock_stroke_um);
      const c6 = h.has_5v_monitor ? v5.interp(tUs) : null;
      const codeBf = xtalkCorrect(cBf, cShock, xt), codeBr = xtalkCorrect(cBr, cBf, xt);
      if (carrier) { r.bf = scale ? codeBf * scale : null; r.br = scale ? codeBr * scale : null; }
      else { r.bf = (c6 && c6 > 1000) ? codeBf / c6 : null; r.br = (c6 && c6 > 1000) ? codeBr / c6 : null; }
      r.temp1 = r.temp2 = null;
      if (h.has_ntc) {
        r.temp1 = t1.at(tUs) ? ntcTempC(t1.v[t1.i], h.ntc_pullup_ohm) : null;
        r.temp2 = t2.at(tUs) ? ntcTempC(t2.v[t2.i], h.ntc_pullup_ohm) : null;
      }
      if (carrier) for (let a = 0; a < 4; a++) r.ain[a] = ain[a].at(tUs) ? ain[a].v[ain[a].i] * vrefV / fullScale : null;
      r.speed = r.lat = r.lon = null;
      if (gps.at(tUs) && (tUs - gps.t[gps.i]) <= GPS_STALE_US && gps.v[gps.i].fix) {
        const g = gps.v[gps.i];
        r.speed = g.gs_mps * MPS_TO_MPH; r.lat = g.lat; r.lon = g.lon;
      }
      for (let w = 0; w < 2; w++) {
        const ws = wheels[w][0], circ = wheels[w][1], ppr = wheels[w][2];
        let mph;
        if (!ws.at(tUs) || ws.v[ws.i] === 0 || ppr === 0) mph = null;
        else {
          const since = tUs - ws.t[ws.i];
          if (since > WHEEL_TIMEOUT_US) mph = 0.0;
          else { const per = Math.max(ws.v[ws.i], since); mph = circ / 1000.0 / ppr / (per / 1e6) * MPS_TO_MPH; }
        }
        if (w === 0) r.wf = mph; else r.wr = mph;
      }
      if (imu.at(tUs)) { const im = imu.v[imu.i]; r.imu[0] = im[0] * aS; r.imu[1] = im[1] * aS; r.imu[2] = im[2] * aS; r.imu[3] = im[3] * gS; r.imu[4] = im[4] * gS; r.imu[5] = im[5] * gS; }
      else for (let a = 0; a < 6; a++) r.imu[a] = null;
      r.pct = batt.at(tUs) ? batt.v[batt.i].pct : null;
      r.mark = '';
      const tNext = Math.floor((idx + 1) * 1000000 / fastHz);
      while (markI < marks.length && marks[markI][0] < tNext) { if (marks[markI][0] >= tUs) r.mark = String(marks[markI][1]); markI++; }
      onRow(r);
    }
  }
}

// The CSV the Python tool writes. opts.basic = only the six columns the analysis workspace imports. Returns an array of string chunks.
function csvChunks(log, opts) {
  opts = opts || {};
  const basic = !!opts.basic, carrier = !log.header.has_pot_supply;
  const out = [], buf = [];
  buf.push((basic ? CSV_COLUMNS.slice(0, 6) : CSV_COLUMNS.concat(carrier ? CARRIER_EXTRA_COLUMNS : [])).join(',') + '\n');
  walk(log, opts.decimate || 1, function (r) {
    let line = fixed(r.t_us / 1e6, 3) + ',' + fmt(r.fork, 3) + ',' + fmt(r.shock, 3) + ',' + fmt(r.speed, 3) + ',' + fmt(r.lat, 7) + ',' + fmt(r.lon, 7);
    if (!basic) {
      line += ',' + fmt(r.bf, 4) + ',' + fmt(r.br, 4) + ',' + fmt(r.temp1, 2) + ',' + fmt(r.temp2, 2) + ',' + fmt(r.wf, 3) + ',' + fmt(r.wr, 3) +
        ',' + fmt(r.imu[0], 4) + ',' + fmt(r.imu[1], 4) + ',' + fmt(r.imu[2], 4) + ',' + fmt(r.imu[3], 3) + ',' + fmt(r.imu[4], 3) + ',' + fmt(r.imu[5], 3) +
        ',' + fmt(r.pct, 1) + ',' + r.mark;
      if (carrier) line += ',' + fmt(r.ain[0], 4) + ',' + fmt(r.ain[1], 4) + ',' + fmt(r.ain[2], 4) + ',' + fmt(r.ain[3], 4);
    }
    buf.push(line + '\n');
    if (buf.length >= 4096) { out.push(buf.join('')); buf.length = 0; }
  });
  if (buf.length) out.push(buf.join(''));
  return out;
}
function csv(log, opts) { return csvChunks(log, opts).join(''); }

// Typed arrays for plotting. NaN = no valid data.
function columns(log, decimate) {
  decimate = Math.max(1, decimate || 1);
  const n = Math.ceil(log.stats.fast_samples / decimate);
  const c = { n: 0, t: new Float32Array(n), fork: new Float32Array(n), shock: new Float32Array(n), speed: new Float32Array(n), lat: new Float64Array(n), lon: new Float64Array(n),
    brakeF: new Float32Array(n), brakeR: new Float32Array(n), battery: new Float32Array(n), marks: [] };
  const nn = function (v) { return v === null ? NaN : v; };
  let i = 0;
  walk(log, decimate, function (r) {
    if (i >= n) return;
    c.t[i] = r.t_us / 1e6; c.fork[i] = nn(r.fork); c.shock[i] = nn(r.shock); c.speed[i] = nn(r.speed); c.lat[i] = nn(r.lat); c.lon[i] = nn(r.lon);
    c.brakeF[i] = nn(r.bf); c.brakeR[i] = nn(r.br); c.battery[i] = nn(r.pct);
    if (r.mark) c.marks.push([r.t_us / 1e6, r.mark]);
    i++;
  });
  c.n = i;
  return c;
}

// Header and integrity summary in plain values (what the Python tool prints with --info)
function info(log) {
  const h = log.header, st = log.stats, ff = log.fastFrames;
  const last = ff.length ? ff[ff.length - 1][0] + ff[ff.length - 1][2] : 0;
  const pad = function (n, w) { let s = String(n); while (s.length < w) s = '0' + s; return s; };
  return {
    run: h.run_number, format: h.format_version, firmware: h.fw_version, board: h.board_name, converter: h.adc_model,
    startUtc: (h.start_valid & 3) === 3 ? pad(h.start_year, 4) + '-' + pad(h.start_month, 2) + '-' + pad(h.start_day, 2) + ' ' + pad(h.start_hour, 2) + ':' + pad(h.start_min, 2) + ':' + pad(h.start_sec, 2) : null,
    fastHz: h.fast_hz, seconds: last / (h.fast_hz || 1000), frames: st.frames, crcErrors: st.crc_errors, skippedBytes: st.skipped_bytes, truncatedTail: st.truncated_tail,
    fastSamples: st.fast_samples, cleanEnd: !!st.end, lost: st.end ? st.end.fast_lost : null, overruns: st.end ? st.end.overrun_events : null,
    // an end is calibrated once its two codes are no longer the logger's defaults (0 and full scale)
    calFork: !(h.cal.fork_zero === 0 && h.cal.fork_full === 65536), calShock: !(h.cal.shock_zero === 0 && h.cal.shock_full === 65536),
    calibrated: !(h.cal.fork_zero === 0 && h.cal.fork_full === 65536 && h.cal.shock_zero === 0 && h.cal.shock_full === 65536),
    cal: h.cal, markers: st.events.filter(function (e) { return e[1] === 3; }).length,
    events: st.events.filter(function (e) { return e[1] !== 3; }).map(function (e) { return { t: e[0] / 1e6, name: EV_NAMES[e[1]] || String(e[1]), arg: e[2] }; })
  };
}

const ATL = { decode: decode, csv: csv, csvChunks: csvChunks, columns: columns, info: info, walk: walk, crc16: crc16, crc32: crc32, fixed: fixed, roundHalfEven: roundHalfEven,
  parseHeader: parseHeader, parseCfgText: parseCfgText, LogError: LogError };
if (typeof module !== 'undefined' && module.exports) module.exports = ATL;
else root.ATL = ATL;
})(typeof globalThis !== 'undefined' ? globalThis : this);
