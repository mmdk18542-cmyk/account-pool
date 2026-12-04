import { describe, expect, it } from 'vitest';
import {
  abstractTrace,
  fieldRoleOf,
  mineSemanticPatterns,
  semanticSignatureSequence,
  type AbstractableEvent,
} from '../abstraction.js';
import { extractFrequentSequences, type Trace } from '../patterns.js';
import {
  addOrUpdateWorkflow,
  createWorkflowLibrary,
  deserializeWorkflowLibrary,
  diffWorkflowVersions,
  rankWorkflows,
  sequenceSimilarity,
  serializeWorkflowLibrary,
  setWorkflowCanonical,
  suggestWorkflowName,
} from '../workflowLibrary.js';

// ---------------------------------------------------------------------------
// Helpers: build events with a per-trace clock (1s steps).
// ---------------------------------------------------------------------------

function traceBuilder(start: number) {
  let t = start;
  return (partial: Partial<AbstractableEvent> & { type: string }): AbstractableEvent => {
    t += 1000;
    return { timestamp: t, ...partial };
  };
}

const URL_A = 'https://accounts.example.com/login';
const URL_B = 'https://mail.other.org/signin';

/** Login on host A: email + password fields named email/password. */
function loginTraceA(): Trace {
  const b = traceBuilder(1_000_000);
  return [
    b({ type: 'open', url: URL_A }),
    b({ type: 'click', target: 'input[name="email"]', url: URL_A }),
    b({
      type: 'input',
      target: 'input[name="email"]',
      url: URL_A,
      field: { tag: 'input', type: 'email', name: 'email' },
    }),
    b({ type: 'click', target: 'input[name="password"]', url: URL_A }),
    b({
      type: 'input',
      target: 'input[name="password"]',
      url: URL_A,
      field: { tag: 'input', type: 'password', name: 'password' },
    }),
    b({ type: 'submit', target: 'form#login', url: URL_A }),
  ];
}

/** The SAME login on host B, with completely different raw targets. */
function loginTraceB(): Trace {
  const b = traceBuilder(2_000_000);
  return [
    b({ type: 'open', url: URL_B }),
    b({ type: 'click', target: 'input[name="login_email"]', url: URL_B }),
    b({
      type: 'input',
      target: 'input[name="login_email"]',
      url: URL_B,
      field: { tag: 'input', type: 'text', name: 'login_email' },
    }),
    b({ type: 'click', target: 'input#user_pass', url: URL_B }),
    b({
      type: 'input',
      target: 'input#user_pass',
      url: URL_B,
      field: { tag: 'input', type: 'password', name: 'user_pass' },
    }),
    b({ type: 'submit', target: 'form#auth', url: URL_B }),
  ];
}

// ---------------------------------------------------------------------------
// Abstraction
// ---------------------------------------------------------------------------

describe('abstractTrace — login', () => {
  it('lifts a login trace to [navigate, login{email,password}] with raw provenance', () => {
    const steps = abstractTrace(loginTraceA());
    expect(steps.map((s) => s.signature)).toEqual(['navigate', 'login{email,password}']);

    expect(steps[0].kind).toBe('navigate');
    expect(steps[0].rawStart).toBe(0);
    expect(steps[0].rawEnd).toBe(1);
    expect(steps[0].host).toBe('accounts.example.com');

    const login = steps[1];
    expect(login.kind).toBe('login');
    expect(login.rule).toBe('login');
    expect(login.fields).toEqual(['email', 'password']);
    expect(login.rawStart).toBe(1);
    expect(login.rawEnd).toBe(6);
    expect(login.rawKeys).toEqual([
      'click@input[name="email"]',
      'input@input[name="email"]',
      'click@input[name="password"]',
      'input@input[name="password"]',
      'submit@form#login',
    ]);
  });

  it('detects the password field from descriptor heuristics without metadata', () => {
    const ev: AbstractableEvent = {
      type: 'input',
      target: 'input[name="passwd"]',
      timestamp: 1,
    };
    expect(fieldRoleOf(ev)).toBe('password');
    const ev2: AbstractableEvent = {
      type: 'input',
      target: 'input#pwd',
      timestamp: 1,
    };
    expect(fieldRoleOf(ev2)).toBe('password');
  });
});

