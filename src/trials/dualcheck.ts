import type { SampleCell, Trial } from "./reconcile.js";

/**
 * Dual-source verification.
 *
 * Two independent instruments cover the same zone for part of a trial. Each
 * instrument owns its own range (sensor min/max) and zeroing material (the
 * zero record already applied while reconciling a trial), so readings are
 * compared in normalized engineering units rather than against raw counts.
 *
 * A point receives exactly one verdict:
 *  - confirmed     both instruments present good readings, their spread sits
 *                  inside the combined effective precision and that precision
 *                  is fine enough for the precision the request demands;
 *  - missing       exactly one side holds a qualified reading at this tick;
 *  - disagreement  both sides read and the spread exceeds what their combined
 *                  effective precision can explain;
 *  - insufficient  both sides read and agree within the instruments' own
 *                  resolution, but that resolution is too coarse to confirm
 *                  agreement at the demanded precision.
 *
 * Disagreement is graded before precision so a real, resolved divergence can
 * never be hidden by a coarse scale. The three problem classes (missing /
 * insufficient / disagreement) are kept apart in every report so a
 * replacement instrument can never mask an issue, and only `confirmed` points
 * feed the common confirmable continuous ranges.
 */

export type DualState = "confirmed" | "missing" | "insufficient" | "disagreement";

export interface DualPair {
  reference: number;
  observed: number;
}

export interface DualCheckRequest {
  firstZone: number;
  secondZone: number;
  from: number;
  to: number;
  /** Required confirmation precision in engineering units (inclusive). */
  precision: number;
  pairs: DualPair[];
}

export interface DualPoint {
  at: number;
  to: number;
  reference: number;
  observed: number;
  state: DualState;
  /** Normalized engineering-unit readings, present whenever a side is qualified. */
  referenceValue: number | null;
  observedValue: number | null;
  /** Spread between the two readings; defined only when both sides are present. */
  difference: number | null;
  /** Combined standard uncertainty; defined only when both sides are present. */
  uncertainty: number | null;
  /** Side that failed to supply qualified evidence, for a `missing` verdict. */
  missingSide: "reference" | "observed" | null;
}

export interface DualSegment {
  from: number;
  to: number;
  ticks: number;
}

export interface DualPairResult {
  reference: number;
  observed: number;
  points: DualPoint[];
  /** Contiguous tick ranges in which every point is confirmed. */
  confirmedRanges: DualSegment[];
  /** Contiguous ranges grouped by each non-confirmed verdict. */
  missingRanges: DualSegment[];
  insufficientRanges: DualSegment[];
  disagreementRanges: DualSegment[];
  counts: Record<DualState, number>;
}

export interface DualCheckReport {
  run: number;
  firstZone: number;
  secondZone: number;
  from: number;
  to: number;
  precision: number;
  pairs: DualPairResult[];
  /** Union of every pair's confirmed ranges, merged into maximal ranges. */
  commonConfirmedRanges: DualSegment[];
  considered: number;
  totals: Record<DualState, number>;
}

interface IndexedCell {
  at: number;
  cell: SampleCell;
}

const SQRT12 = Math.sqrt(12);
const SQRT3 = Math.sqrt(3);

/**
 * Quantization step of one probe in engineering units: a raw integer count
 * maps to count / divisor, so the least scale division is 1 / divisor.
 */
function stepOf(trial: Trial, probe: number): number {
  const sensor = trial.probes.find(row => row.probe === probe);
  if (!sensor) throw new Error("probe " + probe + " is not declared");
  if (!Number.isFinite(sensor.divisor) || sensor.divisor <= 0) {
    throw new Error("probe " + probe + " has no usable scale divisor");
  }
  return 1 / sensor.divisor;
}

/** Standard uncertainty of a quantized reading with step h: h / sqrt(12). */
function uncertaintyOf(step: number): number {
  return step / SQRT12;
}

/**
 * Qualified readings of one probe inside [from, to), ordered by tick.
 * Only reconciled `ok` cells carry a normalized value and usable precision;
 * absent / missing / conflict / unzeroed / outside cells are dropped so the
 * other side is reported as a source gap rather than silently substituted.
 */
function indexCells(trial: Trial, zone: number, probe: number, from: number, to: number): IndexedCell[] {
  const out: IndexedCell[] = [];
  for (const cell of trial.cells) {
    if (cell.probe !== probe || cell.zone !== zone || cell.at < from || cell.at >= to) continue;
    if (cell.state === "ok" && cell.value !== null) out.push({ at: cell.at, cell });
  }
  out.sort((a, b) => a.at - b.at);
  return out;
}

function pushSegment(ranges: DualSegment[], at: number, to: number, cadence: number): void {
  const last = ranges[ranges.length - 1];
  if (last && last.to === at) last.to = to;
  else ranges.push({ from: at, to, ticks: 0 });
  const current = ranges[ranges.length - 1];
  current.ticks = (current.to - current.from) / cadence;
}

/** Union of confirmed ranges across pairs, merged where they touch or overlap. */
function mergeRanges(groups: DualSegment[][], cadence: number): DualSegment[] {
  const flat = groups.flat().sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: DualSegment[] = [];
  for (const range of flat) {
    const last = merged[merged.length - 1];
    if (last && range.from <= last.to) {
      if (range.to > last.to) last.to = range.to;
    } else {
      merged.push({ from: range.from, to: range.to, ticks: 0 });
    }
  }
  for (const range of merged) range.ticks = (range.to - range.from) / cadence;
  return merged;
}

