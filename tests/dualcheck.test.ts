import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "../src/evidence/package.js";
import { dualCheck } from "../src/trials/dualcheck.js";
import { writeRecord, type Record } from "../src/wire/records.js";
import type { Volume } from "../src/trials/collect.js";

interface ProbeSpec {
  probe: number;
  zone: number;
  divisor: number;
  min?: number;
  max?: number;
}

/** Build a sealed, independently zeroed trial from explicit readings. */
function trialVolume(
  label: string, run: number, start: number, finish: number, cadence: number,
  probes: ProbeSpec[], readings: { probe: number; at: number; reading: number | null }[],
  bias = 0,
): Volume {
  const rows: Record[] = [
    { kind: "open", run, epoch: 7, start, finish, cadence },
    ...probes.map(sensor => ({
      kind: "sensor" as const, run, probe: sensor.probe, zone: sensor.zone, divisor: sensor.divisor,
      min: sensor.min ?? -1_000_000, max: sensor.max ?? 1_000_000,
    })),
    ...probes.map(sensor => ({ kind: "zero" as const, run, probe: sensor.probe, at: start, bias })),
    ...readings.map(row => ({ kind: "sample" as const, run, probe: row.probe, at: row.at, reading: row.reading })),
    { kind: "seal", run, finish, expected: probes.length * ((finish - start) / cadence) },
  ];
  return { label, bytes: Buffer.concat(rows.map((row, index) => writeRecord(row, index + 1))) };
}

const run = 41;
const request = {
  firstZone: 1, secondZone: 2, from: 10, to: 30, precision: 0.2,
  pairs: [{ reference: 1, observed: 1 }],
};

test("confirmed, disagreement and insufficient verdicts stay distinct at shared ticks", () => {
  // divisor 100 -> engineering step 0.01; combined standard uncertainty is
  // sqrt(2) * 0.01 / sqrt(12) ~= 0.00408; ~expanded bound sqrt(3)*U ~= 0.00707.
  // Shared divisor 100 (engineering step 0.01): combined standard uncertainty
  // sqrt(2) * 0.01 / sqrt(12) ~= 0.00408, ~expanded bound sqrt(3)*U ~= 0.00707.
  const base = trialVolume("Ref", run, 10, 30, 10, [{ probe: 1, zone: 1, divisor: 100 }], [
    { probe: 1, at: 10, reading: 1000 }, // engineering 10.00
    { probe: 1, at: 20, reading: 1000 },
  ]);
  const other = trialVolume("Obs", run, 10, 30, 10, [{ probe: 1, zone: 2, divisor: 100 }], [
    // tick 10: identical readings, zero spread -> confirmed
    { probe: 1, at: 10, reading: 1000 },
    // tick 20: 990/100 = 9.90, spread 0.10 beyond bound -> disagreement
    { probe: 1, at: 20, reading: 990 },
  ]);
  const reference = inspect([base], run);
  const observed = inspect([other], run);
  const result = dualCheck(reference.trial, observed.trial, request);
  const pair = result.pairs[0];
  assert.deepEqual(pair.points.map(p => [p.at, p.state]), [[10, "confirmed"], [20, "disagreement"]]);
  assert.ok(Math.abs(pair.points[1].difference! - 0.1) < 1e-12);
  assert.deepEqual(pair.confirmedRanges.map(r => [r.from, r.to]), [[10, 20]]);
  assert.deepEqual(pair.disagreementRanges.map(r => [r.from, r.to]), [[20, 30]]);
  assert.deepEqual(result.commonConfirmedRanges.map(r => [r.from, r.to]), [[10, 20]]);
  assert.deepEqual(result.totals, { confirmed: 1, missing: 0, insufficient: 0, disagreement: 1 });
});

