/**
 * sessionGuard.ts — BEHAVIORAL ANOMALY guard (brain v4, part 2).
 *
 * "This doesn't look like your usual operation." The guard learns the
 * user's OWN behavior model from his OWN recorded sessions — markov2
 * transitions (what he does after what), temporal routines (when he
 * usually does it) — and scores how well a live/recent session fits:
 *
 *   per-step surprise = -log2( P(observed action | context) )
 *     using the markov2 model's own backoff + smoothing; a probability
 *     floor keeps a never-seen step finite instead of infinite, and
 *     steps whose raw model probability is exactly 0 are ALSO counted
 *     separately (they are the strongest foreign-behavior signal).
 *
 *   session score = meanSurprise
 *                 + zeroWeight * shareOfZeroProbabilitySteps
 *                 + timeWeight * (startDeviationMinutes / 60)
 *
 * The user's normal band is learned from his historical sessions: every
 * historical session is scored against the model and the p50/p90/p99 of
 * those scores become the band. Verdicts: score <= p90 'normal',
 * <= p99 'unusual', above p99 'anomalous' (percentiles configurable).
 * Every assessment carries its top-surprise steps as evidence — action,
 * context, probability, surprise — so the verdict is always auditable.
 *
 * Pure deterministic statistics over the user's own data, zero deps.
 */

import {
  trainMarkov2,
  type Markov2Model,
  type Markov2Options,
} from './markov2.js';
import { actionKey, toKeySequence, type Trace } from './patterns.js';
import {
  detectRoutines,
  sessionStartInfo,
  trainTemporalModel,
  type Routine,
  type TemporalModel,
} from './temporal.js';

const SEP = '\u0001';

// ---------------------------------------------------------------------------
// Behavior model
// ---------------------------------------------------------------------------

export interface BehaviorModel {
  /** Transition model: what the user does after what. */
  markov: Markov2Model;
  /** Temporal model the routines were derived from. */
  temporal: TemporalModel;
  /** Learned routine signatures (start hour + platform + opening moves). */
  routines: Routine[];
}

export interface TrainBehaviorModelOptions {
  /** Markov2 training options. Default { maxOrder: 2, smoothing: 0.1 } —
   *  a small add-k so in-vocabulary-but-unseen transitions get a small
   *  finite probability instead of a hard zero. */
  markov?: Markov2Options;
  /** Minimum sessions for a (hour, platform) group to count as a routine. Default 2. */
  routineMinSessions?: number;
}

/** Learn the user's behavior model (transitions + temporal + routines). */
export function trainBehaviorModel(
  traces: Trace[],
  options: TrainBehaviorModelOptions = {},
): BehaviorModel {
  return {
    markov: trainMarkov2(traces, options.markov ?? { maxOrder: 2, smoothing: 0.1 }),
    temporal: trainTemporalModel(traces),
    routines: detectRoutines(traces, { minSessions: options.routineMinSessions ?? 2 }),
  };
}

// ---------------------------------------------------------------------------
// Probability plumbing (mirrors markov2's own backoff + smoothing)
// ---------------------------------------------------------------------------

interface RawProbability {
  probability: number;
  count: number;
  contextCount: number;
  order: number;
  context: string[];
}

/**
 * Probability of `action` after `context` under the markov2 model,
 * using its own highest-matching-order backoff and add-k smoothing —
 * identical arithmetic to predictNextMarkov2 for one named action.
 * Actions outside the model's vocabulary have probability exactly 0.
 */
function markovActionProbability(
  model: Markov2Model,
  context: string[],
  action: string,
): RawProbability {
  if (model.totalTokens === 0 || model.vocabSize === 0) {
    return { probability: 0, count: 0, contextCount: 0, order: 0, context: [] };
  }
  const s = model.smoothing;
  const vocab = model.vocabSize;
  // The model's distribution covers its vocabulary only: an action that
  // was never seen in training has probability exactly 0, however much
  // smoothing the model carries (smoothing spreads mass across the
  // vocabulary, never outside it).
  const inVocab = model.unigram[action] !== undefined;
  const highest = Math.min(model.maxOrder, context.length);
  for (let order = highest; order >= 1; order--) {
    const ctx = context.slice(context.length - order);
    const key = ctx.join(SEP);
    const row = model.counts[String(order)]?.[key];
    const total = model.contextTotals[String(order)]?.[key] ?? 0;
    if (row && total > 0) {
      const count = row[action] ?? 0;
      const denom = total + s * vocab;
      return {
        probability: inVocab && denom > 0 ? (count + s) / denom : 0,
        count,
        contextCount: total,
        order,
        context: ctx,
      };
    }
  }
  const count = model.unigram[action] ?? 0;
  const denom = model.totalTokens + s * vocab;
  return {
    probability: inVocab && denom > 0 ? (count + s) / denom : 0,
    count,
    contextCount: model.totalTokens,
    order: 0,
    context: [],
  };
}

