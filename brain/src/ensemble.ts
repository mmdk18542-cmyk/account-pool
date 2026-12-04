/**
 * ensemble.ts — ensemble next-action prediction + calibration (brain v4).
 *
 * No single predictor in this brain is best everywhere: the temporal
 * expert owns the morning, the higher-order Markov owns the deep
 * branches, the rules fire on rare-but-certain contexts, the planner's
 * follow-through knows the workflows. An ENSEMBLE pools them — a
 * weighted LINEAR POOL over each expert's next-action distribution —
 * and learns the weights from the data itself with the classic HEDGE
 * (multiplicative weights) online algorithm:
 *
 *   every expert starts with weight 1. After each observed step, an
 *   expert that put probability p on the action that ACTUALLY happened
 *   suffers loss (1 - p) and its weight is multiplied by exp(-eta *
 *   loss). Experts that keep being right keep their weight; experts
 *   that keep being wrong fade exponentially. Deterministic, fully
 *   explainable: the final weights ARE the learned trust per expert,
 *   and every expert's solo walk-forward metrics are reported next to
 *   the ensemble's, so the gain (or loss) from pooling is auditable.
 *
 * CALIBRATION: a pooled probability of 0.8 should be right ~80% of
 * the time. Reliability binning over validation steps (10 bins over
 * the ensemble's top-1 probability) yields a calibration map
 * (bin -> observed frequency); applyCalibration() rewrites a raw
 * probability through the map, and the expected calibration error
 * (ECE) before/after is reported so the improvement is measured, not
 * asserted.
 *
 * Pure deterministic classical methods — no ML, no dependencies.
 */

import { toKeySequence, type Trace, type TraceEvent } from './patterns.js';
import { predictNextMarkov2, trainMarkov2, type Markov2Options } from './markov2.js';
import {
  buildRuleSamples,
  matchAssociationRules,
  mineAssociationRules,
  type AssociationRule,
  type MineRulesOptions,
} from './rules.js';
import {
  predictNextTemporal,
  trainTemporalModel,
  type TemporalModel,
} from './temporal.js';
import { buildWorkflowGraph, type WorkflowGraph } from './workflowGraph.js';
import { pstDistribution, trainPst, type PstModel, type PstOptions } from './pst.js';
import type { PredictorEvaluation } from './selfTuning.js';

// ---------------------------------------------------------------------------
// Expert abstraction
// ---------------------------------------------------------------------------

/** Everything an expert may look at to predict the next action. */
export interface EnsembleContext {
  /** Action keys so far in the session, most recent last. */
  keys: string[];
  /** The last event itself (carries timestamp + url), when available. */
  lastEvent?: TraceEvent;
  /** Epoch ms of the prediction moment; defaults to lastEvent.timestamp. */
  timestamp?: number;
}

/**
 * A trained expert: context -> probability distribution over next
 * actions. An expert may ABSTAIN by returning {} (no opinion); the
 * pool renormalizes over the experts that did answer.
 */
export type ExpertPredictor = (context: EnsembleContext) => Record<string, number>;

export interface NamedExpert {
  name: string;
  predict: ExpertPredictor;
}

/** Trains one expert on earlier sessions only. */
export type ExpertFactory = (trainTraces: Trace[]) => NamedExpert;

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).host || undefined;
  } catch {
    return undefined;
  }
}

const FULL = 10_000; // "give me the whole distribution" top-k for the experts below

/** Higher-order Markov expert (markov2.ts). */
export function markov2ExpertFactory(options: Markov2Options = {}): ExpertFactory {
  return (trainTraces) => {
    const model = trainMarkov2(trainTraces, options);
    return {
      name: 'markov2',
      predict: (ctx) => {
        const dist: Record<string, number> = {};
        for (const p of predictNextMarkov2(model, ctx.keys, FULL)) {
          dist[p.action] = p.probability;
        }
        return dist;
      },
    };
  };
}

