/**
 * executor.ts — the brain v4 MACRO EXECUTOR: deterministic execution of
 * APPROVED decision-layer proposals (decisions.ts), through the USER's
 * OWN agent / browser extension.
 *
 * The executor never touches a browser, a network, or a platform itself.
 * It only walks a proposal's step list in order and asks an ActionDriver
 * — implemented by the user's agent/extension, which holds the real
 * browser session — to perform each step. The driver reports back what
 * it actually observed, and the executor VERIFIES it (postcondition)
 * before moving on.
 *
 * SAFETY GATES (all checked before any driver call):
 *   1. The proposal's state must be exactly 'approved'. Proposed /
 *      rejected / executed proposals are refused with an
 *      ExecutionRefusedError — nothing runs on a maybe.
 *   2. Elevated-risk proposals (decisions.ts risk flags: delete / pay /
 *      send / publish / ...) additionally require the caller to pass
 *      `confirmElevated: true`. Approval alone is not enough for those.
 *   3. dryRun walks the plan and calls NO driver methods at all.
 *
 * EXECUTION SEMANTICS (deterministic):
 *   - Steps run strictly in order, one at a time.
 *   - Postcondition: when the driver reports an `observedActionKey` for a
 *     step, it must equal the expected step key. A mismatch is a failed
 *     step; `mismatchPolicy` decides what happens next — 'abort'
 *     (default: the executor aborts the run on the failed safety check;
 *     remaining steps are journaled 'aborted', run status 'aborted') or
 *     'continue' (log it and keep going; the run still ends 'failed',
 *     never 'completed'). A plain driver failure ends the run 'failed'
 *     with the remaining steps 'skipped'.
 *   - Retries: a step is retried only when the driver reports the
 *     failure as transient (`transient: true` in its result) and the
 *     per-step retry budget (`maxRetries`, default 0) is not exhausted.
 *     Thrown driver errors and non-transient failures are never retried.
 *   - Cooperative stop: an optional stop signal is checked BETWEEN steps
 *     (never mid-step). When set, the remaining steps are journaled as
 *     'aborted' and the run ends 'aborted'.
 *   - Every step — run, retried, skipped, or never reached — produces a
 *     journal entry, so a run can be replayed/audited exactly. The
 *     server (POST /api/brain/executions) is the journal of record; this
 *     module produces the journal the client appends to it.
 *
 * Pure TypeScript, zero runtime dependencies. All timestamps come from
 * an injectable clock (`opts.now`) so tests are fully deterministic.
 */

import type { Proposal } from './decisions.js';

/* ---------------- driver contract (implemented by the user's agent) ---------------- */

/** What the driver reports after attempting one step. */
export interface DriverStepResult {
  /** True when the driver believes the step was performed. */
  ok: boolean;
  /**
   * The action key the driver actually observed being performed (e.g.
   * from the extension's action recorder). When present, the executor
   * verifies it against the expected step (postcondition check).
   */
  observedActionKey?: string;
  /** Free-form detail for the journal (never parsed by the executor). */
  detail?: string;
  /**
   * True when the failure is transient (timeout, page still loading...)
   * and the step is safe to retry. Only transient failures are retried.
   */
  transient?: boolean;
}

/**
 * The bridge to the user's own agent / extension. The executor holds no
 * browser state; the driver does. `snapshot` is optional: when the
 * caller enables `verifySnapshot`, it should return the action keys
 * observed so far, and the executor checks the current step is among
 * them after performing it.
 */
export interface ActionDriver {
  perform(step: string): Promise<DriverStepResult>;
  snapshot?(): Promise<string[]>;
}

/* ---------------- stop signal ---------------- */

/** Cooperative cancellation flag, checked between steps. */
export interface StopSignal {
  readonly stopped: boolean;
}

/** Create a stop token: pass `token.signal` in opts, call `stop()` to halt. */
export function createStopToken(): { signal: StopSignal; stop: () => void } {
  let stopped = false;
  return {
    signal: {
      get stopped() {
        return stopped;
      },
    },
    stop: () => {
      stopped = true;
    },
  };
}