test("coarse instruments that agree within their own scale are insufficient, not confirmed", () => {
  // divisor 1 -> step 1.0; U = sqrt(2)/sqrt(12) ~= 0.408 > demanded 0.2.
  // Spread of 0 is well within the ~0.707 resolution bound, so it is not a
  // divergence, yet the scale cannot confirm at precision 0.2.
  const coarseA = trialVolume("Ref", run, 10, 20, 10, [{ probe: 1, zone: 1, divisor: 1 }], [
    { probe: 1, at: 10, reading: 5 },
  ]);
  const coarseB = trialVolume("Obs", run, 10, 20, 10, [{ probe: 1, zone: 2, divisor: 1 }], [
    { probe: 1, at: 10, reading: 5 },
  ]);
  const reference = inspect([coarseA], run);
  const observed = inspect([coarseB], run);
  const result = dualCheck(reference.trial, observed.trial, request);
  assert.equal(result.pairs[0].points[0].state, "insufficient");
  assert.equal(result.pairs[0].points[0].uncertainty! > 0.2, true);
  assert.deepEqual(result.pairs[0].confirmedRanges, []);
  assert.deepEqual(result.pairs[0].insufficientRanges.map(r => [r.from, r.to]), [[10, 20]]);
  assert.deepEqual(result.commonConfirmedRanges, []);
});

test("a real resolved divergence is never masked by coarse precision", () => {
  const coarseA = trialVolume("Ref", run, 10, 20, 10, [{ probe: 1, zone: 1, divisor: 1 }], [
    { probe: 1, at: 10, reading: 5 },
  ]);
  const coarseB = trialVolume("Obs", run, 10, 20, 10, [{ probe: 1, zone: 2, divisor: 1 }], [
    { probe: 1, at: 10, reading: 9 }, // spread 4.0 far beyond resolution bound
  ]);
  const reference = inspect([coarseA], run);
  const observed = inspect([coarseB], run);
  const result = dualCheck(reference.trial, observed.trial, request);
  assert.equal(result.pairs[0].points[0].state, "disagreement");
});

test("a source gap on either side is reported as missing with the side named", () => {
  const full = trialVolume("Ref", run, 10, 30, 10, [{ probe: 1, zone: 1, divisor: 10 }], [
    { probe: 1, at: 10, reading: 100 }, { probe: 1, at: 20, reading: 100 },
  ]);
  const partial = trialVolume("Obs", run, 10, 30, 10, [{ probe: 1, zone: 2, divisor: 10 }], [
    { probe: 1, at: 10, reading: 100 },
    // no reading at tick 20
  ]);
  const reference = inspect([full], run);
  const observed = inspect([partial], run);
  const result = dualCheck(reference.trial, observed.trial, request);
  const points = result.pairs[0].points;
  assert.deepEqual(points.map(p => [p.at, p.state, p.missingSide]), [
    [10, "confirmed", null], [20, "missing", "observed"],
  ]);
  assert.equal(points[1].referenceValue, 10);
  assert.equal(points[1].observedValue, null);
  assert.deepEqual(result.pairs[0].missingRanges.map(r => [r.from, r.to]), [[20, 30]]);

  // reverse direction: the reference side is the one lacking evidence
  const reversed = dualCheck(observed.trial, reference.trial, {
    ...request, firstZone: 2, secondZone: 1,
  });
  assert.equal(reversed.pairs[0].points.find(p => p.at === 20)?.missingSide, "reference");
});

test("an out-of-range or unzeroed reading counts as a source gap, not a value", () => {
  const full = trialVolume("Ref", run, 10, 20, 10, [{ probe: 1, zone: 1, divisor: 10 }], [
    { probe: 1, at: 10, reading: 100 },
  ]);
  const overRange = trialVolume("Obs", run, 10, 20, 10,
    [{ probe: 1, zone: 2, divisor: 10, min: 0, max: 50 }],
    [{ probe: 1, at: 10, reading: 100 }]);
  const reference = inspect([full], run);
  const observed = inspect([overRange], run);
  const result = dualCheck(reference.trial, observed.trial, request);
  assert.deepEqual(result.pairs[0].points.map(p => p.state), ["missing"]);
  assert.equal(result.pairs[0].points[0].missingSide, "observed");
});

