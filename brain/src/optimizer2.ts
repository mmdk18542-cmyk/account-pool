/**
 * Optimizer v2 for the Account Pool brain: multi-objective (Pareto)
 * optimisation, active experiment design (which runs to execute next to
 * learn fastest), and change-point segmentation + parameter attribution
 * over algorithm run history.
 *
 * Pure deterministic mathematics, zero runtime dependencies — the same
 * ground rules as optimizer.ts (v1), which this module EXTENDS without
 * modifying: the seeded mulberry32 PRNG, parameter-space helpers and the
 * local polynomial response-surface surrogate are imported from
 * optimizer.ts and reused as-is (one surrogate is fitted per objective
 * in the multi-objective mode).
 */

import {
  aggregateRuns,
  fitSurrogate,
  mulberry32,
  paramDistance,
  paramsSignature,
  randomParams,
  sanitizeParams,
  type ParamSpec,
  type Params,
  type RunRecord,
} from './optimizer.js';

// ---------------------------------------------------------------------------
// 1. Multi-objective optimisation (maximise score, minimise cost)
// ---------------------------------------------------------------------------

/** The two objectives tracked per run: score to maximise, cost to minimise. */
export interface ObjectivePoint {
  score: number;
  cost: number;
}

/** One recorded run of a fixed algorithm with both objectives measured. */
export interface MultiRunRecord {
  params: Params;
  objectives: ObjectivePoint;
}

/** A parameter set on (or predicted onto) the Pareto front. */
export interface ParetoCandidate {
  params: Params;
  objectives: ObjectivePoint;
  /** 'recorded' = actually executed; 'predicted' = surrogate estimate. */
  source: 'recorded' | 'predicted';
}

export interface MultiObjectiveOptions {
  /** Hard cap on predicted cost for the recommendation (default Infinity). */
  costBudget?: number;
  /** Seed for the deterministic PRNG (default 1). */
  seed?: number;
  /** Random/mutated candidates generated for prediction (default 256). */
  candidateCount?: number;
}

export interface MultiObjectiveResult {
  /** Non-dominated candidates (recorded + predicted), sorted by cost. */
  pareto: ParetoCandidate[];
  /** Best predicted/recorded score whose cost fits the budget, or null. */
  recommended: ParetoCandidate | null;
  /** Cost of the recommended point (0 when nothing fits the budget). */
  budgetUsed: number;
  /** Distinct recorded parameter sets the optimisation was seeded from. */
  evaluatedCount: number;
  /** Candidate points scored by the surrogates. */
  candidatesConsidered: number;
}

/** True when `a` Pareto-dominates `b` (score max, cost min). */
export function dominates(a: ObjectivePoint, b: ObjectivePoint): boolean {
  return (
    a.score >= b.score &&
    a.cost <= b.cost &&
    (a.score > b.score || a.cost < b.cost)
  );
}

/**
 * The non-dominated subset of `points` (maximise score, minimise cost),
 * deduplicated on identical objective pairs and sorted by cost ascending
 * (scores are then strictly increasing along the front).
 */
