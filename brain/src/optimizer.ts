/**
 * optimizer.ts — classical, deterministic parameter optimization for the
 * user's fixed mathematical algorithms. NO AI, no external services, zero
 * dependencies: seeded pseudo-randomness (mulberry32), direct search
 * (hill climbing, pattern/compass search, coordinate descent), Nelder-Mead
 * for continuous spaces, and an inverse-distance-weighted kNN surrogate
 * that learns from *recorded runs* when no live scoring callback exists.
 *
 * Everything maximises: higher score = better. All search respects the
 * declared parameter space (bounds, integer rounding, categorical values)
 * and a strict evaluation budget. Given the same seed, every function
 * returns exactly the same result — runs are reproducible and auditable.
 */

// ---------------------------------------------------------------------------
// Search-space specification
// ---------------------------------------------------------------------------

export type ParamValue = number | string;

/** A concrete parameter set for one of the user's algorithms. */
export type Params = Record<string, ParamValue>;

export interface ParamSpec {
  name: string;
  type: 'number' | 'int' | 'categorical';
  /** Inclusive lower bound (number/int). */
  min?: number;
  /** Inclusive upper bound (number/int). */
  max?: number;
  /** Preferred neighbour step for direct-search methods (number/int). */
  step?: number;
  /** Allowed values (categorical). May be strings or numbers. */
  values?: ParamValue[];
}

/** Scoring callback: higher return value = better. */
export type ObjectiveFn = (params: Params) => number;

/** One recorded run of a fixed algorithm (history-based mode). */
export interface RunRecord {
  params: Params;
  score: number;
}

export interface OptimizeOptions {
  /** Hard cap on objective evaluations (default 200). */
  budget?: number;
  /** Seed for the deterministic PRNG (default 1). */
  seed?: number;
  /**
   * Relative convergence tolerance: direct-search steps shrink until they
   * fall below tolerance * range (default 1e-4).
   */
  tolerance?: number;
}

export interface PathEntry {
  params: Params;
  score: number;
}

export interface SearchResult {
  bestParams: Params;
  bestScore: number;
  /** Real objective evaluations consumed (never exceeds the budget). */
  evaluationsUsed: number;
  iterations: number;
  /** True when the search stopped by convergence, not by budget. */
  converged: boolean;
  /** Best-so-far trace: the starting point, then every strict improvement. */
  path: PathEntry[];
}

// ---------------------------------------------------------------------------
// Deterministic PRNG (mulberry32)
// ---------------------------------------------------------------------------

/** mulberry32: tiny, fast, fully deterministic seeded PRNG in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Space helpers: sanitise, defaults, random points, signatures
// ---------------------------------------------------------------------------

function clampNumber(v: number, spec: ParamSpec): number {
  let out = v;
  if (spec.min !== undefined) out = Math.max(spec.min, out);
  if (spec.max !== undefined) out = Math.min(spec.max, out);
  if (spec.type === 'int') out = Math.round(out);
  // Rounding can push a value a hair past a fractional bound; re-clamp.
  if (spec.min !== undefined) out = Math.max(spec.min, out);
  if (spec.max !== undefined) out = Math.min(spec.max, out);
  return out;
}

/**
 * Force a parameter set into the declared space: numeric values are
 * clamped to [min, max], ints are rounded, categoricals fall back to the
 * first allowed value, non-finite numbers fall back to the range midpoint
 * (or 0). The result is always a valid point of the space.
 */
export function sanitizeParams(params: Params, space: ParamSpec[]): Params {
  const out: Params = {};
  for (const spec of space) {
    const raw = params[spec.name];
    if (spec.type === 'categorical') {
      const values = spec.values ?? [];
      out[spec.name] =
        raw !== undefined && values.includes(raw) ? raw : (values[0] ?? '');
    } else {
      const fallback =
        spec.min !== undefined && spec.max !== undefined
          ? (spec.min + spec.max) / 2
          : (spec.min ?? spec.max ?? 0);
      const v = typeof raw === 'number' && isFinite(raw) ? raw : fallback;
      out[spec.name] = clampNumber(v, spec);
    }
  }
  return out;
}

/** The "middle" point of the space (midpoints / first categorical value). */
export function defaultParams(space: ParamSpec[]): Params {
  const raw: Params = {};
  for (const spec of space) {
    if (spec.type === 'categorical') raw[spec.name] = (spec.values ?? [''])[0];
    else if (spec.min !== undefined && spec.max !== undefined)
      raw[spec.name] = (spec.min + spec.max) / 2;
    else raw[spec.name] = spec.min ?? spec.max ?? 0;
  }
  return sanitizeParams(raw, space);
}

/** Uniformly random valid point of the space, drawn from `rng`. */
export function randomParams(
  space: ParamSpec[],
  rng: () => number,
): Params {
  const raw: Params = {};
  for (const spec of space) {
    if (spec.type === 'categorical') {
      const values = spec.values ?? [''];
      raw[spec.name] = values[Math.min(values.length - 1, Math.floor(rng() * values.length))];
    } else if (spec.min !== undefined && spec.max !== undefined) {
      raw[spec.name] =
        spec.type === 'int'
          ? spec.min + Math.floor(rng() * (spec.max - spec.min + 1))
          : spec.min + rng() * (spec.max - spec.min);
    } else {
      raw[spec.name] = (rng() * 2 - 1) * 10;
    }
  }
  return sanitizeParams(raw, space);
}

