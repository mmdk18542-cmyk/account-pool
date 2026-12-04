import { describe, expect, it } from 'vitest';
import {
  buildStepGapModel,
  planWorkflowCompletion,
  type StepGapModel,
} from '../planner.js';
import {
  OnlineMarkov2,
  autoTune,
  evaluatePredictor,
  markov2PredictorFactory,
  mostFrequentBaselineFactory,
} from '../selfTuning.js';
import { trainMarkov2FromSequences } from '../markov2.js';
import type { FrequentSequence, Trace, TraceEvent } from '../patterns.js';
import type { AutomationCandidate } from '../workflowGraph.js';

// ---------------------------------------------------------------------------
// Helpers — an event whose type IS the action key (no target/url, so
// actionKey(event) === event.type).
// ---------------------------------------------------------------------------

const ev = (type: string, timestamp: number): TraceEvent => ({ type, timestamp });

function seqTrace(keys: string[], start: number, stepMs = 1000): Trace {
  return keys.map((k, i) => ev(k, start + i * stepMs));
}

function gapTrace(keys: string[], start: number, gaps: number[]): Trace {
  const out: Trace = [ev(keys[0], start)];
  let t = start;
  for (let i = 1; i < keys.length; i++) {
    t += gaps[i - 1];
    out.push(ev(keys[i], t));
  }
  return out;
}

const DAY = 86_400_000;
const T0 = 1_700_000_000_000;

// ---------------------------------------------------------------------------
// planner — prefix matching
// ---------------------------------------------------------------------------

