/**
 * mathAssist.ts — statistical helpers FOR the user's fixed mathematical
 * algorithms. The algorithms themselves are the user's and are never
 * reimplemented here; these pure functions only describe, smooth, compare
 * and rank the *recorded runs* of those algorithms (params in, score out).
 *
 * Pure functions, zero dependencies, fully unit-testable.
 */

// ---------------------------------------------------------------------------
// Descriptive statistics
// ---------------------------------------------------------------------------

export interface DescriptiveStats {
  count: number;
  min: number;
  max: number;
  mean: number;
  median: number;
  /** Population standard deviation. */
  stdDev: number;
  /** Population variance. */
  variance: number;
  q1: number;
  q3: number;
  iqr: number;
}

function sortedCopy(values: number[]): number[] {
  return [...values].sort((a, b) => a - b);
}

function quantileSorted(sorted: number[], q: number): number {
  if (sorted.length === 0) return NaN;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return sorted[base + 1] !== undefined
    ? sorted[base] + rest * (sorted[base + 1] - sorted[base])
    : sorted[base];
}

export function mean(values: number[]): number {
  if (values.length === 0) return NaN;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

export function median(values: number[]): number {
  if (values.length === 0) return NaN;
  return quantileSorted(sortedCopy(values), 0.5);
}

/** Population variance (divides by n). */
export function variance(values: number[]): number {
  if (values.length === 0) return NaN;
  const m = mean(values);
  return values.reduce((acc, v) => acc + (v - m) * (v - m), 0) / values.length;
}

/** Population standard deviation. */
export function stdDev(values: number[]): number {
  return Math.sqrt(variance(values));
}

export function describe(values: number[]): DescriptiveStats {
  const sorted = sortedCopy(values);
  const q1 = quantileSorted(sorted, 0.25);
  const q3 = quantileSorted(sorted, 0.75);
  return {
    count: values.length,
    min: sorted.length ? sorted[0] : NaN,
    max: sorted.length ? sorted[sorted.length - 1] : NaN,
    mean: mean(values),
    median: quantileSorted(sorted, 0.5),
    stdDev: stdDev(values),
    variance: variance(values),
    q1,
    q3,
    iqr: q3 - q1,
  };
}

// ---------------------------------------------------------------------------
// Moving averages
// ---------------------------------------------------------------------------

/**
 * Simple moving average. Returns an array of length
 * max(0, values.length - window + 1); element i is the mean of
 * values[i .. i+window-1].
 */
export function sma(values: number[], window: number): number[] {
  if (window <= 0) throw new RangeError('sma: window must be >= 1');
  const out: number[] = [];
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= window) sum -= values[i - window];
    if (i >= window - 1) out.push(sum / window);
  }
  return out;
}

/**
 * Exponential moving average with smoothing factor alpha = 2 / (period + 1),
 * seeded with the first value: ema[0] = values[0],
 * ema[i] = alpha * values[i] + (1 - alpha) * ema[i-1].
 * Output has the same length as the input.
 */
