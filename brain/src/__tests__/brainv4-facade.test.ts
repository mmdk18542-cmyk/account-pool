/**
 * brainv4-facade.test.ts — BrainV4 composition tests: the Hedge-weighted
 * calibrated ensemble (and its honest fallback), the session guard, the
 * per-platform brains, macro execution through the facade (approval gate
 * + trust feedback), server publishing with an in-memory client, the
 * insights digest with deltas, and the v1/v2/v3 -> v4 model upgrades.
 *
 * Corpus: the established v3 corpus (morning/evening mail + workflow W).
 */
import { describe, expect, it } from 'vitest';
import {
  BrainV3,
  BrainV4,
  ExecutionRefusedError,
  evaluateEnsemble,
  type ActionDriver,
  type BrainServerClient,
  type Trace,
} from '../brain.js';

const at = (day: number, hour: number, minute = 0): number =>
  new Date(2026, 0, day, hour, minute, 0).getTime();

function session(
  day: number,
  hour: number,
  host: string,
  steps: Array<[string, string]>,
  gapMs: number,
  minute = 5,
): Trace {
  const start = at(day, hour, minute);
  return steps.map(([type, target], i) => ({
    type,
    target,
    url: `https://${host}/page`,
    timestamp: start + i * gapMs,
  }));
}

const MORNING: Array<[string, string]> = [
  ['open', 'inbox'],
  ['click', 'button#compose'],
  ['input', 'input[name=to]'],
  ['click', 'button#send'],
  ['click', 'button#refresh'],
];
const EVENING: Array<[string, string]> = [
  ['open', 'inbox'],
  ['click', 'button#refresh'],
  ['click', 'folder#archive'],
];
const W: Array<[string, string]> = [
  ['open', 'dashboard'],
  ['click', 'accounts'],
  ['click', 'connect'],
  ['input', 'input[name=email]'],
  ['click', 'button#save'],
];
const W_KEYS = [
  'open@dashboard',
  'click@accounts',
  'click@connect',
  'input@input[name=email]',
  'click@button#save',
];

function corpus(): Trace[] {
  const traces: Trace[] = [];
  for (const d of [5, 6, 7, 8]) traces.push(session(d, 8, 'mail.example.com', MORNING, 60_000));
  for (const d of [5, 6, 7]) traces.push(session(d, 20, 'mail.example.com', EVENING, 30_000));
  for (const d of [5, 6, 7, 8, 9, 10]) traces.push(session(d, 12, 'app.example.com', W, 45_000));
  return traces;
}

function trainedBrain(): BrainV4 {
  const brain = new BrainV4();
  brain.learnFromTraces(corpus());
  return brain;
}

/** Scripted driver: performs every step and reports it observed. */
const perfectDriver: ActionDriver = {
  async perform(step: string) {
    return { ok: true, observedActionKey: step };
  },
};

function memoryClient(): BrainServerClient & { store: Map<string, unknown> } {
  const store = new Map<string, unknown>();
  return {
    store,
    async get(key: string) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key: string, value: unknown) {
      store.set(key, JSON.parse(JSON.stringify(value)) as unknown);
    },
  };
}

describe('BrainV4 ensemble', () => {
  it('falls back to suggestSmart (and says so) before trainEnsemble', () => {
    const brain = trainedBrain();
    const result = brain.suggestEnsemble(['open@dashboard', 'click@accounts'], at(9, 12), 3);
    expect(result.source).toBe('suggestSmart-fallback');
    expect(result.weights).toBeNull();
    expect(result.calibrated).toBe(false);
    expect(result.suggestions[0].action).toBe('click@connect');
  });

  it('trainEnsemble persists weights + calibration; ensemble hit@1 >= best solo expert; ECE improves', () => {
    const brain = trainedBrain();
    const report = brain.trainEnsemble();
    expect(report.rounds).toBeGreaterThan(0);
    const weightSum = Object.values(report.weights).reduce((a, b) => a + b, 0);
    expect(weightSum).toBeCloseTo(1, 6);
    // The suffix tree is the weak expert on this corpus; Hedge must crush it.
    expect(report.weights.pst).toBeLessThan(0.01);
    expect(report.eceAfter).toBeLessThan(report.eceBefore);

    const state = brain.getEnsembleState();
    expect(state).not.toBeNull();
    expect(state!.eceBefore).toBe(report.eceBefore);

    // Fixed-weight walk-forward: ensemble vs each expert one-hot.
    const factories = (
      brain as unknown as { expertFactories(): never[] }
    ).expertFactories();
    const traces = corpus();
    let bestSolo = 0;
    for (const name of Object.keys(report.weights)) {
      const oneHot: Record<string, number> = {};
      for (const n of Object.keys(report.weights)) oneHot[n] = n === name ? 1 : 0;
      const solo = evaluateEnsemble(traces, factories, oneHot);
      if (solo.hitRateAt1 > bestSolo) bestSolo = solo.hitRateAt1;
    }
    const ensembleEval = evaluateEnsemble(traces, factories, report.weights);
    expect(ensembleEval.hitRateAt1).toBeGreaterThanOrEqual(bestSolo);

    const result = brain.suggestEnsemble(['open@dashboard', 'click@accounts'], at(9, 12), 3);
    expect(result.source).toBe('ensemble');
    expect(result.calibrated).toBe(true);
    expect(result.suggestions[0].action).toBe('click@connect');
    expect(result.suggestions[0].expertProbabilities.markov2).toBeGreaterThan(0);
    const probSum = result.suggestions.reduce((a, s) => a + s.probability, 0);
    expect(probSum).toBeLessThanOrEqual(1.0001);
  });

  it('pstPredict answers from the persisted suffix tree', () => {
    const brain = trainedBrain();
    const preds = brain.pstPredict(['open@dashboard', 'click@accounts'], 3);
    expect(preds.length).toBeGreaterThan(0);
    expect(preds[0].action).toBe('click@connect');
  });
});

