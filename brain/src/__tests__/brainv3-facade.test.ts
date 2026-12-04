/**
 * brainv3-facade.test.ts — BrainV3 composition tests: temporal
 * predictions, planning, self-evaluation vs the naive baseline,
 * auto-tune application, online learning + decay, optimizer2 exposure,
 * the decision layer (proposals + feedback trust loop) and insights.
 *
 * Corpus (all local times, Jan 2026; Jan 5 is a Monday):
 *  - morning mail routine x4 days (08:0x): open -> compose -> input -> send -> refresh
 *  - evening mail variant  x3 days (20:0x): open -> refresh -> archive
 *  - workflow W            x6 days (12:0x): open@dashboard -> accounts -> connect -> email -> save
 */
import { describe, expect, it } from 'vitest';
import {
  Brain,
  BrainV2,
  BrainV3,
  type AlgorithmRun,
  type ParamSpec,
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

function trainedBrain(): BrainV3 {
  const brain = new BrainV3();
  brain.learnFromTraces(corpus());
  return brain;
}

const driftRuns = (): AlgorithmRun[] => [
  ...Array.from({ length: 12 }, (_, i) => ({
    params: { x: 1 },
    score: 10 + (i % 3) * 0.1,
    timestamp: 1_700_000_000_000 + i * 1000,
  })),
  ...Array.from({ length: 8 }, (_, i) => ({
    params: { x: 9 },
    score: 5 + (i % 3) * 0.1,
    timestamp: 1_700_000_100_000 + i * 1000,
  })),
];

describe('BrainV3 temporal intelligence', () => {
  it('predicts different next actions in the morning vs the evening', () => {
    const brain = trainedBrain();
    const morning = brain.predictNextTimed(['open@inbox'], at(9, 8, 30));
    const evening = brain.predictNextTimed(['open@inbox'], at(9, 20, 30));
    expect(morning[0]?.action).toBe('click@button#compose');
    expect(morning[0]?.probability).toBe(1);
    expect(evening[0]?.action).toBe('click@button#refresh');
    expect(evening[0]?.probability).toBe(1);
    expect(morning[0]?.explanation.slice).toBe('hour+daytype');
  });

  it('predicts time-to-next from the gap distribution', () => {
    const brain = trainedBrain();
    const gaps = brain.expectedTimeToNext('open@inbox', 'click@button#compose');
    expect(gaps?.medianMs).toBe(60_000);
    expect(gaps?.samples).toBe(4);
  });

  it('detects the morning routine and aggregates it in insights', () => {
    const brain = trainedBrain();
    const routines = brain.getRoutines();
    const morning = routines.find((r) => r.startHour === 8 && r.platform === 'mail.example.com');
    expect(morning?.frequency).toBe(4);
    expect(morning?.signature[0]).toBe('open@inbox');
    expect(brain.insights().routineCount).toBeGreaterThanOrEqual(3);
  });

  it('flags an action that is improbable for its time slice', () => {
    const brain = trainedBrain();
    const odd = session(9, 8, 'mail.example.com', [
      ['open', 'inbox'],
      ['click', 'folder#archive'],
    ], 30_000, 15);
    const alerts = brain.checkDeviations([odd], at(9, 9, 0));
    expect(alerts.some((a) => a.type === 'unusual-action')).toBe(true);
  });
});

describe('BrainV3 workflow planning', () => {
  it('plans the completion of the repeated workflow with remaining steps + %', () => {
    const brain = trainedBrain();
    const plans = brain.planCompletion(['open@dashboard', 'click@accounts']);
    const plan = plans.find((p) => p.workflow.join('|') === W_KEYS.join('|'));
    expect(plan).toBeDefined();
    expect(plan?.remainingSteps).toEqual(W_KEYS.slice(2));
    expect(plan?.completionPercent).toBe(40);
    expect(plan?.nextStep).toBe('click@connect');
  });

  it('completionNextStep returns the plan next step', () => {
    const brain = trainedBrain();
    const next = brain.completionNextStep(['open@dashboard', 'click@accounts']);
    expect(next?.action).toBe('click@connect');
    expect(next?.source).toBe('plan');
  });
});

describe('BrainV3 self-evaluation + auto-tuning', () => {
  it('self-evaluates walk-forward and beats the naive baseline at hit@3', () => {
    const brain = trainedBrain();
    const report = brain.selfEvaluate();
    expect(report.evaluation.predictions).toBeGreaterThan(0);
    expect(report.evaluation.hitRateAt3).toBeGreaterThan(report.baseline.hitRateAt3);
    // persisted for insights()
    expect(brain.insights().predictionHealth?.hitRateAt3).toBe(report.evaluation.hitRateAt3);
  });

  it('auto-tune returns a leaderboard and APPLIES the winner to the config', () => {
    const brain = trainedBrain();
    const result = brain.autoTune();
    expect(result.leaderboard.length).toBe(result.configsEvaluated);
    expect(result.configsEvaluated).toBeGreaterThan(1);
    const cfg = brain.getConfig();
    expect(cfg.maxOrder).toBe(result.bestConfig.maxOrder);
    expect(cfg.smoothing).toBe(result.bestConfig.smoothing);
    expect(cfg.blendWeight).toBe(result.bestConfig.blendWeight);
    expect(brain.getModel().lastTuning?.result.bestConfig).toEqual(result.bestConfig);
    // the tuned brain still suggests
    expect(brain.suggestSmart(['open@dashboard'], 3).length).toBeGreaterThan(0);
  });
});

describe('BrainV3 online learning + decay', () => {
  it('learnOnline folds new sessions in and applyDecay shrinks old evidence', () => {
    const brain = new BrainV3();
    brain.learnFromTraces([session(5, 12, 'app.example.com', W, 45_000), session(6, 12, 'app.example.com', W, 45_000)]);
    brain.learnOnline([session(7, 12, 'app.example.com', W, 45_000)]);
    expect(brain.getModel().core.traces).toHaveLength(3);
    const tokensBefore = brain.getModel().online?.model.totalTokens ?? 0;
    expect(tokensBefore).toBeGreaterThan(0);
    const decayed = brain.applyDecay(Date.now() + 30 * 86_400_000, 14);
    expect(decayed.totalTokensAfter).toBeLessThan(decayed.totalTokensBefore);
    expect(decayed.totalTokensAfter).toBeGreaterThan(0);
  });
});

describe('BrainV3 optimizer2 exposure', () => {
  const space: ParamSpec[] = [{ name: 'x', type: 'number', min: 0, max: 10 }];
  const runs: AlgorithmRun[] = [0, 2, 4, 6, 8, 10].map((x) => ({
    params: { x },
    score: -((x - 5) ** 2) + 25,
    metrics: { cost: x * 10 },
  }));

  it('optimizeMulti returns a Pareto front and a recommendation', () => {
    const brain = trainedBrain();
    const result = brain.optimizeMulti(runs, space, { costBudget: 60 });
    expect(result.pareto.length).toBeGreaterThan(0);
    expect(result.evaluatedCount).toBe(6);
    expect(result.recommended).not.toBeNull();
    expect(result.recommended?.objectives.cost).toBeLessThanOrEqual(60);
  });

  it('suggestExperiments proposes unevaluated points with rationales', () => {
    const brain = trainedBrain();
    const suggestions = brain.suggestExperiments(runs, space, 3);
    expect(suggestions).toHaveLength(3);
    for (const s of suggestions) {
      expect(s.rationale.length).toBeGreaterThan(0);
      expect(Number(s.params.x)).toBeGreaterThanOrEqual(0);
      expect(Number(s.params.x)).toBeLessThanOrEqual(10);
    }
  });

  it('explainDrift finds the change point and blames the shifted parameter', () => {
    const brain = trainedBrain();
    const explanation = brain.explainDrift(driftRuns(), [{ name: 'x', type: 'number', min: 0, max: 10 }]);
    expect(explanation.segmentation.changePoints.length).toBeGreaterThanOrEqual(1);
    expect(explanation.segmentation.changePoints[0]).toBeGreaterThanOrEqual(9);
    expect(explanation.segmentation.changePoints[0]).toBeLessThanOrEqual(15);
    expect(explanation.primarySuspect).toBe('x');
  });
});

describe('BrainV3 decision layer', () => {
  it('generates macro proposals; sensitive steps raise elevated risk', () => {
    const brain = trainedBrain();
    const proposals = brain.generateProposals();
    const macroW = proposals.find((p) => p.kind === 'macro' && p.steps.join('|') === W_KEYS.join('|'));
    expect(macroW).toBeDefined();
    expect(macroW?.risk).toBe('standard');
    expect(macroW?.confidence).toBeCloseTo(6 / 13, 5);
    const mailMacro = proposals.find(
      (p) => p.kind === 'macro' && p.steps.includes('click@button#send'),
    );
    expect(mailMacro?.risk).toBe('elevated');
    expect(mailMacro?.requiresApproval).toBe(true);
    expect(mailMacro?.riskReasons).toContain('send');
  });

  it('reject feedback halves trust and down-ranks the pattern on regeneration', () => {
    const brain = trainedBrain();
    const first = brain
      .generateProposals()
      .find((p) => p.kind === 'macro' && p.steps.join('|') === W_KEYS.join('|'));
    expect(first).toBeDefined();
    const decided = brain.recordFeedback(first!.id, 'reject');
    expect(decided.state).toBe('rejected');
    expect(brain.getTrust()[first!.patternKey]).toBe(0.5);
    const regenerated = brain
      .generateProposals()
      .find((p) => p.kind === 'macro' && p.steps.join('|') === W_KEYS.join('|'));
    expect(regenerated?.trust).toBe(0.5);
    expect(regenerated?.effectiveScore).toBeCloseTo((first?.effectiveScore ?? 0) / 2, 6);
    // the verdict itself is persisted, not resurrected as pending
    expect(brain.listProposals('rejected').map((p) => p.id)).toContain(first!.id);
    expect(brain.insights().pendingProposals).toBe(brain.listProposals('proposed').length);
  });
});

describe('BrainV3 insights + model upgrades', () => {
  it('insights aggregates habits, health, drift and proposals', () => {
    const brain = trainedBrain();
    brain.selfEvaluate();
    brain.generateProposals();
    const ins = brain.insights(driftRuns());
    expect(ins.topHabits.length).toBeGreaterThan(0);
    expect(ins.routineCount).toBeGreaterThanOrEqual(3);
    expect(ins.predictionHealth).not.toBeNull();
    expect(ins.driftStatus?.runCount).toBe(20);
    expect(ins.pendingProposals).toBeGreaterThan(0);
  });

  it('upgrades a v2 model (temporal layers built from retained traces)', () => {
    const v2 = new BrainV2();
    v2.learnFromTraces(corpus());
    const v3 = BrainV3.fromModel(v2.getModel());
    expect(v3.getModel().version).toBe(3);
    const timed = v3.predictNextTimed(['open@inbox'], at(9, 8, 30));
    expect(timed[0]?.action).toBe('click@button#compose');
  });

  it('upgrades a v1 model and round-trips a v3 model through JSON', () => {
    const v1 = new Brain();
    v1.learnFromTraces(corpus());
    const upgraded = BrainV3.fromModel(v1.getModel());
    expect(upgraded.getModel().version).toBe(3);
    expect(upgraded.suggestNextActions(['open@dashboard'], 1)[0]?.action).toBe('click@accounts');

    const brain = trainedBrain();
    const macroW = brain
      .generateProposals()
      .find((p) => p.kind === 'macro' && p.steps.join('|') === W_KEYS.join('|'));
    brain.recordFeedback(macroW!.id, 'reject');
    const restored = BrainV3.fromJSON(brain.toJSON());
    expect(restored.getModel().version).toBe(3);
    expect(restored.listProposals('rejected')).toHaveLength(1);
    expect(restored.getTrust()[macroW!.patternKey]).toBe(0.5);
  });
});