test("confirmed ticks across adjacent pairs merge into one common continuous range", () => {
  // pair 1 confirms 10-20, pair 2 confirms 20-30; union is a single 10-30.
  const ref = trialVolume("Ref", run, 10, 30, 10,
    [{ probe: 1, zone: 1, divisor: 10 }, { probe: 2, zone: 1, divisor: 10 }], [
      { probe: 1, at: 10, reading: 100 }, { probe: 1, at: 20, reading: 100 },
      { probe: 2, at: 10, reading: 0 }, { probe: 2, at: 20, reading: 50 },
    ]);
  const obs = trialVolume("Obs", run, 10, 30, 10,
    [{ probe: 1, zone: 2, divisor: 10 }, { probe: 2, zone: 2, divisor: 10 }], [
      { probe: 1, at: 10, reading: 100 },
      { probe: 2, at: 20, reading: 50 },
    ]);
  const reference = inspect([ref], run);
  const observed = inspect([obs], run);
  const result = dualCheck(reference.trial, observed.trial, {
    ...request, pairs: [{ reference: 1, observed: 1 }, { reference: 2, observed: 2 }],
  });
  assert.deepEqual(result.commonConfirmedRanges, [{ from: 10, to: 30, ticks: 2 }]);
  assert.equal(result.considered, 4);
});

test("incompatible grids and bad probe mappings are rejected", () => {
  const a = inspect([trialVolume("Ref", run, 10, 20, 10, [{ probe: 1, zone: 1, divisor: 10 }], [
    { probe: 1, at: 10, reading: 0 },
  ])], run);
  const b = inspect([trialVolume("Obs", run, 10, 20, 5, [{ probe: 1, zone: 2, divisor: 10 }], [
    { probe: 1, at: 10, reading: 0 },
  ])], run);
  assert.throws(() => dualCheck(a.trial, b.trial, request), /incompatible/);
  assert.throws(() => dualCheck(a.trial, a.trial, {
    ...request, secondZone: 1, pairs: [{ reference: 1, observed: 9 }],
  }), /mapping/);
  assert.throws(() => dualCheck(a.trial, a.trial, { ...request, precision: 0 }), /invalid/);
});

test("ten thousand samples spanning one hundred thousand least divisions finish well inside five seconds", () => {
  const ticks = 10_000;
  const cadence = 10;
  const start = 0;
  // The integer time base is the finest division: 10,000 cadence ticks cover
  // 100,000 least divisions while staying within the per-run grid cap.
  const finish = start + ticks * cadence;
  const at = (index: number) => start + index * cadence;
  const readings = Array.from({ length: ticks }, (_, index) => ({
    probe: 1, at: at(index), reading: 100 + (index % 7),
  }));
  const ref = trialVolume("Ref", run, start, finish, cadence, [{ probe: 1, zone: 1, divisor: 100 }], readings);
  // Observed copy agrees on most ticks, drops a middle tick, and diverges once.
  const observedReadings = readings
    .filter(row => row.at !== at(5_000))
    .map(row => row.at === at(9_000) ? { ...row, reading: row.reading + 50 } : row);
  const obs = trialVolume("Obs", run, start, finish, cadence, [{ probe: 1, zone: 2, divisor: 100 }], observedReadings);

  const started = performance.now();
  const reference = inspect([ref], run);
  const observed = inspect([obs], run);
  const result = dualCheck(reference.trial, observed.trial, {
    firstZone: 1, secondZone: 2, from: start, to: finish,
    precision: 0.05, pairs: [{ reference: 1, observed: 1 }],
  });
  const elapsedMs = performance.now() - started;

  assert.equal(result.considered, 10_000);
  assert.equal(result.totals.missing, 1);
  assert.equal(result.totals.disagreement, 1);
  assert.equal(result.totals.confirmed, 9_998);
  assert.equal(result.totals.insufficient, 0);
  // The missing tick and the disagreement tick split the confirmed coverage
  // into three maximal ranges.
  assert.deepEqual(result.commonConfirmedRanges.map(r => [r.from, r.to]), [
    [at(0), at(5_000)], [at(5_001), at(9_000)], [at(9_001), at(9_999) + cadence],
  ]);
  assert.ok(elapsedMs < 5_000, `dual check took ${elapsedMs}ms`);
});