/**
 * Association-rules expert (rules.ts): the best confidence among the
 * rules firing on the current context, per consequent, normalized to
 * a distribution. Abstains when no rule fires.
 */
export function rulesExpertFactory(options: MineRulesOptions = {}): ExpertFactory {
  return (trainTraces) => {
    const rules: AssociationRule[] = mineAssociationRules(buildRuleSamples(trainTraces), options);
    return {
      name: 'rules',
      predict: (ctx) => {
        if (ctx.keys.length === 0) return {};
        const fired = matchAssociationRules(rules, {
          prevAction: ctx.keys[ctx.keys.length - 1],
          host: hostOf(ctx.lastEvent?.url),
          timestamp: ctx.timestamp ?? ctx.lastEvent?.timestamp,
          isFirst: ctx.keys.length === 1,
        });
        const best = new Map<string, number>();
        for (const rule of fired) {
          best.set(rule.consequent, Math.max(best.get(rule.consequent) ?? 0, rule.confidence));
        }
        const total = [...best.values()].reduce((a, b) => a + b, 0);
        if (total <= 0) return {};
        const dist: Record<string, number> = {};
        for (const [action, conf] of best) dist[action] = conf / total;
        return dist;
      },
    };
  };
}

/** Temporal expert (temporal.ts): the time-sliced distribution for the last action. */
export function temporalExpertFactory(): ExpertFactory {
  return (trainTraces) => {
    const model: TemporalModel = trainTemporalModel(trainTraces);
    return {
      name: 'temporal',
      predict: (ctx) => {
        if (ctx.keys.length === 0) return {};
        const timestamp = ctx.timestamp ?? ctx.lastEvent?.timestamp;
        const preds = predictNextTemporal(
          model,
          ctx.keys[ctx.keys.length - 1],
          timestamp !== undefined ? { timestamp } : {},
          FULL,
        );
        const dist: Record<string, number> = {};
        for (const p of preds) dist[p.action] = p.probability;
        return dist;
      },
    };
  };
}

/**
 * Planner follow-through expert: the workflow graph's outgoing-edge
 * shares after the last action — how often the user actually
 * continued each way from here (the same edge share planner.ts uses
 * as a follow-through rate, over every continuation).
 */
export function plannerExpertFactory(): ExpertFactory {
  return (trainTraces) => {
    const graph: WorkflowGraph = buildWorkflowGraph(trainTraces);
    return {
      name: 'planner',
      predict: (ctx) => {
        if (ctx.keys.length === 0) return {};
        const last = ctx.keys[ctx.keys.length - 1];
        const node = graph.nodes[last];
        const row = graph.edges[last];
        if (!node || !row || node.outgoing <= 0) return {};
        const dist: Record<string, number> = {};
        for (const [action, edge] of Object.entries(row)) {
          dist[action] = edge.count / node.outgoing;
        }
        return dist;
      },
    };
  };
}

/** Prediction-suffix-tree expert (pst.ts). */
export function pstExpertFactory(options: PstOptions = {}): ExpertFactory {
  return (trainTraces) => {
    const model: PstModel = trainPst(trainTraces, options);
    return {
      name: 'pst',
      predict: (ctx) => pstDistribution(model, ctx.keys).probabilities,
    };
  };
}

/** The four classic experts of the spec, with default settings. */
export function defaultExpertFactories(): ExpertFactory[] {
  return [
    markov2ExpertFactory({ maxOrder: 2, smoothing: 0 }),
    rulesExpertFactory(),
    temporalExpertFactory(),
    plannerExpertFactory(),
  ];
}

// ---------------------------------------------------------------------------
// Linear pool
// ---------------------------------------------------------------------------

export interface EnsemblePrediction {
  action: string;
  /** Pooled (renormalized) probability. */
  probability: number;
  /** Each expert's own probability for this action (0 when it abstained/said none). */
  expertProbabilities: Record<string, number>;
}