describe('planner: exact prefix match', () => {
  const workflows: FrequentSequence[] = [
    { sequence: ['open', 'login', 'search', 'pay'], support: 5, count: 8, supportRatio: 0.5 },
  ];

  it('returns the correct remaining steps and completion %', () => {
    const plans = planWorkflowCompletion(['open', 'login'], { workflows });
    expect(plans).toHaveLength(1);
    const plan = plans[0];
    expect(plan.workflow).toEqual(['open', 'login', 'search', 'pay']);
    expect(plan.matchMode).toBe('prefix');
    expect(plan.matchQuality).toBe(1);
    expect(plan.matchedSteps).toBe(2);
    expect(plan.completionRatio).toBeCloseTo(0.5, 10);
    expect(plan.completionPercent).toBeCloseTo(50, 10);
    expect(plan.remainingSteps).toEqual(['search', 'pay']);
    expect(plan.nextStep).toBe('search');
    expect(plan.support).toBe(5);
    // No traces supplied -> follow-through and time estimates degrade to null.
    expect(plan.nextStepFollowThroughRate).toBeNull();
    expect(plan.estimatedRemainingMs).toBeNull();
  });

  it('a fully completed workflow has nothing remaining', () => {
    const plans = planWorkflowCompletion(['open', 'login', 'search', 'pay'], { workflows });
    expect(plans).toHaveLength(1);
    expect(plans[0].completionRatio).toBe(1);
    expect(plans[0].remainingSteps).toEqual([]);
    expect(plans[0].nextStep).toBeNull();
    expect(plans[0].estimatedRemainingMs).toBe(0);
  });

  it('an empty partial sequence matches nothing', () => {
    expect(planWorkflowCompletion([], { workflows })).toEqual([]);
  });

  it('a partial sequence that starts differently matches nothing', () => {
    expect(planWorkflowCompletion(['logout', 'login'], { workflows })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// planner — gap-tolerant subsequence matching
// ---------------------------------------------------------------------------

describe('planner: gap-tolerant subsequence match', () => {
  const workflows: FrequentSequence[] = [
    {
      sequence: ['open', 'login', 'search', 'filter', 'pay'],
      support: 4,
      count: 6,
      supportRatio: 0.4,
    },
  ];

  it('matches with gaps, reports quality < 1 and the steps after the last match', () => {
    // 'open' matches step 0, 'search' matches step 2 (skipping 'login').
    const plans = planWorkflowCompletion(['open', 'search'], { workflows });
    expect(plans).toHaveLength(1);
    const plan = plans[0];
    expect(plan.matchMode).toBe('subsequence');
    expect(plan.matchedSteps).toBe(3); // consumed open, login, search
    expect(plan.matchQuality).toBeCloseTo(2 / 3, 10);
    expect(plan.completionRatio).toBeCloseTo(3 / 5, 10);
    expect(plan.remainingSteps).toEqual(['filter', 'pay']);
    expect(plan.nextStep).toBe('filter');
  });

  it("mode 'prefix' rejects the gapped match", () => {
    expect(planWorkflowCompletion(['open', 'search'], { workflows }, { mode: 'prefix' })).toEqual(
      [],
    );
  });

  it("mode 'subsequence' still accepts an exact prefix (as a zero-gap subsequence)", () => {
    const plans = planWorkflowCompletion(['open', 'login'], { workflows }, { mode: 'subsequence' });
    expect(plans).toHaveLength(1);
    expect(plans[0].matchQuality).toBe(1);
    expect(plans[0].remainingSteps).toEqual(['search', 'filter', 'pay']);
  });

  it('out-of-order partial steps do not match', () => {
    expect(planWorkflowCompletion(['search', 'open'], { workflows })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// planner — follow-through rates + remaining-time estimates from traces
// ---------------------------------------------------------------------------

describe('planner: follow-through and time estimates from source traces', () => {
  // 4 full A->B->C sessions (gaps 2000ms, then 4000ms) + 1 session A->X.
  const traces: Trace[] = [
    ...[0, 1, 2, 3].map((i) => gapTrace(['A', 'B', 'C'], T0 + i * 100_000, [2000, 4000])),
    gapTrace(['A', 'X'], T0 + 4 * 100_000, [2000]),
  ];
  const workflows: AutomationCandidate[] = [
    { steps: ['A', 'B', 'C'], length: 3, frequency: 4, support: 4, supportRatio: 0.8, score: 12 },
  ];

  it('follow-through = graph edge share of the last matched step', () => {
    const plans = planWorkflowCompletion(['A'], { workflows, traces });
    expect(plans).toHaveLength(1);
    // After A: 4x -> B, 1x -> X, so B's follow-through rate is 4/5.
    expect(plans[0].nextStep).toBe('B');
    expect(plans[0].nextStepFollowThroughRate).toBeCloseTo(4 / 5, 10);
  });

  it('estimated remaining time sums the median gaps after each preceding step', () => {
    const plans = planWorkflowCompletion(['A'], { workflows, traces });
    // gap after A = 2000 (median), gap after B = 4000 (median) -> 6000.
    expect(plans[0].estimatedRemainingMs).toBe(6000);
    const later = planWorkflowCompletion(['A', 'B'], { workflows, traces });
    expect(later[0].estimatedRemainingMs).toBe(4000);
    expect(later[0].nextStepFollowThroughRate).toBe(1); // B always -> C here
  });

  it('buildStepGapModel reports per-step medians and a global default', () => {
    const model: StepGapModel = buildStepGapModel(traces);
    expect(model.medianGapAfterMs['A']).toBe(2000);
    expect(model.medianGapAfterMs['B']).toBe(4000);
    expect(model.gapCount).toBe(9); // 4 sessions x 2 gaps + 1 session x 1 gap
    expect(model.defaultMedianGapMs).toBe(2000); // gaps: 2000 x5, 4000 x4
  });

  it('a caller-supplied gap model is used as-is', () => {
    const gapModel: StepGapModel = {
      medianGapAfterMs: { A: 500, B: 700 },
      defaultMedianGapMs: 100,
      gapCount: 2,
    };
    const plans = planWorkflowCompletion(['A'], { workflows, gapModel });
    expect(plans[0].estimatedRemainingMs).toBe(1200);
    // ...but without traces there is still no follow-through rate.
    expect(plans[0].nextStepFollowThroughRate).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// planner — ranking + mining from traces
// ---------------------------------------------------------------------------

describe('planner: ranking and trace mining', () => {
  it('ranks by completion ratio first, then support', () => {
    const workflows: FrequentSequence[] = [
      { sequence: ['open', 'a', 'b'], support: 2, count: 2, supportRatio: 0.2 },
      { sequence: ['open', 'x'], support: 9, count: 9, supportRatio: 0.9 },
      { sequence: ['open', 'y'], support: 3, count: 3, supportRatio: 0.3 },
    ];
    const plans = planWorkflowCompletion(['open'], { workflows });
    expect(plans.map((p) => p.workflow)).toEqual([
      ['open', 'x'], // completion 1/2, support 9
      ['open', 'y'], // completion 1/2, support 3
      ['open', 'a', 'b'], // completion 1/3
    ]);
  });

  it('mines workflows from traces when none are supplied', () => {
    const traces = [0, 1, 2].map((i) => seqTrace(['A', 'B', 'C'], T0 + i * 100_000));
    const plans = planWorkflowCompletion(['A', 'B'], { traces });
    expect(plans.length).toBeGreaterThan(0);
    expect(plans[0].workflow).toEqual(['A', 'B']); // the finished pattern, completion 1
    const inProgress = plans.find((p) => p.workflow.join() === 'A,B,C');
    expect(inProgress).toBeDefined();
    expect(inProgress!.remainingSteps).toEqual(['C']);
    expect(inProgress!.completionRatio).toBeCloseTo(2 / 3, 10);
  });
});

// ---------------------------------------------------------------------------
// selfTuning — walk-forward evaluation beats the naive baseline
// ---------------------------------------------------------------------------

describe('selfTuning: walk-forward evaluation', () => {
  // 12 identical sessions: every action appears once per session, so the
  // unigram baseline has nothing to grab onto, while the transitions are
  // perfectly learnable.
  const KEYS = ['open', 'login', 'search', 'view', 'pay', 'close'];
  const corpus: Trace[] = Array.from({ length: 12 }, (_, i) =>
    seqTrace(KEYS, T0 + i * 60_000),
  );

  it('markov2 beats the most-frequent baseline, with no leakage (strict split)', () => {
    const markov = evaluatePredictor(corpus, markov2PredictorFactory({ maxOrder: 2, smoothing: 0 }));
    const baseline = evaluatePredictor(corpus, mostFrequentBaselineFactory);

    // Split: 6 train / 6 test sessions, 5 predictable steps per session.
    expect(markov.trainSessions).toBe(6);
    expect(markov.testSessions).toBe(6);
    expect(markov.predictions).toBe(30);

    // The transitions are deterministic -> perfect scores.
    expect(markov.hitRateAt1).toBe(1);
    expect(markov.hitRateAt3).toBe(1);
    expect(markov.mrr).toBe(1);

    // The baseline can only win when the target happens to be the global
    // most-frequent action ('close', alphabetically first among equals).
    expect(baseline.hitRateAt1).toBeCloseTo(6 / 30, 10);
    expect(baseline.mrr).toBeLessThan(markov.mrr);
    expect(baseline.hitRateAt1).toBeLessThan(markov.hitRateAt1);
  });

  it('returns zeros for a corpus too small to split', () => {
    const result = evaluatePredictor([seqTrace(['A', 'B'], T0)], mostFrequentBaselineFactory);
    expect(result.predictions).toBe(0);
    expect(result.mrr).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// selfTuning — autoTune finds the order the pattern needs
// ---------------------------------------------------------------------------

describe('selfTuning: autoTune', () => {
  // A B -> C but X B -> D: after B alone the next step is a coin flip;
  // only the order-2 context (A,B) vs (X,B) disambiguates.
  const corpus: Trace[] = Array.from({ length: 20 }, (_, i) =>
    seqTrace(i % 2 === 0 ? ['A', 'B', 'C'] : ['X', 'B', 'D'], T0 + i * 60_000),
  );

  it('picks order >= 2 on a corpus whose pattern needs order 2', () => {
    const result = autoTune(corpus);
    expect(result.configsTotal).toBe(36); // 3 orders x 4 smoothings x 3 blends
    expect(result.configsEvaluated).toBe(36);
    expect(result.truncated).toBe(false);
    expect(result.leaderboard).toHaveLength(36);
    expect(result.bestConfig.maxOrder).toBeGreaterThanOrEqual(2);
    expect(result.bestMetrics.mrr).toBe(1);
    // Every order-1 config is stuck with the B -> C/D coin flip.
    const order1 = result.leaderboard.filter((e) => e.config.maxOrder === 1);
    expect(order1.length).toBe(12);
    for (const entry of order1) expect(entry.metrics.mrr).toBeLessThan(1);
    // The leaderboard is sorted by MRR, best first, and reproducible.
    expect(result.leaderboard[0].config).toEqual(result.bestConfig);
    const again = autoTune(corpus);
    expect(again.leaderboard).toEqual(result.leaderboard);
  });

  it('respects the configuration budget and reports truncation', () => {
    const result = autoTune(corpus, { maxConfigs: 5 });
    expect(result.configsTotal).toBe(36);
    expect(result.configsEvaluated).toBe(5);
    expect(result.truncated).toBe(true);
    expect(result.leaderboard).toHaveLength(5);
  });
});

// ---------------------------------------------------------------------------
// selfTuning — online updates: incremental == batch, decay down-weights
// ---------------------------------------------------------------------------

describe('selfTuning: OnlineMarkov2', () => {
  it('incremental adds produce exactly the batch-retrain counts', () => {
    const seqs1 = [
      ['A', 'B', 'C'],
      ['A', 'B', 'D'],
    ];
    const seqs2 = [
      ['X', 'B', 'C'],
      ['A', 'B', 'C'],
    ];
    const online = new OnlineMarkov2({ maxOrder: 2, now: T0 });
    online.addSequences(seqs1, T0);
    online.addSequences(seqs2, T0 + 1000);

    const batch = trainMarkov2FromSequences([...seqs1, ...seqs2], { maxOrder: 2 });
    const model = online.getModel();
    expect(model.counts).toEqual(batch.counts);
    expect(model.contextTotals).toEqual(batch.contextTotals);
    expect(model.unigram).toEqual(batch.unigram);
    expect(model.totalTokens).toBe(batch.totalTokens);
    expect(model.traceCount).toBe(batch.traceCount);
  });

  it('decay halves old evidence after one half-life and shifts predictions', () => {
    const online = new OnlineMarkov2({ maxOrder: 1, now: T0 });
    online.addSequences(
      Array.from({ length: 8 }, () => ['A', 'B']),
      T0,
    );
    expect(online.getModel().counts['1']['A']['B']).toBe(8);

    online.applyDecay(10, T0 + 10 * DAY); // exactly one half-life later
    expect(online.getModel().counts['1']['A']['B']).toBeCloseTo(4, 10);
    expect(online.getModel().unigram['B']).toBeCloseTo(4, 10);

    // Fresh evidence for a competing continuation, added at decay time:
    // decayed B (4) vs fresh C (4) -> a coin flip. Without decay B would
    // have kept 8 counts and won 2:1.
    online.addSequences(
      Array.from({ length: 4 }, () => ['A', 'C']),
      T0 + 10 * DAY,
    );
    const preds = online.predict(['A'], 2);
    expect(preds.map((p) => p.action).sort()).toEqual(['B', 'C']);
    for (const p of preds) expect(p.probability).toBeCloseTo(0.5, 10);
    expect(online.getModel().counts['1']['A']['B']).toBeCloseTo(4, 10);
    expect(online.getModel().counts['1']['A']['C']).toBe(4);
  });

  it('state survives a serialize/restore round-trip', () => {
    const online = new OnlineMarkov2({ maxOrder: 2, now: T0 });
    online.addSequences([['A', 'B', 'C']], T0);
    const restored = OnlineMarkov2.fromState(online.getState());
    expect(restored.getModel()).toEqual(online.getModel());
    expect(restored.predict(['A', 'B'], 1)[0].action).toBe('C');
  });
});
