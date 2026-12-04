/**
 * brainv5-facade.test.ts — BrainV5 composition tests: the semantic
 * layer (cross-host workflow mining into ONE library entry), library
 * versioning + diff as the workflow evolves, semantic proposals through
 * the decision layer (generate -> approve -> execute with a fake
 * driver), optimizer explainability pass-throughs (sensitivity ranking,
 * forecast intervals), insights/digest extension, server publishing
 * (v5 preferred, v4 fallback, workflows alongside), and v4 -> v5
 * model upgrade.
 *
 * Corpus: recorder-shaped login traces on TWO different hosts whose
 * raw targets differ completely but whose semantic signatures match.
 */
import { describe, expect, it } from 'vitest';
import {
  BrainV4,
  BrainV5,
  type ActionDriver,
  type AlgorithmRun,
  type BrainServerClient,
  type ParamSpec,
  type Trace,
} from '../brain.js';
import type { AbstractableEvent } from '../abstraction.js';

// ---------------------------------------------------------------------------
// Corpus — recorder-shaped events (type/target/url/timestamp + field meta)
// ---------------------------------------------------------------------------

function builder(start: number) {
  let t = start;
  return (partial: Partial<AbstractableEvent> & { type: string }): AbstractableEvent => {
    t += 1000;
    return { timestamp: t, ...partial };
  };
}

const URL_A = 'https://accounts.example.com/login';
const URL_B = 'https://mail.other.org/signin';

/** Login on host A (fields named email/password). */
function loginA(): Trace {
  const b = builder(1_000_000);
  return [
    b({ type: 'open', url: URL_A }),
    b({ type: 'click', target: 'input[name="email"]', url: URL_A }),
    b({ type: 'input', target: 'input[name="email"]', url: URL_A, field: { tag: 'input', type: 'email', name: 'email' } }),
    b({ type: 'click', target: 'input[name="password"]', url: URL_A }),
    b({ type: 'input', target: 'input[name="password"]', url: URL_A, field: { tag: 'input', type: 'password', name: 'password' } }),
    b({ type: 'submit', target: 'form#login', url: URL_A }),
  ];
}

/** The SAME login on host B, with completely different raw targets. */
function loginB(): Trace {
  const b = builder(2_000_000);
  return [
    b({ type: 'open', url: URL_B }),
    b({ type: 'click', target: 'input[name="login_email"]', url: URL_B }),
    b({ type: 'input', target: 'input[name="login_email"]', url: URL_B, field: { tag: 'input', type: 'text', name: 'login_email' } }),
    b({ type: 'click', target: 'input#user_pass', url: URL_B }),
    b({ type: 'input', target: 'input#user_pass', url: URL_B, field: { tag: 'input', type: 'password', name: 'user_pass' } }),
    b({ type: 'submit', target: 'form#auth', url: URL_B }),
  ];
}

/** Evolved flow: after the login, the user lands on the inbox (one extra step). */
function loginA2(): Trace {
  const b = builder(3_000_000);
  return [
    ...loginA(),
    b({ type: 'open', url: 'https://accounts.example.com/inbox' }),
  ];
}
function loginB2(): Trace {
  const b = builder(4_000_000);
  return [
    ...loginB(),
    b({ type: 'open', url: 'https://mail.other.org/inbox' }),
  ];
}

const LOGIN_V1 = ['navigate', 'login{email,password}'];
const LOGIN_V2 = ['navigate', 'login{email,password}', 'navigate'];

/** A brain that learned the v1 login on both hosts, then the evolved v2. */
function evolvedBrain(): BrainV5 {
  const brain = new BrainV5();
  brain.learnFromTraces([loginA(), loginB()]);
  brain.learnFromTraces([loginA2(), loginB2()]);
  return brain;
}

// ---------------------------------------------------------------------------
// Semantic mining + library
// ---------------------------------------------------------------------------

