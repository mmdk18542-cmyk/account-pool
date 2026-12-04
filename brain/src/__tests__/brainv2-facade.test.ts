import { describe, expect, it } from 'vitest';
import {
  Brain,
  BrainV2,
  NoneProvider,
  type AIEnrichment,
  type BrainAIProvider,
  type EnhanceInput,
  type ParamSpec,
  type Trace,
  type TraceEvent,
} from '../brain.js';

function ev(type: string, target: string, timestamp: number, url?: string): TraceEvent {
  return { type, target, timestamp, url };
}

const T0 = Date.UTC(2026, 0, 5, 9, 0, 0); // a Monday-ish 09:00 UTC -> tod=morning
const HOST = 'https://pool.example.com/app';

/**
 * Corpus with one obvious repeated workflow:
 *   open@dashboard -> click@accounts -> click@connect -> input@form -> click@save
 * repeated in 6 of 8 sessions (timestamps inside each trace increase).
 */
function workflowCorpus(): Trace[] {
  const traces: Trace[] = [];
  for (let s = 0; s < 6; s++) {
    const base = T0 + s * 3_600_000;
    traces.push([
      ev('open', 'dashboard', base, HOST),
      ev('click', 'accounts', base + 1_000, HOST),
      ev('click', 'connect', base + 2_000, HOST),
      ev('input', 'form', base + 3_000, HOST),
      ev('click', 'save', base + 4_000, HOST),
    ]);
  }
  traces.push([
    ev('open', 'dashboard', T0, HOST),
    ev('click', 'settings', T0 + 1_000, HOST),
    ev('click', 'logout', T0 + 2_000, HOST),
  ]);
  traces.push([
    ev('open', 'dashboard', T0, HOST),
    ev('click', 'accounts', T0 + 1_000, HOST),
    ev('click', 'disconnect', T0 + 2_000, HOST),
  ]);
  return traces;
}

describe('BrainV2 facade — v1 API preserved', () => {
  it('delegates v1 suggestions/patterns/analysis identically to Brain', () => {
    const traces = workflowCorpus();
    const v1 = new Brain();
    v1.learnFromTraces(traces);
    const v2 = new BrainV2();
    v2.learnFromTraces(traces);

    expect(v2.suggestNextActions(['click@accounts'], 3)).toEqual(
      v1.suggestNextActions(['click@accounts'], 3),
    );
    expect(v2.getPatterns()).toEqual(v1.getPatterns());
    expect(v2.getV1Model().version).toBe(1);
    expect(v2.getModel().version).toBe(2);
  });

  it('loads a v1 model (backward compatible) and keeps v1 answers', () => {
    const v1 = new Brain();
    v1.learnFromTraces(workflowCorpus());
    const upgraded = BrainV2.fromJSON(v1.toJSON());
    expect(upgraded.getModel().version).toBe(2);
    const s = upgraded.suggestNextActions(['click@accounts'], 1);
    expect(s[0].action).toBe('click@connect');
    // v2 layers start empty on an upgraded model — no crash, no fake data.
    expect(upgraded.getRules()).toEqual([]);
    expect(upgraded.automationCandidates()).toEqual([]);
  });

  it('round-trips a v2 model through JSON', () => {
    const v2 = new BrainV2();
    v2.learnFromTraces(workflowCorpus());
    const restored = BrainV2.fromJSON(v2.toJSON());
    expect(restored.suggestSmart(['open@dashboard', 'click@accounts'], 1)[0].action).toBe(
      'click@connect',
    );
    expect(restored.getRules().length).toBeGreaterThan(0);
  });
});

describe('BrainV2.suggestSmart', () => {
  it('merges markov2 + rules and explains every suggestion', () => {
    const brain = new BrainV2();
    brain.learnFromTraces(workflowCorpus());
    const out = brain.suggestSmart(['open@dashboard', 'click@accounts'], 3);
    expect(out.length).toBeGreaterThan(0);
    expect(out[0].action).toBe('click@connect');
    expect(out[0].probability).toBeCloseTo(6 / 7, 5);

    const sources = out[0].why.map((w) => w.source);
    expect(sources).toContain('markov-order-2');
    expect(sources).toContain('rule');
    const markovWhy = out[0].why.find((w) => w.source === 'markov-order-2')!;
    expect(markovWhy.count).toBe(6);
    expect(markovWhy.contextCount).toBe(7); // 6 workflow traces + 1 disconnect trace share the prefix
    expect(markovWhy.context).toEqual(['open@dashboard', 'click@accounts']);
    const ruleWhy = out[0].why.find((w) => w.source === 'rule')!;
    expect(ruleWhy.rule?.antecedent.join(',')).toContain('prev=click@accounts');
    expect(ruleWhy.description).toContain('click@connect');
    for (const s of out) expect(s.why.length).toBeGreaterThan(0);
  });
});

describe('BrainV2.automationCandidates', () => {
  it('surfaces the repeated workflow as the top macro candidate', () => {
    const brain = new BrainV2();
    brain.learnFromTraces(workflowCorpus());
    const candidates = brain.automationCandidates();
    expect(candidates.length).toBeGreaterThan(0);
    const top = candidates[0];
    expect(top.steps).toEqual([
      'open@dashboard',
      'click@accounts',
      'click@connect',
      'input@form',
      'click@save',
    ]);
    expect(top.frequency).toBe(6);
    expect(top.support).toBe(6);
    expect(top.score).toBe(6 * 5);
  });
});

