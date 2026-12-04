/**
 * planner.ts — workflow completion planning (brain v3, part 2).
 *
 * Given the workflows the brain already knows — frequent sequences from
 * patterns.ts and/or automation candidates from workflowGraph.ts — and
 * the user's CURRENT partial action sequence, answer:
 *
 *   "which known workflow am I in the middle of, what remains of it,
 *    how far along am I, and what is the single most likely next step?"
 *
 * Two match modes:
 *  - 'prefix': the partial sequence is exactly the workflow's opening
 *    steps (contiguous, no gaps). Match quality 1.
 *  - 'subsequence': the partial sequence appears inside the workflow in
 *    order but with unrelated steps in between (gap-tolerant). Match
 *    quality = matched steps / workflow steps consumed, so gaps cost.
 *
 * The next step's FOLLOW-THROUGH RATE comes from the workflow graph
 * built over the source traces (how often, after the last matched step,
 * the user actually continued with the workflow's next step rather than
 * doing something else). Remaining-time estimates come from an optional
 * per-step median-gap model built from the same traces. Both degrade to
 * null when no traces / gap model are supplied — never guessed.
 *
 * Pure deterministic counting — no ML, no dependencies.
 */

import {
  actionKey,
  extractFrequentSequences,
  type FrequentSequence,
  type Trace,
  type TraceEvent,
} from './patterns.js';
import {
  buildWorkflowGraph,
  type AutomationCandidate,
  type WorkflowGraph,
} from './workflowGraph.js';

// ---------------------------------------------------------------------------
// Workflow sources — normalize patterns.ts / workflowGraph.ts shapes
// ---------------------------------------------------------------------------

/** A known workflow, normalized from either mining source. */
export interface KnownWorkflow {
  /** The workflow's action keys, in order. */
  steps: string[];
  /** Traces containing this workflow at least once. */
  support: number;
  /** support / number of traces, when known. */
  supportRatio?: number;
  /** Total occurrences across all traces, when known. */
  frequency?: number;
  /** Which miner produced this workflow. */
  source: 'frequent-sequence' | 'automation-candidate';
}

/** Anything the planner can treat as a known workflow. */
export type WorkflowSourceItem = FrequentSequence | AutomationCandidate | KnownWorkflow;

function isKnownWorkflow(item: WorkflowSourceItem): item is KnownWorkflow {
  return (item as KnownWorkflow).source !== undefined && Array.isArray((item as KnownWorkflow).steps);
}

function isAutomationCandidate(item: WorkflowSourceItem): item is AutomationCandidate {
  return Array.isArray((item as AutomationCandidate).steps) && !isKnownWorkflow(item);
}