export function paretoFront(points: ObjectivePoint[]): ObjectivePoint[] {
  const seen = new Set<string>();
  const unique: ObjectivePoint[] = [];
  for (const p of points) {
    if (!isFinite(p.score) || !isFinite(p.cost)) continue;
    const key = `${p.score}|${p.cost}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ score: p.score, cost: p.cost });
  }
  const front = unique.filter(
    (p) => !unique.some((q) => q !== p && dominates(q, p)),
  );
  front.sort((a, b) => a.cost - b.cost || b.score - a.score);
  return front;
}

/**
 * Exact 2D hypervolume of a front relative to a reference point that is
 * dominated by every front point (ref.score <= all scores, ref.cost >=
 * all costs): the area of the region the front dominates over the
 * reference. Computed by an exact sweep over cost segments — between
 * consecutive front costs the best attainable score is constant. Larger
 * hypervolume = a strictly better front. Non-front input is fine: the
 * Pareto subset is extracted first.
 */
export function hypervolume(
  front: ObjectivePoint[],
  ref: ObjectivePoint,
): number {
  const pts = paretoFront(front);
  if (pts.length === 0) return 0;
  let area = 0;
  for (let i = 0; i < pts.length; i += 1) {
    const segEnd = i + 1 < pts.length ? pts[i + 1].cost : ref.cost;
    const width = Math.max(0, segEnd - pts[i].cost);
    const height = Math.max(0, pts[i].score - ref.score);
    area += width * height;
  }
  return area;
}

/** Deduplicate multi-objective runs by parameter signature (mean objectives). */
function aggregateMultiRuns(
  runs: MultiRunRecord[],
  space: ParamSpec[],
): MultiRunRecord[] {
  const groups = new Map<
    string,
    { params: Params; sSum: number; cSum: number; n: number }
  >();
  for (const run of runs) {
    if (!isFinite(run.objectives.score) || !isFinite(run.objectives.cost))
      continue;
    const params = sanitizeParams(run.params, space);
    const sig = paramsSignature(params);
    let g = groups.get(sig);
    if (!g) {
      g = { params, sSum: 0, cSum: 0, n: 0 };
      groups.set(sig, g);
    }
    g.sSum += run.objectives.score;
    g.cSum += run.objectives.cost;
    g.n += 1;
  }
  return [...groups.values()].map((g) => ({
    params: g.params,
    objectives: { score: g.sSum / g.n, cost: g.cSum / g.n },
  }));
}

/** Generate one candidate: mutate a recorded point or draw a fresh random one. */
function proposeCandidate(
  bases: Params[],
  space: ParamSpec[],
  rng: () => number,
): Params {
  if (bases.length > 0 && rng() < 0.5) {
    const base = bases[Math.floor(rng() * bases.length)];
    const raw: Params = { ...base };
    for (const spec of space) {
      if (spec.type === 'categorical') {
        const values = spec.values ?? [];
        if (values.length > 1 && rng() < 0.2)
          raw[spec.name] =
            values[Math.min(values.length - 1, Math.floor(rng() * values.length))];
      } else if (spec.min !== undefined && spec.max !== undefined) {
        const range = spec.max - spec.min;
        const cur = typeof raw[spec.name] === 'number' ? (raw[spec.name] as number) : spec.min;
        raw[spec.name] = cur + (rng() * 2 - 1) * 0.2 * range;
      }
    }
    return sanitizeParams(raw, space);
  }
  return randomParams(space, rng);
}

/**
 * Multi-objective optimisation from recorded runs. Fits one response-
 * surface surrogate per objective (the local polynomial fit from
 * optimizer.ts), generates deterministic candidates (mutations of
 * recorded points + fresh random points), predicts both objectives for
 * each, and returns the Pareto front over recorded + predicted points
 * plus the single recommended point: the highest predicted score whose
 * predicted cost fits `costBudget`.
 */
export function optimizeMultiObjective(
  runs: MultiRunRecord[],
  space: ParamSpec[],
  opts: MultiObjectiveOptions = {},
): MultiObjectiveResult {
  const data = aggregateMultiRuns(runs, space);
  const budget = opts.costBudget ?? Infinity;
  const candidateCount = opts.candidateCount ?? 256;
  const rng = mulberry32(opts.seed ?? 1);

  const recorded: ParetoCandidate[] = data.map((r) => ({
    params: r.params,
    objectives: r.objectives,
    source: 'recorded' as const,
  }));
  if (data.length === 0) {
    return {
      pareto: [],
      recommended: null,
      budgetUsed: 0,
      evaluatedCount: 0,
      candidatesConsidered: 0,
    };
  }

  const scoreSurrogate = fitSurrogate(
    data.map((r) => ({ params: r.params, score: r.objectives.score })),
    space,
  );
  const costSurrogate = fitSurrogate(
    data.map((r) => ({ params: r.params, score: r.objectives.cost })),
    space,
  );

  const seen = new Set(data.map((r) => paramsSignature(r.params)));
  const predicted: ParetoCandidate[] = [];
  let considered = 0;
  for (let i = 0; i < candidateCount; i += 1) {
    const cand = proposeCandidate(
      data.map((r) => r.params),
      space,
      rng,
    );
    const sig = paramsSignature(cand);
    if (seen.has(sig)) continue;
    seen.add(sig);
    considered += 1;
    const score = scoreSurrogate.predict(cand);
    const cost = costSurrogate.predict(cand);
    if (!isFinite(score) || !isFinite(cost)) continue;
    predicted.push({ params: cand, objectives: { score, cost }, source: 'predicted' });
  }

  const all = [...recorded, ...predicted];
  const frontObjs = paretoFront(all.map((c) => c.objectives));
  const frontKeys = new Set(frontObjs.map((o) => `${o.score}|${o.cost}`));
  const pareto = all
    .filter((c) => frontKeys.has(`${c.objectives.score}|${c.objectives.cost}`))
    .sort(
      (a, b) =>
        a.objectives.cost - b.objectives.cost ||
        b.objectives.score - a.objectives.score,
    );

  let recommended: ParetoCandidate | null = null;
  for (const c of pareto) {
    if (c.objectives.cost > budget) continue;
    if (
      !recommended ||
      c.objectives.score > recommended.objectives.score ||
      (c.objectives.score === recommended.objectives.score &&
        c.objectives.cost < recommended.objectives.cost)
    ) {
      recommended = c;
    }
  }

  return {
    pareto,
    recommended,
    budgetUsed: recommended ? recommended.objectives.cost : 0,
    evaluatedCount: data.length,
    candidatesConsidered: considered,
  };
}

// ---------------------------------------------------------------------------
// 2. Active experiment design (which runs to execute next)
// ---------------------------------------------------------------------------

export interface ExperimentSuggestion {
  params: Params;
  /** Surrogate (polynomial response-surface) prediction for this point. */
  predictedScore: number;
  /** Combined uncertainty in [0, 1]: distance + fit disagreement. */
  uncertainty: number;
  /** Normalised distance to the nearest already-evaluated point. */
  distanceToNearest: number;
  /** |polynomial fit − kNN fit| at this point, normalised by score span. */
  disagreement: number;
  /** Acquisition value actually ranked on: uncertainty × promise. */
  gain: number;
  /** Human-readable explanation of why this experiment is informative. */
  rationale: string;
}

export interface ExperimentOptions {
  /** Seed for the deterministic PRNG (default 1). */
  seed?: number;
  /** Candidate pool size before ranking (default 512). */
  candidateCount?: number;
  /** Min normalised distance between two suggested points (default 0.03). */
  minSeparation?: number;
}

/** Plain inverse-distance-weighted kNN prediction (the "second opinion" fit). */
function knnPredict(
  data: RunRecord[],
  space: ParamSpec[],
  params: Params,
  k: number,
): number {
  if (data.length === 0) return NaN;
  const withDist = data
    .map((r) => ({ r, d: paramDistance(params, r.params, space) }))
    .sort((a, b) => a.d - b.d);
  if (withDist[0].d < 1e-12) return withDist[0].r.score;
  const near = withDist.slice(0, Math.max(1, Math.min(k, withDist.length)));
  let wSum = 0;
  let acc = 0;
  for (const { r, d } of near) {
    const w = 1 / (d * d + 1e-9);
    wSum += w;
    acc += w * r.score;
  }
  return wSum > 0 ? acc / wSum : NaN;
}

/**
 * Suggest the next `n` experiments to run. Candidates (mutations of
 * recorded points + fresh random points, never an already-evaluated
 * parameter set) are scored by an acquisition value:
 *
 *   gain = uncertainty × promise
 *
 * where uncertainty blends (a) normalised distance to the nearest
 * evaluated point — unexplored territory — with (b) local disagreement
 * between the polynomial response-surface fit and an independent IDW
 * kNN fit — where the two models argue, one run settles it — and
 * promise is the surrogate's predicted score normalised over the pool.
 * Suggestions are greedily diversified (min separation), each carrying
 * the numbers behind its rank so the agent/user can audit the choice.
 */
export function suggestNextExperiments(
  runs: RunRecord[],
  space: ParamSpec[],
  n: number,
  opts: ExperimentOptions = {},
): ExperimentSuggestion[] {
  const data = aggregateRuns(runs, space);
  if (data.length === 0 || n <= 0) return [];
  const rng = mulberry32(opts.seed ?? 1);
  const candidateCount = opts.candidateCount ?? 512;
  const minSeparation = opts.minSeparation ?? 0.03;

  const surrogate = fitSurrogate(data, space);
  const scores = data.map((r) => r.score);
  const span = Math.max(...scores) - Math.min(...scores);
  const evaluated = new Set(data.map((r) => paramsSignature(r.params)));

  interface Scored {
    params: Params;
    predicted: number;
    distance: number;
    disagreement: number;
  }
  const pool: Scored[] = [];
  const poolSeen = new Set<string>();
  for (let i = 0; i < candidateCount; i += 1) {
    const cand = proposeCandidate(
      data.map((r) => r.params),
      space,
      rng,
    );
    const sig = paramsSignature(cand);
    if (evaluated.has(sig) || poolSeen.has(sig)) continue;
    poolSeen.add(sig);
    const predicted = surrogate.predict(cand);
    if (!isFinite(predicted)) continue;
    let nearest = Infinity;
    for (const r of data) {
      const d = paramDistance(cand, r.params, space);
      if (d < nearest) nearest = d;
    }
    const knn = knnPredict(data, space, cand, 5);
    const disagreement =
      isFinite(knn) && span > 0
        ? Math.min(1, Math.abs(predicted - knn) / span)
        : 0;
    pool.push({ params: cand, predicted, distance: nearest, disagreement });
  }
  if (pool.length === 0) return [];

  const preds = pool.map((p) => p.predicted);
  const pMin = Math.min(...preds);
  const pMax = Math.max(...preds);
  const pSpan = pMax - pMin;

  const ranked = pool
    .map((p) => {
      const uncertainty = Math.min(
        1,
        0.5 * Math.min(1, p.distance) + 0.5 * p.disagreement,
      );
      const promise01 = pSpan > 0 ? (p.predicted - pMin) / pSpan : 0.5;
      // The 0.2 floor keeps purely exploratory points in the game instead
      // of letting a flat promise estimate zero them out entirely.
      const gain = uncertainty * (0.2 + 0.8 * promise01);
      return { ...p, uncertainty, gain };
    })
    .sort((a, b) => b.gain - a.gain);

  const out: ExperimentSuggestion[] = [];
  for (const cand of ranked) {
    if (out.length >= n) break;
    if (
      out.some(
        (s) => paramDistance(s.params, cand.params, space) < minSeparation,
      )
    ) {
      continue;
    }
    const parts: string[] = [];
    if (cand.distance >= 0.25)
      parts.push(
        `unexplored region (nearest evaluated run is ${cand.distance.toFixed(2)} away in normalised space)`,
      );
    else
      parts.push(
        `near evaluated runs (${cand.distance.toFixed(2)}) but the two surrogate fits disagree there`,
      );
    if (cand.disagreement >= 0.1)
      parts.push(
        `polynomial vs kNN predictions differ by ${(cand.disagreement * 100).toFixed(0)}% of the observed score span`,
      );
    parts.push(
      `predicted score ${cand.predicted.toFixed(3)} is in the promising part of the candidate pool`,
    );
    out.push({
      params: cand.params,
      predictedScore: cand.predicted,
      uncertainty: cand.uncertainty,
      distanceToNearest: cand.distance,
      disagreement: cand.disagreement,
      gain: cand.gain,
      rationale: parts.join('; '),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 3. Change-point segmentation + parameter attribution
// ---------------------------------------------------------------------------

export interface RunSegment {
  /** Inclusive start index into the run history. */
  start: number;
  /** Exclusive end index. */
  end: number;
  mean: number;
  count: number;
}

export interface SegmentationResult {
  /** Indices at which a new segment starts (ascending, never includes 0). */
  changePoints: number[];
  segments: RunSegment[];
}

export interface SegmentOptions {
  /** Hard cap on the number of segments (default 5). */
  maxSegments?: number;
  /** Minimum runs per segment (default 3). */
  minSegmentLength?: number;
  /**
   * Minimum SSE gain for accepting a split; default is a BIC-flavoured
   * penalty: global variance × ln(series length).
   */
  penalty?: number;
}

function segmentSSE(values: number[], lo: number, hi: number): number {
  let sum = 0;
  for (let i = lo; i < hi; i += 1) sum += values[i];
  const mean = sum / (hi - lo);
  let sse = 0;
  for (let i = lo; i < hi; i += 1) sse += (values[i] - mean) ** 2;
  return sse;
}

/**
 * Binary-segmentation-lite over the score series (in recorded order):
 * recursively split the segment whose best mean-shift split reduces the
 * within-segment SSE the most, while the gain beats the penalty and the
 * segment cap allows it. Fully deterministic (first maximum wins ties).
 */
export function segmentRuns(
  runs: RunRecord[],
  opts: SegmentOptions = {},
): SegmentationResult {
  const values = runs.map((r) => r.score).filter((s) => isFinite(s));
  const n = values.length;
  const maxSegments = Math.max(1, opts.maxSegments ?? 5);
  const minLen = Math.max(1, opts.minSegmentLength ?? 3);
  if (n === 0) return { changePoints: [], segments: [] };

  const mean = values.reduce((a, b) => a + b, 0) / n;
  const variance =
    n > 1 ? values.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) : 0;
  const penalty = opts.penalty ?? variance * Math.log(Math.max(2, n));

  const cuts = new Set<number>();
  const split = (lo: number, hi: number): void => {
    if (cuts.size + 1 >= maxSegments) return;
    if (hi - lo < 2 * minLen) return;
    const parentSSE = segmentSSE(values, lo, hi);
    let bestM = -1;
    let bestGain = 0;
    for (let m = lo + minLen; m <= hi - minLen; m += 1) {
      const gain =
        parentSSE - segmentSSE(values, lo, m) - segmentSSE(values, m, hi);
      if (gain > bestGain) {
        bestGain = gain;
        bestM = m;
      }
    }
    if (bestM < 0 || bestGain <= penalty) return;
    cuts.add(bestM);
    split(lo, bestM);
    split(bestM, hi);
  };
  split(0, n);

  const changePoints = [...cuts].sort((a, b) => a - b);
  const bounds = [0, ...changePoints, n];
  const segments: RunSegment[] = [];
  for (let i = 0; i + 1 < bounds.length; i += 1) {
    const start = bounds[i];
    const end = bounds[i + 1];
    const segMean =
      values.slice(start, end).reduce((a, b) => a + b, 0) / (end - start);
    segments.push({ start, end, mean: segMean, count: end - start });
  }
  return { changePoints, segments };
}

export interface ParamAttribution {
  param: string;
  kind: 'numeric' | 'categorical';
  /** Numeric params: mean before / after the change. */
  meanBefore?: number;
  meanAfter?: number;
  /** Categorical params: mode before / after the change. */
  modeBefore?: string;
  modeAfter?: string;
  /**
   * Normalised effect size: |Cohen's d| for numeric params, total
   * variation distance of the value distribution for categoricals.
   * Attributions are ranked by this, descending.
   */
  effectSize: number;
  explanation: string;
}

export interface AttributionResult {
  changeIndex: number;
  scoreMeanBefore: number;
  scoreMeanAfter: number;
  scoreShift: number;
  /** Ranked: the parameter whose change best explains the score shift first. */
  attributions: ParamAttribution[];
  /** Name of the top-ranked parameter (null when nothing changed). */
  primarySuspect: string | null;
}

function pooledStd(a: number[], b: number[]): number {
  const stats = (xs: number[]): { mean: number; sd: number } => {
    const m = xs.reduce((x, y) => x + y, 0) / Math.max(1, xs.length);
    const v =
      xs.length > 1
        ? xs.reduce((x, y) => x + (y - m) ** 2, 0) / (xs.length - 1)
        : 0;
    return { mean: m, sd: Math.sqrt(v) };
  };
  const sa = stats(a);
  const sb = stats(b);
  const denom = a.length + b.length - 2;
  if (denom <= 0) return Math.max(sa.sd, sb.sd, 1e-9);
  const pooled = Math.sqrt(
    ((a.length - 1) * sa.sd ** 2 + (b.length - 1) * sb.sd ** 2) / denom,
  );
  return pooled > 0 ? pooled : 1e-9;
}

/**
 * Attribute a score change at `changeIndex` to the parameter changes
 * that best explain it: for every parameter, compare its distribution
 * before vs after (mean shift / Cohen's d for numeric, mode change /
 * total-variation distance for categorical) and rank by effect size.
 * Parameter types come from `space` when given, else are inferred from
 * the recorded values.
 */
export function attributeChange(
  runs: RunRecord[],
  changeIndex: number,
  space?: ParamSpec[],
): AttributionResult {
  const before = runs.slice(0, changeIndex);
  const after = runs.slice(changeIndex);
  const meanOf = (rs: RunRecord[]): number =>
    rs.length ? rs.reduce((a, r) => a + r.score, 0) / rs.length : NaN;
  const scoreMeanBefore = meanOf(before);
  const scoreMeanAfter = meanOf(after);

  const names = new Set<string>();
  for (const r of runs) for (const k of Object.keys(r.params)) names.add(k);

  const attributions: ParamAttribution[] = [];
  for (const name of names) {
    const spec = space?.find((s) => s.name === name);
    const allNumeric =
      spec !== undefined
        ? spec.type !== 'categorical'
        : runs.every((r) => typeof r.params[name] === 'number');
    if (allNumeric) {
      const bVals = before
        .map((r) => r.params[name])
        .filter((v): v is number => typeof v === 'number');
      const aVals = after
        .map((r) => r.params[name])
        .filter((v): v is number => typeof v === 'number');
      if (bVals.length === 0 || aVals.length === 0) continue;
      const mb = bVals.reduce((x, y) => x + y, 0) / bVals.length;
      const ma = aVals.reduce((x, y) => x + y, 0) / aVals.length;
      const d = Math.abs(ma - mb) / pooledStd(bVals, aVals);
      attributions.push({
        param: name,
        kind: 'numeric',
        meanBefore: mb,
        meanAfter: ma,
        effectSize: d,
        explanation:
          d >= 0.5
            ? `'${name}' mean moved ${mb.toFixed(3)} -> ${ma.toFixed(3)} (Cohen's d ${d.toFixed(2)}) across the change point`
            : `'${name}' mean barely moved ${mb.toFixed(3)} -> ${ma.toFixed(3)} (Cohen's d ${d.toFixed(2)})`,
      });
    } else {
      const dist = (rs: RunRecord[]): Map<string, number> => {
        const m = new Map<string, number>();
        for (const r of rs) {
          const key = String(r.params[name]);
          m.set(key, (m.get(key) ?? 0) + 1 / Math.max(1, rs.length));
        }
        return m;
      };
      const mode = (rs: RunRecord[]): string => {
        const counts = new Map<string, number>();
        for (const r of rs) {
          const key = String(r.params[name]);
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        let best = '';
        let bestN = -1;
        for (const [k, v] of counts) {
          if (v > bestN) {
            bestN = v;
            best = k;
          }
        }
        return best;
      };
      const db = dist(before);
      const da = dist(after);
      const keys = new Set([...db.keys(), ...da.keys()]);
      let tv = 0;
      for (const k of keys) tv += Math.abs((db.get(k) ?? 0) - (da.get(k) ?? 0));
      tv /= 2;
      const modeBefore = mode(before);
      const modeAfter = mode(after);
      attributions.push({
        param: name,
        kind: 'categorical',
        modeBefore,
        modeAfter,
        effectSize: tv,
        explanation:
          modeBefore !== modeAfter
            ? `'${name}' mode flipped '${modeBefore}' -> '${modeAfter}' (distribution shift ${tv.toFixed(2)})`
            : `'${name}' mode stayed '${modeBefore}' (distribution shift ${tv.toFixed(2)})`,
      });
    }
  }
  attributions.sort((a, b) => b.effectSize - a.effectSize);
  return {
    changeIndex,
    scoreMeanBefore,
    scoreMeanAfter,
    scoreShift: scoreMeanAfter - scoreMeanBefore,
    attributions,
    primarySuspect:
      attributions.length > 0 && attributions[0].effectSize > 0
        ? attributions[0].param
        : null,
  };
}