export function ema(values: number[], period: number): number[] {
  if (period <= 0) throw new RangeError('ema: period must be >= 1');
  if (values.length === 0) return [];
  const alpha = 2 / (period + 1);
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(alpha * values[i] + (1 - alpha) * out[i - 1]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Z-score anomaly flags
// ---------------------------------------------------------------------------

/** Z-scores using population mean/std-dev. Constant input -> all zeros. */
export function zScores(values: number[]): number[] {
  const m = mean(values);
  const sd = stdDev(values);
  if (!isFinite(m) || sd === 0 || !isFinite(sd)) return values.map(() => 0);
  return values.map((v) => (v - m) / sd);
}

export interface AnomalyFlag {
  index: number;
  value: number;
  zScore: number;
}

/** Flag values whose |z-score| exceeds `threshold` (default 3). */
export function flagAnomalies(values: number[], threshold = 3): AnomalyFlag[] {
  const zs = zScores(values);
  const out: AnomalyFlag[] = [];
  zs.forEach((z, i) => {
    if (Math.abs(z) > threshold) out.push({ index: i, value: values[i], zScore: z });
  });
  return out;
}

// ---------------------------------------------------------------------------
// Algorithm runs: parameter-grid evaluation
// ---------------------------------------------------------------------------

/** One recorded run of one of the user's fixed algorithms. */
export interface AlgorithmRun {
  /** Parameter set the algorithm ran with. */
  params: Record<string, number | string>;
  /** Headline score of the run (higher = better). */
  score: number;
  /** Optional named run metrics (runtime, error, pnl, accuracy, ...). */
  metrics?: Record<string, number>;
  /** Epoch ms of the run, when recorded. */
  timestamp?: number;
}

/** Stable signature for a parameter set (sorted keys). */
export function paramSignature(params: Record<string, number | string>): string {
  return Object.keys(params)
    .sort()
    .map((k) => `${k}=${String(params[k])}`)
    .join('|');
}

export interface ParamSetRanking {
  signature: string;
  params: Record<string, number | string>;
  runs: number;
  meanScore: number;
  bestScore: number;
  worstScore: number;
  stdDevScore: number;
}

/**
 * Rank distinct parameter sets by mean score (desc), then best score,
 * then number of runs. Identical parameter sets are aggregated.
 */
export function rankParamSets(runs: AlgorithmRun[]): ParamSetRanking[] {
  const groups = new Map<string, { params: Record<string, number | string>; scores: number[] }>();
  for (const run of runs) {
    const sig = paramSignature(run.params);
    let g = groups.get(sig);
    if (!g) {
      g = { params: { ...run.params }, scores: [] };
      groups.set(sig, g);
    }
    g.scores.push(run.score);
  }
  const rankings: ParamSetRanking[] = [...groups.entries()].map(([signature, g]) => ({
    signature,
    params: g.params,
    runs: g.scores.length,
    meanScore: mean(g.scores),
    bestScore: Math.max(...g.scores),
    worstScore: Math.min(...g.scores),
    stdDevScore: stdDev(g.scores),
  }));
  rankings.sort(
    (a, b) => b.meanScore - a.meanScore || b.bestScore - a.bestScore || b.runs - a.runs,
  );
  return rankings;
}

export interface BestRegion {
  /** Parameter set of the single best run. */
  bestParams: Record<string, number | string>;
  bestScore: number;
  /**
   * For each numeric parameter: the [min, max] range observed among the
   * top-`topFraction` runs and their score-weighted centroid — i.e. the
   * region of the grid that performs best.
   */
  numericRanges: Record<string, { min: number; max: number; centroid: number }>;
  /** For each categorical parameter: the most frequent value among top runs. */
  categoricalModes: Record<string, string>;
  /** How many runs were considered "top" runs. */
  topRunCount: number;
}

/**
 * Suggest the best-performing region of the parameter grid: take the top
 * `topFraction` (default 25%) of runs by score and summarise where they sit.
 */
export function suggestBestRegion(runs: AlgorithmRun[], topFraction = 0.25): BestRegion | null {
  if (runs.length === 0) return null;
  const sorted = [...runs].sort((a, b) => b.score - a.score);
  const topCount = Math.max(1, Math.ceil(sorted.length * topFraction));
  const top = sorted.slice(0, topCount);

  const numericRanges: BestRegion['numericRanges'] = {};
  const categoricalModes: BestRegion['categoricalModes'] = {};

  const keys = new Set<string>();
  for (const r of top) for (const k of Object.keys(r.params)) keys.add(k);

  // Weight centroid by (score - minTopScore + epsilon) so better runs pull harder.
  const minTopScore = Math.min(...top.map((r) => r.score));
  const weights = top.map((r) => r.score - minTopScore + 1e-9);
  const weightSum = weights.reduce((a, b) => a + b, 0);

  for (const key of keys) {
    const numericVals: { v: number; w: number }[] = [];
    const catCounts = new Map<string, number>();
    top.forEach((r, i) => {
      const raw = r.params[key];
      if (typeof raw === 'number') numericVals.push({ v: raw, w: weights[i] });
      else if (raw !== undefined) catCounts.set(String(raw), (catCounts.get(String(raw)) ?? 0) + 1);
    });
    if (numericVals.length > 0 && numericVals.length >= catCounts.size) {
      const vs = numericVals.map((x) => x.v);
      const wSum = numericVals.reduce((a, x) => a + x.w, 0) || weightSum;
      numericRanges[key] = {
        min: Math.min(...vs),
        max: Math.max(...vs),
        centroid: numericVals.reduce((a, x) => a + x.v * x.w, 0) / wSum,
      };
    } else if (catCounts.size > 0) {
      let best = '';
      let bestN = -1;
      for (const [v, n] of catCounts) {
        if (n > bestN) {
          bestN = n;
          best = v;
        }
      }
      categoricalModes[key] = best;
    }
  }

  return {
    bestParams: { ...sorted[0].params },
    bestScore: sorted[0].score,
    numericRanges,
    categoricalModes,
    topRunCount: top.length,
  };
}

// ---------------------------------------------------------------------------
// Drift detection (recent runs vs baseline runs)
// ---------------------------------------------------------------------------

export interface DriftResult {
  baselineMean: number;
  recentMean: number;
  /** recentMean - baselineMean. */
  meanShift: number;
  /** Pooled population standard deviation of both samples. */
  pooledStdDev: number;
  /** |meanShift| / pooledStdDev (0 when both samples are constant & equal). */
  driftScore: number;
  /** True when driftScore exceeds the threshold. */
  drifted: boolean;
  threshold: number;
}

/**
 * Compare a recent sample of a metric against a baseline sample.
 * Drift score is the mean shift normalised by pooled spread — a simple,
 * explainable effect-size measure (Cohen's-d style).
 */
export function detectDrift(
  baseline: number[],
  recent: number[],
  threshold = 1,
): DriftResult {
  const bMean = mean(baseline);
  const rMean = mean(recent);
  const shift = rMean - bMean;
  const pooledVar =
    baseline.length + recent.length > 0
      ? (baseline.reduce((a, v) => a + (v - bMean) ** 2, 0) +
          recent.reduce((a, v) => a + (v - rMean) ** 2, 0)) /
        Math.max(1, baseline.length + recent.length)
      : 0;
  const pooled = Math.sqrt(pooledVar);
  const driftScore = pooled === 0 ? (shift === 0 ? 0 : Infinity) : Math.abs(shift) / pooled;
  return {
    baselineMean: bMean,
    recentMean: rMean,
    meanShift: shift,
    pooledStdDev: pooled,
    driftScore,
    drifted: driftScore > threshold,
    threshold,
  };
}

export interface RunAnomaly {
  runIndex: number;
  metric: string;
  value: number;
  zScore: number;
}

/**
 * Flag anomalous runs by a named metric (from run.metrics, or "score").
 * Uses the z-score over that metric across all given runs.
 */
export function flagRunAnomalies(
  runs: AlgorithmRun[],
  metric = 'score',
  threshold = 3,
): RunAnomaly[] {
  const values = runs.map((r) => (metric === 'score' ? r.score : r.metrics?.[metric] ?? NaN));
  const finiteIdx = values.map((v, i) => (isFinite(v) ? i : -1)).filter((i) => i >= 0);
  const finiteVals = finiteIdx.map((i) => values[i]);
  const flags = flagAnomalies(finiteVals, threshold);
  return flags.map((f) => ({
    runIndex: finiteIdx[f.index],
    metric,
    value: f.value,
    zScore: f.zScore,
  }));
}
