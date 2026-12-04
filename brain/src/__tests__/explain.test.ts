import { describe, expect, it } from 'vitest';
import {
  mulberry32,
  type ParamSpec,
  type RunRecord,
} from '../optimizer.js';
import {
  elementaryEffects,
  forecastRuns,
  interactionHints,
  oneAtATime,
  type ForecastRunInput,
} from '../explain.js';

// ---------------------------------------------------------------------------
// Sensitivity surface: score = 3x + 0*y + 0.8*x*z
//   - x is the dominant linear driver (coefficient 3, plus the interaction)
//   - z matters ONLY through the x*z interaction (no main effect)
//   - y is a pure decoy: coefficient exactly 0
// Runs are an exact grid, so the surrogate (whose local polynomial basis
// spans this surface) reproduces hand-computed values almost exactly.
// ---------------------------------------------------------------------------

const space: ParamSpec[] = [
  { name: 'x', type: 'number', min: 0, max: 10 },
  { name: 'y', type: 'number', min: 0, max: 10 },
  { name: 'z', type: 'number', min: 0, max: 10 },
];
const surface = (x: number, y: number, z: number) => 3 * x + 0 * y + 0.8 * x * z;

const gridRuns: RunRecord[] = [];
for (const x of [0, 2.5, 5, 7.5, 10])
  for (const z of [0, 2.5, 5, 7.5, 10])
    for (const y of [0, 5, 10])
      gridRuns.push({ params: { x, y, z }, score: surface(x, y, z) });

describe('oneAtATime (tornado ranking)', () => {
  it('ranks x first, z second, and the decoy y last with ~zero swing', () => {
    const res = oneAtATime(gridRuns, space);
    // Best recorded point is x=10, z=10 -> 3*10 + 0.8*100 = 110.
    expect(res.baseParams.x).toBe(10);
    expect(res.baseParams.z).toBe(10);
    expect(res.basePredicted).toBeCloseTo(110, 1);

    expect(res.ranking.map((e) => e.param)).toEqual(['x', 'z', 'y']);
    // Sweeping x at z=10: 0 -> 110 (3x + 8x over [0,10]).
    expect(res.ranking[0].swing).toBeCloseTo(110, 0);
    // Sweeping z at x=10: 30 -> 110 (the interaction alone).
    expect(res.ranking[1].swing).toBeCloseTo(80, 0);
    // y has coefficient 0: any swing is pure surrogate noise (< 1 on a 110 scale).
    expect(res.ranking[2].swing).toBeLessThan(1);
    expect(res.ranking[2].swing).toBeGreaterThanOrEqual(0);
  });

  it('returns the full sweep curve for plotting', () => {
    const res = oneAtATime(gridRuns, space);
    const xEntry = res.ranking[0];
    expect(xEntry.curve).toHaveLength(9); // default gridSize
    expect(xEntry.curve[0].value).toBe(0);
    expect(xEntry.curve[xEntry.curve.length - 1].value).toBe(10);
    expect(xEntry.lowValue).toBe(0);
    expect(xEntry.highValue).toBe(10);
    // Curve is monotone increasing for x at z=10 (slope 3 + 8 = 11 > 0).
    for (let i = 1; i < xEntry.curve.length; i += 1)
      expect(xEntry.curve[i].predicted).toBeGreaterThan(xEntry.curve[i - 1].predicted);
  });

  it('handles categorical parameters (each value is a sweep point)', () => {
    const catSpace: ParamSpec[] = [
      { name: 'x', type: 'number', min: 0, max: 4 },
      { name: 'mode', type: 'categorical', values: ['a', 'b'] },
    ];
    const runs: RunRecord[] = [];
    for (const x of [0, 1, 2, 3, 4])
      for (const mode of ['a', 'b'])
        runs.push({ params: { x, mode }, score: x + (mode === 'b' ? 10 : 0) });
    const res = oneAtATime(runs, catSpace);
    // mode swing (10) beats x swing (4).
    expect(res.ranking[0].param).toBe('mode');
    expect(res.ranking[0].swing).toBeGreaterThan(8);
    expect(res.ranking[0].curve.map((c) => c.value)).toEqual(['a', 'b']);
    expect(res.ranking[1].param).toBe('x');
    expect(res.ranking[1].swing).toBeLessThan(6);
  });

  it('throws on empty history', () => {
    expect(() => oneAtATime([], space)).toThrow(RangeError);
  });
});

