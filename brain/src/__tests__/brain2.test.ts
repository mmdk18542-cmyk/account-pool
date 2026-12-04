import { describe, expect, it } from 'vitest';
import {
  buildRuleSamples,
  buildWorkflowGraph,
  cusum,
  cusumDetect,
  deserializeMarkov2,
  entryExitStats,
  ewma,
  ewmaControlChart,
  featuresForContext,
  findAutomationCandidates,
  findBottlenecks,
  findLoops,
  flagRobustAnomalies,
  matchAssociationRules,
  medianAbsoluteDeviation,
  mineAssociationRules,
  modifiedZScores,
  predictNextMarkov2,
  robustDrift,
  serializeMarkov2,
  timeOfDayBucket,
  trainMarkov2FromSequences,
  type Trace,
  type TraceEvent,
} from '../brain.js';

// ---------------------------------------------------------------------------
// markov2 — higher-order Markov with backoff + smoothing
//
// Corpus:  A B C / A B C / A B D / X B C
//   order-2: [A,B] -> C x2, D x1 (total 3);  [X,B] -> C x1
//   order-1: B -> C x3, D x1 (total 4)
//   unigram: A x3, B x4, C x3, D x1, X x1 (total 12, vocab 5)
// ---------------------------------------------------------------------------

const SEQS = [
  ['A', 'B', 'C'],
  ['A', 'B', 'C'],
  ['A', 'B', 'D'],
  ['X', 'B', 'C'],
];

describe('markov2 (higher-order, backoff, smoothing)', () => {
  it('uses order-2 counts when the order-2 context was seen', () => {
    const model = trainMarkov2FromSequences(SEQS, { maxOrder: 2 });
    const preds = predictNextMarkov2(model, ['A', 'B'], 3);
    expect(preds).toHaveLength(2);
    expect(preds[0].action).toBe('C');
    expect(preds[0].probability).toBeCloseTo(2 / 3, 10);
    expect(preds[0].explanation.order).toBe(2);
    expect(preds[0].explanation.context).toEqual(['A', 'B']);
    expect(preds[0].explanation.contextCount).toBe(3);
    expect(preds[0].explanation.count).toBe(2);
    expect(preds[1].action).toBe('D');
    expect(preds[1].probability).toBeCloseTo(1 / 3, 10);
  });

  it('backs off to order 1 when the order-2 context is unseen', () => {
    const model = trainMarkov2FromSequences(SEQS, { maxOrder: 2 });
    const preds = predictNextMarkov2(model, ['Z', 'B'], 3);
    expect(preds[0].action).toBe('C');
    expect(preds[0].probability).toBeCloseTo(3 / 4, 10);
    expect(preds[0].explanation.order).toBe(1);
    expect(preds[0].explanation.context).toEqual(['B']);
    expect(preds[1].probability).toBeCloseTo(1 / 4, 10);
  });

  it('backs off to the unigram distribution when no order matches', () => {
    const model = trainMarkov2FromSequences(SEQS, { maxOrder: 2 });
    const preds = predictNextMarkov2(model, ['Q'], 3);
    expect(preds[0].action).toBe('B');
    expect(preds[0].probability).toBeCloseTo(4 / 12, 10);
    expect(preds[0].explanation.order).toBe(0);
  });

  it('order-3 model prefers the longest matching context', () => {
    const model = trainMarkov2FromSequences(
      [
        ['A', 'B', 'C', 'D'],
        ['A', 'B', 'C', 'D'],
        ['X', 'B', 'C', 'E'],
      ],
      { maxOrder: 3 },
    );
    const preds = predictNextMarkov2(model, ['A', 'B', 'C'], 2);
    expect(preds[0].action).toBe('D');
    expect(preds[0].probability).toBe(1);
    expect(preds[0].explanation.order).toBe(3);
    // [Y,B,C] unseen at order 3 -> order 2 [B,C]: D x2, E x1.
    const backed = predictNextMarkov2(model, ['Y', 'B', 'C'], 2);
    expect(backed[0].explanation.order).toBe(2);
    expect(backed[0].probability).toBeCloseTo(2 / 3, 10);
  });

  it('add-k smoothing spreads probability over the full vocabulary', () => {
    const model = trainMarkov2FromSequences(SEQS, { maxOrder: 2, smoothing: 1 });
    const preds = predictNextMarkov2(model, ['A', 'B'], 5);
    expect(preds).toHaveLength(5);
    // (count + 1) / (3 + 1*5): C = 3/8, D = 2/8, A/B/X = 1/8 each.
    const byAction = new Map(preds.map((p) => [p.action, p.probability]));
    expect(byAction.get('C')).toBeCloseTo(3 / 8, 10);
    expect(byAction.get('D')).toBeCloseTo(2 / 8, 10);
    expect(byAction.get('A')).toBeCloseTo(1 / 8, 10);
    const sum = preds.reduce((a, p) => a + p.probability, 0);
    expect(sum).toBeCloseTo(1, 10);
  });

  it('rejects orders outside 1..3 and round-trips through JSON', () => {
    expect(() => trainMarkov2FromSequences(SEQS, { maxOrder: 4 })).toThrow(RangeError);
    expect(() => trainMarkov2FromSequences(SEQS, { maxOrder: 0 })).toThrow(RangeError);
    const model = trainMarkov2FromSequences(SEQS, { maxOrder: 2 });
    const restored = deserializeMarkov2(serializeMarkov2(model));
    const preds = predictNextMarkov2(restored, ['A', 'B'], 1);
    expect(preds[0].action).toBe('C');
    expect(preds[0].probability).toBeCloseTo(2 / 3, 10);
  });
});

