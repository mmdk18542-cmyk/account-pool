/**
 * decisions.ts — the brain v3 DECISION LAYER: turning mined knowledge
 * into explicit, reviewable PROPOSALS, with a feedback loop.
 *
 * The brain never executes anything. From automation candidates
 * (workflowGraph.ts) and workflow-completion plans (planner.ts) it
 * generates Proposal objects — a macro or a workflow completion, its
 * steps, a confidence, the evidence behind it, and deterministic RISK
 * FLAGS. A human (or the user's agent, under the user's rules) then
 * approves / rejects / marks executed, and that feedback is recorded:
 *
 * TRUST UPDATE (deliberate, documented): every distinct step-pattern
 * carries a trust score, default 1. Feedback multiplies it:
 *   reject  -> trust *= 0.5   (repeated rejection: 1 -> 0.5 -> 0.25 ...)
 *   approve -> trust *= 1.1   (capped at TRUST_MAX = 1.5)
 *   execute -> trust *= 1.1   (capped likewise — it was approved AND used)
 * Future proposals rank by `effectiveScore = baseScore * trust`, so a
 * pattern the user keeps rejecting sinks below fresher patterns even
 * when its raw frequency is higher, and an approved pattern floats up.
 * Trust never deletes a proposal and never blocks one — it only ranks.
 *
 * RISK FLAGS (deterministic, configurable): a proposal whose steps
 * touch an action key matching any sensitive pattern (default:
 * delete / remove / pay / send / publish / logout — substring match on
 * the lower-cased action key, e.g. "click@button#pay-now") is flagged
 * risk 'elevated' and marked requiresApproval. Everything else is
 * 'standard'. Elevated proposals are the ones a UI/agent must never
 * auto-approve.
 *
 * Pure functions + a tiny in-memory store interface; the facade
 * (brain.ts BrainV3) persists proposals + trust inside its model.
 */

import type { AutomationCandidate } from './workflowGraph.js';
import type { WorkflowPlan } from './planner.js';

export type ProposalKind = 'macro' | 'completion';
export type ProposalState = 'proposed' | 'approved' | 'rejected' | 'executed';
export type ProposalRisk = 'standard' | 'elevated';
export type FeedbackDecision = 'approve' | 'reject' | 'execute';

/** Default sensitive substrings: steps touching these need approval. */
export const DEFAULT_SENSITIVE_PATTERNS: readonly string[] = [
  'delete',
  'remove',
  'pay',
  'send',
  'publish',
  'logout',
];

/** Trust bounds for the multiplicative feedback update (see header). */
export const TRUST_MIN = 0.05;
export const TRUST_MAX = 1.5;
export const TRUST_REJECT_FACTOR = 0.5;
export const TRUST_APPROVE_FACTOR = 1.1;

export interface ProposalEvidence {
  /** Total occurrences of the pattern across the corpus. */
  frequency: number;
  /** Sessions/traces containing the pattern at least once. */
  support: number;
  /** support / number of sessions, when known. */
  supportRatio?: number;
  /** The miner's own ranking score (frequency * length for macros). */
  score?: number;
  /** Where the proposal came from: 'automation-candidate' | 'plan'. */
  source: string;
}

export interface Proposal {
  id: string;
  kind: ProposalKind;
  /** The step list the macro / completion would perform, in order. */
  steps: string[];
  /** Confidence in [0, 1] (see confidenceFor — documented there). */
  confidence: number;
  evidence: ProposalEvidence;
  risk: ProposalRisk;
  /** The sensitive patterns that fired (empty for standard risk). */
  riskReasons: string[];
  /** Elevated-risk proposals always require explicit approval. */
  requiresApproval: boolean;
  state: ProposalState;
  /** Stable key of the step pattern (trust is tracked per pattern). */
  patternKey: string;
  /** Trust score for this pattern at generation time. */
  trust: number;
  /** Ranking score after trust: base score * trust. */
  effectiveScore: number;
  createdAt: number;
  decidedAt?: number;
  decision?: FeedbackDecision;
}

/** Stable identity of a step pattern: same steps -> same key. */
export function patternKeyOf(steps: string[]): string {
  return JSON.stringify(steps);
}