describe('elementaryEffects (Morris-lite)', () => {
  it('flags the decoy y negligible and x influential, z interaction-shaped', () => {
    const res = elementaryEffects(gridRuns, space, { trajectories: 12, seed: 7 });
    expect(res.params.map((p) => p.param)).toEqual(['x', 'z', 'y']);
    const [x, z, y] = res.params;
    // y: coefficient 0 -> negligible.
    expect(y.classification).toBe('negligible');
    expect(y.muStar).toBeLessThan(1);
    // x: strong, comparatively steady effect -> linear class, top mu*.
    expect(x.classification).toBe('linear');
    expect(x.muStar).toBeGreaterThan(50);
    // z: its effect is 0.8*x — entirely context-dependent -> sigma/mu* > 1.
    expect(z.classification).toBe('nonlinear-or-interacting');
    expect(z.ratio).toBeGreaterThan(1);
    expect(z.muStar).toBeGreaterThan(y.muStar);
    // Every numeric parameter contributes one effect per trajectory.
    expect(x.effects).toBe(12);
  });

  it('is reproducible for a fixed seed', () => {
    const a = elementaryEffects(gridRuns, space, { trajectories: 8, seed: 3 });
    const b = elementaryEffects(gridRuns, space, { trajectories: 8, seed: 3 });
    expect(a.params.map((p) => p.muStar)).toEqual(b.params.map((p) => p.muStar));
  });

  it('screens categorical parameters via switch effects', () => {
    const catSpace: ParamSpec[] = [
      { name: 'x', type: 'number', min: 0, max: 4 },
      { name: 'mode', type: 'categorical', values: ['a', 'b'] },
    ];
    const runs: RunRecord[] = [];
    for (const x of [0, 1, 2, 3, 4])
      for (const mode of ['a', 'b'])
        runs.push({ params: { x, mode }, score: x + (mode === 'b' ? 10 : 0) });
    const res = elementaryEffects(runs, catSpace, { trajectories: 6, seed: 5 });
    const mode = res.params.find((p) => p.param === 'mode')!;
    expect(mode.effects).toBeGreaterThan(0);
    expect(mode.muStar).toBeGreaterThan(5); // switching mode is worth ~10 points
    expect(mode.classification).not.toBe('negligible');
  });
});

describe('interactionHints', () => {
  it('names the x,z pair first with the hand-computed contrast', () => {
    const res = interactionHints(gridRuns, space);
    const top = res.pairs[0];
    expect(top.params).toEqual(['x', 'z']);
    // Corners at the 25%/75% points (2.5 / 7.5), other params at base:
    // f = 3x + 0.8xz -> loLo 12.5, loHi 22.5, hiLo 37.5, hiHi 67.5
    // contrast = 67.5 - 37.5 - 22.5 + 12.5 = 20 exactly.
    expect(top.corners.loLo).toBeCloseTo(12.5, 1);
    expect(top.corners.loHi).toBeCloseTo(22.5, 1);
    expect(top.corners.hiLo).toBeCloseTo(37.5, 1);
    expect(top.corners.hiHi).toBeCloseTo(67.5, 1);
    expect(top.contrast).toBeCloseTo(20, 1);
    expect(top.effect).toBeCloseTo(20, 1);
    // Pairs involving the decoy y have no interaction at all.
    for (const p of res.pairs.slice(1)) expect(p.effect).toBeLessThan(0.5);
  });
});

describe('forecastRuns', () => {
  it('forecasts a linear-with-noise series: truth lands inside the 80% band, bands widen', () => {
    const rng = mulberry32(42);
    const series: ForecastRunInput[] = [];
    for (let t = 0; t < 40; t += 1)
      series.push({
        params: {},
        score: 10 + 0.5 * t + (rng() * 2 - 1) * 0.5,
        timestamp: t * 1000,
      });
    // The actual next value, from the same deterministic noise stream.
    const trueNext = 10 + 0.5 * 40 + (rng() * 2 - 1) * 0.5;

    const fc = forecastRuns(series, 5);
    expect(fc.slopePerStep).toBeGreaterThan(0.35);
    expect(fc.slopePerStep).toBeLessThan(0.6);
    expect(fc.bestSoFar).toBe(Math.max(...series.map((r) => r.score)));

    const h1 = fc.forecasts[0];
    expect(h1.lower80).toBeLessThanOrEqual(trueNext);
    expect(trueNext).toBeLessThanOrEqual(h1.upper80);

    // Interval width grows with the horizon (sqrt(step) accumulation).
    const widths = fc.forecasts.map((f) => f.upper80 - f.lower80);
    for (let i = 1; i < widths.length; i += 1)
      expect(widths[i]).toBeGreaterThan(widths[i - 1]);
    // 95% band strictly contains the 80% band.
    expect(fc.forecasts[0].upper95 - fc.forecasts[0].lower95).toBeGreaterThan(widths[0]);
    // Beat-the-best probability is a probability, and here it is healthy.
    for (const f of fc.forecasts) {
      expect(f.probBeatBest).toBeGreaterThanOrEqual(0);
      expect(f.probBeatBest).toBeLessThanOrEqual(1);
    }
    expect(h1.probBeatBest).toBeGreaterThan(0.5);
  });

  it('forecasts from the last segment only after a planted level shift', () => {
    const rng = mulberry32(3);
    const series: ForecastRunInput[] = [];
    for (let t = 0; t < 40; t += 1) {
      const lvl = t < 20 ? 5 : 15;
      series.push({ params: {}, score: lvl + (rng() * 2 - 1) * 0.4, timestamp: t * 1000 });
    }
    const fc = forecastRuns(series, 3);
    expect(fc.usedLastSegmentOnly).toBe(true);
    expect(fc.segmentStartIndex).toBe(20);
    expect(fc.basedOnPoints).toBe(20);
    expect(fc.note).toContain('last segment');
    // Baseline is the post-shift level (~15), not the global mean (~10).
    expect(Math.abs(fc.forecasts[0].point - 15)).toBeLessThan(0.5);
    expect(Math.abs(fc.forecasts[0].point - 15)).toBeLessThan(
      Math.abs(fc.forecasts[0].point - 10),
    );
    expect(Math.abs(fc.slopePerStep)).toBeLessThan(0.1);
  });

  it('throws on too-short history and bad horizons', () => {
    expect(() => forecastRuns([{ params: {}, score: 1 }], 3)).toThrow(RangeError);
    expect(() =>
      forecastRuns(
        [
          { params: {}, score: 1 },
          { params: {}, score: 2 },
        ],
        0,
      ),
    ).toThrow(RangeError);
  });
});