export function dualCheck(reference: Trial, observed: Trial, request: DualCheckRequest): DualCheckReport {
  if (!reference.plan || !observed.plan) throw new Error("trial plan unavailable");
  if (reference.run !== observed.run) throw new Error("trials belong to different runs");
  const cadence = reference.plan.cadence;
  if (observed.plan.cadence !== cadence ||
      (reference.plan.start - observed.plan.start) % cadence !== 0) {
    throw new Error("measuring grids are incompatible");
  }
  const { firstZone, secondZone, from, to, precision, pairs } = request;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || from >= to ||
      (from - reference.plan.start) % cadence !== 0 ||
      (to - from) % cadence !== 0 ||
      !Number.isFinite(precision) || precision <= 0 ||
      !Array.isArray(pairs) || pairs.length === 0 || pairs.length > 64) {
    throw new Error("invalid dual-source check request");
  }
  const referenceProbes = new Set(reference.probes.filter(row => row.zone === firstZone).map(row => row.probe));
  const observedProbes = new Set(observed.probes.filter(row => row.zone === secondZone).map(row => row.probe));
  const seenA = new Set<number>();
  const seenB = new Set<number>();
  for (const pair of pairs) {
    if (!referenceProbes.has(pair.reference) || !observedProbes.has(pair.observed) ||
        seenA.has(pair.reference) || seenB.has(pair.observed)) {
      throw new Error("invalid or repeated probe mapping");
    }
    seenA.add(pair.reference);
    seenB.add(pair.observed);
  }

  const emptyCounts = (): Record<DualState, number> => ({
    confirmed: 0, missing: 0, insufficient: 0, disagreement: 0,
  });
  const totals = emptyCounts();
  const pairResults: DualPairResult[] = [];
  let considered = 0;

  for (const pair of pairs) {
    const left = indexCells(reference, firstZone, pair.reference, from, to);
    const right = indexCells(observed, secondZone, pair.observed, from, to);
    const leftStep = stepOf(reference, pair.reference);
    const rightStep = stepOf(observed, pair.observed);
    const uncertainty = Math.hypot(uncertaintyOf(leftStep), uncertaintyOf(rightStep));
    // A spread is explainable by quantization alone up to an expanded (~95%,
    // k = sqrt(3) for a bounded uniform error) combined uncertainty; beyond
    // it the two readings genuinely disagree.
    const precisionBound = SQRT3 * uncertainty;

    const points: DualPoint[] = [];
    const counts = emptyCounts();
    const confirmedRanges: DualSegment[] = [];
    const missingRanges: DualSegment[] = [];
    const insufficientRanges: DualSegment[] = [];
    const disagreementRanges: DualSegment[] = [];

    // Sparse merge: walk only ticks that carry qualified evidence on either
    // side, so a 100,000-division silent gap costs no iterations.
    let i = 0;
    let j = 0;
    while (i < left.length || j < right.length) {
      const leftTick = i < left.length ? left[i].at : Number.POSITIVE_INFINITY;
      const rightTick = j < right.length ? right[j].at : Number.POSITIVE_INFINITY;
      const at = Math.min(leftTick, rightTick);
      const end = at + cadence;
      let state: DualState;
      let referenceValue: number | null = null;
      let observedValue: number | null = null;
      let difference: number | null = null;
      let pointUncertainty: number | null = null;
      let missingSide: DualPoint["missingSide"] = null;

      if (leftTick < rightTick) {
        referenceValue = left[i].cell.value;
        state = "missing";
        missingSide = "observed";
        i++;
      } else if (rightTick < leftTick) {
        observedValue = right[j].cell.value;
        state = "missing";
        missingSide = "reference";
        j++;
      } else {
        referenceValue = left[i].cell.value;
        observedValue = right[j].cell.value;
        difference = Math.abs(referenceValue! - observedValue!);
        pointUncertainty = uncertainty;
        // A spread resolved beyond the instruments' own effective resolution
        // is a real divergence and is never masked by a coarse precision.
        // Only mutually consistent readings can be graded insufficient: they
        // do not contradict each other, but the scale cannot confirm agreement
        // at the precision the request demands.
        if (difference > precisionBound) {
          state = "disagreement";
        } else if (uncertainty > precision) {
          state = "insufficient";
        } else {
          state = "confirmed";
        }
        i++;
        j++;
      }

      points.push({
        at, to: end, reference: pair.reference, observed: pair.observed, state,
        referenceValue, observedValue, difference, uncertainty: pointUncertainty, missingSide,
      });
      counts[state]++;
      totals[state]++;
      considered++;
      if (state === "confirmed") pushSegment(confirmedRanges, at, end, cadence);
      else if (state === "missing") pushSegment(missingRanges, at, end, cadence);
      else if (state === "insufficient") pushSegment(insufficientRanges, at, end, cadence);
      else pushSegment(disagreementRanges, at, end, cadence);
    }

    pairResults.push({
      reference: pair.reference, observed: pair.observed, points,
      confirmedRanges, missingRanges, insufficientRanges, disagreementRanges, counts,
    });
  }

  return {
    run: reference.run, firstZone, secondZone, from, to, precision,
    pairs: pairResults,
    commonConfirmedRanges: mergeRanges(pairResults.map(result => result.confirmedRanges), cadence),
    considered,
    totals,
  };
}
