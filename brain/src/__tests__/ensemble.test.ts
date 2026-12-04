import { describe, expect, it } from 'vitest';
import {
  deserializePst,
  predictNextPst,
  serializePst,
  trainPst,
  trainPstFromSequences,
} from '../pst.js';
import {
  applyCalibration,
  buildCalibrationMap,
  calibrateEnsemble,
  computeCalibration,
  createEnsemble,
  defaultExpertFactories,
  learnWeights,
  markov2ExpertFactory,
  temporalExpertFactory,
  type CalibrationSample,
  type ExpertFactory,
} from '../ensemble.js';
import {
  evaluatePredictor,
  markov2PredictorFactory,
  type PredictorFactory,
} from '../selfTuning.js';
import type { Trace, TraceEvent } from '../patterns.js';

// ---------------------------------------------------------------------------
// Helpers — an event whose type IS the action key.
// ---------------------------------------------------------------------------

const ev = (type: string, timestamp: number): TraceEvent => ({ type, timestamp });

function seqTrace(keys: string[], start: number, stepMs = 1000): Trace {
  return keys.map((k, i) => ev(k, start + i * stepMs));
}

const T0 = 1_700_000_000_000;

// ---------------------------------------------------------------------------
// PST corpus: branch [?, Q, R] needs depth 3 (P->S vs T->U share the
// order-1 and order-2 contexts), branch [?, M] needs only depth 1
// (M -> N no matter what came before).
// ---------------------------------------------------------------------------

function pstCorpus(rounds: number): Trace[] {
  const types: string[][] = [
    ['P', 'Q', 'R', 'S'],
    ['T', 'Q', 'R', 'U'],
    ['Z', 'M', 'N'],
    ['W', 'M', 'N'],
    ['V', 'M', 'N'],
  ];
  const traces: Trace[] = [];
  let slot = 0;
  for (let r = 0; r < rounds; r++) {
    for (const keys of types) {
      traces.push(seqTrace(keys, T0 + slot * 10_000));
      slot += 1;
    }
  }
  return traces;
}

const pstFactory: PredictorFactory = (trainTraces) => {
  const model = trainPst(trainTraces, { maxDepth: 3, minCount: 2, minDelta: 0.1 });
  return (context, k) => predictNextPst(model, context, k).map((p) => ({ action: p.action }));
};

describe('pst — variable-order prediction suffix tree', () => {
  it('beats fixed order-1 Markov walk-forward on a corpus with mixed-depth branches', () => {
    const traces = pstCorpus(4); // 20 sessions; walk-forward trains on 10, tests on 10
    const markov1 = evaluatePredictor(traces, markov2PredictorFactory({ maxOrder: 1, smoothing: 0 }));
    const pst = evaluatePredictor(traces, pstFactory);

    // Order-1 sees R -> {S, U} as a coin flip and its deterministic
    // tie-break (S before U) loses every U step: 2 misses in 24 steps.
    expect(markov1.predictions).toBe(24);
    expect(markov1.hitRateAt1).toBeCloseTo(22 / 24, 10);
    // The PST resolves [P,Q,R] and [T,Q,R] at depth 3: perfect.
    expect(pst.hitRateAt1).toBe(1);
    expect(pst.hitRateAt1).toBeGreaterThan(markov1.hitRateAt1);
  });

  it('uses variable context depth: depth 3 where history decides, depth 1 where it does not', () => {
    const model = trainPst(pstCorpus(4), { maxDepth: 3, minCount: 2, minDelta: 0.1 });

    const deep = predictNextPst(model, ['P', 'Q', 'R'], 1)[0];
    expect(deep.action).toBe('S');
    expect(deep.explanation.depth).toBe(3);
    expect(deep.explanation.contextUsed).toEqual(['P', 'Q', 'R']);
    expect(deep.explanation.contextCount).toBe(4);

    const deepOther = predictNextPst(model, ['T', 'Q', 'R'], 1)[0];
    expect(deepOther.action).toBe('U');
    expect(deepOther.explanation.depth).toBe(3);

    // After M the next action is N regardless of the predecessor, so
    // the depth-2 context [Z, M] never became a state (delta 0 vs its
    // parent) and the prediction falls back to the depth-1 state [M].
    const shallow = predictNextPst(model, ['Z', 'M'], 1)[0];
    expect(shallow.action).toBe('N');
    expect(shallow.explanation.depth).toBe(1);
    expect(shallow.explanation.contextUsed).toEqual(['M']);

    expect(model.stateCount).toBeGreaterThan(1);
    expect(model.stateCount).toBeLessThan(model.nodeCount);
  });

  it('serializes and restores with identical predictions', () => {
    const model = trainPstFromSequences(
      [
        ['a', 'b', 'c'],
        ['a', 'b', 'c'],
        ['x', 'b', 'd'],
        ['x', 'b', 'd'],
      ],
      { maxDepth: 2, minCount: 1, minDelta: 0.1 },
    );
    const restored = deserializePst(serializePst(model));
    expect(restored.stateCount).toBe(model.stateCount);
    expect(predictNextPst(restored, ['a', 'b'], 2)).toEqual(predictNextPst(model, ['a', 'b'], 2));
  });
});