// ---------------------------------------------------------------------------
// Session scoring
// ---------------------------------------------------------------------------

export interface ScoreWeights {
  /** Bits added per unit share of zero-probability steps. Default 4. */
  zeroWeight?: number;
  /** Bits added per HOUR of start-time deviation from the nearest routine. Default 1. */
  timeWeightPerHour?: number;
  /** Probability floor for the surprise logarithm: surprise is capped
   *  at -log2(floor). Default 1e-6 (~19.9 bits). */
  probabilityFloor?: number;
}

export interface StepEvidence {
  /** Index of the observed action inside the session (1-based transition target). */
  index: number;
  /** Previous action key (the immediate context tail). */
  from: string;
  /** The observed action key. */
  action: string;
  /** Context actually used by the model (suffix, length = backoff order used). */
  context: string[];
  /** Backoff order that produced the probability (0 = unigram). */
  order: number;
  /** Raw model probability of the observed action. */
  probability: number;
  /** -log2(max(probability, floor)), in bits. */
  surprise: number;
  /** True when the raw model probability is exactly 0. */
  zeroProbability: boolean;
  /** Epoch ms of the observed action. */
  timestamp: number;
}

export interface SessionScore {
  /** Composite score (bits-like): meanSurprise + zero term + time term. */
  score: number;
  meanSurprise: number;
  /** Fraction of scored steps whose raw probability is exactly 0, in [0,1]. */
  zeroProbabilityShare: number;
  zeroProbabilitySteps: number;
  /** Circular minutes between the session start and the nearest matching
   *  routine's typical start; null when no routine can be matched. */
  startDeviationMinutes: number | null;
  /** Id of the routine the start was compared against, if any. */
  matchedRoutineId: string | null;
  /** The time term's contribution to the score (bits). */
  timePenalty: number;
  /** Number of scored transitions (session length - 1). */
  transitionCount: number;
  /** Every scored step, in session order. */
  steps: StepEvidence[];
  /** The `topEvidence` highest-surprise steps, surprise desc. */
  topEvidence: StepEvidence[];
}

export interface ScoreSessionOptions extends ScoreWeights {
  /** How many evidence steps to surface in topEvidence. Default 5. */
  topEvidence?: number;
}

/** Circular distance between two minutes-of-day, in [0, 720]. */
function circularMinuteDistance(a: number, b: number): number {
  const d = Math.abs(a - b) % 1440;
  return Math.min(d, 1440 - d);
}

/**
 * Start-time deviation of a session against the learned routines:
 * routines on the session's own platform are preferred; the deviation
 * is the circular distance to the NEAREST candidate routine's typical
 * (median) start minute. Null when there are no routines at all or the
 * session is empty.
 */
function startDeviation(
  model: BehaviorModel,
  session: Trace,
): { minutes: number; routineId: string } | null {
  if (session.length === 0 || model.routines.length === 0) return null;
  const info = sessionStartInfo(session);
  if (!info) return null;
  const samePlatform = model.routines.filter((r) => r.platform === info.platform);
  const candidates = samePlatform.length > 0 ? samePlatform : model.routines;
  let best: { minutes: number; routineId: string } | null = null;
  for (const routine of candidates) {
    const minutes = circularMinuteDistance(
      info.minuteOfDay,
      routine.startWindow.medianMinuteOfDay,
    );
    if (!best || minutes < best.minutes) best = { minutes, routineId: routine.id };
  }
  return best;
}

/** Score one session against the behavior model (no band verdict). */
export function scoreSession(
  model: BehaviorModel,
  session: Trace,
  options: ScoreSessionOptions = {},
): SessionScore {
  const zeroWeight = options.zeroWeight ?? 4;
  const timeWeightPerHour = options.timeWeightPerHour ?? 1;
  const floor = options.probabilityFloor ?? 1e-6;
  const topN = options.topEvidence ?? 5;

  const sorted = [...session].sort((a, b) => a.timestamp - b.timestamp);
  const keys = toKeySequence(sorted);
  const steps: StepEvidence[] = [];
  let surpriseSum = 0;
  let zeroSteps = 0;
  for (let j = 1; j < keys.length; j++) {
    const context = keys.slice(Math.max(0, j - model.markov.maxOrder), j);
    const raw = markovActionProbability(model.markov, context, keys[j]);
    const surprise = -Math.log2(Math.max(raw.probability, floor));
    const zero = raw.probability === 0;
    if (zero) zeroSteps += 1;
    surpriseSum += surprise;
    steps.push({
      index: j,
      from: keys[j - 1],
      action: keys[j],
      context: raw.context,
      order: raw.order,
      probability: raw.probability,
      surprise,
      zeroProbability: zero,
      timestamp: sorted[j].timestamp,
    });
  }

  const transitionCount = steps.length;
  const meanSurprise = transitionCount > 0 ? surpriseSum / transitionCount : 0;
  const zeroProbabilityShare = transitionCount > 0 ? zeroSteps / transitionCount : 0;

  const deviation = startDeviation(model, sorted);
  const timePenalty = deviation
    ? (deviation.minutes / 60) * timeWeightPerHour
    : 0;

  const topEvidence = [...steps]
    .sort(
      (a, b) =>
        b.surprise - a.surprise || b.index - a.index || a.action.localeCompare(b.action),
    )
    .slice(0, Math.max(0, topN));

  return {
    score: meanSurprise + zeroWeight * zeroProbabilityShare + timePenalty,
    meanSurprise,
    zeroProbabilityShare,
    zeroProbabilitySteps: zeroSteps,
    startDeviationMinutes: deviation ? deviation.minutes : null,
    matchedRoutineId: deviation ? deviation.routineId : null,
    timePenalty,
    transitionCount,
    steps,
    topEvidence,
  };
}

