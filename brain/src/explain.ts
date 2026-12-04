/**
 * explain.ts — Brain v5 optimizer EXPLAINABILITY: why the optimizer
 * believes what it believes, in auditable numbers. Pure deterministic
 * math, zero dependencies, NO AI.
 *
 * Two families of tools:
 *
 *  1. Parameter sensitivity over recorded runs + the fitted surrogate
 *     (optimizer.ts `fitSurrogate` — the local IDW-kNN response surface):
 *       - `oneAtATime`      — sweep one parameter at a time around the
 *                             best-known point; the per-parameter score
 *                             swing gives a TORNADO ranking (most
 *                             influential parameter first).
 *       - `elementaryEffects` — Morris-lite screening: seeded grid
 *                             trajectories through the surrogate yield
 *                             mu* (mean |elementary effect|) and sigma
 *                             per parameter, classified as negligible /
 *                             linear / nonlinear-or-interacting.
 *       - `interactionHints`  — two-way interaction contrasts on the
 *                             surrogate: pairs whose joint effect
 *                             deviates most from the sum of the parts.
 *
 *  2. Run forecasting (`forecastRuns`): where the algorithm's scores are
 *     heading — a robust Theil–Sen trend over the recent window (or the
 *     last change-point segment only, when optimizer2.ts `segmentRuns`
 *     finds a level shift), point forecasts with 80%/95% prediction
 *     intervals that widen with the horizon, and an empirical
 *     "will the next run beat the best-so-far?" probability read
 *     straight off the residual distribution.
 *
 * Everything is a pure function of its inputs (Morris trajectories come
 * from the seeded mulberry32 PRNG), so every number here is
 * reproducible and can be re-derived by hand from the recorded runs.
 */

import {
  aggregateRuns,
  fitSurrogate,
  mulberry32,
  sanitizeParams,
  type ParamSpec,
  type ParamValue,
  type Params,
  type RunRecord,
  type Surrogate,
} from './optimizer.js';
import { segmentRuns, type SegmentOptions } from './optimizer2.js';
import { mean, median } from './mathAssist.js';
import { medianAbsoluteDeviation } from './robustStats.js';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

interface SurrogateOptions {
  /** Neighbours used by the local surrogate fit (default 12). */
  k?: number;
  /** IDW distance power (default 2). */
  power?: number;
}

function requireRuns(runs: RunRecord[], space: ParamSpec[], fn: string): RunRecord[] {
  const data = aggregateRuns(runs, space);
  if (data.length === 0)
    throw new RangeError(`${fn}: at least one recorded run with a finite score is required`);
  return data;
}

/** The best-known point: parameters of the best recorded (aggregated) run. */
function bestKnownPoint(data: RunRecord[]): Params {
  return { ...data.reduce((a, b) => (b.score > a.score ? b : a)).params };
}