describe('BrainV4 session guard', () => {
  it('a foreign session is anomalous with zero-probability evidence; his own session is normal', () => {
    const brain = trainedBrain();
    const foreign = session(12, 3, 'evil.example.org', [
      ['open', 'vault'],
      ['click', 'button#export-all'],
      ['click', 'button#delete'],
      ['input', 'input[name=exfil]'],
    ], 500);
    const verdict = brain.guardVerdict(foreign);
    expect(verdict.verdict).toBe('anomalous');
    expect(verdict.score).toBeGreaterThan(verdict.anomalousAbove);
    expect(verdict.topEvidence.length).toBeGreaterThan(0);
    expect(verdict.topEvidence[0].zeroProbability).toBe(true);

    const own = brain.guardVerdict(corpus()[0]);
    expect(own.verdict).toBe('normal');
    const score = brain.scoreSession(corpus()[1]);
    expect(score.score).toBeLessThanOrEqual(verdict.anomalousAbove);
  });
});

describe('BrainV4 platform brains', () => {
  it('a data-starved platform visibly borrows from the global prior', () => {
    const traces: Trace[] = [];
    for (const d of [5, 6, 7, 8, 9, 10]) {
      traces.push(session(d, 9, 'mail.google.com', MORNING, 60_000));
    }
    traces.push(session(11, 9, 'web.telegram.org', [['open', 'inbox']], 1000));
    const brain = new BrainV4();
    brain.learnFromTraces(traces);

    const report = brain.platformReport();
    const telegram = report.platforms.find((p) => p.platform === 'telegram');
    expect(telegram?.starved).toBe(true);

    const preds = brain.platformPredict(['open@inbox'], 'telegram', 3);
    expect(preds[0].action).toBe('click@button#compose'); // learned on google, borrowed here
    expect(preds[0].platformProbability).toBe(0);
    expect(preds[0].globalProbability).toBeGreaterThan(0.9);
    expect(preds[0].priorWeight).toBeGreaterThan(0.5);
  });
});

describe('BrainV4 execution through the facade', () => {
  it('refuses unapproved proposals, runs approved ones, and trust learns from execution', async () => {
    const brain = trainedBrain();
    const proposals = brain.generateProposals();
    const macro = proposals.find(
      (p) => p.kind === 'macro' && p.steps.join('') === W_KEYS.join(''),
    );
    expect(macro).toBeDefined();

    // Gate: not approved yet -> refused before any driver call.
    await expect(brain.executeProposal(macro!.id, perfectDriver)).rejects.toBeInstanceOf(
      ExecutionRefusedError,
    );

    brain.recordFeedback(macro!.id, 'approve');
    const result = await brain.executeProposal(macro!.id, perfectDriver);
    expect(result.status).toBe('completed');
    expect(result.completedSteps).toBe(W_KEYS.length);
    expect(result.journal.every((e) => e.status === 'done')).toBe(true);

    // Journal in the model + decision layer learned: state executed, trust 1 x1.1 (approve) x1.1 (execute).
    expect(brain.listExecutions()).toHaveLength(1);
    const stored = brain.listProposals().find((p) => p.id === macro!.id);
    expect(stored?.state).toBe('executed');
    expect(brain.getTrust()[macro!.patternKey]).toBeCloseTo(1.21, 6);
  });

  it('elevated-risk proposals need explicit confirmation even when approved', async () => {
    const brain = trainedBrain();
    const proposals = brain.generateProposals();
    const elevated = proposals.find((p) => p.risk === 'elevated');
    expect(elevated).toBeDefined();
    brain.recordFeedback(elevated!.id, 'approve');
    await expect(brain.executeProposal(elevated!.id, perfectDriver)).rejects.toMatchObject({
      code: 'elevated-not-confirmed',
    });
    const result = await brain.executeProposal(elevated!.id, perfectDriver, {
      confirmElevated: true,
    });
    expect(result.status).toBe('completed');
  });
});

