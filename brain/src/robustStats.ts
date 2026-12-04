/**
 * robustStats.ts — robust anomaly & drift detection for algorithm runs
 * (brain v2). Classical statistical process control, all deterministic:
 *
 *  - Median / MAD modified z-scores: robust to the very outliers they hunt
 *    (unlike v1's mean/std z-scores, a single huge value cannot inflate
 *    the scale and hide itself).
 *  - EWMA control chart: exponentially weighted moving average with
 *    time-varying control limits — catches small sustained shifts.
 *  - CUSUM: cumulative-sum change detection — the classic sequential test
 *    for "the mean moved at some point".
 *  - Robust drift: median shift normalised by pooled MAD.
 *
 * Pure functions, zero dependencies.
 */

import { median, stdDev, type AlgorithmRun } from './mathAssist.js';

// ---------------------------------------------------------------------------
// Median / MAD modified z-scores
// ---------------------------------------------------------------------------

/** Median absolute deviation (unscaled): median(|x - median(x)|). */
export function medianAbsoluteDeviation(values: number[]): number {
  if (values.length === 0) return NaN;
  const med = median(values);
  return median(values.map((v) => Math.abs(v - med)));
}

/** Alias for medianAbsoluteDeviation. */
export const mad = medianAbsoluteDeviation;

/**
 * Modified z-scores: 0.6745 * (x - median) / MAD. The 0.6745 factor makes
 * MAD a consistent estimator of sigma for normal data. When MAD is 0
 * (more than half the values identical) all scores are 0 — use CUSUM/EWMA
 * for such series.
 */
export function modifiedZScores(values: number[]): number[] {
  if (values.length === 0) return [];
  const med = median(values);
  const m = medianAbsoluteDeviation(values);
  if (m === 0 || !isFinite(m)) return values.map(() => 0);
  return values.map((v) => (0.6745 * (v - med)) / m);
}

export interface RobustAnomalyFlag {
  index: number;
  value: number;
  modifiedZScore: number;
}

/** Flag values whose |modified z-score| exceeds `threshold` (default 3.5, the Iglewicz–Hoaglin recommendation). */
export function flagRobustAnomalies(values: number[], threshold = 3.5): RobustAnomalyFlag[] {
  const zs = modifiedZScores(values);
  const out: RobustAnomalyFlag[] = [];
  zs.forEach((z, i) => {
    if (Math.abs(z) > threshold) out.push({ index: i, value: values[i], modifiedZScore: z });
  });
  return out;
}

export interface RobustRunAnomaly {
  runIndex: number;
  metric: string;
  value: number;
  modifiedZScore: number;
}

/** flagRobustAnomalies over a named metric of recorded algorithm runs. */
export function flagRobustRunAnomalies(
  runs: AlgorithmRun[],
  metric = 'score',
  threshold = 3.5,
): RobustRunAnomaly[] {
  const values = runs.map((r) => (metric === 'score' ? r.score : r.metrics?.[metric] ?? NaN));
  const finiteIdx = values.map((v, i) => (isFinite(v) ? i : -1)).filter((i) => i >= 0);
  const finiteVals = finiteIdx.map((i) => values[i]);
  return flagRobustAnomalies(finiteVals, threshold).map((f) => ({
    runIndex: finiteIdx[f.index],
    metric,
    value: f.value,
    modifiedZScore: f.modifiedZScore,
  }));
}

// ---------------------------------------------------------------------------
// EWMA (exponentially weighted moving average) control chart
// ---------------------------------------------------------------------------

/**
 * Plain EWMA series: z[0] = values[0]; z[i] = lambda*values[i] +
 * (1-lambda)*z[i-1]. Output has the same length as the input.
 */
export function ewma(values: number[], lambda: number): number[] {
  if (!(lambda > 0 && lambda <= 1)) throw new RangeError('ewma: lambda must be in (0, 1]');
  if (values.length === 0) return [];
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(lambda * values[i] + (1 - lambda) * out[i - 1]);
  }
  return out;
}

export interface EwmaChartOptions {
  /** Smoothing constant in (0, 1]. Default 0.2. Smaller = smoother, slower. */
  lambda?: number;
  /** Control-limit width in sigmas. Default 3. */
  L?: number;
  /** In-control mean. Default: the first value. */
  mu0?: number;
  /** In-control sigma. Default: population std-dev of the values. */
  sigma?: number;
}

export interface EwmaPoint {
  index: number;
  value: number;
  ewma: number;
  ucl: number;
  lcl: number;
  outOfControl: boolean;
}

/**
 * EWMA control chart with exact time-varying limits:
 *   z_i = lambda*x_i + (1-lambda)*z_{i-1},  z_0 = mu0
 *   limit_i = mu0 ± L * sigma * sqrt( (lambda/(2-lambda)) * (1 - (1-lambda)^(2i)) )
 * A point is out of control when its EWMA crosses a limit — the signature
 * of a small but sustained shift that raw z-scores miss.
 */