/** Stable signature for a parameter set (sorted keys), for deduplication. */
export function paramsSignature(params: Params): string {
  return Object.keys(params)
    .sort()
    .map((k) => `${k}=${String(params[k])}`)
    .join('|');
}

/**
 * Deduplicate recorded runs by parameter signature, averaging the scores
 * of identical parameter sets. Non-finite scores are dropped and every
 * parameter set is sanitised into the space.
 */
export function aggregateRuns(runs: RunRecord[], space: ParamSpec[]): RunRecord[] {
  const groups = new Map<string, { params: Params; sum: number; n: number }>();
  for (const run of runs) {
    if (!isFinite(run.score)) continue;
    const params = sanitizeParams(run.params, space);
    const sig = paramsSignature(params);
    let g = groups.get(sig);
    if (!g) {
      g = { params, sum: 0, n: 0 };
      groups.set(sig, g);
    }
    g.sum += run.score;
    g.n += 1;
  }
  return [...groups.values()].map((g) => ({ params: g.params, score: g.sum / g.n }));
}

// ---------------------------------------------------------------------------
// Budgeted evaluator (NaN-safe)
// ---------------------------------------------------------------------------

class Evaluator {
  used = 0;
  private readonly fn: ObjectiveFn;
  private readonly budget: number;
  constructor(fn: ObjectiveFn, budget: number) {
    this.fn = fn;
    this.budget = budget;
  }
  get exhausted(): boolean {
    return this.used >= this.budget;
  }
  get remaining(): number {
    return Math.max(0, this.budget - this.used);
  }
  /** Evaluate; returns NaN when the budget is spent or the score is unusable. */
  eval(params: Params): number {
    if (this.exhausted) return NaN;
    this.used += 1;
    let s: number;
    try {
      s = this.fn(params);
    } catch {
      return NaN;
    }
    return typeof s === 'number' && isFinite(s) ? s : NaN;
  }
}

const EPS = 1e-12;

function defaultStep(spec: ParamSpec, current?: number): number {
  if (spec.step !== undefined && spec.step > 0)
    return spec.type === 'int' ? Math.max(1, Math.round(spec.step)) : spec.step;
  if (spec.type === 'int') return 1;
  if (spec.min !== undefined && spec.max !== undefined && spec.max > spec.min)
    return (spec.max - spec.min) / 10;
  return Math.max(1, Math.abs(current ?? 0) * 0.1);
}

function minStep(spec: ParamSpec, tolerance: number): number {
  if (spec.type === 'int') return 1;
  const range =
    spec.min !== undefined && spec.max !== undefined && spec.max > spec.min
      ? spec.max - spec.min
      : 1;
  return Math.max(1e-12, tolerance * range);
}

function halveStep(spec: ParamSpec, step: number): number {
  if (spec.type === 'int') return Math.floor(step / 2);
  return step / 2;
}

function numericValue(params: Params, spec: ParamSpec): number {
  const v = params[spec.name];
  return typeof v === 'number' ? v : 0;
}

/** Single-coordinate / categorical neighbours of a point at given steps. */
function neighbours(
  params: Params,
  space: ParamSpec[],
  steps: Map<string, number>,
): Params[] {
  const out: Params[] = [];
  const seen = new Set<string>([paramsSignature(params)]);
  const push = (cand: Params) => {
    const sig = paramsSignature(cand);
    if (!seen.has(sig)) {
      seen.add(sig);
      out.push(cand);
    }
  };
  for (const spec of space) {
    if (spec.type === 'categorical') {
      for (const v of spec.values ?? []) {
        if (v !== params[spec.name]) push(sanitizeParams({ ...params, [spec.name]: v }, space));
      }
    } else {
      const step = steps.get(spec.name) ?? 0;
      if (step <= 0) continue;
      const cur = numericValue(params, spec);
      for (const dir of [1, -1]) {
        push(sanitizeParams({ ...params, [spec.name]: cur + dir * step }, space));
      }
    }
  }
  return out;
}

function initialSteps(space: ParamSpec[], params: Params): Map<string, number> {
  const steps = new Map<string, number>();
  for (const spec of space) {
    if (spec.type !== 'categorical')
      steps.set(spec.name, defaultStep(spec, numericValue(params, spec)));
  }
  return steps;
}

function allStepsSpent(space: ParamSpec[], steps: Map<string, number>, tolerance: number): boolean {
  for (const spec of space) {
    if (spec.type === 'categorical') continue;
    const s = steps.get(spec.name) ?? 0;
    if (s >= minStep(spec, tolerance)) return false;
  }
  return true;
}

