// Run: node tests/analysis.test.mjs   Checks the analysis maths (docs/analysis.js) on signals whose answers are known, then on the fixture run.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const ATL = require(path.join(here, '..', 'docs', 'atl.js'));
const An = require(path.join(here, '..', 'docs', 'analysis.js'));
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} got ${a}, want ${b} +/- ${tol}`);

// percentile: linear interpolation between ranks
assert.equal(An.percentile([1, 2, 3, 4, 5], 50), 3); assert.equal(An.percentile([5, 1, 4, 2, 3], 100), 5);
near(An.percentile([10, 20, 30, 40], 95), 38.5, 1e-9); assert.ok(Number.isNaN(An.percentile([], 50)));

// derivative: exact for a straight line and for a parabola (the fit is order 2), at any sample rate
for (const hz of [500, 1000]) {
  const n = 400, line = new Float32Array(n), par = new Float32Array(n);
  for (let i = 0; i < n; i++) { const t = i / hz; line[i] = 30 + 120 * t; par[i] = 5 + 40 * t + 300 * t * t; }
  const dl = An.savgolDerivative(line, hz), dp = An.savgolDerivative(par, hz);
  near(dl[200], 120, 0.05, 'line'); near(dl[0], 120, 0.05, 'line, edge held');
  near(dp[200], 40 + 600 * (200 / hz), 0.5, 'parabola');
}
// a 5 Hz, 20 mm sine: peak speed is 2*pi*f*A = 628 mm/s; the 0.051 s window keeps most of it
{
  const hz = 1000, n = 2000, s = new Float32Array(n);
  for (let i = 0; i < n; i++) s[i] = 50 + 20 * Math.sin(2 * Math.PI * 5 * i / hz);
  const v = An.savgolDerivative(s, hz); let peak = 0; for (let i = 100; i < 1900; i++) peak = Math.max(peak, v[i]);
  assert.ok(peak > 0.92 * 628 && peak <= 628.5, 'peak ' + peak);
}

// histogram: percentages sum to 100, out-of-range values clamp to the end bins
{
  const h = An.histogram(Float32Array.from([-5, 0, 2.4, 2.6, 50, 99.9, 100, 140]), 0, 100, 20);
  near(h.reduce((a, b) => a + b, 0), 100, 1e-9); assert.equal(h[0], 4 / 8 * 100); assert.equal(h[10], 12.5); assert.equal(h[19], 3 / 8 * 100);
}
// distance: 30 mph for 2 minutes is one mile; samples with no speed add nothing
{
  const n = 1201, t = new Float32Array(n), sp = new Float32Array(n).fill(30);
  for (let i = 0; i < n; i++) t[i] = i / 10;
  near(An.cumDistance(t, sp, n)[n - 1], 1, 1e-3);
  sp.fill(NaN, 0, 601); near(An.cumDistance(t, sp, n)[n - 1], 0.5, 2e-3);
}
// gaps are filled with the last good value; an all-gap series is null
assert.deepEqual(Array.from(An.filled(Float32Array.from([NaN, 3, NaN, 5]), 4)), [3, 3, 3, 5]);
assert.equal(An.filled(new Float32Array(3).fill(NaN), 3), null);

// a made-up calibrated run with known answers: fork is a 2 Hz sine from 20 to 120 mm of a 160 mm stroke, shock sits at 30 of 60 mm
{
  const hz = 1000, n = 10000, cols = { n, t: new Float32Array(n), fork: new Float32Array(n), shock: new Float32Array(n).fill(30), speed: new Float32Array(n).fill(NaN), lat: new Float64Array(n).fill(NaN), lon: new Float64Array(n).fill(NaN) };
  for (let i = 0; i < n; i++) { cols.t[i] = i / hz; cols.fork[i] = 70 + 50 * Math.sin(2 * Math.PI * 2 * i / hz); }
  const r = An.prepare(cols, { fastHz: hz, calibrated: true, cal: { fork_stroke_um: 160000, shock_stroke_um: 60000 } });
  assert.equal(r.unitFork, 'mm'); assert.equal(r.unitShock, 'mm'); assert.equal(r.mixed, false); assert.equal(r.fullFork, 160); assert.equal(r.velLimit, 2000); assert.equal(r.speed, null); assert.equal(An.track(r), null);
  const w = An.windowStats(r, 0, n);
  near(w.fork.max, 120, 0.01); near(w.fork.min, 20, 0.01); near(w.fork.mean, 70, 0.05); near(w.fork.maxPct, 75, 0.01);
  const peak = 2 * Math.PI * 2 * 50;                                   // 628 mm/s
  near(w.fork.compMax, peak, 8); near(w.fork.rebMax, peak, 8); near(w.fork.compP95, peak * Math.cos(Math.PI / 2 * 0.05), 8);
  assert.equal(w.fork.travel.length, 20); near(w.fork.travel.reduce((a, b) => a + b, 0), 100, 1e-6);
  assert.equal(w.fork.travel[0], 0); assert.equal(w.fork.travel[1], 0); assert.equal(w.fork.travel[16], 0); assert.ok(w.fork.travel[2] > 5);   // 20 to 120 mm of 160: bins 2 to 14 (the very top sample rounds into 15)
  assert.equal(w.fork.speed.length, 20); near(w.fork.speed.reduce((a, b) => a + b, 0), 100, 1e-6);
  assert.equal(w.fork.speed[0], 0); assert.equal(w.fork.speed[5], 0); assert.equal(w.fork.speed[14], 0); assert.ok(w.fork.speed[6] > 5 && w.fork.speed[13] > 5);   // peak 628 mm/s: nothing past the 600 to 800 bins
  near(w.shock.mean, 30, 1e-6); near(w.shock.meanPct, 50, 1e-6); assert.equal(w.shock.compP95, 0);
  near(w.shock.travel[10], 100, 1e-6);
  const half = An.windowStats(r, 0, 5000); near(half.duration, 4.999, 1e-3); assert.equal(half.gps, null);
  assert.equal(An.windowStats(r, 10, 11), null);
  // only the fork calibrated: the fork is in mm, the shock stays percent of pot range and is left off the mm/s speed chart
  const r1 = An.prepare(cols, { fastHz: hz, calibrated: true, calFork: true, calShock: false, cal: { fork_stroke_um: 160000, shock_stroke_um: 100000 } });
  assert.equal(r1.mixed, true); assert.equal(r1.unitFork, 'mm'); assert.equal(r1.unitShock, '%'); assert.equal(r1.fullShock, 100); assert.equal(r1.velUnit, 'mm/s');
  const w1 = An.windowStats(r1, 0, n);
  assert.equal(w1.shock.speed, null); assert.equal(w1.fork.speed.length, 20); near(w1.shock.meanPct, 30, 1e-6); near(w1.shock.travel[6], 100, 1e-6);
}

// the fixture run: uncalibrated (percent of pot range), with the made-up GPS loop
{
  const log = ATL.decode(new Uint8Array(readFileSync(path.join(here, 'fixtures', 'RUN0002-bench.ATL'))));
  const r = An.prepare(ATL.columns(log, 1), ATL.info(log));
  assert.equal(r.unitFork, '%'); assert.equal(r.mixed, false); assert.equal(r.fullFork, 100); assert.equal(r.velLimit, 1000); assert.equal(r.velBin, 100); assert.equal(r.velUnit, '%/s');
  const w = An.windowStats(r, 0, r.n);
  near(w.fork.max, 97.97, 0.02); near(w.shock.mean, 16.5, 0.3);
  near(w.gps.maxMph, 32.03, 0.01); assert.ok(w.gps.miles > 0.05 && w.gps.miles < 0.12, 'miles ' + w.gps.miles); near(w.gps.fixPct, 94.9, 0.2);
  const tr = An.track(r);
  near(tr.heightM, 44.5, 0.6); near(tr.widthM, 59.2, 1); assert.ok(Number.isNaN(tr.x[0]), 'no fix in the first second');
}
console.log('analysis tests passed');
