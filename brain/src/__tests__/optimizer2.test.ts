import { describe, expect, it } from 'vitest';
import { mulberry32, type ParamSpec, type RunRecord } from '../optimizer.js';
import {
  attributeChange,
  dominates,
  hypervolume,
  optimizeMultiObjective,
  paretoFront,
  segmentRuns,
  suggestNextExperiments,
  type MultiRunRecord,
} from '../optimizer2.js';

// ---------------------------------------------------------------------------
// Pareto front + hypervolume (hand-computed)
// ---------------------------------------------------------------------------

describe('paretoFront', () => {
  it('extracts the exact non-dominated set, sorted by cost', () => {
    // A(10,5) B(8,3) C(9,4) D(7,6) E(8,4) F(6,2)
    // D is dominated by A (10>=7, 5<=6); E is dominated by B and C.
    const pts = [
      { score: 10, cost: 5 },
      { score: 8, cost: 3 },
      { score: 9, cost: 4 },
      { score: 7, cost: 6 },
      { score: 8, cost: 4 },
      { score: 6, cost: 2 },
    ];
    expect(paretoFront(pts)).toEqual([
      { score: 6, cost: 2 },
      { score: 8, cost: 3 },
      { score: 9, cost: 4 },
      { score: 10, cost: 5 },
    ]);
  });

  it('dominates() requires at least one strict improvement', () => {
    expect(dominates({ score: 5, cost: 5 }, { score: 5, cost: 5 })).toBe(false);
    expect(dominates({ score: 6, cost: 5 }, { score: 5, cost: 5 })).toBe(true);
    expect(dominates({ score: 5, cost: 4 }, { score: 5, cost: 5 })).toBe(true);
    expect(dominates({ score: 6, cost: 6 }, { score: 5, cost: 5 })).toBe(false);
  });
});