// ---------------------------------------------------------------------------
// rules — association-rule mining
//
// All events on shop.com at 09:xx UTC (tod=morning). Traces:
//   open@home -> click@buy -> click@pay        (x2)
//   open@home -> click@buy -> click@browse
//   open@home -> click@search -> click@browse
// 8 samples. {prev=click@buy} -> click@pay: sup 2/3 antecedent, conf 2/3,
// P(pay) = 2/8 -> lift = (2/3)/(1/4) = 8/3.
// {prev=open@home} -> click@buy: conf 3/4, P(buy) = 3/8 -> lift 2.
// {host=shop.com} -> click@buy: conf 3/8 < 0.5 -> filtered out.
// ---------------------------------------------------------------------------

const T0 = Date.UTC(2026, 0, 5, 9, 0, 0); // 09:00 UTC -> morning
const SHOP = 'https://shop.com/page';

function ev(type: string, target: string, minute: number, url: string = SHOP): TraceEvent {
  return { type, target, timestamp: T0 + minute * 60_000, url };
}

function shopTraces(): Trace[] {
  const buyPay: Trace = [ev('open', 'home', 0), ev('click', 'buy', 1), ev('click', 'pay', 2)];
  return [
    buyPay,
    [ev('open', 'home', 10), ev('click', 'buy', 11), ev('click', 'pay', 12)],
    [ev('open', 'home', 20), ev('click', 'buy', 21), ev('click', 'browse', 22)],
    [ev('open', 'home', 30), ev('click', 'search', 31), ev('click', 'browse', 32)],
  ];
}