/** Small deterministic string hash (FNV-1a) for proposal ids. */
export function hashPatternKey(key: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

export interface RiskAssessment {
  risk: ProposalRisk;
  reasons: string[];
}

/**
 * Assess a step list's risk: any step whose lower-cased action key
 * contains any sensitive pattern (as a substring) raises the risk to
 * 'elevated'. `patterns` replaces the default list when supplied.
 */
export function assessRisk(
  steps: string[],
  patterns: readonly string[] = DEFAULT_SENSITIVE_PATTERNS,
): RiskAssessment {
  const reasons = new Set<string>();
  for (const step of steps) {
    const lower = step.toLowerCase();
    for (const pattern of patterns) {
      if (pattern && lower.includes(pattern.toLowerCase())) reasons.add(pattern);
    }
  }
  const fired = [...reasons];
  return { risk: fired.length > 0 ? 'elevated' : 'standard', reasons: fired };
}

/**
 * Confidence for a mined pattern, in [0, 1]: primarily the share of
 * sessions that contain it (supportRatio — "in 3 of 4 sessions the user
 * did exactly this"); when no session share is known, a saturating
 * function of raw frequency, frequency / (frequency + 3), so 3
 * occurrences ≈ 0.5 and 9 ≈ 0.75. Deterministic, no hidden constants
 * beyond the documented saturation point.
 */
export function confidenceFor(evidence: { frequency: number; supportRatio?: number }): number {
  if (evidence.supportRatio !== undefined && isFinite(evidence.supportRatio)) {
    return Math.min(1, Math.max(0, evidence.supportRatio));
  }
  const f = Math.max(0, evidence.frequency);
  return f / (f + 3);
}

export interface GenerateProposalsOptions {
  /** Sensitive substrings for risk flags (default DEFAULT_SENSITIVE_PATTERNS). */
  sensitivePatterns?: readonly string[];
  /** Per-pattern trust scores (patternKey -> trust); missing = 1. */
  trust?: Record<string, number>;
  /** Creation timestamp (epoch ms). Default Date.now(). */
  now?: number;
  /** Cap on proposals returned (after ranking). Default 20. */
  limit?: number;
}

function makeProposal(
  kind: ProposalKind,
  steps: string[],
  evidence: ProposalEvidence,
  baseScore: number,
  options: GenerateProposalsOptions,
): Proposal {
  const patternKey = patternKeyOf(steps);
  const trust = options.trust?.[patternKey] ?? 1;
  const { risk, reasons } = assessRisk(steps, options.sensitivePatterns);
  return {
    id: `prop-${kind}-${hashPatternKey(patternKey)}`,
    kind,
    steps: [...steps],
    confidence: confidenceFor(evidence),
    evidence,
    risk,
    riskReasons: reasons,
    requiresApproval: risk === 'elevated',
    state: 'proposed',
    patternKey,
    trust,
    effectiveScore: baseScore * trust,
    createdAt: options.now ?? Date.now(),
  };
}

/**
 * Generate proposals from automation candidates (kind 'macro', steps =
 * the full candidate) and completion plans (kind 'completion', steps =
 * the plan's REMAINING steps — what an agent would still have to do).
 * Ranked by effectiveScore (base score * trust), so feedback history
 * shapes the ranking. Duplicated step patterns keep the stronger entry.
 */
export function generateProposals(
  input: { candidates?: AutomationCandidate[]; plans?: WorkflowPlan[] },
  options: GenerateProposalsOptions = {},
): Proposal[] {
  const byKey = new Map<string, Proposal>();
  const consider = (p: Proposal) => {
    const key = `${p.kind}${p.patternKey}`;
    const existing = byKey.get(key);
    if (!existing || p.effectiveScore > existing.effectiveScore) byKey.set(key, p);
  };

  for (const c of input.candidates ?? []) {
    consider(
      makeProposal(
        'macro',
        c.steps,
        {
          frequency: c.frequency,
          support: c.support,
          supportRatio: c.supportRatio,
          score: c.score,
          source: 'automation-candidate',
        },
        c.score,
        options,
      ),
    );
  }

  for (const plan of input.plans ?? []) {
    if (plan.remainingSteps.length === 0) continue;
    const baseScore =
      plan.completionRatio * (plan.frequency ?? plan.support) * plan.remainingSteps.length;
    consider(
      makeProposal(
        'completion',
        plan.remainingSteps,
        {
          frequency: plan.frequency ?? plan.support,
          support: plan.support,
          supportRatio: plan.supportRatio,
          score: baseScore,
          source: `plan:${plan.source}`,
        },
        baseScore,
        options,
      ),
    );
  }

  return [...byKey.values()]
    .sort(
      (a, b) =>
        b.effectiveScore - a.effectiveScore ||
        b.confidence - a.confidence ||
        a.id.localeCompare(b.id),
    )
    .slice(0, Math.max(0, options.limit ?? 20));
}

/**
 * Apply one feedback decision to a proposal + the trust table (pure:
 * returns new objects). State transition: proposed -> approved /
 * rejected / executed (feedback on an already-decided proposal updates
 * its state and applies the trust factor again — every explicit user
 * verdict counts). See the module header for the trust update rule.
 */
export function applyFeedback(
  proposal: Proposal,
  decision: FeedbackDecision,
  trust: Record<string, number>,
  now: number = Date.now(),
): { proposal: Proposal; trust: Record<string, number> } {
  const current = trust[proposal.patternKey] ?? 1;
  const factor = decision === 'reject' ? TRUST_REJECT_FACTOR : TRUST_APPROVE_FACTOR;
  const next = Math.min(TRUST_MAX, Math.max(TRUST_MIN, current * factor));
  const state: ProposalState =
    decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'executed';
  return {
    proposal: { ...proposal, state, decision, decidedAt: now, trust: next },
    trust: { ...trust, [proposal.patternKey]: next },
  };
}

/** Minimal proposal-store interface (the facade persists it in-model). */
export interface ProposalStore {
  list(): Proposal[];
  get(id: string): Proposal | undefined;
  put(proposal: Proposal): void;
}

/** In-memory ProposalStore (reference implementation / tests). */
export class MemoryProposalStore implements ProposalStore {
  private byId = new Map<string, Proposal>();

  list(): Proposal[] {
    return [...this.byId.values()];
  }

  get(id: string): Proposal | undefined {
    return this.byId.get(id);
  }

  put(proposal: Proposal): void {
    this.byId.set(proposal.id, proposal);
  }
}