describe('BrainV4 server publishing', () => {
  it('publishes model + health under the v4 kv keys and loads the model back', async () => {
    const brain = trainedBrain();
    brain.selfEvaluate();
    brain.trainEnsemble();
    const client = memoryClient();
    const published = await brain.publishToServer(client);
    expect(published.modelKey).toBe('brain:model:v4');
    expect(published.healthKey).toBe('brain:health');
    expect(published.health?.source).toBe('selfEvaluate');
    expect(published.health?.hitRateAt1).toBeGreaterThan(0.9);
    expect(client.store.has('brain:model:v4')).toBe(true);
    expect(client.store.has('brain:health')).toBe(true);

    const loaded = await brain.loadFromServer(client);
    expect(loaded).not.toBeNull();
    expect(loaded!.getModel().version).toBe(4);
    expect(loaded!.getEnsembleState()).not.toBeNull();
    const result = loaded!.suggestEnsemble(['open@dashboard', 'click@accounts'], at(9, 12), 3);
    expect(result.source).toBe('ensemble');
    expect(result.suggestions[0].action).toBe('click@connect');

    const empty = await brain.loadFromServer(memoryClient());
    expect(empty).toBeNull();
  });
});

describe('BrainV4 digest', () => {
  it('produces templated lines and deltas against a previous digest', async () => {
    const brain = trainedBrain();
    brain.selfEvaluate();
    const first = brain.digest(null, { now: at(11, 10) });
    expect(first.headline.sessions).toBe(13);
    expect(first.headline.hitRateAt1).toBeGreaterThan(0.9);
    expect(first.headline.topHabit).toContain('click@connect');
    expect(first.changes).toHaveLength(0);
    expect(first.lines.some((l) => l.startsWith('Prediction health:'))).toBe(true);
    expect(first.lines.some((l) => l.includes('Macro executions: none'))).toBe(true);

    const proposals = brain.generateProposals();
    const macro = proposals.find(
      (p) => p.kind === 'macro' && p.steps.join('') === W_KEYS.join(''),
    )!;
    brain.recordFeedback(macro.id, 'approve');
    await brain.executeProposal(macro.id, perfectDriver);

    const second = brain.digest(first, { now: at(12, 10), anomalies: 1 });
    expect(second.headline.executions).toBe(1);
    expect(second.headline.executionSuccessRate).toBe(1);
    expect(second.headline.proposalsByState.executed).toBe(1);
    const execChange = second.changes.find((c) => c.metric === 'executions');
    expect(execChange?.delta).toBe(1);
    expect(second.lines.some((l) => l.includes('Macro executions: 1 journaled, 100.0%'))).toBe(true);
    expect(second.lines.some((l) => l.includes('Anomalous sessions flagged by the guard: 1'))).toBe(true);
    expect(second.lines.some((l) => l.startsWith('Since the previous digest: Executions'))).toBe(true);
  });
});

describe('BrainV4 upgrades + round-trip', () => {
  it('upgrades a v3 model: v4 layers built from retained traces, ensemble untrained', () => {
    const v3 = new BrainV3();
    v3.learnFromTraces(corpus());
    const upgraded = BrainV4.fromModel(v3.getModel());
    expect(upgraded.getModel().version).toBe(4);
    expect(upgraded.getEnsembleState()).toBeNull();
    expect(upgraded.platformReport().platforms.length).toBeGreaterThan(0);
    const result = upgraded.suggestEnsemble(['open@dashboard', 'click@accounts'], at(9, 12), 3);
    expect(result.source).toBe('suggestSmart-fallback');
    // v3 behaviour intact through the v4 facade:
    expect(upgraded.predictNextTimed(['open@inbox'], at(5, 8), 1)[0].action).toBe(
      'click@button#compose',
    );
  });

  it('JSON round-trip preserves ensemble state, executions and proposals', async () => {
    const brain = trainedBrain();
    brain.trainEnsemble();
    const proposals = brain.generateProposals();
    const macro = proposals.find(
      (p) => p.kind === 'macro' && p.steps.join('') === W_KEYS.join(''),
    )!;
    brain.recordFeedback(macro.id, 'approve');
    await brain.executeProposal(macro.id, perfectDriver);

    const restored = BrainV4.fromJSON(brain.toJSON());
    expect(restored.getModel().version).toBe(4);
    expect(restored.getEnsembleState()?.weights).toEqual(brain.getEnsembleState()?.weights);
    expect(restored.listExecutions()).toHaveLength(1);
    expect(restored.listProposals().find((p) => p.id === macro.id)?.state).toBe('executed');
    const result = restored.suggestEnsemble(['open@dashboard', 'click@accounts'], at(9, 12), 3);
    expect(result.source).toBe('ensemble');
  });
});
