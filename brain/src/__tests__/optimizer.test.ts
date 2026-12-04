import { describe, expect, it } from 'vitest';
import {
  aggregateRuns,
  coordinateDescent,
  fitSurrogate,
  hillClimbing,
  mulberry32,
  nelderMead,
  optimizeFromHistory,
  patternSearch,
  sanitizeParams,
  surrogateAssisted,
  type ObjectiveFn,
  type ParamSpec,
  type Params,
  type RunRecord,
} from '../optimizer.js';

// f(x, y) = -((x-2)^2 + (y+1)^2); true optimum (2, -1) with score 0.
const quadSpace: ParamSpec[] = [
  { name: 'x', type: 'number', min: -5, max: 5 },
  { name: 'y', type: 'number', min: -5, max: 5 },
];
const quad: ObjectiveFn = (p) => {
  const x = p.x as number;
  const y = p.y as number;
  return -((x - 2) ** 2 + (y + 1) ** 2);
};

function distToOptimum(p: Params): number {
  return Math.hypot((p.x as number) - 2, (p.y as number) + 1);
}

describe('mulberry32', () => {
  it('is deterministic for the same seed and stays in [0, 1)', () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    const seqA = [a(), a(), a(), a(), a()];
    const seqB = [b(), b(), b(), b(), b()];
    expect(seqA).toEqual(seqB);
    for (const v of seqA) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
    const c = mulberry32(43);
    expect([c(), c(), c()]).not.toEqual(seqA.slice(0, 3));
  });
});

describe('direct search on a known quadratic', () => {
  it('hillClimbing converges near the true optimum (2, -1)', () => {
    const r = hillClimbing({ x: 0, y: 0 }, quad, quadSpace, { budget: 500 });
    expect(distToOptimum(r.bestParams)).toBeLessThan(0.05);
    expect(r.bestScore).toBeGreaterThan(-0.005);
    expect(r.evaluationsUsed).toBeLessThanOrEqual(500);
    // Path is a strictly improving best-so-far trace.
    for (let i = 1; i < r.path.length; i += 1)
      expect(r.path[i].score).toBeGreaterThan(r.path[i - 1].score);
  });

  it('coordinateDescent converges near the true optimum', () => {
    const r = coordinateDescent({ x: -4, y: 4 }, quad, quadSpace, { budget: 500 });
    expect(distToOptimum(r.bestParams)).toBeLessThan(0.05);
    expect(r.bestScore).toBeGreaterThan(-0.005);
  });

  it('patternSearch converges near the true optimum', () => {
    const r = patternSearch({ x: 5, y: 5 }, quad, quadSpace, { budget: 800 });
    expect(distToOptimum(r.bestParams)).toBeLessThan(0.1);
    expect(r.bestScore).toBeGreaterThan(-0.02);
  });

  it('nelderMead converges to (2, -1) on the raw vector form', () => {
    const r = nelderMead((v) => -((v[0] - 2) ** 2 + (v[1] + 1) ** 2), [0, 0], {
      maxEvaluations: 1000,
      mins: [-5, -5],
      maxs: [5, 5],
    });
    expect(Math.abs(r.point[0] - 2)).toBeLessThan(1e-3);
    expect(Math.abs(r.point[1] + 1)).toBeLessThan(1e-3);
    expect(r.score).toBeGreaterThan(-1e-6);
    expect(r.converged).toBe(true);
    expect(r.evaluationsUsed).toBeLessThanOrEqual(1000);
  });
});