describe('BrainV5 — semantic mining into the versioned library', () => {
  it('merges the same login on two hosts into ONE library entry', () => {
    const brain = new BrainV5();
    brain.learnFromTraces([loginA(), loginB()]);
    const library = brain.getWorkflowLibrary();
    expect(library.entries).toHaveLength(1);
    const entry = library.entries[0];
    expect(entry.semanticSteps).toEqual(LOGIN_V1);
    expect(entry.support).toBe(2);
    expect(entry.platforms).toEqual(
      expect.arrayContaining(['accounts.example.com', 'mail.other.org']),
    );
    expect(entry.versions).toHaveLength(1);
    // The representative raw pattern is kept for replay.
    expect(entry.rawPattern.length).toBeGreaterThan(0);

    const candidates = brain.abstractWorkflows();
    expect(candidates).toHaveLength(1);
    expect(candidates[0].sequence).toEqual(LOGIN_V1);
    expect(candidates[0].entryId).toBe(entry.id);
    expect(candidates[0].entryVersion).toBe(1);
    expect(candidates[0].platforms).toEqual(
      expect.arrayContaining(['accounts.example.com', 'mail.other.org']),
    );
  });

  it('files the evolved flow as version 2 of the same entry; diff shows the added step', () => {
    const brain = evolvedBrain();
    const library = brain.getWorkflowLibrary();
    expect(library.entries).toHaveLength(1);
    const entry = library.entries[0];
    expect(entry.versions).toHaveLength(2);
    expect(entry.semanticSteps).toEqual(LOGIN_V2);

    const diff = brain.workflowDiff(entry.id, 1, 2);
    expect(diff.identical).toBe(false);
    expect(diff.added).toEqual(['navigate']);
    expect(diff.removed).toEqual([]);
    expect(diff.fromVersion).toBe(1);
    expect(diff.toVersion).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Semantic proposals -> approve -> execute
// ---------------------------------------------------------------------------

describe('BrainV5 — semantic proposals through the decision layer', () => {
  it('generates, approves and executes a semantic macro with a complete journal', async () => {
    const brain = evolvedBrain();
    const proposals = brain.generateSemanticProposals();
    const proposal = proposals.find((p) => JSON.stringify(p.steps) === JSON.stringify(LOGIN_V2));
    expect(proposal).toBeDefined();
    expect(proposal!.kind).toBe('macro');
    expect(proposal!.evidence.source).toMatch(/^workflow-library:wf-\d+@v2$/);
    expect(proposal!.state).toBe('proposed');

    // Unapproved: the executor refuses before any driver call.
    let calls = 0;
    const echoDriver: ActionDriver = {
      async perform(step: string) {
        calls += 1;
        return { ok: true, observedActionKey: step };
      },
    };
    await expect(brain.executeProposal(proposal!.id, echoDriver)).rejects.toThrow();
    expect(calls).toBe(0);

    brain.recordFeedback(proposal!.id, 'approve');
    const result = await brain.executeProposal(proposal!.id, echoDriver);
    expect(result.status).toBe('completed');
    expect(result.journal).toHaveLength(LOGIN_V2.length);
    expect(result.journal.every((j) => j.status === 'done')).toBe(true);
    expect(calls).toBe(LOGIN_V2.length);

    // The verdict loop closed: proposal executed, trust rose, journal kept.
    const after = brain.listProposals().find((p) => p.id === proposal!.id);
    expect(after!.state).toBe('executed');
    expect(brain.getTrust()[proposal!.patternKey]).toBeGreaterThan(1);
    expect(brain.listExecutions()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Explainability pass-throughs
// ---------------------------------------------------------------------------

const SPACE: ParamSpec[] = [
  { name: 'x', type: 'number', min: 0, max: 4 },
  { name: 'y', type: 'number', min: 0, max: 1 },
];

function sensitivityRuns(): AlgorithmRun[] {
  const runs: AlgorithmRun[] = [];
  let t = 0;
  for (const x of [0, 1, 2, 3, 4]) {
    for (const y of [0, 0.5, 1]) {
      t += 1;
      runs.push({
        params: { x, y },
        score: 10 * x + 0.5 * y + ((t % 3) - 1) * 0.05,
        timestamp: 1_700_000_000_000 + t * 60_000,
      });
    }
  }
  return runs;
}

describe('BrainV5 — sensitivity + forecast', () => {
  it('ranks the influential parameter first (tornado + Morris)', () => {
    const brain = new BrainV5();
    const report = brain.sensitivity(sensitivityRuns(), SPACE);
    expect(report.tornado.ranking[0].param).toBe('x');
    expect(report.tornado.ranking[0].swing).toBeGreaterThan(report.tornado.ranking[1].swing);
    expect(report.morris.params[0].param).toBe('x');
  });

  it('forecast interval contains the constructed next value; headline persists', () => {
    const brain = new BrainV5();
    const runs: AlgorithmRun[] = [];
    for (let t = 0; t < 20; t++) {
      runs.push({
        params: { x: t },
        score: 20 + 0.5 * t + ((t % 2) * 0.2 - 0.1),
        timestamp: 1_700_000_000_000 + t * 60_000,
      });
    }
    const result = brain.forecast(runs, 3);
    const nextValue = 20 + 0.5 * 20 + (0 * 0.2 - 0.1); // t = 20 -> 29.9
    expect(result.forecasts).toHaveLength(3);
    expect(result.forecasts[0].lower95).toBeLessThanOrEqual(nextValue);
    expect(result.forecasts[0].upper95).toBeGreaterThanOrEqual(nextValue);

    const headline = brain.getForecastHeadline();
    expect(headline).not.toBeNull();
    expect(headline!.nextPoint).toBeCloseTo(result.forecasts[0].point, 10);

    const ins = brain.insights(runs);
    expect(ins.forecastHeadline).not.toBeNull();
    expect(ins.forecastHeadline!.lower95).toBeLessThanOrEqual(nextValue);
    expect(ins.forecastHeadline!.upper95).toBeGreaterThanOrEqual(nextValue);
  });
});

// ---------------------------------------------------------------------------
// Insights + digest extension
// ---------------------------------------------------------------------------

describe('BrainV5 — insights + digest carry the semantic layer', () => {
  it('reports library size + top semantic workflows, and the digest headlines them', () => {
    const brain = evolvedBrain();
    const ins = brain.insights();
    expect(ins.librarySize).toBe(1);
    expect(ins.topSemanticWorkflows).toHaveLength(1);
    expect(ins.topSemanticWorkflows[0].steps).toEqual(LOGIN_V2);
    expect(ins.topSemanticWorkflows[0].version).toBe(2);
    expect(ins.topSemanticWorkflows[0].versions).toBe(2);

    const digest = brain.digest(null, { runs: sensitivityRuns() });
    expect(digest.headline.librarySize).toBe(1);
    expect(digest.headline.topSemanticWorkflow).toContain('login{email,password}');
    expect(digest.headline.forecastNext).not.toBeNull();
    expect(digest.lines.some((l) => l.startsWith('Workflow library:'))).toBe(true);
    expect(digest.lines.some((l) => l.startsWith('Run forecast:'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Publishing — v5 preferred, v4 fallback, library alongside
// ---------------------------------------------------------------------------

function memoryClient(): BrainServerClient & { store: Map<string, unknown> } {
  const store = new Map<string, unknown>();
  return {
    store,
    async get(key: string) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key: string, value: unknown) {
      store.set(key, JSON.parse(JSON.stringify(value)));
    },
  };
}

describe('BrainV5 — server publishing', () => {
  it('publishes v5 + legacy v4 + workflows, and loads v5 back', async () => {
    const brain = evolvedBrain();
    brain.selfEvaluate();
    const client = memoryClient();
    const result = await brain.publishToServer(client);
    expect(result.modelKey).toBe('brain:model:v5');
    expect(result.legacyModelKey).toBe('brain:model:v4');
    expect(result.workflowsKey).toBe('brain:workflows');
    expect(result.workflowCount).toBe(1);
    expect(client.store.has('brain:model:v5')).toBe(true);
    expect(client.store.has('brain:model:v4')).toBe(true);
    expect(client.store.has('brain:workflows')).toBe(true);

    const loaded = await brain.loadFromServer(client);
    expect(loaded).not.toBeNull();
    expect(loaded!.getModel().version).toBe(5);
    expect(loaded!.getWorkflowLibrary().entries).toHaveLength(1);
    expect(loaded!.getWorkflowLibrary().entries[0].semanticSteps).toEqual(LOGIN_V2);
  });

  it('falls back to the v4 model key and upgrades it (library rebuilt)', async () => {
    const brain4 = new BrainV4();
    brain4.learnFromTraces([loginA(), loginB()]);
    const client = memoryClient();
    await client.put('brain:model:v4', brain4.toModel());

    const loaded = await new BrainV5().loadFromServer(client);
    expect(loaded).not.toBeNull();
    expect(loaded!.getModel().version).toBe(5);
    const entries = loaded!.getWorkflowLibrary().entries;
    expect(entries).toHaveLength(1);
    expect(entries[0].semanticSteps).toEqual(LOGIN_V1);
  });

  it('upgrades a v4 model object directly (fromModel)', () => {
    const brain4 = new BrainV4();
    brain4.learnFromTraces([loginA(), loginB()]);
    const brain5 = BrainV5.fromModel(brain4.toModel());
    expect(brain5.getModel().version).toBe(5);
    expect(brain5.getWorkflowLibrary().entries).toHaveLength(1);
    // Round-trip through JSON keeps the library.
    const again = BrainV5.fromJSON(brain5.toJSON());
    expect(again.getWorkflowLibrary().entries).toHaveLength(1);
    expect(again.getWorkflowLibrary().entries[0].versions).toHaveLength(1);
  });
});