/** Normalize frequent sequences / automation candidates into KnownWorkflows. */
export function normalizeWorkflows(items: WorkflowSourceItem[]): KnownWorkflow[] {
  const out: KnownWorkflow[] = [];
  for (const item of items) {
    if (isKnownWorkflow(item)) {
      out.push(item);
    } else if (isAutomationCandidate(item)) {
      out.push({
        steps: item.steps,
        support: item.support,
        supportRatio: item.supportRatio,
        frequency: item.frequency,
        source: 'automation-candidate',
      });
    } else {
      const seq = item as FrequentSequence;
      out.push({
        steps: seq.sequence,
        support: seq.support,
        supportRatio: seq.supportRatio,
        frequency: seq.count,
        source: 'frequent-sequence',
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Step gap model — median time AFTER each action, for remaining-time estimates
// ---------------------------------------------------------------------------

export interface StepGapModel {
  /** Median ms from an occurrence of this action to the next event in its session. */
  medianGapAfterMs: Record<string, number>;
  /** Median ms over every consecutive gap in the corpus (fallback). */
  defaultMedianGapMs: number;
  /** Total gaps the model was built from. */
  gapCount: number;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Build the per-step median-gap model from recorded traces: for every
 * action, the median time until the NEXT event in the same session.
 * Used to estimate how long the remaining steps of a workflow will take.
 */
export function buildStepGapModel(traces: Trace[]): StepGapModel {
  const byAction = new Map<string, number[]>();
  const all: number[] = [];
  for (const trace of traces) {
    for (let i = 0; i + 1 < trace.length; i++) {
      const gap = Math.max(0, trace[i + 1].timestamp - trace[i].timestamp);
      const key = actionKey(trace[i]);
      if (!byAction.has(key)) byAction.set(key, []);
      byAction.get(key)!.push(gap);
      all.push(gap);
    }
  }
  const medianGapAfterMs: Record<string, number> = {};
  for (const [key, gaps] of byAction) medianGapAfterMs[key] = median(gaps);
  return {
    medianGapAfterMs,
    defaultMedianGapMs: median(all),
    gapCount: all.length,
  };
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

export type PlanMatchMode = 'prefix' | 'subsequence';

export interface WorkflowPlan {
  /** The full known workflow (action keys, in order). */
  workflow: string[];
  /** Which miner produced this workflow. */
  source: KnownWorkflow['source'];
  /** Traces containing this workflow at least once. */
  support: number;
  supportRatio?: number;
  frequency?: number;
  /** How the partial sequence matched: exact prefix or gap-tolerant. */
  matchMode: PlanMatchMode;
  /**
   * Match quality in (0, 1]: 1 for an exact prefix; for a subsequence
   * match, matched steps / workflow steps consumed (gaps lower it).
   */
  matchQuality: number;
  /** Workflow steps consumed by the match (position reached). */
  matchedSteps: number;
  /** matchedSteps / workflow length, in (0, 1]. */
  completionRatio: number;
  /** completionRatio * 100. */
  completionPercent: number;
  /** The workflow steps still to come, in order. */
  remainingSteps: string[];
  /** The single most likely next step (first remaining step), or null when complete. */
  nextStep: string | null;
  /**
   * Historical rate in [0, 1] at which the user, after the last matched
   * step, actually continued with `nextStep` (workflow-graph edge share).
   * Null when no source traces were supplied or the step was never seen
   * with an outgoing transition.
   */
  nextStepFollowThroughRate: number | null;
  /**
   * Estimated ms to finish the remaining steps, from the gap model:
   * the sum of median gaps after each preceding step. 0 when nothing
   * remains; null when no gap model is available.
   */
  estimatedRemainingMs: number | null;
}

export interface PlanOptions {
  /** Which match modes to try. Default 'both' (prefix preferred). */
  mode?: 'prefix' | 'subsequence' | 'both';
  /** Cap on plans returned (after ranking). Default 10. */
  limit?: number;
  /** Minimum completion ratio for a plan to be returned. Default 0. */
  minCompletionRatio?: number;
}

export interface PlanSource {
  /**
   * Known workflows (frequent sequences, automation candidates, or
   * pre-normalized KnownWorkflows). When omitted, workflows are mined
   * from `traces` with extractFrequentSequences defaults.
   */
  workflows?: WorkflowSourceItem[];
  /** Source traces: enable follow-through rates and (unless a gap model is given) time estimates. */
  traces?: Trace[];
  /** Prebuilt gap model; overrides the one derived from `traces`. */
  gapModel?: StepGapModel;
  /** Options forwarded to extractFrequentSequences when mining from traces. */
  miningOptions?: Parameters<typeof extractFrequentSequences>[1];
}

interface Match {
  mode: PlanMatchMode;
  /** Workflow steps consumed (position just past the last matched step). */
  consumed: number;
  quality: number;
}

function prefixMatch(workflow: string[], partial: string[]): Match | null {
  if (partial.length > workflow.length) return null;
  for (let i = 0; i < partial.length; i++) {
    if (workflow[i] !== partial[i]) return null;
  }
  return { mode: 'prefix', consumed: partial.length, quality: 1 };
}

function subsequenceMatch(workflow: string[], partial: string[]): Match | null {
  let p = 0;
  let consumed = 0;
  for (let i = 0; i < workflow.length && p < partial.length; i++) {
    if (workflow[i] === partial[p]) {
      p += 1;
      consumed = i + 1;
    }
  }
  if (p < partial.length) return null; // not all partial steps found, in order
  return {
    mode: 'subsequence',
    consumed,
    quality: consumed > 0 ? partial.length / consumed : 0,
  };
}

function followThroughRate(
  graph: WorkflowGraph | null,
  lastMatchedStep: string,
  nextStep: string,
): number | null {
  if (!graph) return null;
  const node = graph.nodes[lastMatchedStep];
  const edge = graph.edges[lastMatchedStep]?.[nextStep];
  if (!node || !edge || node.outgoing <= 0) return null;
  return edge.count / node.outgoing;
}

function estimateRemaining(
  workflow: string[],
  consumed: number,
  gapModel: StepGapModel | null,
): number | null {
  const remaining = workflow.length - consumed;
  if (remaining <= 0) return 0;
  if (!gapModel) return null;
  let total = 0;
  for (let i = consumed; i < workflow.length; i++) {
    const prev = workflow[i - 1];
    const gap = gapModel.medianGapAfterMs[prev] ?? gapModel.defaultMedianGapMs;
    total += gap;
  }
  return total;
}

/**
 * Plan the completion of the workflows the user appears to be in the
 * middle of. `partial` is the current action sequence (action keys or
 * raw trace events, most recent last). Returns matching workflows with
 * their remaining steps, ranked by completion ratio, then support.
 * An empty partial sequence matches nothing (returns []).
 */
export function planWorkflowCompletion(
  partial: Array<string | TraceEvent>,
  source: PlanSource,
  options: PlanOptions = {},
): WorkflowPlan[] {
  const keys = partial.map((p) => (typeof p === 'string' ? p : actionKey(p)));
  if (keys.length === 0) return [];

  const workflows = source.workflows
    ? normalizeWorkflows(source.workflows)
    : source.traces
      ? normalizeWorkflows(extractFrequentSequences(source.traces, source.miningOptions))
      : [];
  if (workflows.length === 0) return [];

  const mode = options.mode ?? 'both';
  const limit = options.limit ?? 10;
  const minCompletion = options.minCompletionRatio ?? 0;

  const graph = source.traces ? buildWorkflowGraph(source.traces) : null;
  const gapModel =
    source.gapModel ?? (source.traces ? buildStepGapModel(source.traces) : null);

  const plans: WorkflowPlan[] = [];
  const seen = new Set<string>();
  for (const wf of workflows) {
    if (wf.steps.length === 0 || keys.length > wf.steps.length) continue;
    const dedupeKey = JSON.stringify(wf.steps);
    if (seen.has(dedupeKey)) continue;

    let match: Match | null = null;
    if (mode === 'prefix' || mode === 'both') match = prefixMatch(wf.steps, keys);
    if (!match && (mode === 'subsequence' || mode === 'both')) {
      match = subsequenceMatch(wf.steps, keys);
    }
    if (!match) continue;
    seen.add(dedupeKey);

    const completionRatio = match.consumed / wf.steps.length;
    if (completionRatio < minCompletion) continue;
    const remainingSteps = wf.steps.slice(match.consumed);
    const nextStep = remainingSteps.length > 0 ? remainingSteps[0] : null;
    const lastMatched = wf.steps[match.consumed - 1];

    plans.push({
      workflow: wf.steps,
      source: wf.source,
      support: wf.support,
      supportRatio: wf.supportRatio,
      frequency: wf.frequency,
      matchMode: match.mode,
      matchQuality: match.quality,
      matchedSteps: match.consumed,
      completionRatio,
      completionPercent: completionRatio * 100,
      remainingSteps,
      nextStep,
      nextStepFollowThroughRate:
        nextStep !== null ? followThroughRate(graph, lastMatched, nextStep) : null,
      estimatedRemainingMs: estimateRemaining(wf.steps, match.consumed, gapModel),
    });
  }

  plans.sort(
    (a, b) =>
      b.completionRatio - a.completionRatio ||
      b.support - a.support ||
      b.matchQuality - a.matchQuality ||
      JSON.stringify(a.workflow).localeCompare(JSON.stringify(b.workflow)),
  );
  return plans.slice(0, Math.max(0, limit));
}