function normalizeWeights(
  experts: NamedExpert[],
  weights: Record<string, number>,
): Record<string, number> {
  const raw = experts.map((e) => Math.max(0, weights[e.name] ?? 0));
  const total = raw.reduce((a, b) => a + b, 0);
  const out: Record<string, number> = {};
  experts.forEach((e, i) => {
    out[e.name] = total > 0 ? raw[i] / total : 1 / experts.length;
  });
  return out;
}

/**
 * Pool the experts' distributions with the given weights (linear
 * pool, weights normalized to the simplex). The pooled distribution
 * is renormalized to sum to 1 over the actions at least one expert
 * named — abstentions shrink an expert's effective say, they do not
 * veto.
 */
export function ensembleDistribution(
  experts: NamedExpert[],
  weights: Record<string, number>,
  context: EnsembleContext,
): Record<string, number> {
  const w = normalizeWeights(experts, weights);
  const pooled: Record<string, number> = {};
  for (const expert of experts) {
    if (w[expert.name] <= 0) continue;
    const dist = expert.predict(context);
    for (const [action, p] of Object.entries(dist)) {
      pooled[action] = (pooled[action] ?? 0) + w[expert.name] * p;
    }
  }
  const total = Object.values(pooled).reduce((a, b) => a + b, 0);
  if (total <= 0) return {};
  for (const action of Object.keys(pooled)) pooled[action] /= total;
  return pooled;
}

export interface Ensemble {
  experts: NamedExpert[];
  /** Learned (or supplied) weights, normalized to sum to 1. */
  weights: Record<string, number>;
  /** Pooled distribution for a context. */
  distribution: (context: EnsembleContext) => Record<string, number>;
  /** Top-k pooled predictions with the per-expert breakdown. */
  predict: (context: EnsembleContext, k?: number) => EnsemblePrediction[];
}

/** Assemble a ready ensemble from trained experts + weights. */
export function createEnsemble(experts: NamedExpert[], weights: Record<string, number>): Ensemble {
  const normalized = normalizeWeights(experts, weights);
  return {
    experts,
    weights: normalized,
    distribution: (context) => ensembleDistribution(experts, normalized, context),
    predict: (context, k = 3) => {
      const perExpert = experts.map((e) => ({ name: e.name, dist: e.predict(context) }));
      const pooled = ensembleDistribution(experts, normalized, context);
      return Object.entries(pooled)
        .map(([action, probability]) => {
          const expertProbabilities: Record<string, number> = {};
          for (const { name, dist } of perExpert) expertProbabilities[name] = dist[action] ?? 0;
          return { action, probability, expertProbabilities };
        })
        .sort((a, b) => b.probability - a.probability || a.action.localeCompare(b.action))
        .slice(0, Math.max(0, k));
    },
  };
}

// ---------------------------------------------------------------------------
// Walk-forward plumbing (same no-leakage pattern as selfTuning.evaluatePredictor)
// ---------------------------------------------------------------------------

function sessionStart(trace: Trace): number {
  return trace.length > 0 ? trace[0].timestamp : 0;
}

function sortedSessions(traces: Trace[]): Trace[] {
  return traces
    .filter((t) => t.length > 0)
    .slice()
    .sort((a, b) => sessionStart(a) - sessionStart(b));
}

function splitSessions(
  sessions: Trace[],
  trainFraction: number,
): { train: Trace[]; test: Trace[] } {
  let split = Math.floor(sessions.length * trainFraction);
  split = Math.min(Math.max(split, 1), sessions.length - 1);
  return { train: sessions.slice(0, split), test: sessions.slice(split) };
}

interface MetricsAccumulator {
  predictions: number;
  hits1: number;
  hits3: number;
  rrSum: number;
}

function emptyAccumulator(): MetricsAccumulator {
  return { predictions: 0, hits1: 0, hits3: 0, rrSum: 0 };
}

