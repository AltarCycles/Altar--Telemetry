/* The numbers behind the phone's analysis views. The same maths as the PC analysis workspace (its Core functions), so a run reads
 * the same on both: Savitzky-Golay shaft speed over a 0.051 s window, travel in 20 bins of 5 %, speed in 200 mm/s bins to +/-2000,
 * 95th-percentile compression and rebound speed, distance from GPS speed. Pure functions, no DOM. The workspace's draft tuning
 * rules (its Suggestions tab) are deliberately not here. */
(function (root) {
'use strict';
const P = { velWindowS: 0.051, velBinMmS: 200, velLimitMmS: 2000, travelBins: 20 };

// p in 0..100, linear interpolation between ranks.
function percentile(arr, p) {
  const n = arr.length;
  if (!n) return NaN;
  const s = Float64Array.from(arr).sort();
  const k = Math.min(n - 1, Math.max(0, (n - 1) * p / 100));
  const f = Math.floor(k), c = Math.min(n - 1, f + 1);
  return s[f] + (s[c] - s[f]) * (k - f);
}

// First derivative by Savitzky-Golay, window about windowS, order 2. Output units: arr units per second.
// For a quadratic fit the centre-point derivative weights are k / sum(k^2). Edges use a shrunken window.
function savgolDerivative(arr, hz, windowS) {
  const n = arr.length, out = new Float32Array(n);
  let w = Math.round((windowS || P.velWindowS) * hz);
  if (w < 5) w = 5;
  if (w % 2 === 0) w++;
  const m = (w - 1) >> 1;
  for (let i = 0; i < n; i++) {
    const mm = Math.min(m, i, n - 1 - i);
    if (mm < 1) { out[i] = 0; continue; }
    let s = 0;
    for (let k = 1; k <= mm; k++) s += k * (arr[i + k] - arr[i - k]);
    out[i] = s / (mm * (mm + 1) * (2 * mm + 1) / 3) * hz;
  }
  if (n > 2 * m + 1) for (let i = 0; i < m; i++) { out[i] = out[m]; out[n - 1 - i] = out[n - 1 - m]; }
  return out;
}

// Percent of samples in each bin. Values outside lo..hi clamp into the end bins.
function histogram(arr, lo, hi, nBins, i0, i1, scale) {
  i0 = i0 == null ? 0 : i0; i1 = i1 == null ? arr.length : i1; scale = scale || 1;
  const bins = new Array(nBins).fill(0), span = hi - lo;
  for (let i = i0; i < i1; i++) {
    let b = Math.floor((arr[i] * scale - lo) / span * nBins);
    if (!(b >= 0)) b = 0; else if (b >= nBins) b = nBins - 1;
    bins[b]++;
  }
  const n = i1 - i0;
  return n > 0 ? bins.map(function (c) { return c / n * 100; }) : bins;
}

// Cumulative distance in miles from speed (mph) and time (s). Samples with no speed add nothing.
function cumDistance(t, speed, n) {
  const d = new Float32Array(n);
  let acc = 0;
  for (let i = 1; i < n; i++) {
    const a = speed[i - 1], b = speed[i];
    if (a === a && b === b) acc += (a + b) / 2 * (t[i] - t[i - 1]) / 3600;
    d[i] = acc;
  }
  return d;
}

// A copy with gaps (NaN) filled by the last good value, so one missing sample does not poison the speed around it. null when all NaN.
function filled(arr, n) {
  const out = new Float32Array(n);
  let last = NaN, first = -1;
  for (let i = 0; i < n; i++) { const v = arr[i]; if (v === v) { if (first < 0) first = i; last = v; } out[i] = last; }
  if (first < 0) return null;
  for (let i = 0; i < first; i++) out[i] = out[first];
  return out;
}

/* Everything the views need for one run. cols = ATL.columns(log, 1); info = ATL.info(log).
 * Each end is in mm when it was calibrated and in percent of its pot's range when not; one can be calibrated without the other.
 * full = what 100 % means for that end: its stroke in mm, or 100. Shaft speed is in mm/s or %/s to match. The speed chart has one
 * axis, so when only one end is in mm the other is left off that chart (its numbers are still given, in %/s). */
function prepare(cols, info) {
  const n = cols.n, hz = info.fastHz || 1000, cal = info.cal || {};
  const mmFork = info.calFork === undefined ? !!info.calibrated : !!info.calFork, mmShock = info.calShock === undefined ? !!info.calibrated : !!info.calShock;
  const anyMm = mmFork || mmShock;
  const fork = filled(cols.fork, n), shock = filled(cols.shock, n);
  const anySpeed = (function () { for (let i = 0; i < n; i++) if (cols.speed[i] === cols.speed[i]) return true; return false; })();
  return {
    n: n, hz: hz, mmFork: mmFork, mmShock: mmShock, mixed: mmFork !== mmShock, unitFork: mmFork ? 'mm' : '%', unitShock: mmShock ? 'mm' : '%', t: cols.t,
    fork: fork, shock: shock,
    fullFork: mmFork ? cal.fork_stroke_um / 1000 : 100, fullShock: mmShock ? cal.shock_stroke_um / 1000 : 100,
    velFork: fork ? savgolDerivative(fork, hz) : null, velShock: shock ? savgolDerivative(shock, hz) : null,
    // without a calibration, speed is in % of pot range per second: half the mm scale keeps the bins useful for a 200 mm pot
    velLimit: anyMm ? P.velLimitMmS : P.velLimitMmS / 2, velBin: anyMm ? P.velBinMmS : P.velBinMmS / 2, velUnit: anyMm ? 'mm/s' : '%/s',
    speed: anySpeed ? cols.speed : null, lat: anySpeed ? cols.lat : null, lon: anySpeed ? cols.lon : null,
    dist: anySpeed ? cumDistance(cols.t, cols.speed, n) : null
  };
}

// Numbers for samples i0..i1 (i1 exclusive) of a prepared run.
function windowStats(r, i0, i1) {
  i0 = Math.max(0, i0 | 0); i1 = Math.min(r.n, i1 | 0);
  const cnt = i1 - i0;
  if (cnt < 2) return null;
  function end(pos, vel, full, onAxis) {
    if (!pos) return null;
    let max = -Infinity, min = Infinity, sum = 0;
    for (let i = i0; i < i1; i++) { const v = pos[i]; if (v > max) max = v; if (v < min) min = v; sum += v; }
    const pos95 = new Float32Array(cnt), neg95 = new Float32Array(cnt);
    let a = 0, b = 0, vmaxC = 0, vmaxR = 0;
    for (let i = i0; i < i1; i++) { const x = vel[i]; if (x > 0) { pos95[a++] = x; if (x > vmaxC) vmaxC = x; } else if (x < 0) { neg95[b++] = -x; if (-x > vmaxR) vmaxR = -x; } }
    const nb = Math.round(2 * r.velLimit / r.velBin);
    return {
      max: max, min: min, mean: sum / cnt, maxPct: max / full * 100, meanPct: sum / cnt / full * 100,
      compP95: a ? percentile(pos95.subarray(0, a), 95) : 0, rebP95: b ? percentile(neg95.subarray(0, b), 95) : 0, compMax: vmaxC, rebMax: vmaxR,
      travel: histogram(pos, 0, full, P.travelBins, i0, i1),
      speed: onAxis ? histogram(vel, -r.velLimit, r.velLimit, nb, i0, i1) : null
    };
  }
  const out = { n: cnt, i0: i0, i1: i1, t0: r.t[i0], t1: r.t[i1 - 1], duration: r.t[i1 - 1] - r.t[i0],
    fork: end(r.fork, r.velFork, r.fullFork, r.mmFork || !r.mmShock), shock: end(r.shock, r.velShock, r.fullShock, r.mmShock || !r.mmFork), gps: null };
  if (r.speed) {
    let vmax = -Infinity, sum = 0, k = 0;
    for (let i = i0; i < i1; i++) { const v = r.speed[i]; if (v === v) { if (v > vmax) vmax = v; sum += v; k++; } }
    if (k) out.gps = { maxMph: vmax, meanMph: sum / k, miles: r.dist[i1 - 1] - r.dist[i0], fixPct: k / cnt * 100 };
  }
  return out;
}

/* GPS track as flat x, y in metres from its own centre (equirectangular: fine over a trail's length). Points with no fix are NaN.
 * Returns null when there is no fix at all. */
function track(r) {
  if (!r.lat) return null;
  let la0 = Infinity, la1 = -Infinity, lo0 = Infinity, lo1 = -Infinity, k = 0;
  for (let i = 0; i < r.n; i++) { const a = r.lat[i], o = r.lon[i]; if (a === a && o === o) { k++; if (a < la0) la0 = a; if (a > la1) la1 = a; if (o < lo0) lo0 = o; if (o > lo1) lo1 = o; } }
  if (!k) return null;
  const latC = (la0 + la1) / 2, lonC = (lo0 + lo1) / 2, mLat = 111320, mLon = 111320 * Math.cos(latC * Math.PI / 180);
  const x = new Float32Array(r.n), y = new Float32Array(r.n);
  for (let i = 0; i < r.n; i++) { x[i] = (r.lon[i] - lonC) * mLon; y[i] = (r.lat[i] - latC) * mLat; }
  return { x: x, y: y, widthM: (lo1 - lo0) * mLon, heightM: (la1 - la0) * mLat };
}

const Analysis = { P: P, percentile: percentile, savgolDerivative: savgolDerivative, histogram: histogram, cumDistance: cumDistance, filled: filled,
  prepare: prepare, windowStats: windowStats, track: track };
if (typeof module !== 'undefined' && module.exports) module.exports = Analysis;
else root.Analysis = Analysis;
})(typeof globalThis !== 'undefined' ? globalThis : this);