function shrinkSteps(space: ParamSpec[], steps: Map<string, number>): void {
  for (const spec of space) {
    if (spec.type === 'categorical') continue;
    const s = steps.get(spec.name) ?? 0;
    if (s > 0) steps.set(spec.name, halveStep(spec, s));
  }
}

// ---------------------------------------------------------------------------
// Hill climbing (steepest ascent over the neighbourhood, adaptive steps)
// ---------------------------------------------------------------------------

/**
 * Steepest-ascent hill climbing: at each iteration every neighbour
 * (±step per numeric parameter, every alternative per categorical) is
 * evaluated and the search moves to the best improving one. When no
 * neighbour improves, all steps halve; the search converges when every
 * step falls below tolerance * range (ints: below 1).
 */
export function hillClimbing(
  start: Params,
  objective: ObjectiveFn,
  space: ParamSpec[],
  opts: OptimizeOptions = {},
): SearchResult {
  const budget = opts.budget ?? 200;
  const tolerance = opts.tolerance ?? 1e-4;
  const ev = new Evaluator(objective, budget);
  let current = sanitizeParams(start, space);
  let currentScore = ev.eval(current);
  const path: PathEntry[] = [];
  if (isFinite(currentScore)) path.push({ params: { ...current }, score: currentScore });
  const steps = initialSteps(space, current);
  let iterations = 0;
  let converged = false;

  while (!ev.exhausted && iterations < 100000) {
    iterations += 1;
    const cands = neighbours(current, space, steps);
    let bestCand: Params | null = null;
    let bestScore = currentScore;
    for (const cand of cands) {
      if (ev.exhausted) break;
      const s = ev.eval(cand);
      if (isFinite(s) && (bestCand === null || s > bestScore)) {
        bestCand = cand;
        bestScore = s;
      }
    }
    if (bestCand !== null && isFinite(bestScore) && bestScore > currentScore + EPS) {
      current = bestCand;
      currentScore = bestScore;
      path.push({ params: { ...current }, score: currentScore });
      continue;
    }
    if (allStepsSpent(space, steps, tolerance)) {
      converged = true;
      break;
    }
    shrinkSteps(space, steps);
  }
  if (allStepsSpent(space, steps, tolerance)) converged = true;
  return {
    bestParams: current,
    bestScore: currentScore,
    evaluationsUsed: ev.used,
    iterations,
    converged,
    path,
  };
}

// ---------------------------------------------------------------------------
// Pattern search (compass search) — mixed-space fallback
// ---------------------------------------------------------------------------

/**
 * Compass / pattern search: poll the coordinate directions in a fixed
 * order and move to the FIRST improving point (then optionally expand the
 * mesh). A poll with no improvement halves the mesh. Works on mixed
 * number/int/categorical spaces and makes no smoothness assumptions,
 * which makes it the robust fallback when hill climbing stalls.
 */
export function patternSearch(
  start: Params,
  objective: ObjectiveFn,
  space: ParamSpec[],
  opts: OptimizeOptions = {},
): SearchResult {
  const budget = opts.budget ?? 200;
  const tolerance = opts.tolerance ?? 1e-4;
  const ev = new Evaluator(objective, budget);
  let current = sanitizeParams(start, space);
  let currentScore = ev.eval(current);
  const path: PathEntry[] = [];
  if (isFinite(currentScore)) path.push({ params: { ...current }, score: currentScore });
  const steps = initialSteps(space, current);
  const caps = new Map(steps);
  let iterations = 0;
  let converged = false;

  while (!ev.exhausted && iterations < 100000) {
    iterations += 1;
    if (allStepsSpent(space, steps, tolerance)) {
      converged = true;
      break;
    }
    let moved = false;
    for (const cand of neighbours(current, space, steps)) {
      if (ev.exhausted) break;
      const s = ev.eval(cand);
      if (isFinite(s) && s > currentScore + EPS) {
        current = cand;
        currentScore = s;
        path.push({ params: { ...current }, score: currentScore });
        moved = true;
        // Expand the mesh (never beyond the initial steps).
        for (const spec of space) {
          if (spec.type === 'categorical') continue;
          const cur = steps.get(spec.name) ?? 0;
          const cap = caps.get(spec.name) ?? cur;
          if (cur > 0 && cur < cap)
            steps.set(spec.name, spec.type === 'int' ? Math.min(cap, cur * 2) : Math.min(cap, cur * 2));
        }
        break;
      }
    }
    if (!moved) shrinkSteps(space, steps);
  }
  if (allStepsSpent(space, steps, tolerance)) converged = true;
  return {
    bestParams: current,
    bestScore: currentScore,
    evaluationsUsed: ev.used,
    iterations,
    converged,
    path,
  };
}

// ---------------------------------------------------------------------------
// Coordinate descent (per-parameter line refinement)
// ---------------------------------------------------------------------------

/**
 * Coordinate descent: refine one parameter at a time. For a numeric/int
 * parameter, probe ±step; while a probe improves, keep moving at that
 * step, otherwise halve the step (ints floor at 1). Categoricals are
 * optimised by exhaustive trial of every value. Sweeps repeat until a
 * full sweep produces no improvement.
 */