// ---------------------------------------------------------------------------
// Ensemble corpus: mornings and middays are separated only by TIME
// (same [S, A] context -> B at 09:00, C at 13:00); evenings are
// separated only by CONTEXT ([P, A] -> C, [Q, A] -> D at 20:00).
// ---------------------------------------------------------------------------

function localTime(dayOffset: number, hour: number, minute = 0): number {
  return new Date(2026, 0, 5 + dayOffset, hour, minute).getTime(); // Mon 2026-01-05 + offset
}

function ensembleCorpus(days: number): Trace[] {
  const traces: Trace[] = [];
  for (let d = 0; d < days; d++) {
    traces.push(seqTrace(['S', 'A', 'B'], localTime(d, 9)));
    traces.push(seqTrace(['S', 'A', 'C'], localTime(d, 13)));
    traces.push(seqTrace(['P', 'A', 'C'], localTime(d, 20, 0)));
    traces.push(seqTrace(['Q', 'A', 'D'], localTime(d, 20, 30)));
  }
  return traces;
}

describe('ensemble — Hedge-weighted linear pool of the classic experts', () => {
  it('matches or beats every solo expert when temporal owns the clock and markov owns the context', () => {
    const traces = ensembleCorpus(6); // 24 sessions; experts train on 12, Hedge runs on 12
    const result = learnWeights(traces, defaultExpertFactories());

    const solo = Object.entries(result.expertMetrics).map(([name, m]) => `${name}=${m.hitRateAt1.toFixed(3)}`);
    console.log(
      `ensemble hit@1=${result.ensembleMetrics.hitRateAt1.toFixed(3)} | solo: ${solo.join(' ')} | ` +
        `weights: ${Object.entries(result.weights)
          .map(([n, w]) => `${n}=${w.toFixed(3)}`)
          .join(' ')}`,
    );

    expect(result.rounds).toBe(24);
    // Temporal alone: perfect morning/midday, coin-flip on evening D.
    expect(result.expertMetrics['temporal'].hitRateAt1).toBeCloseTo(0.875, 10);
    // Markov2 alone: [S, A] is a B/C coin flip (its tie-break saves the
    // mornings), the evening contexts are exact.
    expect(result.expertMetrics['markov2'].hitRateAt1).toBeCloseTo(0.875, 10);
    for (const metrics of Object.values(result.expertMetrics)) {
      expect(result.ensembleMetrics.hitRateAt1).toBeGreaterThanOrEqual(metrics.hitRateAt1);
    }
    expect(result.ensembleMetrics.hitRateAt1).toBeGreaterThan(result.expertMetrics['temporal'].hitRateAt1);
    expect(result.ensembleMetrics.hitRateAt1).toBeGreaterThan(result.expertMetrics['markov2'].hitRateAt1);
    expect(result.ensembleMetrics.hitRateAt1).toBe(1);
  });

  it('Hedge shifts weight toward the expert that is actually right', () => {
    const traces: Trace[] = [];
    for (let i = 0; i < 10; i++) traces.push(seqTrace(['A', 'B'], T0 + i * 10_000));
    const good: ExpertFactory = () => ({
      name: 'good',
      predict: () => ({ B: 1 }),
    });
    const bad: ExpertFactory = () => ({
      name: 'bad',
      predict: () => ({ C: 1 }),
    });
    const result = learnWeights(traces, [good, bad]);
    expect(result.expertMetrics['good'].hitRateAt1).toBe(1);
    expect(result.expertMetrics['bad'].hitRateAt1).toBe(0);
    expect(result.weights['good']).toBeGreaterThan(0.9);
    expect(result.weights['good']).toBeGreaterThan(result.weights['bad']);
    const total = Object.values(result.weights).reduce((a, b) => a + b, 0);
    expect(total).toBeCloseTo(1, 10);
  });

  it('createEnsemble pools distributions and reports the per-expert breakdown', () => {
    const traces = ensembleCorpus(3);
    const factories = [markov2ExpertFactory({ maxOrder: 2, smoothing: 0 }), temporalExpertFactory()];
    const experts = factories.map((f) => f(traces));
    const ensemble = createEnsemble(experts, { markov2: 0.5, temporal: 0.5 });
    const morning = ensemble.predict({ keys: ['S', 'A'], timestamp: localTime(3, 9) }, 2);
    expect(morning[0].action).toBe('B');
    expect(morning[0].expertProbabilities['temporal']).toBe(1);
    expect(morning[0].expertProbabilities['markov2']).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Calibration
// ---------------------------------------------------------------------------

describe('calibration — reliability binning + map', () => {
  it('reduces ECE for a deliberately overconfident expert (0.95 claimed, 50% right)', () => {
    const samples: CalibrationSample[] = [];
    for (let i = 0; i < 100; i++) samples.push({ predicted: 0.95, correct: i % 2 === 0 });

    const before = computeCalibration(samples, 10);
    expect(before.ece).toBeCloseTo(0.45, 10); // |0.95 - 0.50|, all mass in one bin

    const map = buildCalibrationMap(samples, 10);
    expect(map.eceBefore).toBeCloseTo(0.45, 10);
    expect(applyCalibration(map, 0.95)).toBe(0.5);

    const remapped = samples.map((s) => ({ predicted: applyCalibration(map, s.predicted), correct: s.correct }));
    const after = computeCalibration(remapped, 10);
    expect(after.ece).toBeLessThan(0.01);
    expect(after.ece).toBeLessThan(before.ece);
  });

  it('calibrateEnsemble fixes an overconfident pooled predictor end to end', () => {
    // One stubborn expert: always 99% sure the next action is B.
    // Reality alternates B / C, so it is right exactly half the time.
    const stubborn: ExpertFactory = () => ({
      name: 'stubborn',
      predict: () => ({ B: 0.99, C: 0.01 }),
    });
    const traces: Trace[] = [];
    for (let i = 0; i < 20; i++) {
      traces.push(seqTrace(['A', i % 2 === 0 ? 'B' : 'C'], T0 + i * 10_000));
    }
    const result = calibrateEnsemble(traces, [stubborn], { stubborn: 1 });
    console.log(
      `calibration: ECE before=${result.before.ece.toFixed(3)} after=${result.after.ece.toFixed(3)} ` +
        `over ${result.samples.length} samples`,
    );
    expect(result.samples.length).toBe(10);
    expect(result.before.ece).toBeGreaterThan(0.4);
    expect(result.after.ece).toBeLessThan(result.before.ece);
    expect(result.after.ece).toBeLessThan(0.05);
  });
});
