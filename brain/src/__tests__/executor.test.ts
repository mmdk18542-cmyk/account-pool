/**
 * executor.test.ts — macro executor (brain v4): deterministic execution
 * of APPROVED proposals through a scripted fake ActionDriver.
 *
 * Covered: happy path + journal shape, postcondition mismatch (abort and
 * continue policies), transient-only retries with attempt counting,
 * refusal of unapproved proposals and of unconfirmed elevated-risk
 * proposals (zero driver calls in both), dry-run (zero driver calls),
 * and cooperative stop between steps.
 */
import { describe, expect, it } from 'vitest';
import {
  createStopToken,
  executeMacro,
  ExecutionRefusedError,
  type ActionDriver,
  type DriverStepResult,
} from '../executor.js';
import type { Proposal } from '../decisions.js';

let tick = 0;
const clock = (): number => (tick += 10); // deterministic journal times

function proposal(overrides: Partial<Proposal> = {}): Proposal {
  return {
    id: 'prop-macro-test',
    kind: 'macro',
    steps: ['open@dashboard', 'click@accounts', 'click@connect'],
    confidence: 0.8,
    evidence: { frequency: 6, support: 4, source: 'automation-candidate' },
    risk: 'standard',
    riskReasons: [],
    requiresApproval: false,
    state: 'approved',
    patternKey: '["open@dashboard","click@accounts","click@connect"]',
    trust: 1,
    effectiveScore: 10,
    createdAt: 0,
    ...overrides,
  };
}

type Script = (step: string, attempt: number) => DriverStepResult | Promise<DriverStepResult>;

/** A driver whose behaviour is scripted per (step, nth attempt of that step). */
class FakeDriver implements ActionDriver {
  calls: string[] = [];
  private attemptsPerStep = new Map<string, number>();
  constructor(private script: Script) {}
  async perform(step: string): Promise<DriverStepResult> {
    this.calls.push(step);
    const attempt = (this.attemptsPerStep.get(step) ?? 0) + 1;
    this.attemptsPerStep.set(step, attempt);
    return this.script(step, attempt);
  }
}

const okEcho: Script = (step) => ({ ok: true, observedActionKey: step });

describe('executeMacro — happy path', () => {
  it('completes all steps in order with a full journal', async () => {
    tick = 0;
    const driver = new FakeDriver(okEcho);
    const result = await executeMacro(proposal(), driver, { now: clock });
    expect(result.status).toBe('completed');
    expect(result.proposalId).toBe('prop-macro-test');
    expect(result.completedSteps).toBe(3);
    expect(result.failedStep).toBeUndefined();
    expect(driver.calls).toEqual(['open@dashboard', 'click@accounts', 'click@connect']);
    expect(result.journal).toHaveLength(3);
    for (const [i, entry] of result.journal.entries()) {
      expect(entry.stepIndex).toBe(i);
      expect(entry.action).toBe(proposal().steps[i]);
      expect(entry.status).toBe('done');
      expect(entry.attempts).toBe(1);
      expect(entry.endedAt).toBeGreaterThanOrEqual(entry.startedAt);
    }
    expect(result.journal[0].startedAt).toBe(10);
  });
});

describe('executeMacro — postcondition verification', () => {
  it('aborts at the mismatched step under the default abort policy', async () => {
    const driver = new FakeDriver((step) =>
      step === 'click@accounts'
        ? { ok: true, observedActionKey: 'click@settings' }
        : { ok: true, observedActionKey: step },
    );
    const result = await executeMacro(proposal(), driver, { now: clock });
    expect(result.status).toBe('aborted');
    expect(result.failedStep).toBe(1);
    expect(result.completedSteps).toBe(1);
    // The third step was never attempted.
    expect(driver.calls).toEqual(['open@dashboard', 'click@accounts']);
    expect(result.journal.map((e) => e.status)).toEqual(['done', 'failed', 'aborted']);
    expect(result.journal[1].detail).toContain('postcondition mismatch');
    expect(result.journal[1].detail).toContain('click@settings');
  });

  it("keeps going under mismatchPolicy 'continue' but ends 'failed'", async () => {
    const driver = new FakeDriver((step) =>
      step === 'click@accounts'
        ? { ok: true, observedActionKey: 'click@settings' }
        : { ok: true, observedActionKey: step },
    );
    const result = await executeMacro(proposal(), driver, {
      now: clock,
      mismatchPolicy: 'continue',
    });
    expect(result.status).toBe('failed');
    expect(result.failedStep).toBe(1);
    expect(result.completedSteps).toBe(2);
    expect(driver.calls).toHaveLength(3);
    expect(result.journal.map((e) => e.status)).toEqual(['done', 'failed', 'done']);
  });

  it('treats a missing observedActionKey as unverifiable, not a mismatch', async () => {
    const driver = new FakeDriver(() => ({ ok: true }));
    const result = await executeMacro(proposal(), driver, { now: clock });
    expect(result.status).toBe('completed');
    expect(result.completedSteps).toBe(3);
  });
});