function scoreRanked(acc: MetricsAccumulator, ranked: string[], truth: string): void {
  const rank = ranked.indexOf(truth);
  acc.predictions += 1;
  if (rank === 0) acc.hits1 += 1;
  if (rank >= 0 && rank < 3) acc.hits3 += 1;
  if (rank >= 0) acc.rrSum += 1 / (rank + 1);
}

function finalizeMetrics(
  acc: MetricsAccumulator,
  trainSessions: Trace[],
  testSessions: Trace[],
): PredictorEvaluation {
  const n = acc.predictions;
  return {
    hitRateAt1: n > 0 ? acc.hits1 / n : 0,
    hitRateAt3: n > 0 ? acc.hits3 / n : 0,
    mrr: n > 0 ? acc.rrSum / n : 0,
    predictions: n,
    trainSessions: trainSessions.length,
    testSessions: testSessions.length,
    trainEvents: trainSessions.reduce((a, t) => a + t.length, 0),
    testEvents: testSessions.reduce((a, t) => a + t.length, 0),
  };
}

function rankedActions(dist: Record<string, number>): string[] {
  return Object.entries(dist)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([action]) => action);
}

function contextAt(session: Trace, i: number): EnsembleContext {
  const lastEvent = session[i - 1];
  return {
    keys: toKeySequence(session).slice(0, i),
    lastEvent,
    timestamp: lastEvent?.timestamp,
  };
}

// ---------------------------------------------------------------------------
// Hedge weight learning
// ---------------------------------------------------------------------------

export interface LearnWeightsOptions {
  /** Fraction of sessions (earliest) used to TRAIN the experts; Hedge runs on the rest. Default 0.5. */
  trainFraction?: number;
  /**
   * Hedge learning rate. Default: sqrt(8 * ln(#experts) / #steps),
   * the classic Hedge tuning, computed from the evaluation stream.
   */
  eta?: number;
}

export interface LearnWeightsResult {
  /** Final normalized weights (sum to 1) — the learned trust per expert. */
  weights: Record<string, number>;
  /** The eta actually used. */
  eta: number;
  /** Prediction steps Hedge ran over. */
  rounds: number;
  /** Each expert's solo walk-forward metrics over the same stream. */
  expertMetrics: Record<string, PredictorEvaluation>;
  /** The ensemble's online metrics (weights as they were BEFORE each step's update). */
  ensembleMetrics: PredictorEvaluation;
}

/**
 * Learn ensemble weights with Hedge over a walk-forward stream:
 * experts are trained on the earliest sessions only, then every next
 * action of the later sessions is predicted, scored (solo + pooled),
 * and the weights are multiplicatively updated by each expert's
 * probability loss on the action that actually happened.
 */