describe('hypervolume', () => {
  it('matches the hand-computed area for a known front', () => {
    // Front (score,cost): (1,1) (2,2) (3,4); ref (0,5).
    // Sweep by cost: [1,2): 1*(1-0)=1; [2,4): 2*(2-0)=4; [4,5): 1*(3-0)=3.
    // Total = 8.
    const front = [
      { score: 1, cost: 1 },
      { score: 2, cost: 2 },
      { score: 3, cost: 4 },
    ];
    expect(hypervolume(front, { score: 0, cost: 5 })).toBeCloseTo(8, 10);
  });

  it('ignores dominated points and grows when the front improves', () => {
    const ref = { score: 0, cost: 5 };
    const base = hypervolume(
      [
        { score: 1, cost: 1 },
        { score: 2, cost: 2 },
        { score: 3, cost: 4 },
        { score: 1, cost: 4 }, // dominated, must not change the value
      ],
      ref,
    );
    expect(base).toBeCloseTo(8, 10);
    const better = hypervolume(
      [
        { score: 2, cost: 1 },
        { score: 3, cost: 2 },
        { score: 4, cost: 4 },
      ],
      ref,
    );
    expect(better).toBeGreaterThan(base);
    expect(hypervolume([], ref)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Multi-objective optimisation from recorded runs
// ---------------------------------------------------------------------------

describe('optimizeMultiObjective', () => {
  // score = 10 - (x-3)^2, cost = x, x in [0, 10]. Recorded front:
  // x=0 (1,0), x=1 (6,1), x=2 (9,2), x=3 (10,3); x>=4 is dominated by x=3.
  const space: ParamSpec[] = [{ name: 'x', type: 'number', min: 0, max: 10 }];
  const runs: MultiRunRecord[] = [];
  for (let x = 0; x <= 10; x += 1) {
    runs.push({ params: { x }, objectives: { score: 10 - (x - 3) ** 2, cost: x } });
  }

  it('recommends the best score inside the cost budget', () => {
    const res = optimizeMultiObjective(runs, space, { costBudget: 2, seed: 3 });
    expect(res.recommended).not.toBeNull();
    expect(res.recommended!.objectives.cost).toBeLessThanOrEqual(2.05);
    expect(res.recommended!.objectives.score).toBeGreaterThanOrEqual(8.9);
    expect(res.budgetUsed).toBeCloseTo(res.recommended!.objectives.cost, 10);
    expect(res.evaluatedCount).toBe(11);
  });

  it('returns a cost-sorted Pareto front containing the recorded optimum', () => {
    const res = optimizeMultiObjective(runs, space, { seed: 3 });
    expect(res.pareto.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < res.pareto.length; i += 1) {
      expect(res.pareto[i].objectives.cost).toBeGreaterThanOrEqual(
        res.pareto[i - 1].objectives.cost,
      );
    }
    // No front point dominates another.
    for (const a of res.pareto) {
      for (const b of res.pareto) {
        if (a !== b) expect(dominates(a.objectives, b.objectives)).toBe(false);
      }
    }
    // The unconstrained recommendation is the global best score (10 at x=3,
    // recorded or predicted very close to it).
    expect(res.recommended!.objectives.score).toBeGreaterThanOrEqual(9.9);
  });

  it('handles empty history', () => {
    const res = optimizeMultiObjective([], space, {});
    expect(res.pareto).toEqual([]);
    expect(res.recommended).toBeNull();
    expect(res.budgetUsed).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Active experiment design
// ---------------------------------------------------------------------------

describe('suggestNextExperiments', () => {
  // score = -(x-8)^2 on [0,10]; only the far-left region has been run.
  const space: ParamSpec[] = [{ name: 'x', type: 'number', min: 0, max: 10 }];
  const runs: RunRecord[] = [0, 1, 2].map((x) => ({
    params: { x },
    score: -((x - 8) ** 2),
  }));

  it('never re-suggests an evaluated point', () => {
    const sugg = suggestNextExperiments(runs, space, 3, { seed: 1 });
    expect(sugg).toHaveLength(3);
    for (const s of sugg) {
      expect([0, 1, 2]).not.toContain(s.params.x);
      expect(s.distanceToNearest).toBeGreaterThan(0);
      expect(s.uncertainty).toBeGreaterThan(0);
      expect(s.uncertainty).toBeLessThanOrEqual(1);
      expect(s.rationale.length).toBeGreaterThan(0);
    }
    const sigs = new Set(sugg.map((s) => String(s.params.x)));
    expect(sigs.size).toBe(3);
  });

  it('prefers the unexplored high-promise region near the hidden optimum', () => {
    const sugg = suggestNextExperiments(runs, space, 3, { seed: 1 });
    // All evaluated runs sit at x <= 2 while the surface peaks at x = 8:
    // the top experiment must reach into the unexplored right half.
    expect(Number(sugg[0].params.x)).toBeGreaterThan(5);
    expect(sugg[0].rationale).toContain('unexplored');
  });

  it('is deterministic for a fixed seed', () => {
    const a = suggestNextExperiments(runs, space, 3, { seed: 42 });
    const b = suggestNextExperiments(runs, space, 3, { seed: 42 });
    expect(a).toEqual(b);
  });
});

// ---------------------------------------------------------------------------
// Change-point segmentation + attribution
// ---------------------------------------------------------------------------

describe('segmentRuns + attributeChange', () => {
  // 40 runs: param a jumps 1 -> 5 at index 20, param b stays ~3,
  // score = 2a (+ tiny deterministic noise). True change point: 20.
  const rng = mulberry32(7);
  const runs: RunRecord[] = [];
  for (let i = 0; i < 40; i += 1) {
    const a = (i < 20 ? 1 : 5) + (rng() - 0.5) * 0.04;
    const b = 3 + (rng() - 0.5) * 0.04;
    runs.push({ params: { a, b }, score: 2 * a + (rng() - 0.5) * 0.04 });
  }

  it('finds the planted change point within +-1', () => {
    const seg = segmentRuns(runs);
    expect(seg.changePoints.length).toBeGreaterThanOrEqual(1);
    expect(Math.abs(seg.changePoints[0] - 20)).toBeLessThanOrEqual(1);
    expect(seg.segments.length).toBe(seg.changePoints.length + 1);
    expect(seg.segments[0].mean).toBeGreaterThan(1.5);
    expect(seg.segments[0].mean).toBeLessThan(2.5);
    const last = seg.segments[seg.segments.length - 1];
    expect(last.mean).toBeGreaterThan(9.5);
    expect(last.mean).toBeLessThan(10.5);
  });

  it('attributes the shift to the parameter that actually changed', () => {
    const seg = segmentRuns(runs);
    const cp = seg.changePoints[0];
    const attr = attributeChange(runs, cp);
    expect(attr.primarySuspect).toBe('a');
    expect(attr.attributions[0].param).toBe('a');
    expect(attr.scoreShift).toBeGreaterThan(7);
    const aAttr = attr.attributions.find((x) => x.param === 'a')!;
    const bAttr = attr.attributions.find((x) => x.param === 'b')!;
    expect(aAttr.effectSize).toBeGreaterThan(bAttr.effectSize);
    expect(aAttr.meanBefore).toBeCloseTo(1, 0);
    expect(aAttr.meanAfter).toBeCloseTo(5, 0);
  });

  it('finds no change points in a perfectly constant series', () => {
    const flat: RunRecord[] = Array.from({ length: 30 }, () => ({
      params: { a: 1 },
      score: 5,
    }));
    expect(segmentRuns(flat).changePoints).toEqual([]);
  });

  it('detects a categorical mode flip as the primary suspect', () => {
    const catRuns: RunRecord[] = [];
    for (let i = 0; i < 30; i += 1) {
      const mode = i < 15 ? 'fast' : 'thorough';
      catRuns.push({
        params: { a: 2, mode },
        score: (mode === 'fast' ? 4 : 9) + (rng() - 0.5) * 0.04,
      });
    }
    const attr = attributeChange(catRuns, 15);
    expect(attr.primarySuspect).toBe('mode');
    const modeAttr = attr.attributions.find((x) => x.param === 'mode')!;
    expect(modeAttr.kind).toBe('categorical');
    expect(modeAttr.modeBefore).toBe('fast');
    expect(modeAttr.modeAfter).toBe('thorough');
    expect(modeAttr.effectSize).toBeCloseTo(1, 5);
  });
});