function isStopped(signal: StopSignal | AbortSignal | undefined): boolean {
  if (!signal) return false;
  const s = signal as { stopped?: unknown; aborted?: unknown };
  return s.stopped === true || s.aborted === true;
}

/* ---------------- options, journal, result ---------------- */

export interface ExecuteMacroOptions {
  /** Required to run an elevated-risk proposal (gate 2). */
  confirmElevated?: boolean;
  /** What to do when an observed action key != the expected step. Default 'abort'. */
  mismatchPolicy?: 'abort' | 'continue';
  /** Per-step retries, only for driver-reported transient failures. Default 0. */
  maxRetries?: number;
  /** Walk the plan without calling the driver at all. */
  dryRun?: boolean;
  /** Cooperative stop signal (createStopToken or an AbortSignal). */
  signal?: StopSignal | AbortSignal;
  /** Also verify each step against driver.snapshot() when available. */
  verifySnapshot?: boolean;
  /** Injectable clock (epoch ms). Default Date.now. */
  now?: () => number;
}

export type JournalEntryStatus = 'done' | 'failed' | 'skipped' | 'aborted';

export interface JournalEntry {
  stepIndex: number;
  action: string;
  startedAt: number;
  endedAt: number;
  /** Driver perform() calls made for this step (0 when never attempted). */
  attempts: number;
  status: JournalEntryStatus;
  detail?: string;
}

export type ExecutionStatus = 'completed' | 'aborted' | 'failed' | 'dry-run';

export interface ExecutionResult {
  status: ExecutionStatus;
  proposalId: string;
  journal: JournalEntry[];
  /** Steps whose journal status is 'done'. */
  completedSteps: number;
  /** Index of the first failed step, when any step failed. */
  failedStep?: number;
}

/** Thrown before any driver call when a safety gate refuses the run. */
export class ExecutionRefusedError extends Error {
  readonly code: 'not-approved' | 'elevated-not-confirmed';
  readonly proposalId: string;
  constructor(code: 'not-approved' | 'elevated-not-confirmed', proposalId: string, message: string) {
    super(message);
    this.name = 'ExecutionRefusedError';
    this.code = code;
    this.proposalId = proposalId;
  }
}

/* ---------------- the runner ---------------- */

/**
 * Execute an approved proposal's steps through the driver, in order,
 * with postcondition verification, transient-only retries, cooperative
 * stop, and a full journal. Throws ExecutionRefusedError (before any
 * driver call) when the proposal is not approved, or is elevated-risk
 * without `confirmElevated: true`.
 */