describe('abstractTrace — search-select and form-fill', () => {
  it('lifts type -> submit -> click result into one search-select step', () => {
    const url = 'https://shop.example.com/';
    const b = traceBuilder(3_000_000);
    const trace: Trace = [
      b({ type: 'open', url }),
      b({ type: 'click', target: 'input[name="q"]', url }),
      b({
        type: 'input',
        target: 'input[name="q"]',
        url,
        field: { tag: 'input', type: 'text', name: 'q' },
      }),
      b({ type: 'submit', target: 'form#search', url }),
      b({ type: 'click', target: 'li.result-item', url: 'https://shop.example.com/search?q=x' }),
    ];
    const steps = abstractTrace(trace);
    expect(steps.map((s) => s.signature)).toEqual(['navigate', 'search-select']);
    expect(steps[1].kind).toBe('search-select');
    expect(steps[1].fields).toEqual(['search']);
    expect(steps[1].rawStart).toBe(1);
    expect(steps[1].rawEnd).toBe(5);
  });

  it('keeps a plain form as [form-fill{...}, submit]', () => {
    const url = 'https://app.example.com/profile';
    const b = traceBuilder(4_000_000);
    const trace: Trace = [
      b({ type: 'open', url }),
      b({
        type: 'input',
        target: 'input[name="full_name"]',
        url,
        field: { tag: 'input', type: 'text', name: 'full_name' },
      }),
      b({
        type: 'input',
        target: 'input[name="email"]',
        url,
        field: { tag: 'input', type: 'email', name: 'email' },
      }),
      b({ type: 'submit', target: 'form#profile', url }),
    ];
    const steps = abstractTrace(trace);
    expect(steps.map((s) => s.signature)).toEqual([
      'navigate',
      'form-fill{name,email}',
      'submit',
    ]);
    expect(steps[1].rawStart).toBe(1);
    expect(steps[1].rawEnd).toBe(3);
    expect(steps[2].rawStart).toBe(3);
    expect(steps[2].rawEnd).toBe(4);
  });

  it('passes unknown actions through as raw steps and coalesces scrolls; coverage is total', () => {
    const url = 'https://news.example.com/';
    const b = traceBuilder(5_000_000);
    const trace: Trace = [
      b({ type: 'click', target: 'button#export', url }),
      b({ type: 'scroll', url }),
      b({ type: 'scroll', url }),
      b({ type: 'click', target: 'div#banner', url }),
    ];
    const steps = abstractTrace(trace);
    expect(steps.map((s) => s.signature)).toEqual([
      'click@button#export',
      'scroll',
      'click@div#banner',
    ]);
    expect(steps[0].rule).toBe('raw-passthrough');
    expect(steps[1].rawEnd - steps[1].rawStart).toBe(2);
    // Total coverage: ranges tile the whole trace.
    expect(steps[0].rawStart).toBe(0);
    expect(steps[steps.length - 1].rawEnd).toBe(trace.length);
    for (let i = 1; i < steps.length; i++) {
      expect(steps[i].rawStart).toBe(steps[i - 1].rawEnd);
    }
  });

  it('returns [] for an empty trace', () => {
    expect(abstractTrace([])).toEqual([]);
    expect(semanticSignatureSequence([])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Semantic mining generalizes across hosts; raw mining does not.
// ---------------------------------------------------------------------------

describe('mineSemanticPatterns — cross-host generalization', () => {
  it('merges the same login on two hosts into one semantic pattern with combined support', () => {
    const traces = [loginTraceA(), loginTraceB()];

    // Raw mining sees two unrelated sequences: every raw n-gram lives
    // in exactly one trace, so nothing reaches support 2.
    expect(extractFrequentSequences(traces, { minSupport: 2 })).toEqual([]);

    // Semantic mining: both traces abstract to the same signatures.
    expect(semanticSignatureSequence(traces[0])).toEqual(['navigate', 'login{email,password}']);
    expect(semanticSignatureSequence(traces[1])).toEqual(['navigate', 'login{email,password}']);

    const patterns = mineSemanticPatterns(traces, { minSupport: 2 });
    expect(patterns).toHaveLength(1);
    expect(patterns[0].sequence).toEqual(['navigate', 'login{email,password}']);
    expect(patterns[0].support).toBe(2);
    expect(patterns[0].supportRatio).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Workflow library
// ---------------------------------------------------------------------------

const T0 = 1_700_000_000_000;
const LOGIN_STEPS = ['navigate', 'login{email,password}'];

describe('workflowLibrary — addOrUpdate', () => {
  it('creates an entry with an auto-suggested name, then versions a similar pattern instead of duplicating', () => {
    const r1 = addOrUpdateWorkflow(
      createWorkflowLibrary(),
      {
        semanticSteps: LOGIN_STEPS,
        support: 3,
        platforms: ['accounts.example.com'],
        traceIds: ['s1'],
      },
      { now: T0 },
    );
    expect(r1.created).toBe(true);
    expect(r1.entry.id).toBe('wf-1');
    expect(r1.entry.name).toBe('Login (email + password)');
    expect(r1.version).toBe(1);

    // Identical re-observation refreshes stats — no new version.
    const r1b = addOrUpdateWorkflow(
      r1.library,
      { semanticSteps: LOGIN_STEPS, support: 5, traceIds: ['s2'] },
      { now: T0 + 1 },
    );
    expect(r1b.created).toBe(false);
    expect(r1b.refreshed).toBe(true);
    expect(r1b.version).toBe(1);
    expect(r1b.entry.versions).toHaveLength(1);
    expect(r1b.entry.support).toBe(5);
    expect(r1b.entry.createdFrom).toEqual(['s1', 's2']);

    // A similar pattern (one extra step) becomes version 2 of wf-1.
    const r2 = addOrUpdateWorkflow(
      r1b.library,
      { semanticSteps: [...LOGIN_STEPS, 'select'], support: 4 },
      { now: T0 + 2 },
    );
    expect(r2.created).toBe(false);
    expect(r2.refreshed).toBe(false);
    expect(r2.version).toBe(2);
    expect(r2.library.entries).toHaveLength(1);
    expect(r2.entry.versions).toHaveLength(2);
    expect(r2.entry.semanticSteps).toEqual([...LOGIN_STEPS, 'select']);
    expect(r2.similarity).toBeCloseTo(2 / 3, 5);
  });

  it('creates a new entry for a dissimilar pattern', () => {
    let lib = addOrUpdateWorkflow(
      createWorkflowLibrary(),
      { semanticSteps: [...LOGIN_STEPS, 'select'], support: 4 },
      { now: T0 },
    ).library;
    const r = addOrUpdateWorkflow(
      lib,
      { semanticSteps: ['navigate', 'search-select'], support: 9 },
      { now: T0 + 1 },
    );
    lib = r.library;
    expect(r.created).toBe(true);
    expect(r.entry.id).toBe('wf-2');
    expect(lib.entries).toHaveLength(2);
  });
});

describe('workflowLibrary — diff', () => {
  it('lists an added step between versions', () => {
    let lib = addOrUpdateWorkflow(
      createWorkflowLibrary(),
      { semanticSteps: LOGIN_STEPS, support: 3 },
      { now: T0 },
    ).library;
    lib = addOrUpdateWorkflow(
      lib,
      { semanticSteps: [...LOGIN_STEPS, 'select'], support: 4 },
      { now: T0 + 1 },
    ).library;
    const diff = diffWorkflowVersions(lib, 'wf-1', 1, 2);
    expect(diff.identical).toBe(false);
    expect(diff.added).toEqual(['select']);
    expect(diff.removed).toEqual([]);
    expect(diff.changed).toEqual([]);
    expect(diff.ops.map((o) => o.type)).toEqual(['same', 'same', 'added']);
  });

  it('reports a changed step when a step is replaced in place', () => {
    let lib = addOrUpdateWorkflow(
      createWorkflowLibrary(),
      { semanticSteps: ['navigate', 'form-fill{email}', 'submit', 'select'], support: 2 },
      { now: T0 },
    ).library;
    const r = addOrUpdateWorkflow(
      lib,
      { semanticSteps: ['navigate', 'form-fill{email,phone}', 'submit', 'select'], support: 3 },
      { now: T0 + 1 },
    );
    lib = r.library;
    expect(r.created).toBe(false);
    expect(r.version).toBe(2);
    const diff = diffWorkflowVersions(lib, 'wf-1', 1, 2);
    expect(diff.changed).toEqual([{ from: 'form-fill{email}', to: 'form-fill{email,phone}' }]);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
  });

  it('throws for unknown entries and versions', () => {
    const lib = createWorkflowLibrary();
    expect(() => diffWorkflowVersions(lib, 'wf-99', 1, 2)).toThrow(/unknown workflow entry/);
  });
});

describe('workflowLibrary — ranking, naming, similarity, serialization', () => {
  it('ranks by support, with pinned (canonical) entries first', () => {
    let lib = addOrUpdateWorkflow(
      createWorkflowLibrary(),
      { semanticSteps: LOGIN_STEPS, support: 4 },
      { now: T0 },
    ).library;
    lib = addOrUpdateWorkflow(
      lib,
      { semanticSteps: ['navigate', 'search-select'], support: 9 },
      { now: T0 + 1 },
    ).library;

    expect(rankWorkflows(lib).map((e) => e.id)).toEqual(['wf-2', 'wf-1']);
    const pinned = setWorkflowCanonical(lib, 'wf-1', true);
    expect(rankWorkflows(pinned).map((e) => e.id)).toEqual(['wf-1', 'wf-2']);
    // Input library is not mutated by pinning.
    expect(rankWorkflows(lib).map((e) => e.id)).toEqual(['wf-2', 'wf-1']);
  });

  it('suggests deterministic names from semantic signatures', () => {
    expect(suggestWorkflowName(LOGIN_STEPS)).toBe('Login (email + password)');
    expect(suggestWorkflowName(['navigate', 'search-select'])).toBe('Search & select');
    expect(suggestWorkflowName(['navigate', 'form-fill{name,email}', 'submit'])).toBe(
      'Form fill (name + email) → Submit',
    );
    expect(suggestWorkflowName([])).toBe('Empty workflow');
  });

  it('scores identical sequences 1 and disjoint sequences 0', () => {
    expect(sequenceSimilarity(['a', 'b'], ['a', 'b']).similarity).toBe(1);
    expect(sequenceSimilarity([], []).similarity).toBe(1);
    expect(sequenceSimilarity(['a'], ['b']).similarity).toBe(0);
    const sim = sequenceSimilarity(['navigate', 'login{email,password}'], [
      'navigate',
      'login{email,password}',
      'select',
    ]);
    expect(sim.jaccard).toBeCloseTo(2 / 3, 10);
    expect(sim.lcsRatio).toBeCloseTo(2 / 3, 10);
  });

  it('round-trips through serialization', () => {
    const lib = addOrUpdateWorkflow(
      createWorkflowLibrary(),
      { semanticSteps: LOGIN_STEPS, support: 3, traceIds: ['s1'] },
      { now: T0 },
    ).library;
    const restored = deserializeWorkflowLibrary(serializeWorkflowLibrary(lib));
    expect(restored).toEqual(lib);
    expect(() => deserializeWorkflowLibrary('{"entries":42}')).toThrow(/invalid workflow library/);
  });
});