describe('association rules', () => {
  it('buckets time of day and builds context features', () => {
    expect(timeOfDayBucket(Date.UTC(2026, 0, 5, 3))).toBe('night');
    expect(timeOfDayBucket(T0)).toBe('morning');
    expect(timeOfDayBucket(Date.UTC(2026, 0, 5, 15))).toBe('afternoon');
    expect(timeOfDayBucket(Date.UTC(2026, 0, 5, 21))).toBe('evening');
    expect(
      featuresForContext({ prevAction: 'click@buy', host: 'shop.com', timestamp: T0, isFirst: true }),
    ).toEqual(['prev=click@buy', 'host=shop.com', 'tod=morning', 'pos=first']);
  });

  it('builds one sample per transition with the next action as consequent', () => {
    const samples = buildRuleSamples(shopTraces());
    expect(samples).toHaveLength(8);
    expect(samples[0].consequent).toBe('click@buy');
    expect(samples[0].features).toContain('pos=first');
    expect(samples[1].consequent).toBe('click@pay');
    expect(samples[1].features).toContain('prev=click@buy');
  });

  it('mines a rule with hand-computed support, confidence and lift', () => {
    const rules = mineAssociationRules(buildRuleSamples(shopTraces()), {
      minSupport: 2,
      minConfidence: 0.5,
      minLift: 1,
    });
    const rule = rules.find(
      (r) => r.antecedent.length === 1 && r.antecedent[0] === 'prev=click@buy' && r.consequent === 'click@pay',
    );
    expect(rule).toBeDefined();
    expect(rule!.support).toBe(2);
    expect(rule!.antecedentSupport).toBe(3);
    expect(rule!.consequentSupport).toBe(2);
    expect(rule!.confidence).toBeCloseTo(2 / 3, 10);
    expect(rule!.lift).toBeCloseTo(8 / 3, 10);
    expect(rule!.score).toBeCloseTo(16 / 9, 10);

    const homeRule = rules.find(
      (r) => r.antecedent.length === 1 && r.antecedent[0] === 'prev=open@home' && r.consequent === 'click@buy',
    );
    expect(homeRule!.confidence).toBeCloseTo(3 / 4, 10);
    expect(homeRule!.lift).toBeCloseTo(2, 10);

    // host alone predicts buy with conf 3/8 < 0.5 -> must be filtered out.
    expect(
      rules.some((r) => r.antecedent.length === 1 && r.antecedent[0] === 'host=shop.com'),
    ).toBe(false);
  });

  it('matcher fires only rules whose antecedent fits the context, ranked by lift*confidence', () => {
    const rules = mineAssociationRules(buildRuleSamples(shopTraces()), {
      minSupport: 2,
      minConfidence: 0.5,
      minLift: 1,
    });
    const fired = matchAssociationRules(rules, {
      prevAction: 'click@buy',
      host: 'shop.com',
      timestamp: T0,
    });
    expect(fired.length).toBeGreaterThan(0);
    expect(fired[0].consequent).toBe('click@pay');
    expect(fired[0].confidence).toBeCloseTo(2 / 3, 10);
    // A context with a different preceding action fires different rules.
    const other = matchAssociationRules(rules, {
      prevAction: 'click@search',
      host: 'shop.com',
      timestamp: T0,
    });
    expect(other.every((r) => r.consequent !== 'click@pay')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// workflowGraph
//
// Main flow x3: login -(1s)-> search -(5s)-> open -(1s)-> pay
// Loop flow x2: view -> edit -> view -> edit -> view (100ms gaps)
// ---------------------------------------------------------------------------

function graphTraces(): { main: Trace[]; all: Trace[] } {
  const main: Trace[] = [0, 1, 2].map((n) => {
    const base = n * 100_000;
    return [
      { type: 'act', target: 'login', timestamp: base },
      { type: 'act', target: 'search', timestamp: base + 1_000 },
      { type: 'act', target: 'open', timestamp: base + 6_000 },
      { type: 'act', target: 'pay', timestamp: base + 7_000 },
    ];
  });
  const loops: Trace[] = [0, 1].map((n) => {
    const base = 500_000 + n * 100_000;
    return ['view', 'edit', 'view', 'edit', 'view'].map((target, i) => ({
      type: 'act',
      target,
      timestamp: base + i * 100,
    }));
  });
  return { main, all: [...main, ...loops] };
}

describe('workflow graph', () => {
  it('finds the bottleneck node by total dwell', () => {
    const { all } = graphTraces();
    const graph = buildWorkflowGraph(all);
    const bottlenecks = findBottlenecks(graph, 3);
    // search -> open gap is 5000ms, x3 traces = 15000ms total dwell.
    expect(bottlenecks[0].action).toBe('act@search');
    expect(bottlenecks[0].totalDwellMs).toBe(15_000);
    expect(bottlenecks[0].avgDwellMs).toBe(5_000);
    expect(graph.edges['act@search']['act@open'].count).toBe(3);
  });

  it('detects the repeated view<->edit loop', () => {
    const { all } = graphTraces();
    const loops = findLoops(buildWorkflowGraph(all));
    expect(loops).toHaveLength(1);
    expect(loops[0].sequence).toEqual(['act@edit', 'act@view', 'act@edit']);
    // view->edit and edit->view each occur 2x per loop trace, 2 traces.
    expect(loops[0].count).toBe(4);
    expect(loops[0].forwardCount).toBe(4);
    expect(loops[0].backCount).toBe(4);
  });

  it('ranks automation candidates by frequency * length with a ready step list', () => {
    const { main } = graphTraces();
    const candidates = findAutomationCandidates(main, {
      minLength: 3,
      minFrequency: 3,
    });
    expect(candidates[0].steps).toEqual(['act@login', 'act@search', 'act@open', 'act@pay']);
    expect(candidates[0].frequency).toBe(3);
    expect(candidates[0].length).toBe(4);
    expect(candidates[0].score).toBe(12);
    expect(candidates[1].steps).toEqual(['act@login', 'act@search', 'act@open']);
    expect(candidates[1].score).toBe(9);
  });

  it('reports entry and exit action stats', () => {
    const { all } = graphTraces();
    const stats = entryExitStats(buildWorkflowGraph(all));
    expect(stats.entries[0]).toEqual({ action: 'act@login', count: 3 });
    expect(stats.exits[0]).toEqual({ action: 'act@pay', count: 3 });
  });
});

// ---------------------------------------------------------------------------
// robustStats
// ---------------------------------------------------------------------------

describe('robust stats (MAD / EWMA / CUSUM)', () => {
  it('MAD and modified z-scores match hand computation on [1,2,3,4,100]', () => {
    // median 3; |dev| = [2,1,0,1,97] -> MAD = 1.
    expect(medianAbsoluteDeviation([1, 2, 3, 4, 100])).toBe(1);
    const zs = modifiedZScores([1, 2, 3, 4, 100]);
    expect(zs[4]).toBeCloseTo(0.6745 * 97, 10);
    expect(zs[0]).toBeCloseTo(-0.6745 * 2, 10);
    const flags = flagRobustAnomalies([1, 2, 3, 4, 100], 3.5);
    expect(flags).toHaveLength(1);
    expect(flags[0].index).toBe(4);
    expect(flags[0].value).toBe(100);
  });

  it('ewma with lambda 0.5 matches hand computation', () => {
    // seed 10; z2 = .5*12 + .5*10 = 11; z3 = .5*14 + .5*11 = 12.5
    expect(ewma([10, 12, 14], 0.5)).toEqual([10, 11, 12.5]);
    expect(ewma([], 0.5)).toEqual([]);
  });

  it('EWMA control chart flags the sustained jump but not the in-control points', () => {
    const chart = ewmaControlChart([10, 10, 10, 10, 30], {
      lambda: 0.5,
      L: 3,
      mu0: 10,
      sigma: 1,
    });
    // Step 1 (i=1): sqrt((0.5/1.5) * (1 - 0.5^2)) = sqrt(1/4) = 0.5 -> UCL 11.5.
    expect(chart[0].ucl).toBeCloseTo(11.5, 10);
    expect(chart[0].lcl).toBeCloseTo(8.5, 10);
    expect(chart.slice(0, 4).every((p) => !p.outOfControl)).toBe(true);
    // After the 30: EWMA = .5*30 + .5*10 = 20, far above the ~11.73 limit.
    expect(chart[4].ewma).toBe(20);
    expect(chart[4].outOfControl).toBe(true);
  });

  it('CUSUM detects an obvious upward shift at the first shifted point', () => {
    const result = cusum([10, 10, 10, 10, 10, 20, 20, 20, 20, 20], {
      target: 10,
      allowance: 1,
      threshold: 4,
    });
    expect(result.plus.slice(0, 5)).toEqual([0, 0, 0, 0, 0]);
    // First 20: S+ = 0 + (20 - 10 - 1) = 9 > 4 -> signal at index 5.
    expect(result.plus[5]).toBe(9);
    expect(result.signalIndex).toBe(5);
    expect(result.direction).toBe('up');
    expect(cusumDetect([10, 10, 10], { target: 10, allowance: 1, threshold: 4 })).toBe(false);
  });

  it('CUSUM detects a downward shift', () => {
    const result = cusum([10, 10, 0], { target: 10, allowance: 1, threshold: 4 });
    // S- at the 0: min(0, 0 + (0 - 10 + 1)) = -9 < -4.
    expect(result.minus[2]).toBe(-9);
    expect(result.signalIndex).toBe(2);
    expect(result.direction).toBe('down');
  });

  it('robust drift: median shift normalised by pooled MAD', () => {
    // Combined [8,10,10,12,18,20,20,22]: median 15, |dev| median = 5.
    const d = robustDrift([8, 10, 12, 10], [18, 20, 22, 20], 1);
    expect(d.baselineMedian).toBe(10);
    expect(d.recentMedian).toBe(20);
    expect(d.medianShift).toBe(10);
    expect(d.pooledMad).toBe(5);
    expect(d.robustScore).toBeCloseTo(10 / (1.4826 * 5), 6);
    expect(d.drifted).toBe(true);
    const none = robustDrift([8, 10, 12, 10], [9, 10, 11, 10], 1);
    expect(none.drifted).toBe(false);
  });
});
