/**
 * digest.ts — Brain v4 insights digest: a deterministic, templated
 * summary of the brain's state (insights + session guard + routines +
 * decision layer + execution journal), with deltas against a previous
 * digest.
 *
 * NO AI anywhere near this module: every line is a fixed template over
 * computed numbers, so the same state always produces the same digest —
 * it can be diffed, stored, and shown in the extension/CLI verbatim.
 * Numbers the caller cannot supply (anomalies, routines kept/missed)
 * stay `null` in the headline and are simply absent from the lines —
 * the digest never invents a figure.
 */

import type { BrainInsights } from './brain.js';
import type { ProposalState } from './decisions.js';
import type { ExecutionResult } from './executor.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DigestHeadline {
  /** Sessions (traces) the brain was trained on. */
  sessions: number;
  /** Walk-forward hit@1 of the last self-evaluation (null if never run). */
  hitRateAt1: number | null;
  hitRateAt3: number | null;
  mrr: number | null;
  /** The naive baseline's hit@1 from the same evaluation. */
  baselineHitRateAt1: number | null;
  /** Top habit as 'a → b → c' (null when no pattern was mined). */
  topHabit: string | null;
  /** Sessions containing the top habit. */
  topHabitSupport: number | null;
  routineCount: number;
  /** Routines observed as expected in the period (caller-supplied). */
  routinesKept: number | null;
  /** Routines expected but missing (caller-supplied, e.g. from deviation alerts). */
  routinesMissed: number | null;
  /** Sessions the guard judged anomalous (caller-supplied). */
  anomalies: number | null;
  /** True when the insights' drift status flags drift in the run series. */
  driftDetected: boolean | null;
  proposalsByState: Record<ProposalState, number>;
  pendingProposals: number;
  /** Macro executions in the journal (all statuses). */
  executions: number;
  /** completed / (completed + failed + aborted); dry-runs excluded. Null when no real run exists. */
  executionSuccessRate: number | null;
  /** Brain v5: semantic workflows in the versioned library (null when unknown). */
  librarySize: number | null;
  /** Brain v5: top semantic workflow as 'name — step → step' (null when none). */
  topSemanticWorkflow: string | null;
  /** Brain v5: next-run forecast point + 95% interval (null when no forecast). */
  forecastNext: number | null;
  forecastLower95: number | null;
  forecastUpper95: number | null;
}

export interface DigestChange {
  /** Stable metric key (matches a DigestHeadline field). */
  metric: string;
  /** Human label used in the rendered line. */
  label: string;
  before: number | null;
  after: number | null;
  /** after - before (null unless both sides are known). */
  delta: number | null;
}

export interface InsightsDigest {
  /** The window the digest describes (null when unknown). */
  period: { from: number; to: number } | null;
  generatedAt: number;
  headline: DigestHeadline;
  /** Deltas vs the previous digest (empty for the first digest). */
  changes: DigestChange[];
  /** Plain-language lines, in display order. Pure templates over the numbers. */
  lines: string[];
}

export interface BuildDigestInput {
  insights: BrainInsights;
  /** Execution journal (facade executions or server execution runs mapped to ExecutionResult). */
  executions?: ExecutionResult[];
  /** Anomalous-session count from the session guard, when the caller scored sessions. */
  anomalies?: number | null;
  routinesKept?: number | null;
  routinesMissed?: number | null;
  period?: { from: number; to: number } | null;
  /** Injectable clock for generatedAt. Default Date.now. */
  now?: number;
  /** Brain v5: size of the versioned semantic workflow library. */
  librarySize?: number | null;
  /** Brain v5: top semantic workflow label ('name — steps'). */
  topSemanticWorkflow?: string | null;
  /** Brain v5: latest run forecast (next point + 95% prediction interval). */
  forecast?: { point: number; lower95: number; upper95: number; slopePerStep: number } | null;
}