export function coordinateDescent(
  start: Params,
  objective: ObjectiveFn,
  space: ParamSpec[],
  opts: OptimizeOptions & { maxSweeps?: number } = {},
): SearchResult {
  const budget = opts.budget ?? 200;
  const tolerance = opts.tolerance ?? 1e-4;
  const maxSweeps = opts.maxSweeps ?? 100;
  const ev = new Evaluator(objective, budget);
  let current = sanitizeParams(start, space);
  let currentScore = ev.eval(current);
  const path: PathEntry[] = [];
  if (isFinite(currentScore)) path.push({ params: { ...current }, score: currentScore });
  const steps = initialSteps(space, current);
  let iterations = 0;
  let converged = false;

  for (let sweep = 0; sweep < maxSweeps && !ev.exhausted; sweep += 1) {
    iterations += 1;
    let improvedThisSweep = false;

    for (const spec of space) {
      if (ev.exhausted) break;
      if (spec.type === 'categorical') {
        for (const v of spec.values ?? []) {
          if (ev.exhausted) break;
          if (v === current[spec.name]) continue;
          const cand = sanitizeParams({ ...current, [spec.name]: v }, space);
          const s = ev.eval(cand);
          if (isFinite(s) && s > currentScore + EPS) {
            current = cand;
            currentScore = s;
            improvedThisSweep = true;
            path.push({ params: { ...current }, score: currentScore });
          }
        }
        continue;
      }
      // Numeric / int coordinate: step-halving line refinement.
      let step = steps.get(spec.name) ?? defaultStep(spec, numericValue(current, spec));
      while (step >= minStep(spec, tolerance) && !ev.exhausted) {
        const cur = numericValue(current, spec);
        let moved = false;
        let bestCand: Params | null = null;
        let bestScore = currentScore;
        for (const dir of [1, -1]) {
          if (ev.exhausted) break;
          const cand = sanitizeParams({ ...current, [spec.name]: cur + dir * step }, space);
          if (paramsSignature(cand) === paramsSignature(current)) continue;
          const s = ev.eval(cand);
          if (isFinite(s) && s > bestScore) {
            bestCand = cand;
            bestScore = s;
          }
        }
        if (bestCand !== null && bestScore > currentScore + EPS) {
          current = bestCand;
          currentScore = bestScore;
          moved = true;
          improvedThisSweep = true;
          path.push({ params: { ...current }, score: currentScore });
        }
        if (!moved) step = halveStep(spec, step);
      }
      steps.set(spec.name, step);
    }

    if (!improvedThisSweep) {
      converged = true;
      break;
    }
  }
  return {
    bestParams: current,
    bestScore: currentScore,
    evaluationsUsed: ev.used,
    iterations,
    converged,
    path,
  };
}

// ---------------------------------------------------------------------------
// Nelder-Mead (continuous numeric vectors)
// ---------------------------------------------------------------------------

export interface NelderMeadOptions {
  /** Hard cap on objective evaluations (default 1000). */
  maxEvaluations?: number;
  /** Stop when the std-dev of simplex scores falls below this (default 1e-8). */
  tolerance?: number;
  /** Initial simplex edge length per dimension (scalar or per-dimension). */
  initialStep?: number | number[];
  /** Optional per-dimension bounds; vertices are clamped into them. */
  mins?: number[];
  maxs?: number[];
}

export interface NelderMeadResult {
  point: number[];
  score: number;
  evaluationsUsed: number;
  iterations: number;
  converged: boolean;
}

/**
 * Classic Nelder-Mead simplex search (maximisation form) over a raw
 * numeric vector. Coefficients: reflection 1, expansion 2, contraction
 * 0.5, shrink 0.5. NOTE: this core works on continuous vectors only —
 * integer parameters should be rounded by the caller afterwards, and
 * categorical parameters cannot be represented here at all: hold them
 * fixed (or optimise each categorical combination in an outer loop, as
 * `optimizeFromHistory` does implicitly via the mixed-space searches).
 */