export function ewmaControlChart(values: number[], options: EwmaChartOptions = {}): EwmaPoint[] {
  const lambda = options.lambda ?? 0.2;
  if (!(lambda > 0 && lambda <= 1)) {
    throw new RangeError('ewmaControlChart: lambda must be in (0, 1]');
  }
  const L = options.L ?? 3;
  if (values.length === 0) return [];
  const mu0 = options.mu0 ?? values[0];
  const sigma = options.sigma ?? stdDev(values);
  const points: EwmaPoint[] = [];
  let z = mu0;
  for (let idx = 0; idx < values.length; idx++) {
    const i = idx + 1; // 1-based step for the limit formula
    z = lambda * values[idx] + (1 - lambda) * z;
    const factor = Math.sqrt(
      (lambda / (2 - lambda)) * (1 - Math.pow(1 - lambda, 2 * i)),
    );
    const halfWidth = L * sigma * factor;
    const ucl = mu0 + halfWidth;
    const lcl = mu0 - halfWidth;
    points.push({
      index: idx,
      value: values[idx],
      ewma: z,
      ucl,
      lcl,
      outOfControl: z > ucl || z < lcl,
    });
  }
  return points;
}

// ---------------------------------------------------------------------------
// CUSUM change detection
// ---------------------------------------------------------------------------

export interface CusumOptions {
  /** In-control target mean (required — CUSUM is meaningless without one). */
  target: number;
  /** Allowance (reference value) k: shifts smaller than k are ignored. Default 0.5. */
  allowance?: number;
  /** Decision threshold h: a signal fires when |S| exceeds h. Default 5. */
  threshold?: number;
}

export interface CusumResult {
  /** Upward cumulative sums S+ (>= 0). */
  plus: number[];
  /** Downward cumulative sums S- (<= 0). */
  minus: number[];
  /** 0-based index of the first signal, or null. */
  signalIndex: number | null;
  /** Direction of the first signal. */
  direction: 'up' | 'down' | null;
  target: number;
  allowance: number;
  threshold: number;
}

/**
 * Tabular CUSUM:
 *   S+_i = max(0, S+_{i-1} + (x_i - target - k))
 *   S-_i = min(0, S-_{i-1} + (x_i - target + k))
 * Signals when S+ > h (upward shift) or S- < -h (downward shift).
 */
export function cusum(values: number[], options: CusumOptions): CusumResult {
  const target = options.target;
  const k = options.allowance ?? 0.5;
  const h = options.threshold ?? 5;
  const plus: number[] = [];
  const minus: number[] = [];
  let sPlus = 0;
  let sMinus = 0;
  let signalIndex: number | null = null;
  let direction: 'up' | 'down' | null = null;
  values.forEach((x, i) => {
    sPlus = Math.max(0, sPlus + (x - target - k));
    sMinus = Math.min(0, sMinus + (x - target + k));
    plus.push(sPlus);
    minus.push(sMinus);
    if (signalIndex === null) {
      if (sPlus > h) {
        signalIndex = i;
        direction = 'up';
      } else if (sMinus < -h) {
        signalIndex = i;
        direction = 'down';
      }
    }
  });
  return { plus, minus, signalIndex, direction, target, allowance: k, threshold: h };
}

/** Convenience boolean wrapper around cusum(). */
export function cusumDetect(values: number[], options: CusumOptions): boolean {
  return cusum(values, options).signalIndex !== null;
}

// ---------------------------------------------------------------------------
// Robust drift (median shift / pooled MAD)
// ---------------------------------------------------------------------------

export interface RobustDriftResult {
  baselineMedian: number;
  recentMedian: number;
  /** recentMedian - baselineMedian. */
  medianShift: number;
  /** MAD of the combined samples. */
  pooledMad: number;
  /** |medianShift| / (1.4826 * pooledMad); 0 when both samples are identical constants. */
  robustScore: number;
  drifted: boolean;
  threshold: number;
}

/**
 * Robust counterpart of v1's mean-based detectDrift: compares sample
 * medians, normalised by 1.4826 * pooled MAD (the normal-consistent MAD
 * sigma estimate), so outliers in either sample cannot fake or hide drift.
 */
export function robustDrift(
  baseline: number[],
  recent: number[],
  threshold = 1,
): RobustDriftResult {
  const baselineMedian = median(baseline);
  const recentMedian = median(recent);
  const shift = recentMedian - baselineMedian;
  const pooledMad = medianAbsoluteDeviation([...baseline, ...recent]);
  const denom = 1.4826 * pooledMad;
  const robustScore = denom === 0 ? (shift === 0 ? 0 : Infinity) : Math.abs(shift) / denom;
  return {
    baselineMedian,
    recentMedian,
    medianShift: shift,
    pooledMad,
    robustScore,
    drifted: robustScore > threshold,
    threshold,
  };
}