/** Effective [min, max] for a numeric spec: declared bounds, else observed. */
function numericRange(
  spec: ParamSpec,
  data: RunRecord[],
): { min: number; max: number } | null {
  if (spec.min !== undefined && spec.max !== undefined && spec.max > spec.min)
    return { min: spec.min, max: spec.max };
  let lo = Infinity;
  let hi = -Infinity;
  for (const r of data) {
    const v = r.params[spec.name];
    if (typeof v === 'number' && isFinite(v)) {
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  if (!isFinite(lo) || hi <= lo) return null;
  return { min: lo, max: hi };
}

/** Effective value list for a categorical spec: declared, else observed. */
function categoricalValues(spec: ParamSpec, data: RunRecord[]): ParamValue[] {
  if (spec.values && spec.values.length > 0) return [...spec.values];
  const seen: ParamValue[] = [];
  for (const r of data) {
    const v = r.params[spec.name];
    if (v !== undefined && !seen.includes(v)) seen.push(v);
  }
  return seen;
}

// ---------------------------------------------------------------------------
// 1a. One-at-a-time sweeps + tornado ranking
// ---------------------------------------------------------------------------

export interface SensitivityOptions {
  /** Sweep points per numeric parameter (default 9). */
  gridSize?: number;
  /** Centre point for the sweeps (default: best recorded run's params). */
  baseParams?: Params;
  surrogate?: SurrogateOptions;
}

export interface SweepPoint {
  value: ParamValue;
  /** Surrogate-predicted score with this parameter at `value`. */
  predicted: number;
}

export interface TornadoEntry {
  param: string;
  /** max − min predicted score across the sweep: the parameter's leverage. */
  swing: number;
  minPredicted: number;
  maxPredicted: number;
  /** Parameter value at which the minimum / maximum prediction occurs. */
  lowValue: ParamValue;
  highValue: ParamValue;
  /** Full sweep curve (plottable as-is). */
  curve: SweepPoint[];
}

export interface TornadoResult {
  /** The point every sweep is centred on (all other params held here). */
  baseParams: Params;
  /** Surrogate prediction at the base point. */
  basePredicted: number;
  /** Parameters ranked by swing, most influential first. */
  ranking: TornadoEntry[];
}

/**
 * One-at-a-time sensitivity: for each parameter, sweep it across its
 * range (numeric: an even grid over [min, max]; int: the grid rounded
 * and de-duplicated; categorical: every value) while all other
 * parameters stay at the best-known point, scoring each sweep point
 * with the surrogate. The swing (best − worst prediction) is the
 * parameter's leverage on the score — the ranking of swings is the
 * classic tornado chart, as data.
 */
export function oneAtATime(
  runs: RunRecord[],
  space: ParamSpec[],
  opts: SensitivityOptions = {},
): TornadoResult {
  const data = requireRuns(runs, space, 'oneAtATime');
  const surrogate: Surrogate = fitSurrogate(data, space, opts.surrogate ?? {});
  const base = sanitizeParams(opts.baseParams ?? bestKnownPoint(data), space);
  const basePredicted = surrogate.predict(base);
  const gridSize = Math.max(2, Math.floor(opts.gridSize ?? 9));

  const ranking: TornadoEntry[] = [];
  for (const spec of space) {
    const values: ParamValue[] = [];
    if (spec.type === 'categorical') {
      values.push(...categoricalValues(spec, data));
    } else {
      const range = numericRange(spec, data);
      if (!range) continue;
      const seen = new Set<number>();
      for (let i = 0; i < gridSize; i += 1) {
        const v = range.min + (range.max - range.min) * (i / (gridSize - 1));
        const clean = sanitizeParams({ ...base, [spec.name]: v }, space)[spec.name];
        if (typeof clean === 'number' && !seen.has(clean)) {
          seen.add(clean);
          values.push(clean);
        }
      }
    }
    if (values.length === 0) continue;
    const curve: SweepPoint[] = values.map((value) => ({
      value,
      predicted: surrogate.predict({ ...base, [spec.name]: value }),
    }));
    let minP = Infinity;
    let maxP = -Infinity;
    let lowValue: ParamValue = values[0];
    let highValue: ParamValue = values[0];
    for (const pt of curve) {
      if (!isFinite(pt.predicted)) continue;
      if (pt.predicted < minP) {
        minP = pt.predicted;
        lowValue = pt.value;
      }
      if (pt.predicted > maxP) {
        maxP = pt.predicted;
        highValue = pt.value;
      }
    }
    if (!isFinite(minP)) continue;
    ranking.push({
      param: spec.name,
      swing: maxP - minP,
      minPredicted: minP,
      maxPredicted: maxP,
      lowValue,
      highValue,
      curve,
    });
  }
  ranking.sort((a, b) => b.swing - a.swing);
  return { baseParams: base, basePredicted, ranking };
}

// ---------------------------------------------------------------------------
// 1b. Morris-lite elementary effects
// ---------------------------------------------------------------------------

export interface MorrisOptions {
  /** Grid levels per numeric parameter (default 4). */
  levels?: number;
  /** Number of seeded trajectories (default 10). */
  trajectories?: number;
  /** PRNG seed (default 1) — same seed, same trajectories, same result. */
  seed?: number;
  /** Normalised step between grid levels actually taken (default: one level). */
  delta?: number;
  /**
   * A parameter is 'negligible' when its mu* is below this fraction of
   * the largest mu* across parameters (default 0.05), or exactly ~0.
   */
  negligibleFraction?: number;
  /**
   * Classification by sigma / mu*: at or below this ratio the effect is
   * 'linear' (near-linear / monotonic); above it the parameter is
   * 'nonlinear-or-interacting' (its effect depends strongly on where
   * the other parameters sit). Default 1.0, the classic Morris rule of
   * thumb (Campolongo et al.: ratio > 1 ⇒ non-monotonic or interacting).
   */
  linearRatio?: number;
  surrogate?: SurrogateOptions;
}

export type MorrisClassification =
  | 'negligible'
  | 'linear'
  | 'nonlinear-or-interacting';

export interface MorrisEntry {
  param: string;
  /** Mean signed elementary effect (score per unit normalised range). */
  mu: number;
  /** Mean |elementary effect| — the influence measure. */
  muStar: number;
  /** Sample standard deviation of the elementary effects. */
  sigma: number;
  /** sigma / mu* (0 when mu* is 0). */
  ratio: number;
  classification: MorrisClassification;
  /** Number of elementary-effect samples behind the statistics. */
  effects: number;
}

export interface MorrisResult {
  /** Parameters ranked by mu*, most influential first. */
  params: MorrisEntry[];
  trajectoriesUsed: number;
  levels: number;
}

/**
 * Morris-lite screening over the surrogate. Numeric parameters are
 * screened in normalised [0, 1] space on a `levels`-point grid: each
 * seeded trajectory starts at a random grid point and steps one
 * parameter at a time by `delta`, so every parameter contributes one
 * elementary effect EE = Δscore / delta per trajectory. Categorical
 * parameters cannot be stepped on a grid; their effect samples are the
 * |Δscore| of switching them to each alternative value at every
 * trajectory start (a full switch, not a slope — documented here so the
 * numbers are never misread).
 */
export function elementaryEffects(
  runs: RunRecord[],
  space: ParamSpec[],
  opts: MorrisOptions = {},
): MorrisResult {
  const data = requireRuns(runs, space, 'elementaryEffects');
  const surrogate = fitSurrogate(data, space, opts.surrogate ?? {});
  const levels = Math.max(2, Math.floor(opts.levels ?? 4));
  const trajectories = Math.max(1, Math.floor(opts.trajectories ?? 10));
  const delta = opts.delta ?? 1 / (levels - 1);
  const negligibleFraction = opts.negligibleFraction ?? 0.05;
  const linearRatio = opts.linearRatio ?? 1.0;
  const rng = mulberry32(opts.seed ?? 1);
  const base = bestKnownPoint(data);

  const numericSpecs = space.filter((s) => s.type !== 'categorical');
  const ranges = new Map<string, { min: number; max: number }>();
  for (const spec of numericSpecs) {
    const r = numericRange(spec, data);
    if (r) ranges.set(spec.name, r);
  }
  const usableNumeric = numericSpecs.filter((s) => ranges.has(s.name));
  const categoricalSpecs = space.filter((s) => s.type === 'categorical');

  const effectsByParam = new Map<string, number[]>();
  const pushEffect = (name: string, ee: number) => {
    if (!isFinite(ee)) return;
    const arr = effectsByParam.get(name) ?? [];
    arr.push(ee);
    effectsByParam.set(name, arr);
  };

  /** Map a normalised coordinate vector to a concrete parameter set. */
  const toParams = (u: Map<string, number>): Params => {
    const raw: Params = { ...base };
    for (const spec of usableNumeric) {
      const r = ranges.get(spec.name)!;
      raw[spec.name] = r.min + (u.get(spec.name) ?? 0) * (r.max - r.min);
    }
    return sanitizeParams(raw, space);
  };

  const gridCoord = () => Math.floor(rng() * levels) / (levels - 1);

  for (let t = 0; t < trajectories; t += 1) {
    // Random grid start.
    const u = new Map<string, number>();
    for (const spec of usableNumeric) u.set(spec.name, gridCoord());
    // Categorical switch effects at this start point.
    const startParams = toParams(u);
    const startScore = surrogate.predict(startParams);
    for (const spec of categoricalSpecs) {
      for (const v of categoricalValues(spec, data)) {
        if (v === startParams[spec.name]) continue;
        const alt = surrogate.predict({ ...startParams, [spec.name]: v });
        if (isFinite(startScore) && isFinite(alt)) pushEffect(spec.name, Math.abs(alt - startScore));
      }
    }
    // Random stepping order (Fisher–Yates with the seeded PRNG).
    const order = [...usableNumeric];
    for (let i = order.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    let currentScore = startScore;
    for (const spec of order) {
      const cur = u.get(spec.name) ?? 0;
      const next = cur + delta <= 1 + 1e-12 ? cur + delta : cur - delta;
      if (next === cur) continue;
      u.set(spec.name, next);
      const steppedScore = surrogate.predict(toParams(u));
      if (isFinite(currentScore) && isFinite(steppedScore) && delta > 0)
        pushEffect(spec.name, (steppedScore - currentScore) / delta);
      currentScore = steppedScore;
    }
  }

  const stats = (name: string): MorrisEntry => {
    const eff = effectsByParam.get(name) ?? [];
    const mu = eff.length ? mean(eff) : 0;
    const muStar = eff.length ? mean(eff.map((e) => Math.abs(e))) : 0;
    let sigma = 0;
    if (eff.length > 1) {
      const m = mean(eff);
      sigma = Math.sqrt(eff.reduce((a, e) => a + (e - m) ** 2, 0) / (eff.length - 1));
    }
    return {
      param: name,
      mu,
      muStar,
      sigma,
      ratio: muStar > 0 ? sigma / muStar : 0,
      classification: 'linear', // provisional; finalised below once max mu* is known
      effects: eff.length,
    };
  };

  const entries = space.map((s) => stats(s.name));
  const maxMuStar = entries.reduce((a, e) => Math.max(a, e.muStar), 0);
  for (const e of entries) {
    if (e.muStar <= 1e-12 || e.muStar < negligibleFraction * maxMuStar)
      e.classification = 'negligible';
    else if (e.ratio > linearRatio) e.classification = 'nonlinear-or-interacting';
    else e.classification = 'linear';
  }
  entries.sort((a, b) => b.muStar - a.muStar);
  return { params: entries, trajectoriesUsed: trajectories, levels };
}

// ---------------------------------------------------------------------------
// 1c. Pairwise interaction hints
// ---------------------------------------------------------------------------

export interface InteractionOptions {
  /** How many pairs to return (default 5). */
  topK?: number;
  /** Low / high sweep fractions of each numeric range (defaults 0.25 / 0.75). */
  lowFraction?: number;
  highFraction?: number;
  /** Centre point (default: best recorded run's params). */
  baseParams?: Params;
  surrogate?: SurrogateOptions;
}

export interface InteractionPair {
  params: [string, string];
  /** |interaction contrast| — the size of the non-additive part. */
  effect: number;
  /**
   * Signed contrast: f(hi,hi) − f(hi,lo) − f(lo,hi) + f(lo,lo).
   * Zero when the two parameters act purely additively.
   */
  contrast: number;
  corners: { loLo: number; loHi: number; hiLo: number; hiHi: number };
}

export interface InteractionResult {
  baseParams: Params;
  /** Pairs ranked by |contrast|, strongest interaction first. */
  pairs: InteractionPair[];
}

/**
 * Two-way interaction screening: for every pair of parameters take the
 * low/high values (numeric: the 25%/75% points of the range;
 * categorical: the first two distinct values), evaluate the surrogate
 * at the four corners with everything else at the best-known point,
 * and compute the interaction contrast
 *   I = f(hi,hi) − f(hi,lo) − f(lo,hi) + f(lo,lo).
 * I is exactly what the sum of the two individual effects cannot
 * explain — a large |I| means the parameters amplify (I > 0) or dampen
 * (I < 0) each other.
 */
export function interactionHints(
  runs: RunRecord[],
  space: ParamSpec[],
  opts: InteractionOptions = {},
): InteractionResult {
  const data = requireRuns(runs, space, 'interactionHints');
  const surrogate = fitSurrogate(data, space, opts.surrogate ?? {});
  const base = sanitizeParams(opts.baseParams ?? bestKnownPoint(data), space);
  const loF = opts.lowFraction ?? 0.25;
  const hiF = opts.highFraction ?? 0.75;
  const topK = Math.max(1, Math.floor(opts.topK ?? 5));

  const levelsOf = (spec: ParamSpec): [ParamValue, ParamValue] | null => {
    if (spec.type === 'categorical') {
      const vals = categoricalValues(spec, data);
      return vals.length >= 2 ? [vals[0], vals[1]] : null;
    }
    const range = numericRange(spec, data);
    if (!range) return null;
    const at = (f: number) =>
      sanitizeParams(
        { ...base, [spec.name]: range.min + f * (range.max - range.min) },
        space,
      )[spec.name];
    const lo = at(loF);
    const hi = at(hiF);
    return lo !== hi ? [lo, hi] : null;
  };

  const pairs: InteractionPair[] = [];
  for (let i = 0; i < space.length; i += 1) {
    const li = levelsOf(space[i]);
    if (!li) continue;
    for (let j = i + 1; j < space.length; j += 1) {
      const lj = levelsOf(space[j]);
      if (!lj) continue;
      const at = (vi: ParamValue, vj: ParamValue) =>
        surrogate.predict({ ...base, [space[i].name]: vi, [space[j].name]: vj });
      const loLo = at(li[0], lj[0]);
      const loHi = at(li[0], lj[1]);
      const hiLo = at(li[1], lj[0]);
      const hiHi = at(li[1], lj[1]);
      if (![loLo, loHi, hiLo, hiHi].every(isFinite)) continue;
      const contrast = hiHi - hiLo - loHi + loLo;
      pairs.push({
        params: [space[i].name, space[j].name],
        effect: Math.abs(contrast),
        contrast,
        corners: { loLo, loHi, hiLo, hiHi },
      });
    }
  }
  pairs.sort((a, b) => b.effect - a.effect);
  return { baseParams: base, pairs: pairs.slice(0, topK) };
}

// ---------------------------------------------------------------------------
// 2. Run forecasting (Theil–Sen trend + MAD prediction intervals)
// ---------------------------------------------------------------------------

/** A recorded run, optionally carrying the time it ran at. */
export interface ForecastRunInput extends RunRecord {
  /** Epoch ms; when every run has one, the series is sorted by it. */
  timestamp?: number;
}

export interface ForecastOptions {
  /** Most recent points used for the trend fit (default 24, hard cap 100). */
  window?: number;
  /** Change-point segmentation options (optimizer2 segmentRuns). */
  segment?: SegmentOptions;
  /** Set false to disable last-segment-only forecasting (default true). */
  useLastSegment?: boolean;
}

export interface ForecastStep {
  /** Steps ahead (1 = the very next run). */
  step: number;
  point: number;
  lower80: number;
  upper80: number;
  lower95: number;
  upper95: number;
  /**
   * Empirical probability that this step's score beats the best score
   * recorded so far: the share of fit residuals r with point + r > best.
   */
  probBeatBest: number;
}

export interface ForecastResult {
  forecasts: ForecastStep[];
  /** Theil–Sen slope, score per step. */
  slopePerStep: number;
  /** Fitted level at the most recent observed point (step 0). */
  level: number;
  /** Robust residual scale: 1.4826 × MAD of the trend residuals. */
  sigma: number;
  residualMad: number;
  /** Best score in the whole recorded history given. */
  bestSoFar: number;
  /** Points the trend was fitted on. */
  basedOnPoints: number;
  /** True when change points existed and only the last segment was used. */
  usedLastSegmentOnly: boolean;
  /** Start index (into the finite-score series) of the fitted window's segment, if any. */
  segmentStartIndex: number | null;
  note: string;
}

const Z80 = 1.2815515655446004; // Φ⁻¹(0.90)
const Z95 = 1.959963984540054; // Φ⁻¹(0.975)

/** Theil–Sen slope: median of all pairwise slopes (i, y_i) — O(w²), window-capped. */
function theilSenSlope(ys: number[]): number {
  const slopes: number[] = [];
  for (let i = 0; i < ys.length; i += 1)
    for (let j = i + 1; j < ys.length; j += 1)
      slopes.push((ys[j] - ys[i]) / (j - i));
  return slopes.length ? median(slopes) : 0;
}

/**
 * Forecast the algorithm's future scores from its recorded run history
 * (in time order — sorted by `timestamp` when every run carries one).
 *
 * Method: if `segmentRuns` finds change points, the trend is fitted on
 * the LAST segment only (older regimes would poison the level) and the
 * result says so. The trend is a Theil–Sen line (median pairwise slope;
 * intercept = median of y − slope·t) over the most recent `window`
 * points of the chosen stretch. Prediction intervals are
 * point ± z · sigma · sqrt(step), with sigma = 1.4826 × MAD of the
 * trend residuals — robust, and widening with the horizon exactly as
 * accumulated step noise should. `probBeatBest` is read empirically off
 * the same residuals: no distributional assumption is smuggled in.
 */
export function forecastRuns(
  runs: ForecastRunInput[],
  horizon: number,
  opts: ForecastOptions = {},
): ForecastResult {
  const steps = Math.floor(horizon);
  if (!isFinite(steps) || steps < 1)
    throw new RangeError('forecastRuns: horizon must be a positive integer');

  const ordered = runs.every((r) => typeof r.timestamp === 'number' && isFinite(r.timestamp))
    ? [...runs].sort((a, b) => (a.timestamp as number) - (b.timestamp as number))
    : [...runs];
  const values = ordered.map((r) => r.score).filter((s) => isFinite(s));
  if (values.length < 2)
    throw new RangeError('forecastRuns: at least two runs with finite scores are required');
  const bestSoFar = Math.max(...values);

  // Choose the fitting stretch: last change-point segment, else the tail.
  let stretch = values;
  let usedLastSegmentOnly = false;
  let segmentStartIndex: number | null = null;
  if (opts.useLastSegment !== false) {
    const seg = segmentRuns(ordered, opts.segment ?? {});
    if (seg.changePoints.length > 0 && seg.segments.length > 0) {
      const last = seg.segments[seg.segments.length - 1];
      // segmentRuns filters non-finite scores the same way, so indices align.
      stretch = values.slice(last.start, last.end);
      usedLastSegmentOnly = true;
      segmentStartIndex = last.start;
    }
  }
  const windowCap = Math.min(100, Math.max(2, Math.floor(opts.window ?? 24)));
  const ys = stretch.slice(-windowCap);
  const w = ys.length;

  // Theil–Sen fit in local coordinates t = 0..w-1.
  const slope = theilSenSlope(ys);
  const intercept = median(ys.map((y, t) => y - slope * t));
  const level = intercept + slope * (w - 1);
  const residuals = ys.map((y, t) => y - (intercept + slope * t));
  const residualMad = medianAbsoluteDeviation(residuals);
  let sigma = 1.4826 * residualMad;
  if (sigma === 0) {
    // Perfectly MAD-flat residuals: fall back to their plain spread.
    const m = mean(residuals);
    sigma = Math.sqrt(mean(residuals.map((r) => (r - m) ** 2)));
  }

  const forecasts: ForecastStep[] = [];
  for (let h = 1; h <= steps; h += 1) {
    const point = intercept + slope * (w - 1 + h);
    const spread = sigma * Math.sqrt(h);
    forecasts.push({
      step: h,
      point,
      lower80: point - Z80 * spread,
      upper80: point + Z80 * spread,
      lower95: point - Z95 * spread,
      upper95: point + Z95 * spread,
      probBeatBest:
        residuals.filter((r) => point + r > bestSoFar).length / residuals.length,
    });
  }

  const note = usedLastSegmentOnly
    ? `Change point(s) detected in the score history: the trend was fitted on the last segment only (${w} point(s) from index ${segmentStartIndex}), not on the full history.`
    : `Trend fitted on the most recent ${w} point(s) of the score history (no change point used).`;
  return {
    forecasts,
    slopePerStep: slope,
    level,
    sigma,
    residualMad,
    bestSoFar,
    basedOnPoints: w,
    usedLastSegmentOnly,
    segmentStartIndex,
    note,
  };
}
