import { describe, expect, it } from 'vitest';
import {
  Brain,
  actionKey,
  detectDrift,
  ema,
  extractFrequentSequences,
  flagAnomalies,
  predictNext,
  rankParamSets,
  sma,
  suggestBestRegion,
  summarizeSession,
  trainMarkov,
  zScores,
  type Trace,
  type TraceEvent,
} from '../brain.js';

function ev(type: string, target: string, timestamp: number, url?: string): TraceEvent {
  return { type, target, timestamp, url };
}

/** Shared synthetic corpus used by the Markov / pattern tests. */
function corpus(): Trace[] {
  return [
    [
      ev('open', 'dashboard', 0),
      ev('click', 'accounts', 100),
      ev('click', 'connect', 200),
      ev('click', 'save', 300),
    ],
    [
      ev('open', 'dashboard', 0),
      ev('click', 'accounts', 100),
      ev('click', 'connect', 200),
      ev('click', 'cancel', 300),
    ],
    [
      ev('open', 'dashboard', 0),
      ev('click', 'accounts', 100),
      ev('click', 'disconnect', 200),
    ],
  ];
}

describe('actionKey', () => {
  it('uses type@target and falls back to the URL host', () => {
    expect(actionKey(ev('click', 'save', 0))).toBe('click@save');
    expect(actionKey({ type: 'navigate', timestamp: 0, url: 'https://x.com/a' })).toBe(
      'navigate@x.com',
    );
    expect(actionKey({ type: 'ping', timestamp: 0 })).toBe('ping');
  });
});

describe('Markov next-action prediction', () => {
  it('predicts hand-computed probabilities', () => {
    const model = trainMarkov(corpus());
    const preds = predictNext(model, 'click@accounts', 3);
    // From click@accounts: connect x2, disconnect x1 (of 3 exits).
    expect(preds).toHaveLength(2);
    expect(preds[0].action).toBe('click@connect');
    expect(preds[0].probability).toBeCloseTo(2 / 3, 10);
    expect(preds[1].action).toBe('click@disconnect');
    expect(preds[1].probability).toBeCloseTo(1 / 3, 10);
  });

  it('returns [] for an unseen state', () => {
    const model = trainMarkov(corpus());
    expect(predictNext(model, 'click@never-seen')).toEqual([]);
  });

  it('counts traces and events', () => {
    const model = trainMarkov(corpus());
    expect(model.traceCount).toBe(3);
    expect(model.eventCount).toBe(11);
  });
});

describe('frequent sequence extraction', () => {
  it('finds sequences with document-frequency support', () => {
    const patterns = extractFrequentSequences(corpus(), { minSupport: 2, maxLength: 2 });
    const bySeq = new Map(patterns.map((p) => [p.sequence.join('>'), p]));
    const openAccounts = bySeq.get('open@dashboard>click@accounts');
    expect(openAccounts?.support).toBe(3);
    expect(openAccounts?.supportRatio).toBe(1);
    const accountsConnect = bySeq.get('click@accounts>click@connect');
    expect(accountsConnect?.support).toBe(2);
    expect(accountsConnect?.count).toBe(2);
    // disconnect branch appears in only one trace -> below minSupport.
    expect(bySeq.has('click@accounts>click@disconnect')).toBe(false);
  });
});

describe('session summarization', () => {
  it('computes steps, dwell and platform switches', () => {
    const trace: Trace = [
      ev('open', 'a', 0, 'https://a.com/x'),
      ev('click', 'b', 1000, 'https://a.com/y'),
      ev('click', 'c', 3000, 'https://b.com/z'),
    ];
    const s = summarizeSession(trace);
    expect(s.steps).toBe(3);
    expect(s.durationMs).toBe(3000);
    expect(s.avgDwellMs).toBe(1500);
    expect(s.medianDwellMs).toBe(1500);
    expect(s.platformSwitches).toBe(1);
    expect(s.platforms).toEqual(['a.com', 'b.com']);
    expect(s.uniqueActions).toBe(3);
  });
});

describe('moving averages (hand-computed)', () => {
  it('sma', () => {
    expect(sma([1, 2, 3, 4], 2)).toEqual([1.5, 2.5, 3.5]);
    expect(sma([5], 3)).toEqual([]);
  });

  it('ema with alpha = 2/(period+1), seeded by the first value', () => {
    // period 2 -> alpha 2/3: ema = [2, 10/3, 46/9]
    const out = ema([2, 4, 6], 2);
    expect(out[0]).toBe(2);
    expect(out[1]).toBeCloseTo(10 / 3, 10);
    expect(out[2]).toBeCloseTo(46 / 9, 10);
    expect(ema([], 3)).toEqual([]);
  });
});