describe('mixed int / categorical space', () => {
  // Optimum: x=3, n=4, mode='b' -> score 5.
  const mixedSpace: ParamSpec[] = [
    { name: 'x', type: 'number', min: 0, max: 4 },
    { name: 'n', type: 'int', min: 1, max: 10 },
    { name: 'mode', type: 'categorical', values: ['a', 'b', 'c'] },
  ];
  const mixed: ObjectiveFn = (p) => {
    const dx = (p.x as number) - 3;
    const dn = (p.n as number) - 4;
    return -(dx * dx) - dn * dn + (p.mode === 'b' ? 5 : 0);
  };

  it('coordinateDescent finds the mixed optimum and respects the space', () => {
    const r = coordinateDescent({ x: 0, n: 1, mode: 'a' }, mixed, mixedSpace, {
      budget: 500,
    });
    expect(r.bestParams.mode).toBe('b');
    expect(r.bestParams.n).toBe(4);
    expect(Math.abs((r.bestParams.x as number) - 3)).toBeLessThan(0.1);
    expect(r.bestScore).toBeGreaterThan(4.9);
    expect(Number.isInteger(r.bestParams.n as number)).toBe(true);
  });

  it('hillClimbing also solves the mixed space', () => {
    const r = hillClimbing({ x: 4, n: 10, mode: 'c' }, mixed, mixedSpace, {
      budget: 800,
    });
    expect(r.bestParams.mode).toBe('b');
    expect(r.bestParams.n).toBe(4);
    expect(r.bestScore).toBeGreaterThan(4.9);
  });

  it('sanitizeParams clamps, rounds and validates', () => {
    const s = sanitizeParams({ x: 99, n: 3.6, mode: 'zzz' }, mixedSpace);
    expect(s).toEqual({ x: 4, n: 4, mode: 'a' });
  });
});

describe('guardrails', () => {
  it('never exceeds the evaluation budget', () => {
    let calls = 0;
    const counting: ObjectiveFn = (p) => {
      calls += 1;
      return quad(p);
    };
    const r = hillClimbing({ x: 0, y: 0 }, counting, quadSpace, { budget: 10 });
    expect(r.evaluationsUsed).toBeLessThanOrEqual(10);
    expect(calls).toBeLessThanOrEqual(10);
    const c = coordinateDescent({ x: 0, y: 0 }, counting, quadSpace, { budget: 7 });
    expect(c.evaluationsUsed).toBeLessThanOrEqual(7);
  });

  it('survives NaN scores and throwing objectives', () => {
    const nanInRegion: ObjectiveFn = (p) =>
      (p.x as number) > 0 ? NaN : quad(p);
    const r = coordinateDescent({ x: -4, y: 0 }, nanInRegion, quadSpace, {
      budget: 300,
    });
    expect(isFinite(r.bestScore)).toBe(true);
    // Best reachable point with x <= 0 is (0, -1) with score -4.
    expect(r.bestScore).toBeGreaterThan(-4.5);
    expect(r.bestParams.x as number).toBeLessThanOrEqual(0);
  });

  it('keeps every path point inside the bounds', () => {
    const r = patternSearch({ x: -5, y: 5 }, quad, quadSpace, { budget: 300 });
    for (const entry of r.path) {
      expect(entry.params.x as number).toBeGreaterThanOrEqual(-5);
      expect(entry.params.x as number).toBeLessThanOrEqual(5);
      expect(entry.params.y as number).toBeGreaterThanOrEqual(-5);
      expect(entry.params.y as number).toBeLessThanOrEqual(5);
    }
  });
});