export function learnWeights(
  traces: Trace[],
  factories: ExpertFactory[],
  options: LearnWeightsOptions = {},
): LearnWeightsResult {
  const sessions = sortedSessions(traces);
  const emptyEval: PredictorEvaluation = {
    hitRateAt1: 0,
    hitRateAt3: 0,
    mrr: 0,
    predictions: 0,
    trainSessions: 0,
    testSessions: 0,
    trainEvents: 0,
    testEvents: 0,
  };
  if (sessions.length < 2 || factories.length === 0) {
    return {
      weights: {},
      eta: 0,
      rounds: 0,
      expertMetrics: {},
      ensembleMetrics: emptyEval,
    };
  }
  const { train, test } = splitSessions(sessions, options.trainFraction ?? 0.5);
  const experts = factories.map((f) => f(train));

  let totalSteps = 0;
  for (const session of test) totalSteps += Math.max(0, session.length - 1);
  const eta =
    options.eta ??
    (totalSteps > 0 ? Math.sqrt((8 * Math.log(Math.max(2, experts.length))) / totalSteps) : 0.5);

  const weights: Record<string, number> = {};
  for (const e of experts) weights[e.name] = 1;
  const soloAcc = new Map<string, MetricsAccumulator>(experts.map((e) => [e.name, emptyAccumulator()]));
  const ensembleAcc = emptyAccumulator();
  let rounds = 0;

  for (const session of test) {
    const keys = toKeySequence(session);
    for (let i = 1; i < keys.length; i++) {
      const ctx = contextAt(session, i);
      const truth = keys[i];
      const dists = experts.map((e) => ({ name: e.name, dist: e.predict(ctx) }));
      for (const { name, dist } of dists) {
        scoreRanked(soloAcc.get(name)!, rankedActions(dist), truth);
      }
      const pooled = ensembleDistribution(experts, weights, ctx);
      scoreRanked(ensembleAcc, rankedActions(pooled), truth);
      rounds += 1;
      // Hedge update: loss = 1 - P_expert(truth); weight *= exp(-eta * loss).
      let weightTotal = 0;
      for (const { name, dist } of dists) {
        const loss = 1 - (dist[truth] ?? 0);
        weights[name] *= Math.exp(-eta * loss);
        weightTotal += weights[name];
      }
      if (weightTotal > 0) {
        for (const name of Object.keys(weights)) weights[name] /= weightTotal;
      }
    }
  }

  const expertMetrics: Record<string, PredictorEvaluation> = {};
  for (const e of experts) {
    expertMetrics[e.name] = finalizeMetrics(soloAcc.get(e.name)!, train, test);
  }
  return {
    weights,
    eta,
    rounds,
    expertMetrics,
    ensembleMetrics: finalizeMetrics(ensembleAcc, train, test),
  };
}

/**
 * Score a FIXED-weight ensemble walk-forward (same split discipline
 * as learnWeights) — for reporting pooled metrics without learning.
 */
export function evaluateEnsemble(
  traces: Trace[],
  factories: ExpertFactory[],
  weights: Record<string, number>,
  options: { trainFraction?: number } = {},
): PredictorEvaluation {
  const sessions = sortedSessions(traces);
  const emptyEval: PredictorEvaluation = {
    hitRateAt1: 0,
    hitRateAt3: 0,
    mrr: 0,
    predictions: 0,
    trainSessions: 0,
    testSessions: 0,
    trainEvents: 0,
    testEvents: 0,
  };
  if (sessions.length < 2 || factories.length === 0) return emptyEval;
  const { train, test } = splitSessions(sessions, options.trainFraction ?? 0.5);
  const experts = factories.map((f) => f(train));
  const ensemble = createEnsemble(experts, weights);
  const acc = emptyAccumulator();
  for (const session of test) {
    const keys = toKeySequence(session);
    for (let i = 1; i < keys.length; i++) {
      const ranked = ensemble.predict(contextAt(session, i), 10).map((p) => p.action);
      scoreRanked(acc, ranked, keys[i]);
    }
  }
  return finalizeMetrics(acc, train, test);
}

// ---------------------------------------------------------------------------
// Calibration (reliability binning over the ensemble's top-1 probability)
// ---------------------------------------------------------------------------

export interface CalibrationSample {
  /** The ensemble's top-1 probability for one prediction step. */
  predicted: number;
  /** Whether the top-1 action was the action that actually happened. */
  correct: boolean;
}

export interface CalibrationBin {
  binStart: number;
  binEnd: number;
  /** Steps whose top-1 probability fell in this bin. */
  count: number;
  /** Mean predicted probability in the bin (null when empty). */
  meanPredicted: number | null;
  /** Observed frequency of correctness in the bin (null when empty). */
  observedFrequency: number | null;
}

export interface CalibrationResult {
  bins: CalibrationBin[];
  /** Expected calibration error: sum over bins of (count/N) * |meanPredicted - observed|. */
  ece: number;
  samples: number;
}

function binIndex(probability: number, binCount: number): number {
  const idx = Math.floor(probability * binCount);
  return Math.min(Math.max(idx, 0), binCount - 1);
}