export async function executeMacro(
  proposal: Proposal,
  driver: ActionDriver,
  opts: ExecuteMacroOptions = {},
): Promise<ExecutionResult> {
  // Gate 1: only an explicitly approved proposal may run.
  if (proposal.state !== 'approved') {
    throw new ExecutionRefusedError(
      'not-approved',
      proposal.id,
      `Proposal ${proposal.id} is in state '${proposal.state}' — only 'approved' proposals can be executed.`,
    );
  }
  // Gate 2: elevated risk needs a second, explicit confirmation.
  if ((proposal.risk === 'elevated' || proposal.requiresApproval) && opts.confirmElevated !== true) {
    throw new ExecutionRefusedError(
      'elevated-not-confirmed',
      proposal.id,
      `Proposal ${proposal.id} is elevated-risk (${proposal.riskReasons.join(', ') || 'flagged'}) — pass confirmElevated: true to execute it.`,
    );
  }

  const now = opts.now ?? Date.now;
  const steps = proposal.steps;
  const journal: JournalEntry[] = [];

  // Gate 3: dry-run touches nothing.
  if (opts.dryRun === true) {
    for (let i = 0; i < steps.length; i++) {
      const t = now();
      journal.push({
        stepIndex: i,
        action: steps[i],
        startedAt: t,
        endedAt: t,
        attempts: 0,
        status: 'skipped',
        detail: 'dry-run: not executed',
      });
    }
    return { status: 'dry-run', proposalId: proposal.id, journal, completedSteps: 0 };
  }

  const mismatchPolicy = opts.mismatchPolicy ?? 'abort';
  const maxRetries = Math.max(0, Math.floor(opts.maxRetries ?? 0));
  let failedStep: number | undefined;
  let runStatus: ExecutionStatus = 'completed';

  const markRemaining = (from: number, status: JournalEntryStatus, detail: string): void => {
    for (let j = from; j < steps.length; j++) {
      const t = now();
      journal.push({
        stepIndex: j,
        action: steps[j],
        startedAt: t,
        endedAt: t,
        attempts: 0,
        status,
        detail,
      });
    }
  };

  for (let i = 0; i < steps.length; i++) {
    // Cooperative stop: checked between steps, never mid-step.
    if (isStopped(opts.signal)) {
      markRemaining(i, 'aborted', 'stopped before execution');
      runStatus = 'aborted';
      break;
    }

    const step = steps[i];
    const startedAt = now();
    let attempts = 0;
    let stepStatus: JournalEntryStatus = 'done';
    let stepDetail: string | undefined;
    // How a failed step ends the run: 'fail' (driver failure — remaining
    // steps skipped), 'abort' (postcondition mismatch under the abort
    // policy — remaining steps aborted), or null (keep going).
    let haltMode: 'fail' | 'abort' | null = null;

    for (;;) {
      attempts += 1;
      let result: DriverStepResult;
      try {
        result = await driver.perform(step);
      } catch (err) {
        // A thrown error is not a driver-reported transient failure:
        // it is never retried.
        stepStatus = 'failed';
        stepDetail = `driver error: ${err instanceof Error ? err.message : String(err)}`;
        haltMode = 'fail';
        break;
      }

      if (!result.ok) {
        if (result.transient === true && attempts <= maxRetries) continue; // retry
        stepStatus = 'failed';
        stepDetail = result.detail ?? 'driver reported failure';
        haltMode = 'fail';
        break;
      }

      // Postcondition: the observed action must be the expected step.
      let mismatch: string | undefined;
      if (result.observedActionKey !== undefined && result.observedActionKey !== step) {
        mismatch = `postcondition mismatch: expected '${step}', observed '${result.observedActionKey}'`;
      } else if (opts.verifySnapshot === true && typeof driver.snapshot === 'function') {
        try {
          const observed = await driver.snapshot();
          if (!observed.includes(step)) {
            mismatch = `postcondition mismatch: '${step}' not present in driver snapshot`;
          }
        } catch {
          // A failing snapshot is observability loss, not a step failure.
        }
      }
      if (mismatch) {
        stepStatus = 'failed';
        stepDetail = result.detail ? `${mismatch} (${result.detail})` : mismatch;
        haltMode = mismatchPolicy === 'abort' ? 'abort' : null;
        break;
      }

      stepDetail = result.detail;
      break; // step done
    }

    journal.push({
      stepIndex: i,
      action: step,
      startedAt,
      endedAt: now(),
      attempts,
      status: stepStatus,
      ...(stepDetail !== undefined ? { detail: stepDetail } : {}),
    });

    if (stepStatus === 'failed') {
      if (failedStep === undefined) failedStep = i;
      if (haltMode === 'abort') {
        markRemaining(i + 1, 'aborted', 'not reached: run aborted on postcondition mismatch');
        runStatus = 'aborted';
        break;
      }
      runStatus = 'failed';
      if (haltMode === 'fail') {
        markRemaining(i + 1, 'skipped', 'not reached: run halted');
        break;
      }
      // mismatchPolicy 'continue': keep going; the run stays 'failed'.
    }
  }

  const completedSteps = journal.filter((e) => e.status === 'done').length;
  return {
    status: runStatus,
    proposalId: proposal.id,
    journal,
    completedSteps,
    ...(failedStep !== undefined ? { failedStep } : {}),
  };
}