// ---------------------------------------------------------------------------
// The normal band (learned from historical sessions)
// ---------------------------------------------------------------------------

export interface BehaviorBand {
  /** Composite scores of the historical sessions, ascending. */
  sessionScores: number[];
  sessionCount: number;
  p50: number;
  p90: number;
  p99: number;
}

/** Linear-interpolation percentile of an ascending array. */
function percentileOfSorted(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return sorted[base + 1] !== undefined
    ? sorted[base] + rest * (sorted[base + 1] - sorted[base])
    : sorted[base];
}

/**
 * Learn the normal band: score every historical session against the
 * model and take the percentiles of the resulting score distribution.
 * (Historical sessions are typically the training sessions themselves —
 * the band describes how well the user's own past fits his own model.)
 */
export function learnBehaviorBand(
  model: BehaviorModel,
  historicalSessions: Trace[],
  options: ScoreWeights = {},
): BehaviorBand {
  const scores = historicalSessions
    .map((s) => scoreSession(model, s, options).score)
    .sort((a, b) => a - b);
  return {
    sessionScores: scores,
    sessionCount: scores.length,
    p50: percentileOfSorted(scores, 0.5),
    p90: percentileOfSorted(scores, 0.9),
    p99: percentileOfSorted(scores, 0.99),
  };
}

// ---------------------------------------------------------------------------
// Verdicts
// ---------------------------------------------------------------------------

export type BehaviorVerdict = 'normal' | 'unusual' | 'anomalous';

export interface AssessSessionOptions extends ScoreSessionOptions {
  /** Percentile of the band used as the 'unusual' threshold. Default 90. */
  unusualPercentile?: number;
  /** Percentile of the band used as the 'anomalous' threshold. Default 99. */
  anomalousPercentile?: number;
}

export interface SessionAssessment extends SessionScore {
  verdict: BehaviorVerdict;
  /** Score above which a session counts as 'unusual' (band p90 default). */
  unusualAbove: number;
  /** Score above which a session counts as 'anomalous' (band p99 default). */
  anomalousAbove: number;
  /** The band the verdict was read against. */
  band: BehaviorBand;
}

/**
 * Score a session AND judge it against the learned band:
 * score <= unusualAbove -> 'normal', <= anomalousAbove -> 'unusual',
 * otherwise 'anomalous'. The returned topEvidence lists the steps that
 * contributed most to the score.
 */
export function assessSession(
  model: BehaviorModel,
  band: BehaviorBand,
  session: Trace,
  options: AssessSessionOptions = {},
): SessionAssessment {
  const scored = scoreSession(model, session, options);
  const unusualAbove = percentileOfSorted(
    band.sessionScores,
    (options.unusualPercentile ?? 90) / 100,
  );
  const anomalousAbove = percentileOfSorted(
    band.sessionScores,
    (options.anomalousPercentile ?? 99) / 100,
  );
  const verdict: BehaviorVerdict =
    scored.score <= unusualAbove
      ? 'normal'
      : scored.score <= anomalousAbove
        ? 'unusual'
        : 'anomalous';
  return { ...scored, verdict, unusualAbove, anomalousAbove, band };
}

// ---------------------------------------------------------------------------
// Convenience facade: model + band in one object
// ---------------------------------------------------------------------------

export interface SessionGuard {
  model: BehaviorModel;
  band: BehaviorBand;
  /** Assess a live/recent session against the learned behavior. */
  assess(session: Trace, options?: AssessSessionOptions): SessionAssessment;
  /** Score without a verdict. */
  score(session: Trace, options?: ScoreSessionOptions): SessionScore;
}

/**
 * One-call setup: train the behavior model on the user's sessions and
 * learn the normal band from the same sessions.
 */
export function createSessionGuard(
  traces: Trace[],
  options: TrainBehaviorModelOptions & ScoreWeights = {},
): SessionGuard {
  const model = trainBehaviorModel(traces, options);
  const band = learnBehaviorBand(model, traces, options);
  return {
    model,
    band,
    assess: (session, opts) => assessSession(model, band, session, opts),
    score: (session, opts) => scoreSession(model, session, opts),
  };
}

/** Re-export for callers that want the session's own action keys. */
export { actionKey };