describe('z-score anomalies (hand-computed)', () => {
  it('zScores: mean 18, population std 16 for [10,10,10,10,50]', () => {
    const zs = zScores([10, 10, 10, 10, 50]);
    expect(zs[4]).toBeCloseTo(2, 10);
    expect(zs[0]).toBeCloseTo(-0.5, 10);
  });

  it('flagAnomalies flags only the outlier above threshold', () => {
    const flags = flagAnomalies([10, 10, 10, 10, 50], 1.5);
    expect(flags).toHaveLength(1);
    expect(flags[0].index).toBe(4);
    expect(flags[0].value).toBe(50);
  });

  it('constant input yields no anomalies', () => {
    expect(flagAnomalies([7, 7, 7], 1)).toEqual([]);
  });
});

describe('parameter-grid evaluation', () => {
  const runs = [
    { params: { a: 1 }, score: 10 },
    { params: { a: 1 }, score: 20 },
    { params: { a: 2 }, score: 12 },
  ];

  it('rankParamSets aggregates identical param sets by mean score', () => {
    const ranking = rankParamSets(runs);
    expect(ranking).toHaveLength(2);
    expect(ranking[0].params).toEqual({ a: 1 });
    expect(ranking[0].meanScore).toBe(15);
    expect(ranking[0].runs).toBe(2);
    expect(ranking[1].params).toEqual({ a: 2 });
    expect(ranking[1].meanScore).toBe(12);
  });

  it('suggestBestRegion locates the top region', () => {
    const region = suggestBestRegion(
      [
        { params: { x: 1 }, score: 100 },
        { params: { x: 2 }, score: 90 },
        { params: { x: 3 }, score: 10 },
        { params: { x: 4 }, score: 0 },
      ],
      0.5,
    );
    expect(region).not.toBeNull();
    expect(region!.bestParams).toEqual({ x: 1 });
    expect(region!.bestScore).toBe(100);
    expect(region!.topRunCount).toBe(2);
    expect(region!.numericRanges.x.min).toBe(1);
    expect(region!.numericRanges.x.max).toBe(2);
    // Score-weighted centroid is pulled hard toward x=1 (score 100 vs 90).
    expect(region!.numericRanges.x.centroid).toBeCloseTo(1, 1);
  });
});

describe('drift detection (hand-computed)', () => {
  it('flags a clear mean shift', () => {
    // baseline mean 10, recent mean 20, pooled sd = sqrt(2) -> drift ~7.07
    const d = detectDrift([8, 10, 12, 10], [18, 20, 22, 20], 1);
    expect(d.baselineMean).toBe(10);
    expect(d.recentMean).toBe(20);
    expect(d.meanShift).toBe(10);
    expect(d.pooledStdDev).toBeCloseTo(Math.SQRT2, 10);
    expect(d.driftScore).toBeCloseTo(10 / Math.SQRT2, 6);
    expect(d.drifted).toBe(true);
  });

  it('does not flag identical distributions', () => {
    const d = detectDrift([8, 10, 12, 10], [9, 10, 11, 10], 1);
    expect(d.drifted).toBe(false);
  });
});

describe('Brain facade', () => {
  it('learns, suggests, and round-trips through JSON', () => {
    const brain = new Brain();
    brain.learnFromTraces(corpus());
    const suggestions = brain.suggestNextActions(['click@accounts'], 2);
    expect(suggestions[0].action).toBe('click@connect');
    expect(suggestions[0].probability).toBeCloseTo(2 / 3, 10);
    expect(brain.getPatterns().length).toBeGreaterThan(0);

    const restored = Brain.fromJSON(brain.toJSON());
    const again = restored.suggestNextActions([ev('click', 'accounts', 0)], 1);
    expect(again[0].action).toBe('click@connect');
  });

  it('analyzeRuns ranks params, flags anomalies and detects drift', () => {
    const brain = new Brain();
    const runs = [
      ...Array.from({ length: 9 }, (_, i) => ({
        params: { a: 1 },
        score: 10,
        timestamp: i,
      })),
      { params: { a: 2 }, score: 50, timestamp: 9 },
    ];
    const analysis = brain.analyzeRuns(runs, { anomalyThreshold: 2 });
    expect(analysis.runCount).toBe(10);
    expect(analysis.bestParams).toEqual({ a: 2 });
    expect(analysis.anomalies.some((a) => a.value === 50)).toBe(true);
    expect(analysis.ranking[0].params).toEqual({ a: 2 });
  });
});