/** Reliability-binning summary of a sample set, with its ECE. */
export function computeCalibration(
  samples: CalibrationSample[],
  binCount = 10,
): CalibrationResult {
  const bins: CalibrationBin[] = [];
  const sums: number[] = new Array(binCount).fill(0);
  const corrects: number[] = new Array(binCount).fill(0);
  const counts: number[] = new Array(binCount).fill(0);
  for (const s of samples) {
    const idx = binIndex(s.predicted, binCount);
    counts[idx] += 1;
    sums[idx] += s.predicted;
    if (s.correct) corrects[idx] += 1;
  }
  let ece = 0;
  for (let i = 0; i < binCount; i++) {
    const count = counts[i];
    const meanPredicted = count > 0 ? sums[i] / count : null;
    const observedFrequency = count > 0 ? corrects[i] / count : null;
    if (count > 0 && samples.length > 0 && meanPredicted !== null && observedFrequency !== null) {
      ece += (count / samples.length) * Math.abs(meanPredicted - observedFrequency);
    }
    bins.push({
      binStart: i / binCount,
      binEnd: (i + 1) / binCount,
      count,
      meanPredicted,
      observedFrequency,
    });
  }
  return { bins, ece, samples: samples.length };
}

export interface CalibrationMap {
  binCount: number;
  bins: CalibrationBin[];
  /** ECE of the raw probabilities on the data the map was built from. */
  eceBefore: number;
  samples: number;
}

/** Build a calibration map (bin -> observed frequency) from samples. */
export function buildCalibrationMap(samples: CalibrationSample[], binCount = 10): CalibrationMap {
  const result = computeCalibration(samples, binCount);
  return { binCount, bins: result.bins, eceBefore: result.ece, samples: result.samples };
}

/**
 * Rewrite a raw probability through the calibration map: the observed
 * frequency of the bin the probability falls in. Bins with no data
 * leave the probability unchanged (no evidence, no correction).
 */
export function applyCalibration(map: CalibrationMap, probability: number): number {
  const bin = map.bins[binIndex(probability, map.binCount)];
  if (!bin || bin.observedFrequency === null) return probability;
  return bin.observedFrequency;
}

export interface EnsembleCalibration {
  samples: CalibrationSample[];
  /** Calibration of the raw ensemble probabilities. */
  before: CalibrationResult;
  /** The map built from those samples. */
  map: CalibrationMap;
  /**
   * Calibration after rewriting every sample's probability through
   * the map — measured on the same validation data the map was built
   * from (in-sample; a fresh stream is the honest out-of-sample test).
   */
  after: CalibrationResult;
}

/**
 * Collect top-1 calibration samples for a fixed-weight ensemble over
 * the walk-forward test split, then build the map and report ECE
 * before/after.
 */
export function calibrateEnsemble(
  traces: Trace[],
  factories: ExpertFactory[],
  weights: Record<string, number>,
  options: { trainFraction?: number; binCount?: number } = {},
): EnsembleCalibration {
  const binCount = options.binCount ?? 10;
  const sessions = sortedSessions(traces);
  const samples: CalibrationSample[] = [];
  if (sessions.length >= 2 && factories.length > 0) {
    const { train, test } = splitSessions(sessions, options.trainFraction ?? 0.5);
    const experts = factories.map((f) => f(train));
    const ensemble = createEnsemble(experts, weights);
    for (const session of test) {
      const keys = toKeySequence(session);
      for (let i = 1; i < keys.length; i++) {
        const top = ensemble.predict(contextAt(session, i), 1)[0];
        if (!top) continue;
        samples.push({ predicted: top.probability, correct: top.action === keys[i] });
      }
    }
  }
  const before = computeCalibration(samples, binCount);
  const map = buildCalibrationMap(samples, binCount);
  const remapped = samples.map((s) => ({ predicted: applyCalibration(map, s.predicted), correct: s.correct }));
  const after = computeCalibration(remapped, binCount);
  return { samples, before, map, after };
}