export function nelderMead(
  objective: (vec: number[]) => number,
  start: number[],
  opts: NelderMeadOptions = {},
): NelderMeadResult {
  const n = start.length;
  if (n === 0) return { point: [], score: NaN, evaluationsUsed: 0, iterations: 0, converged: true };
  const maxEvals = opts.maxEvaluations ?? 1000;
  const tolerance = opts.tolerance ?? 1e-8;
  const clampVec = (v: number[]): number[] =>
    v.map((x, i) => {
      let out = isFinite(x) ? x : 0;
      if (opts.mins && opts.mins[i] !== undefined) out = Math.max(opts.mins[i], out);
      if (opts.maxs && opts.maxs[i] !== undefined) out = Math.min(opts.maxs[i], out);
      return out;
    });
  let used = 0;
  const evalVec = (v: number[]): number => {
    if (used >= maxEvals) return NaN;
    used += 1;
    let s: number;
    try {
      s = objective(v);
    } catch {
      return NaN;
    }
    return typeof s === 'number' && isFinite(s) ? s : NaN;
  };

  const stepAt = (i: number): number => {
    if (Array.isArray(opts.initialStep)) return opts.initialStep[i] ?? 0.25;
    if (typeof opts.initialStep === 'number') return opts.initialStep;
    return Math.max(0.25, Math.abs(start[i]) * 0.1);
  };

  // Initial simplex: start + one vertex per dimension.
  const simplex: number[][] = [clampVec([...start])];
  for (let i = 0; i < n; i += 1) {
    const v = [...start];
    v[i] += stepAt(i);
    if (opts.maxs && v[i] > opts.maxs[i]) v[i] = start[i] - stepAt(i);
    simplex.push(clampVec(v));
  }
  const scores = simplex.map((v) => evalVec(v));

  const ALPHA = 1;
  const GAMMA = 2;
  const RHO = 0.5;
  const SIGMA = 0.5;
  let iterations = 0;
  let converged = false;

  const sortSimplex = () => {
    const idx = simplex.map((_, i) => i).sort((a, b) => scores[b] - scores[a]);
    const s2 = idx.map((i) => simplex[i]);
    const f2 = idx.map((i) => scores[i]);
    for (let i = 0; i <= n; i += 1) {
      simplex[i] = s2[i];
      scores[i] = f2[i];
    }
  };

  while (used < maxEvals && iterations < 100000) {
    iterations += 1;
    sortSimplex();
    // Convergence: simplex scores have (nearly) collapsed.
    const meanF = scores.reduce((a, b) => a + b, 0) / scores.length;
    const sd = Math.sqrt(scores.reduce((a, b) => a + (b - meanF) ** 2, 0) / scores.length);
    if (isFinite(sd) && sd <= tolerance) {
      converged = true;
      break;
    }
    const best = simplex[0];
    const worst = simplex[n];
    const secondWorstScore = scores[n - 1];
    // Centroid of all but the worst vertex.
    const centroid = new Array<number>(n).fill(0);
    for (let i = 0; i < n; i += 1)
      for (let j = 0; j < n; j += 1) centroid[j] += simplex[i][j] / n;

    const reflected = clampVec(centroid.map((c, j) => c + ALPHA * (c - worst[j])));
    const fr = evalVec(reflected);
    if (isFinite(fr) && fr > scores[0]) {
      // Expansion.
      const expanded = clampVec(centroid.map((c, j) => c + GAMMA * (reflected[j] - c)));
      const fe = evalVec(expanded);
      if (isFinite(fe) && fe > fr) {
        simplex[n] = expanded;
        scores[n] = fe;
      } else {
        simplex[n] = reflected;
        scores[n] = fr;
      }
      continue;
    }
    if (isFinite(fr) && fr > secondWorstScore) {
      simplex[n] = reflected;
      scores[n] = fr;
      continue;
    }
    // Contraction.
    let accepted = false;
    if (isFinite(fr) && fr > scores[n]) {
      // Outside contraction.
      const contracted = clampVec(centroid.map((c, j) => c + RHO * (reflected[j] - c)));
      const fc = evalVec(contracted);
      if (isFinite(fc) && fc >= fr) {
        simplex[n] = contracted;
        scores[n] = fc;
        accepted = true;
      }
    } else {
      // Inside contraction.
      const contracted = clampVec(centroid.map((c, j) => c + RHO * (worst[j] - c)));
      const fc = evalVec(contracted);
      if (isFinite(fc) && fc > scores[n]) {
        simplex[n] = contracted;
        scores[n] = fc;
        accepted = true;
      }
    }
    if (accepted) continue;
    // Shrink towards the best vertex.
    for (let i = 1; i <= n; i += 1) {
      simplex[i] = clampVec(simplex[i].map((x, j) => best[j] + SIGMA * (x - best[j])));
      scores[i] = evalVec(simplex[i]);
      if (used >= maxEvals) break;
    }
  }
  sortSimplex();
  return {
    point: simplex[0],
    score: scores[0],
    evaluationsUsed: used,
    iterations,
    converged,
  };
}

// ---------------------------------------------------------------------------
// Surrogate-assisted search (inverse-distance-weighted kNN regression)
// ---------------------------------------------------------------------------

export interface Surrogate {
  /** Predict the score of a parameter set from the recorded runs. */
  predict: (params: Params) => number;
  /** Number of (aggregated) runs the surrogate was fitted on. */
  size: number;
}

function normalizeValue(v: number, spec: ParamSpec): number {
  if (spec.min !== undefined && spec.max !== undefined && spec.max > spec.min)
    return (v - spec.min) / (spec.max - spec.min);
  return v;
}

/** Normalised distance between two parameter sets, roughly in [0, 1]. */
export function paramDistance(a: Params, b: Params, space: ParamSpec[]): number {
  if (space.length === 0) return 0;
  let sum = 0;
  for (const spec of space) {
    if (spec.type === 'categorical') {
      sum += a[spec.name] === b[spec.name] ? 0 : 1;
    } else {
      const d =
        normalizeValue(numericValue(a, spec), spec) -
        normalizeValue(numericValue(b, spec), spec);
      sum += d * d;
    }
  }
  return Math.sqrt(sum / space.length);
}