// ---------------------------------------------------------------------------
// Formatting (deterministic: fixed precision, no locale dependence)
// ---------------------------------------------------------------------------

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`;
}

function fixed(x: number, digits = 3): string {
  return x.toFixed(digits);
}

function signed(x: number, digits = 3): string {
  return `${x >= 0 ? '+' : ''}${x.toFixed(digits)}`;
}

function signedPctPoints(x: number): string {
  const v = x * 100;
  return `${v >= 0 ? '+' : ''}${v.toFixed(1)} pts`;
}

// ---------------------------------------------------------------------------
// The builder
// ---------------------------------------------------------------------------

const CHANGE_METRICS: Array<{
  metric: keyof DigestHeadline;
  label: string;
  format: (x: number) => string;
  formatDelta: (x: number) => string;
}> = [
  { metric: 'sessions', label: 'Sessions', format: (x) => `${x}`, formatDelta: (x) => signed(x, 0) },
  { metric: 'hitRateAt1', label: 'Prediction hit@1', format: pct, formatDelta: signedPctPoints },
  { metric: 'hitRateAt3', label: 'Prediction hit@3', format: pct, formatDelta: signedPctPoints },
  { metric: 'mrr', label: 'Prediction MRR', format: (x) => fixed(x), formatDelta: (x) => signed(x) },
  { metric: 'routineCount', label: 'Routines', format: (x) => `${x}`, formatDelta: (x) => signed(x, 0) },
  { metric: 'anomalies', label: 'Anomalous sessions', format: (x) => `${x}`, formatDelta: (x) => signed(x, 0) },
  { metric: 'pendingProposals', label: 'Pending proposals', format: (x) => `${x}`, formatDelta: (x) => signed(x, 0) },
  { metric: 'executions', label: 'Executions', format: (x) => `${x}`, formatDelta: (x) => signed(x, 0) },
  {
    metric: 'executionSuccessRate',
    label: 'Execution success rate',
    format: pct,
    formatDelta: signedPctPoints,
  },
  { metric: 'librarySize', label: 'Workflow library size', format: (x) => `${x}`, formatDelta: (x) => signed(x, 0) },
];

/**
 * Build the digest. `previous` (an earlier digest) enables the delta
 * section; pass null for the first digest. Everything is derived from
 * the inputs — no hidden state, no randomness, no clock except the
 * injectable `now`.
 */
export function buildDigest(
  input: BuildDigestInput,
  previous: InsightsDigest | null = null,
): InsightsDigest {
  const ins = input.insights;
  const now = input.now ?? Date.now();
  const executions = input.executions ?? [];

  const health = ins.predictionHealth;
  const top = ins.topHabits[0] ?? null;

  let realRuns = 0;
  let completed = 0;
  for (const run of executions) {
    if (run.status === 'dry-run') continue;
    realRuns += 1;
    if (run.status === 'completed') completed += 1;
  }

  const drift = ins.driftStatus;
  const driftDetected =
    drift == null
      ? null
      : Boolean(
          drift.drift?.drifted ||
            drift.robustDrift?.drifted ||
            drift.cusumSignalIndex !== null,
        );

  const headline: DigestHeadline = {
    sessions: ins.traceCount,
    hitRateAt1: health ? health.hitRateAt1 : null,
    hitRateAt3: health ? health.hitRateAt3 : null,
    mrr: health ? health.mrr : null,
    baselineHitRateAt1: ins.predictionBaseline ? ins.predictionBaseline.hitRateAt1 : null,
    topHabit: top ? top.sequence.join(' → ') : null,
    topHabitSupport: top ? top.support : null,
    routineCount: ins.routineCount,
    routinesKept: input.routinesKept ?? null,
    routinesMissed: input.routinesMissed ?? null,
    anomalies: input.anomalies ?? null,
    driftDetected,
    proposalsByState: { ...ins.proposalsByState },
    pendingProposals: ins.pendingProposals,
    executions: executions.length,
    executionSuccessRate: realRuns > 0 ? completed / realRuns : null,
    librarySize: input.librarySize ?? null,
    topSemanticWorkflow: input.topSemanticWorkflow ?? null,
    forecastNext: input.forecast ? input.forecast.point : null,
    forecastLower95: input.forecast ? input.forecast.lower95 : null,
    forecastUpper95: input.forecast ? input.forecast.upper95 : null,
  };

  // ---- deltas vs the previous digest -------------------------------------
  const changes: DigestChange[] = [];
  if (previous) {
    for (const { metric, label } of CHANGE_METRICS) {
      const before = previous.headline[metric] as number | null;
      const after = headline[metric] as number | null;
      if (before === null || after === null) continue;
      changes.push({ metric, label, before, after, delta: after - before });
    }
  }

  // ---- templated lines -----------------------------------------------------
  const lines: string[] = [];
  lines.push(
    `Sessions in the model: ${headline.sessions}` +
      (ins.trainedAt > 0 ? ` (trained ${new Date(ins.trainedAt).toISOString()}).` : ' (never trained).'),
  );
  if (top) {
    lines.push(
      `Top habit: ${headline.topHabit} — present in ${top.support} of ${ins.traceCount} sessions (${pct(top.supportRatio)}).`,
    );
  } else {
    lines.push('Top habit: none mined yet.');
  }
  if (health) {
    const base =
      headline.baselineHitRateAt1 !== null
        ? ` (naive baseline hit@1 ${pct(headline.baselineHitRateAt1)})`
        : '';
    lines.push(
      `Prediction health: hit@1 ${pct(health.hitRateAt1)}, hit@3 ${pct(health.hitRateAt3)}, MRR ${fixed(health.mrr)} over ${health.predictions} walk-forward predictions${base}.`,
    );
  } else {
    lines.push('Prediction health: not evaluated yet — run selfEvaluate() or trainEnsemble().');
  }
  lines.push(`Routines detected: ${headline.routineCount}.`);
  if (headline.routinesKept !== null || headline.routinesMissed !== null) {
    lines.push(
      `Routines kept: ${headline.routinesKept ?? '—'}, missed: ${headline.routinesMissed ?? '—'}.`,
    );
  }
  if (headline.anomalies !== null) {
    lines.push(`Anomalous sessions flagged by the guard: ${headline.anomalies}.`);
  }
  if (driftDetected !== null) {
    lines.push(
      driftDetected
        ? `Drift: detected in the recent algorithm-run series (${drift?.runCount ?? 0} runs, ${drift?.robustAnomalyCount ?? 0} robust anomalies).`
        : `Drift: none detected in the recent algorithm-run series (${drift?.runCount ?? 0} runs).`,
    );
  }
  const byState = headline.proposalsByState;
  lines.push(
    `Proposals: ${byState.proposed} proposed, ${byState.approved} approved, ${byState.rejected} rejected, ${byState.executed} executed.`,
  );
  if (executions.length > 0) {
    lines.push(
      headline.executionSuccessRate !== null
        ? `Macro executions: ${executions.length} journaled, ${pct(headline.executionSuccessRate)} of real runs completed.`
        : `Macro executions: ${executions.length} journaled (dry-runs only).`,
    );
  } else {
    lines.push('Macro executions: none journaled yet.');
  }
  if (headline.librarySize !== null) {
    lines.push(
      `Workflow library: ${headline.librarySize} semantic workflow${headline.librarySize === 1 ? '' : 's'}` +
        (headline.topSemanticWorkflow ? ` (top: ${headline.topSemanticWorkflow}).` : '.'),
    );
  }
  if (headline.forecastNext !== null) {
    lines.push(
      `Run forecast: next score ≈ ${fixed(headline.forecastNext)} (95% PI ${fixed(headline.forecastLower95 ?? 0)}–${fixed(headline.forecastUpper95 ?? 0)}).`,
    );
  }
  for (const change of changes) {
    const spec = CHANGE_METRICS.find((m) => m.metric === change.metric);
    if (!spec || change.before === null || change.after === null || change.delta === null) continue;
    if (change.delta === 0) {
      lines.push(`Since the previous digest: ${change.label} unchanged at ${spec.format(change.after)}.`);
    } else {
      lines.push(
        `Since the previous digest: ${change.label} ${spec.format(change.before)} → ${spec.format(change.after)} (${spec.formatDelta(change.delta)}).`,
      );
    }
  }

  return {
    period: input.period ?? null,
    generatedAt: now,
    headline,
    changes,
    lines,
  };
}