describe('executeMacro — retries', () => {
  it('retries a transient failure and succeeds, counting attempts', async () => {
    const driver = new FakeDriver((step, attempt) => {
      if (step === 'click@accounts' && attempt < 3) {
        return { ok: false, transient: true, detail: 'page still loading' };
      }
      return { ok: true, observedActionKey: step };
    });
    const result = await executeMacro(proposal(), driver, { now: clock, maxRetries: 2 });
    expect(result.status).toBe('completed');
    expect(result.completedSteps).toBe(3);
    expect(result.journal[1].status).toBe('done');
    expect(result.journal[1].attempts).toBe(3);
    expect(driver.calls.filter((c) => c === 'click@accounts')).toHaveLength(3);
  });

  it('gives up after the retry budget and fails the run', async () => {
    const driver = new FakeDriver((step) =>
      step === 'click@accounts'
        ? { ok: false, transient: true, detail: 'still loading' }
        : { ok: true, observedActionKey: step },
    );
    const result = await executeMacro(proposal(), driver, { now: clock, maxRetries: 1 });
    expect(result.status).toBe('failed');
    expect(result.failedStep).toBe(1);
    expect(result.journal[1].attempts).toBe(2); // 1 initial + 1 retry
    expect(result.journal.map((e) => e.status)).toEqual(['done', 'failed', 'skipped']);
  });

  it('never retries a non-transient failure or a thrown error', async () => {
    const hard = new FakeDriver(() => ({ ok: false, detail: 'element not found' }));
    const r1 = await executeMacro(proposal(), hard, { now: clock, maxRetries: 3 });
    expect(r1.status).toBe('failed');
    expect(r1.journal[0].attempts).toBe(1);

    const throwing = new FakeDriver(() => {
      throw new Error('driver exploded');
    });
    const r2 = await executeMacro(proposal(), throwing, { now: clock, maxRetries: 3 });
    expect(r2.status).toBe('failed');
    expect(r2.journal[0].attempts).toBe(1);
    expect(r2.journal[0].detail).toContain('driver exploded');
    expect(r2.journal.map((e) => e.status)).toEqual(['failed', 'skipped', 'skipped']);
  });
});

describe('executeMacro — safety gates', () => {
  it('refuses an unapproved proposal before any driver call', async () => {
    for (const state of ['proposed', 'rejected', 'executed'] as const) {
      const driver = new FakeDriver(okEcho);
      await expect(executeMacro(proposal({ state }), driver, { now: clock })).rejects.toMatchObject({
        name: 'ExecutionRefusedError',
        code: 'not-approved',
      });
      expect(driver.calls).toHaveLength(0);
    }
    const driver = new FakeDriver(okEcho);
    await expect(executeMacro(proposal({ state: 'proposed' }), driver)).rejects.toBeInstanceOf(
      ExecutionRefusedError,
    );
    expect(driver.calls).toHaveLength(0);
  });

  it('refuses an elevated-risk proposal without confirmElevated, runs with it', async () => {
    const elevated = proposal({
      steps: ['open@dashboard', 'click@button#send'],
      risk: 'elevated',
      riskReasons: ['send'],
      requiresApproval: true,
    });
    const driver = new FakeDriver(okEcho);
    await expect(executeMacro(elevated, driver, { now: clock })).rejects.toMatchObject({
      name: 'ExecutionRefusedError',
      code: 'elevated-not-confirmed',
    });
    expect(driver.calls).toHaveLength(0);

    const result = await executeMacro(elevated, driver, { now: clock, confirmElevated: true });
    expect(result.status).toBe('completed');
    expect(driver.calls).toHaveLength(2);
  });

  it('dry-run walks the plan with zero driver calls', async () => {
    const driver = new FakeDriver(okEcho);
    const result = await executeMacro(proposal(), driver, { now: clock, dryRun: true });
    expect(result.status).toBe('dry-run');
    expect(result.completedSteps).toBe(0);
    expect(driver.calls).toHaveLength(0);
    expect(result.journal).toHaveLength(3);
    expect(result.journal.every((e) => e.status === 'skipped' && e.attempts === 0)).toBe(true);
  });
});

describe('executeMacro — cooperative stop', () => {
  it('halts between steps when the stop token fires', async () => {
    const token = createStopToken();
    const driver = new FakeDriver((step) => {
      if (step === 'open@dashboard') token.stop(); // user hits stop during step 1
      return { ok: true, observedActionKey: step };
    });
    const result = await executeMacro(proposal(), driver, { now: clock, signal: token.signal });
    expect(result.status).toBe('aborted');
    expect(result.completedSteps).toBe(1);
    expect(driver.calls).toEqual(['open@dashboard']);
    expect(result.journal.map((e) => e.status)).toEqual(['done', 'aborted', 'aborted']);
  });

  it('runs nothing when the signal is already stopped', async () => {
    const token = createStopToken();
    token.stop();
    const driver = new FakeDriver(okEcho);
    const result = await executeMacro(proposal(), driver, { now: clock, signal: token.signal });
    expect(result.status).toBe('aborted');
    expect(result.completedSteps).toBe(0);
    expect(driver.calls).toHaveLength(0);
    expect(result.journal.every((e) => e.status === 'aborted')).toBe(true);
  });
});