/** Solve A·x = b by Gauss-Jordan elimination with partial pivoting. */
function solveLinearSystem(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    for (let r = col + 1; r < n; r += 1)
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    if (Math.abs(M[pivot][col]) < 1e-10) return null;
    const tmp = M[col];
    M[col] = M[pivot];
    M[pivot] = tmp;
    for (let r = 0; r < n; r += 1) {
      if (r === col) continue;
      const factor = M[r][col] / M[col][col];
      if (factor === 0) continue;
      for (let c = col; c <= n; c += 1) M[r][c] -= factor * M[col][c];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

/** Polynomial basis over centred coordinates: [1, z…] (+ quadratic terms). */
function polyBasis(z: number[], degree: 1 | 2): number[] {
  const out = [1, ...z];
  if (degree === 2)
    for (let i = 0; i < z.length; i += 1)
      for (let j = i; j < z.length; j += 1) out.push(z[i] * z[j]);
  return out;
}

/**
 * Fit a local surrogate over recorded runs: inverse-distance-weighted
 * kNN regression in normalised parameter space. Concretely, around each
 * query point the k nearest runs (weights wᵢ = 1 / (distanceᵖ + ε)) fit a
 * weighted least-squares polynomial — quadratic when enough neighbours
 * span it, else linear, else the plain IDW weighted mean. The polynomial
 * (response-surface) form matters: a pure weighted mean is a convex
 * combination and can never predict a score better than the best
 * recorded run, while the local surface captures slope and curvature and
 * therefore *can* point past the recorded history. Predictions are
 * clamped to the observed score range extended by 25% on each side, so
 * extrapolation stays sane. Pure math, no learning framework — the
 * "model" is the run history itself.
 */
export function fitSurrogate(
  runs: RunRecord[],
  space: ParamSpec[],
  opts: { k?: number; power?: number } = {},
): Surrogate {
  const data = aggregateRuns(runs, space);
  const k = opts.k ?? 12;
  const power = opts.power ?? 2;
  const numericSpecs = space.filter((s) => s.type !== 'categorical');
  const dNum = numericSpecs.length;
  const allScores = data.map((r) => r.score);
  const gMin = allScores.length ? Math.min(...allScores) : 0;
  const gMax = allScores.length ? Math.max(...allScores) : 0;
  const gSpan = gMax - gMin;

  const predict = (params: Params): number => {
    if (data.length === 0) return NaN;
    if (gSpan === 0) return data[0].score;
    const p = sanitizeParams(params, space);
    const withDist = data.map((r) => ({ r, d: paramDistance(p, r.params, space) }));
    withDist.sort((a, b) => a.d - b.d);
    if (withDist[0].d < 1e-12) return withDist[0].r.score;
    const near = withDist.slice(0, Math.max(1, Math.min(k, withDist.length)));
    const weights = near.map(({ d }) => 1 / (Math.pow(d, power) + 1e-9));

    const idwMean = (): number => {
      let wSum = 0;
      let acc = 0;
      near.forEach(({ r }, i) => {
        wSum += weights[i];
        acc += weights[i] * r.score;
      });
      return wSum > 0 ? acc / wSum : NaN;
    };

    const quadSize = ((dNum + 1) * (dNum + 2)) / 2;
    const linSize = dNum + 1;
    let degree: 0 | 1 | 2 = 0;
    if (dNum > 0 && near.length >= quadSize + 1) degree = 2;
    else if (dNum > 0 && near.length >= linSize + 1) degree = 1;
    if (degree === 0) return idwMean();

    // Weighted least squares in coordinates centred on the query point,
    // so the fitted intercept IS the prediction.
    const centre = numericSpecs.map((s) => normalizeValue(numericValue(p, s), s));
    const rows = near.map(({ r }) =>
      polyBasis(
        numericSpecs.map(
          (s, i) => normalizeValue(numericValue(r.params, s), s) - centre[i],
        ),
        degree as 1 | 2,
      ),
    );
    const m = rows[0].length;
    const A: number[][] = Array.from({ length: m }, () => new Array<number>(m).fill(0));
    const b = new Array<number>(m).fill(0);
    rows.forEach((row, i) => {
      const w = weights[i];
      for (let a = 0; a < m; a += 1) {
        b[a] += w * row[a] * near[i].r.score;
        for (let c = 0; c < m; c += 1) A[a][c] += w * row[a] * row[c];
      }
    });
    const ridge = 1e-9 * Math.max(1, A[0][0]);
    for (let a = 0; a < m; a += 1) A[a][a] += ridge;
    const coef = solveLinearSystem(A, b);
    if (!coef || !isFinite(coef[0])) return idwMean();
    const lo = gMin - 0.25 * gSpan;
    const hi = gMax + 0.25 * gSpan;
    return Math.min(hi, Math.max(lo, coef[0]));
  };
  return { predict, size: data.length };
}

export interface SurrogateAssistOptions extends OptimizeOptions {
  /** Exploration weight in the acquisition score (default 0.3). */
  exploration?: number;
  /** Max propose/evaluate rounds when an objective is given (default 10). */
  rounds?: number;
  /** Random candidates sampled per round (default 32). */
  randomCandidates?: number;
}

export interface SurrogateResult {
  bestParams: Params;
  /** Evaluated score when an objective was supplied, else the prediction. */
  bestScore: number;
  scoreKind: 'evaluated' | 'predicted';
  /** Surrogate prediction for bestParams. */
  predictedScore: number;
  evaluationsUsed: number;
  iterations: number;
  candidatesConsidered: number;
}

/**
 * Surrogate-assisted optimisation: fit the IDW-kNN surrogate on recorded
 * runs, generate a deterministic candidate pool (perturbations of the
 * best recorded points + seeded random points), and rank candidates by
 * acquisition = normalised predicted score + exploration × distance to
 * the nearest already-evaluated point. When an objective is supplied the
 * best candidate is evaluated, added to the history, and the loop
 * repeats within budget; otherwise a single proposal round is returned.
 */
export function surrogateAssisted(
  runs: RunRecord[],
  space: ParamSpec[],
  objective?: ObjectiveFn,
  opts: SurrogateAssistOptions = {},
): SurrogateResult {
  const data = aggregateRuns(runs, space);
  if (data.length === 0)
    throw new RangeError('surrogateAssisted: at least one recorded run is required');
  const budget = opts.budget ?? 200;
  const exploration = opts.exploration ?? 0.3;
  const maxRounds = opts.rounds ?? 10;
  const randomCount = opts.randomCandidates ?? 32;
  const rng = mulberry32(opts.seed ?? 1);
  const ev = objective ? new Evaluator(objective, budget) : null;

  const evaluatedBest = (): RunRecord =>
    data.reduce((a, b) => (b.score > a.score ? b : a));
  let candidatesConsidered = 0;
  let iterations = 0;
  let lastBest: Params = evaluatedBest().params;
  let lastPredicted = NaN;

  const roundsToRun = ev ? maxRounds : 1;
  for (let round = 0; round < roundsToRun; round += 1) {
    iterations += 1;
    const surrogate = fitSurrogate(data, space);
    const knownSigs = new Set(data.map((r) => paramsSignature(r.params)));
    const pool: Params[] = [];
    const poolSigs = new Set<string>();
    const addCand = (cand: Params) => {
      const c = sanitizeParams(cand, space);
      const sig = paramsSignature(c);
      if (!knownSigs.has(sig) && !poolSigs.has(sig)) {
        poolSigs.add(sig);
        pool.push(c);
      }
    };
    // (a) Perturbations of the top recorded points.
    const top = [...data].sort((a, b) => b.score - a.score).slice(0, 5);
    for (const seedPoint of top) {
      for (const spec of space) {
        if (spec.type === 'categorical') {
          for (const v of spec.values ?? [])
            if (v !== seedPoint.params[spec.name])
              addCand({ ...seedPoint.params, [spec.name]: v });
        } else if (spec.type === 'int') {
          for (const d of [-2, -1, 1, 2])
            addCand({ ...seedPoint.params, [spec.name]: numericValue(seedPoint.params, spec) + d });
        } else {
          const range =
            spec.min !== undefined && spec.max !== undefined ? spec.max - spec.min : 2;
          const cur = numericValue(seedPoint.params, spec);
          for (const frac of [-0.35, -0.15, -0.05, 0.05, 0.15, 0.35])
            addCand({ ...seedPoint.params, [spec.name]: cur + frac * range });
        }
      }
    }
    // (b) Seeded random points.
    for (let i = 0; i < randomCount; i += 1) addCand(randomParams(space, rng));
    candidatesConsidered += pool.length;
    if (pool.length === 0) break;

    // Acquisition scoring.
    const preds = pool.map((c) => surrogate.predict(c));
    const allScores = [...data.map((r) => r.score), ...preds.filter((p) => isFinite(p))];
    const lo = Math.min(...allScores);
    const hi = Math.max(...allScores);
    const span = hi - lo;
    let bestIdx = -1;
    let bestAcq = -Infinity;
    let bestPred = NaN;
    pool.forEach((cand, i) => {
      const pred = preds[i];
      if (!isFinite(pred)) return;
      const predNorm = span > 0 ? (pred - lo) / span : 0;
      let minDist = Infinity;
      for (const r of data) minDist = Math.min(minDist, paramDistance(cand, r.params, space));
      const acq = predNorm + exploration * (isFinite(minDist) ? minDist : 0);
      if (acq > bestAcq) {
        bestAcq = acq;
        bestIdx = i;
        bestPred = pred;
      }
    });
    if (bestIdx < 0) break;
    lastBest = pool[bestIdx];
    lastPredicted = bestPred;

    if (!ev) break; // Proposal-only mode: one round.
    if (ev.exhausted) break;
    const s = ev.eval(lastBest);
    if (isFinite(s)) data.push({ params: { ...lastBest }, score: s });
  }

  const surrogate = fitSurrogate(data, space);
  if (ev) {
    const best = evaluatedBest();
    return {
      bestParams: best.params,
      bestScore: best.score,
      scoreKind: 'evaluated',
      predictedScore: surrogate.predict(best.params),
      evaluationsUsed: ev.used,
      iterations,
      candidatesConsidered,
    };
  }
  return {
    bestParams: lastBest,
    bestScore: lastPredicted,
    scoreKind: 'predicted',
    predictedScore: lastPredicted,
    evaluationsUsed: 0,
    iterations,
    candidatesConsidered,
  };
}

// ---------------------------------------------------------------------------
// Facade: optimise from recorded run history
// ---------------------------------------------------------------------------

export interface HistoryOptimizeOptions extends OptimizeOptions {
  /**
   * Optional live scoring callback. When supplied, the direct searches
   * evaluate real scores; when omitted, they optimise the IDW surrogate
   * fitted on the recorded runs and the result score is a prediction.
   */
  objective?: ObjectiveFn;
}

export interface HistoryOptimizeResult {
  bestParams: Params;
  bestScore: number;
  scoreKind: 'evaluated' | 'predicted';
  /** Best score among the recorded runs (NaN when there are none). */
  startScore: number;
  /** bestScore − startScore (how much better than the best recorded run). */
  improvement: number;
  /** Real objective evaluations used (0 in pure-history/surrogate mode). */
  evaluationsUsed: number;
  /** Human/machine-readable description of exactly what was run. */
  method: string;
  stages: { method: string; bestScore: number; evaluationsUsed: number }[];
  /** Best-so-far trace across both search stages. */
  path: PathEntry[];
}

/**
 * Tune parameters from recorded run history:
 *   1. dedupe/aggregate the runs and seed from the best recorded point;
 *   2. coordinate descent from the seed (half the budget);
 *   3. hill climbing from the coordinate-descent result (rest of budget).
 * With a live `objective` the searches score real evaluations; without
 * one they optimise the IDW-kNN surrogate fitted on the history, and the
 * returned score is explicitly labelled `scoreKind: 'predicted'`.
 * Every result states its method, starting point and improvement over
 * the best recorded run — nothing is a black box.
 */
export function optimizeFromHistory(
  runs: RunRecord[],
  space: ParamSpec[],
  opts: HistoryOptimizeOptions = {},
): HistoryOptimizeResult {
  const budget = opts.budget ?? 200;
  const seed = opts.seed ?? 1;
  const tolerance = opts.tolerance ?? 1e-4;
  const data = aggregateRuns(runs, space);
  const startScore = data.length ? Math.max(...data.map((r) => r.score)) : NaN;
  const seedParams = data.length
    ? data.reduce((a, b) => (b.score > a.score ? b : a)).params
    : defaultParams(space);

  if (!opts.objective && data.length === 0) {
    return {
      bestParams: seedParams,
      bestScore: NaN,
      scoreKind: 'predicted',
      startScore: NaN,
      improvement: 0,
      evaluationsUsed: 0,
      method: 'no recorded runs and no objective: returned space defaults',
      stages: [],
      path: [],
    };
  }

  const surrogate = opts.objective ? null : fitSurrogate(data, space);
  let modelQueries = 0;
  const objective: ObjectiveFn = opts.objective ?? ((p) => {
    modelQueries += 1;
    return surrogate!.predict(p);
  });
  const scoreKind: 'evaluated' | 'predicted' = opts.objective ? 'evaluated' : 'predicted';

  const cdBudget = Math.max(1, Math.floor(budget / 2));
  const cd = coordinateDescent(seedParams, objective, space, {
    budget: cdBudget,
    seed,
    tolerance,
  });
  const hc = hillClimbing(cd.bestParams, objective, space, {
    budget: Math.max(0, budget - cdBudget),
    seed,
    tolerance,
  });

  const best = hc.bestScore >= cd.bestScore ? hc : cd;
  const path: PathEntry[] = [];
  for (const entry of [...cd.path, ...hc.path]) {
    if (path.length === 0 || entry.score > path[path.length - 1].score) path.push(entry);
  }
  const evaluationsUsed = opts.objective ? cd.evaluationsUsed + hc.evaluationsUsed : 0;
  const method =
    `seed=best recorded run (score ${isFinite(startScore) ? startScore : 'n/a'}); ` +
    `coordinateDescent (${cd.evaluationsUsed} evals) -> hillClimbing (${hc.evaluationsUsed} evals); ` +
    (opts.objective
      ? 'objective=live callback (evaluated scores)'
      : `objective=IDW-kNN surrogate over ${data.length} recorded runs (${modelQueries} model queries, predicted scores)`);

  return {
    bestParams: best.bestParams,
    bestScore: best.bestScore,
    scoreKind,
    startScore,
    improvement: isFinite(startScore) ? best.bestScore - startScore : 0,
    evaluationsUsed,
    method,
    stages: [
      { method: 'coordinateDescent', bestScore: cd.bestScore, evaluationsUsed: cd.evaluationsUsed },
      { method: 'hillClimbing', bestScore: hc.bestScore, evaluationsUsed: hc.evaluationsUsed },
    ],
    path,
  };
}