describe('surrogate + history mode', () => {
  // Coarse integer grid over the quadratic: best recorded point is (2, 0)
  // with score -1 — deliberately one step away from the true optimum.
  function gridRuns(): RunRecord[] {
    const runs: RunRecord[] = [];
    for (let x = -4; x <= 4; x += 2)
      for (let y = -4; y <= 4; y += 2)
        runs.push({ params: { x, y }, score: quad({ x, y }) });
    return runs;
  }

  it('aggregateRuns dedupes identical parameter sets by mean score', () => {
    const agg = aggregateRuns(
      [
        { params: { x: 1, y: 1 }, score: 2 },
        { params: { x: 1, y: 1 }, score: 4 },
        { params: { x: 0, y: 0 }, score: -1 },
        { params: { x: 0, y: 0 }, score: NaN },
      ],
      quadSpace,
    );
    expect(agg).toHaveLength(2);
    expect(agg.find((r) => r.params.x === 1)?.score).toBe(3);
  });

  it('fitSurrogate interpolates recorded points exactly', () => {
    const s = fitSurrogate(gridRuns(), quadSpace);
    expect(s.predict({ x: 2, y: 0 })).toBeCloseTo(-1, 9);
    expect(s.size).toBe(25);
  });

  it('surrogateAssisted (no objective) proposes a point predicted to beat the best recorded run', () => {
    const runs = gridRuns();
    const bestRecorded = Math.max(...runs.map((r) => r.score)); // -1 at (2, 0)
    const r = surrogateAssisted(runs, quadSpace, undefined, { seed: 7 });
    expect(r.scoreKind).toBe('predicted');
    expect(r.evaluationsUsed).toBe(0);
    expect(r.bestScore).toBeGreaterThan(bestRecorded);
    expect(distToOptimum(r.bestParams)).toBeLessThan(1.5);
  });

  it('surrogateAssisted with an objective evaluates and keeps the best evaluated point', () => {
    const r = surrogateAssisted(gridRuns(), quadSpace, quad, {
      seed: 3,
      budget: 20,
      rounds: 5,
    });
    expect(r.scoreKind).toBe('evaluated');
    expect(r.evaluationsUsed).toBeGreaterThan(0);
    expect(r.evaluationsUsed).toBeLessThanOrEqual(20);
    expect(r.bestScore).toBeGreaterThan(-1); // beats best recorded grid point
    expect(quad(r.bestParams)).toBeCloseTo(r.bestScore, 9);
  });

  it('optimizeFromHistory (surrogate mode) improves on the best recorded run', () => {
    const runs = gridRuns();
    const r = optimizeFromHistory(runs, quadSpace, { budget: 300, seed: 5 });
    expect(r.scoreKind).toBe('predicted');
    expect(r.startScore).toBeCloseTo(-1, 9);
    expect(r.improvement).toBeGreaterThan(0);
    expect(r.bestScore).toBeGreaterThan(-0.5);
    expect(distToOptimum(r.bestParams)).toBeLessThan(0.5);
    expect(r.evaluationsUsed).toBe(0); // no live objective -> no real evaluations
    expect(r.method).toContain('coordinateDescent');
    expect(r.method).toContain('hillClimbing');
    expect(r.stages).toHaveLength(2);
  });

  it('optimizeFromHistory with a live objective returns a truly better evaluated point', () => {
    const r = optimizeFromHistory(gridRuns(), quadSpace, {
      budget: 300,
      seed: 5,
      objective: quad,
    });
    expect(r.scoreKind).toBe('evaluated');
    expect(r.evaluationsUsed).toBeGreaterThan(0);
    expect(r.evaluationsUsed).toBeLessThanOrEqual(300);
    expect(r.bestScore).toBeGreaterThan(-0.01);
    expect(quad(r.bestParams)).toBeCloseTo(r.bestScore, 9);
    expect(r.improvement).toBeGreaterThan(0.9);
  });

  it('is fully reproducible: same seed -> identical result', () => {
    const runs = gridRuns();
    const a = optimizeFromHistory(runs, quadSpace, { budget: 200, seed: 11 });
    const b = optimizeFromHistory(runs, quadSpace, { budget: 200, seed: 11 });
    expect(a.bestParams).toEqual(b.bestParams);
    expect(a.bestScore).toBe(b.bestScore);
    expect(a.path).toEqual(b.path);

    const s1 = surrogateAssisted(runs, quadSpace, quad, { seed: 99, budget: 15, rounds: 4 });
    const s2 = surrogateAssisted(runs, quadSpace, quad, { seed: 99, budget: 15, rounds: 4 });
    expect(s1.bestParams).toEqual(s2.bestParams);
    expect(s1.bestScore).toBe(s2.bestScore);
    expect(s1.candidatesConsidered).toBe(s2.candidatesConsidered);
  });
});