describe('BrainV2.optimizeParams', () => {
  // True score: -(x-2)^2 - (y+1)^2 + 10, optimum (2, -1) -> 10.
  const space: ParamSpec[] = [
    { name: 'x', type: 'number', min: -5, max: 5 },
    { name: 'y', type: 'number', min: -5, max: 5 },
  ];
  const score = (x: number, y: number) => -((x - 2) ** 2) - (y + 1) ** 2 + 10;
  const runs = [
    { params: { x: 0, y: 0 }, score: score(0, 0) },
    { params: { x: 1, y: 0 }, score: score(1, 0) },
    { params: { x: 0, y: 1 }, score: score(0, 1) },
    { params: { x: -1, y: -1 }, score: score(-1, -1) },
    { params: { x: 3, y: 0 }, score: score(3, 0) },
  ];

  it('with a live objective, beats the best recorded run', () => {
    const brain = new BrainV2();
    const bestRecorded = Math.max(...runs.map((r) => r.score));
    const result = brain.optimizeParams(runs, space, {
      budget: 300,
      objective: (p) => score(p.x as number, p.y as number),
    });
    expect(result.scoreKind).toBe('evaluated');
    expect(result.bestScore).toBeGreaterThan(bestRecorded);
    expect(result.improvement).toBeGreaterThan(0);
    expect(Math.abs((result.bestParams.x as number) - 2)).toBeLessThan(0.1);
    expect(Math.abs((result.bestParams.y as number) + 1)).toBeLessThan(0.1);
  });

  it('in surrogate mode, still proposes an improvement (predicted)', () => {
    const brain = new BrainV2();
    const result = brain.optimizeParams(runs, space, { budget: 300 });
    expect(result.scoreKind).toBe('predicted');
    expect(result.startScore).toBeCloseTo(Math.max(...runs.map((r) => r.score)), 9);
  });
});

describe('BrainV2.analyzeRunsPro', () => {
  it('flags a planted anomaly robustly and reports EWMA/CUSUM/drift blocks', () => {
    const brain = new BrainV2();
    const baseScores = [9, 10, 11, 10, 9, 11, 10, 9, 11, 10, 10, 9, 11, 10];
    const runs = baseScores.map((score, i) => ({
      params: { a: 1 },
      score,
      timestamp: i,
    }));
    runs.push({ params: { a: 1 }, score: 50, timestamp: runs.length }); // planted outlier
    const pro = brain.analyzeRunsPro(runs);
    expect(pro.runCount).toBe(15);
    expect(pro.robustAnomalies.some((a) => a.value === 50)).toBe(true);
    const flag = pro.robustAnomalies.find((a) => a.value === 50)!;
    expect(flag.modifiedZScore).toBeGreaterThan(3.5);
    expect(pro.ewma.lambda).toBe(0.2);
    expect(Array.isArray(pro.ewma.outOfControlIndices)).toBe(true);
    expect(pro.cusum).not.toBeNull();
    expect(pro.robustDrift).not.toBeNull();
    // v1 fields still present.
    expect(pro.ranking.length).toBeGreaterThan(0);
  });
});

describe('BrainV2.enhance — optional AI advisor', () => {
  it('with NO provider, returns the core results unchanged (aiUsed false)', async () => {
    const brain = new BrainV2();
    brain.learnFromTraces(workflowCorpus());
    const out = await brain.enhance(['open@dashboard', 'click@accounts'], 3);
    expect(out.aiUsed).toBe(false);
    expect(out.summary).toBeUndefined();
    expect(out.suggestions[0].action).toBe('click@connect');
    expect(out.suggestions[0].probability).toBeCloseTo(6 / 7, 5);
    expect(out.suggestions.every((s) => s.explanation === undefined)).toBe(true);
    expect(out.patterns.every((p) => p.name === undefined)).toBe(true);
  });

  it('with NoneProvider explicitly set, behaves exactly like no provider', async () => {
    const brain = new BrainV2();
    brain.learnFromTraces(workflowCorpus());
    brain.setAIProvider(new NoneProvider());
    const out = await brain.enhance(['open@dashboard', 'click@accounts'], 3);
    expect(out.aiUsed).toBe(false);
  });

  it('with a stub provider, names/explanations appear and numbers do not move', async () => {
    const stub: BrainAIProvider = {
      id: 'stub',
      isConfigured: () => true,
      async enhanceSuggestions(input: EnhanceInput): Promise<AIEnrichment> {
        return {
          explanations: { 'click@connect': 'You connect right after opening accounts.' },
          patternNames: {
            [input.patterns[0].sequence.join(' -> ')]: 'Connect-and-save flow',
          },
          summary: 'Connecting is next.',
        };
      },
    };
    const brain = new BrainV2();
    brain.learnFromTraces(workflowCorpus());
    brain.setAIProvider(stub);
    const out = await brain.enhance(['open@dashboard', 'click@accounts'], 3);
    expect(out.aiUsed).toBe(true);
    expect(out.summary).toBe('Connecting is next.');
    const top = out.suggestions.find((s) => s.action === 'click@connect')!;
    expect(top.explanation).toBe('You connect right after opening accounts.');
    expect(top.probability).toBeCloseTo(6 / 7, 5); // deterministic number untouched
    expect(out.patterns.some((p) => p.name === 'Connect-and-save flow')).toBe(true);
  });

  it('a throwing provider degrades gracefully to core results', async () => {
    const bad: BrainAIProvider = {
      id: 'bad',
      isConfigured: () => true,
      async enhanceSuggestions(): Promise<AIEnrichment | null> {
        throw new Error('boom');
      },
    };
    const brain = new BrainV2();
    brain.learnFromTraces(workflowCorpus());
    brain.setAIProvider(bad);
    const out = await brain.enhance(['open@dashboard', 'click@accounts'], 3);
    expect(out.aiUsed).toBe(false);
    expect(out.suggestions[0].action).toBe('click@connect');
  });
});
