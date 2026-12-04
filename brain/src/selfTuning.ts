/**
 * selfTuning.ts — the brain grades and improves itself (brain v3, part 2).
 *
 * Three deterministic mechanisms, no ML frameworks, no dependencies:
 *
 *  1. WALK-FORWARD EVALUATION — sessions are ordered strictly by time,
 *     the predictor is trained ONLY on earlier sessions and then scored
 *     on every next-action prediction inside later sessions
 *     (hit-rate@1, hit-rate@3, mean reciprocal rank). No leakage: a
 *     test session's events are never in its training set, and within a
 *     test session the context is only the events already seen.
 *
 *  2. AUTO-TUNING — a fixed, budgeted grid over (markov order,
 *     smoothing k, rule/markov blend weight) is scored with the same
 *     walk-forward evaluation on a validation split; the best config by
 *     MRR wins and the full leaderboard is returned. Fully reproducible:
 *     same traces -> same leaderboard, every time.
 *
 *  3. ONLINE UPDATES WITH DECAY — an incremental higher-order Markov
 *     model: addTraces() folds new sessions into the existing counts
 *     (identical result to a batch retrain), and applyDecay() halves old
 *     evidence with a configurable half-life so recent habits outweigh
 *     stale ones.
 *
 * DECAY APPROXIMATION (documented, deliberate): counts are aggregated,
 * so individual event timestamps are not retained. Each (order,
 * context) row therefore carries ONE last-updated timestamp, and decay
 * is applied per row from that timestamp. Events added to the same
 * context at different times decay together from the row's latest
 * update — exact per-event decay would require storing every event,
 * which the recorded traces already do upstream; the model stays a
 * compact summary. Probabilities after decay are still exact ratios of
 * the (now fractional) counts.
 */

import {
  toKeySequence,
  type Trace,
} from './patterns.js';
import {
  emptyMarkov2Model,
  extendMarkov2FromSequences,
  predictNextMarkov2,
  trainMarkov2,
  type Markov2Model,
  type Markov2Options,
  type Markov2Prediction,
} from './markov2.js';
import {
  buildRuleSamples,
  matchAssociationRules,
  mineAssociationRules,
  type AssociationRule,
} from './rules.js';

// ---------------------------------------------------------------------------
// Predictor abstraction
// ---------------------------------------------------------------------------

/** A trained next-action predictor: context keys -> ranked actions. */
export type NextActionPredictor = (
  context: string[],
  k: number,
) => Array<string | { action: string }>;

/** Trains a predictor on earlier sessions only. */
export type PredictorFactory = (trainTraces: Trace[]) => NextActionPredictor;

function toActionList(
  raw: Array<string | { action: string }>,
): string[] {
  return raw.map((r) => (typeof r === 'string' ? r : r.action));
}

// ---------------------------------------------------------------------------
// 1. Walk-forward evaluation
// ---------------------------------------------------------------------------

export interface PredictorEvaluation {
  /** Fraction of predictions whose top-1 action was correct. */
  hitRateAt1: number;
  /** Fraction of predictions whose correct action ranked in the top 3. */
  hitRateAt3: number;
  /** Mean reciprocal rank of the correct action (0 when never ranked). */
  mrr: number;
  /** Next-action predictions scored. */
  predictions: number;
  trainSessions: number;
  testSessions: number;
  trainEvents: number;
  testEvents: number;
}

export interface EvaluateOptions {
  /**
   * Fraction of sessions (in time order) used for training; the rest
   * are the test sessions. Default 0.5. Clamped so both sides are
   * non-empty whenever at least 2 sessions exist.
   */
  trainFraction?: number;
  /** How many ranked predictions to request per step. Default 10. */
  maxPredictions?: number;
}

function sessionStart(trace: Trace): number {
  return trace.length > 0 ? trace[0].timestamp : 0;
}

/**
 * Walk-forward evaluation with strict time order and no leakage:
 * sessions sorted by start time, trained on the earliest
 * `trainFraction`, scored on every predictable step of the later ones.
 */
export function evaluatePredictor(
  traces: Trace[],
  train: PredictorFactory,
  options: EvaluateOptions = {},
): PredictorEvaluation {
  const sessions = traces
    .filter((t) => t.length > 0)
    .slice()
    .sort((a, b) => sessionStart(a) - sessionStart(b));
  const empty: PredictorEvaluation = {
    hitRateAt1: 0,
    hitRateAt3: 0,
    mrr: 0,
    predictions: 0,
    trainSessions: 0,
    testSessions: 0,
    trainEvents: 0,
    testEvents: 0,
  };
  if (sessions.length < 2) return empty;

  const trainFraction = options.trainFraction ?? 0.5;
  let split = Math.floor(sessions.length * trainFraction);
  split = Math.min(Math.max(split, 1), sessions.length - 1);
  const trainSessions = sessions.slice(0, split);
  const testSessions = sessions.slice(split);
  const predict = train(trainSessions);
  const maxPred = Math.max(3, options.maxPredictions ?? 10);

  let predictions = 0;
  let hits1 = 0;
  let hits3 = 0;
  let rrSum = 0;
  for (const session of testSessions) {
    const keys = toKeySequence(session);
    for (let i = 1; i < keys.length; i++) {
      const ranked = toActionList(predict(keys.slice(0, i), maxPred));
      const rank = ranked.indexOf(keys[i]);
      predictions += 1;
      if (rank === 0) hits1 += 1;
      if (rank >= 0 && rank < 3) hits3 += 1;
      if (rank >= 0) rrSum += 1 / (rank + 1);
    }
  }

  return {
    hitRateAt1: predictions > 0 ? hits1 / predictions : 0,
    hitRateAt3: predictions > 0 ? hits3 / predictions : 0,
    mrr: predictions > 0 ? rrSum / predictions : 0,
    predictions,
    trainSessions: trainSessions.length,
    testSessions: testSessions.length,
    trainEvents: trainSessions.reduce((a, t) => a + t.length, 0),
    testEvents: testSessions.reduce((a, t) => a + t.length, 0),
  };
}

// ---------------------------------------------------------------------------
// Built-in predictor factories
// ---------------------------------------------------------------------------

/**
 * Naive baseline: always predict the globally most frequent actions of
 * the training sessions, regardless of context. The floor any real
 * predictor must beat.
 */
export function mostFrequentBaselineFactory(trainTraces: Trace[]): NextActionPredictor {
  const counts = new Map<string, number>();
  for (const trace of trainTraces) {
    for (const key of toKeySequence(trace)) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const ranked = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([action]) => action);
  return (_context, k) => ranked.slice(0, Math.max(0, k));
}

export interface Markov2PredictorConfig {
  /** Context order 1..3. */
  maxOrder: number;
  /** Add-k smoothing constant (>= 0). */
  smoothing: number;
}

/** Higher-order Markov predictor (markov2.ts) as a factory. */
export function markov2PredictorFactory(
  config: Markov2PredictorConfig,
): PredictorFactory {
  return (trainTraces) => {
    const model = trainMarkov2(trainTraces, config);
    return (context, k) =>
      predictNextMarkov2(model, context, k).map((p) => ({ action: p.action }));
  };
}

export interface BlendedPredictorConfig extends Markov2PredictorConfig {
  /**
   * Rule/markov blend weight in [0, 1]: 0 = pure markov. Merged score
   * for an action = (1 - w) * markovProbability + w * ruleConfidence,
   * where ruleConfidence is the best fired rule for that action (0 when
   * no rule fires) — the suggestSmart-style merge, parameterized.
   */
  blendWeight: number;
}

/**
 * suggestSmart-style blended predictor as a factory: higher-order
 * Markov merged with the association rules that fire on the context
 * (rules see the previous action / first-position features derivable
 * from the key context).
 */
export function blendedPredictorFactory(
  config: BlendedPredictorConfig,
): PredictorFactory {
  return (trainTraces) => {
    const model = trainMarkov2(trainTraces, config);
    const rules: AssociationRule[] = mineAssociationRules(buildRuleSamples(trainTraces));
    const w = Math.min(1, Math.max(0, config.blendWeight));
    return (context, k) => {
      const limit = Math.max(0, k);
      if (limit === 0 || context.length === 0) return [];
      const scores = new Map<string, number>();
      for (const p of predictNextMarkov2(model, context, Math.max(limit, 50))) {
        scores.set(p.action, (1 - w) * p.probability);
      }
      const fired = matchAssociationRules(rules, {
        prevAction: context[context.length - 1],
        isFirst: context.length === 1,
      });
      const bestRuleConf = new Map<string, number>();
      for (const rule of fired) {
        bestRuleConf.set(
          rule.consequent,
          Math.max(bestRuleConf.get(rule.consequent) ?? 0, rule.confidence),
        );
      }
      for (const [action, conf] of bestRuleConf) {
        scores.set(action, (scores.get(action) ?? 0) + w * conf);
      }
      return [...scores.entries()]
        .map(([action, score]) => ({ action, score }))
        .sort((a, b) => b.score - a.score || a.action.localeCompare(b.action))
        .slice(0, limit)
        .map(({ action }) => ({ action }));
    };
  };
}

// ---------------------------------------------------------------------------
// 2. Auto-tuning
// ---------------------------------------------------------------------------

export interface AutoTuneOptions {
  /** Fraction of sessions (latest, by time) held out for validation. Default 0.3. */
  validationFraction?: number;
  /**
   * Hard budget: maximum configurations evaluated. The full default
   * grid is 3 orders x 4 smoothings x 3 blend weights = 36 configs;
   * when a custom grid exceeds the budget, configs are evaluated in a
   * fixed deterministic order (order, then smoothing, then blend) and
   * the rest are skipped — see `truncated` in the result.
   */
  maxConfigs?: number;
  /** Markov orders to try. Default [1, 2, 3]. */
  orders?: number[];
  /** Smoothing constants to try. Default [0, 0.1, 0.5, 1]. */
  smoothings?: number[];
  /** Blend weights to try. Default [0, 0.3, 0.6]. */
  blendWeights?: number[];
  /** Ranked predictions requested per step during evaluation. Default 10. */
  maxPredictions?: number;
}

export interface LeaderboardEntry {
  config: BlendedPredictorConfig;
  metrics: PredictorEvaluation;
}

export interface AutoTuneResult {
  /** Winning configuration (best walk-forward MRR on the validation split). */
  bestConfig: BlendedPredictorConfig;
  /** The winner's validation metrics. */
  bestMetrics: PredictorEvaluation;
  /** Every evaluated configuration, best first. */
  leaderboard: LeaderboardEntry[];
  /** Configurations actually evaluated (<= maxConfigs). */
  configsEvaluated: number;
  /** Configurations in the full grid. */
  configsTotal: number;
  /** True when the budget cut the grid short. */
  truncated: boolean;
  validationFraction: number;
}

/**
 * Auto-tune the blended predictor: grid-search (order, smoothing,
 * blend weight) by walk-forward MRR on the validation split (the
 * latest sessions). Deterministic and budgeted — the same traces
 * always produce the same leaderboard.
 */
export function autoTune(traces: Trace[], options: AutoTuneOptions = {}): AutoTuneResult {
  const orders = options.orders ?? [1, 2, 3];
  const smoothings = options.smoothings ?? [0, 0.1, 0.5, 1];
  const blendWeights = options.blendWeights ?? [0, 0.3, 0.6];
  const maxConfigs = options.maxConfigs ?? 36;
  const validationFraction = options.validationFraction ?? 0.3;

  const grid: BlendedPredictorConfig[] = [];
  for (const maxOrder of orders) {
    for (const smoothing of smoothings) {
      for (const blendWeight of blendWeights) {
        grid.push({ maxOrder, smoothing, blendWeight });
      }
    }
  }
  const configsTotal = grid.length;
  const evaluated = grid.slice(0, Math.max(0, maxConfigs));

  const leaderboard: LeaderboardEntry[] = evaluated.map((config) => ({
    config,
    metrics: evaluatePredictor(traces, blendedPredictorFactory(config), {
      trainFraction: 1 - validationFraction,
      maxPredictions: options.maxPredictions,
    }),
  }));

  leaderboard.sort(
    (a, b) =>
      b.metrics.mrr - a.metrics.mrr ||
      b.metrics.hitRateAt3 - a.metrics.hitRateAt3 ||
      b.metrics.hitRateAt1 - a.metrics.hitRateAt1 ||
      a.config.maxOrder - b.config.maxOrder ||
      a.config.smoothing - b.config.smoothing ||
      a.config.blendWeight - b.config.blendWeight,
  );

  const best = leaderboard[0];
  return {
    bestConfig: best ? best.config : { maxOrder: 2, smoothing: 0, blendWeight: 0 },
    bestMetrics: best
      ? best.metrics
      : {
          hitRateAt1: 0,
          hitRateAt3: 0,
          mrr: 0,
          predictions: 0,
          trainSessions: 0,
          testSessions: 0,
          trainEvents: 0,
          testEvents: 0,
        },
    leaderboard,
    configsEvaluated: evaluated.length,
    configsTotal,
    truncated: evaluated.length < configsTotal,
    validationFraction,
  };
}

// ---------------------------------------------------------------------------
// 3. Online updates with decay
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;

export interface OnlineMarkov2Options extends Markov2Options {
  /**
   * Half-life for evidence decay, in days. When set, addTraces first
   * decays existing evidence up to the add time. When null (default),
   * decay happens only via an explicit applyDecay call (which also
   * sets the half-life for subsequent adds).
   */
  halfLifeDays?: number;
  /** Creation time, epoch ms. Default Date.now(). */
  now?: number;
}

export interface OnlineMarkov2State {
  version: 1;
  /** The underlying higher-order Markov model (counts may be fractional after decay). */
  model: Markov2Model;
  halfLifeDays: number | null;
  /** contextUpdatedAt[order][contextKey] = epoch ms of that row's last update/decay. */
  contextUpdatedAt: Record<string, Record<string, number>>;
  /** Epoch ms of the unigram distribution's last update/decay. */
  unigramUpdatedAt: number;
  createdAt: number;
  updatedAt: number;
}

function cloneState(state: OnlineMarkov2State): OnlineMarkov2State {
  return JSON.parse(JSON.stringify(state)) as OnlineMarkov2State;
}

/**
 * Incremental higher-order Markov model with per-context decay.
 * addTraces() produces exactly the counts a batch retrain would (when
 * no decay intervenes); applyDecay() down-weights old evidence by
 * half-life. See the module header for the decay approximation.
 */
export class OnlineMarkov2 {
  private state: OnlineMarkov2State;

  constructor(options: OnlineMarkov2Options = {}) {
    const now = options.now ?? Date.now();
    this.state = {
      version: 1,
      model: emptyMarkov2Model(options),
      halfLifeDays: options.halfLifeDays ?? null,
      contextUpdatedAt: {},
      unigramUpdatedAt: now,
      createdAt: now,
      updatedAt: now,
    };
  }

  static fromState(state: OnlineMarkov2State): OnlineMarkov2 {
    const online = new OnlineMarkov2({
      maxOrder: state.model.maxOrder,
      smoothing: state.model.smoothing,
      halfLifeDays: state.halfLifeDays ?? undefined,
      now: state.createdAt,
    });
    online.state = cloneState(state);
    return online;
  }

  /** A deep copy of the full state (safe to store / mutate). */
  getState(): OnlineMarkov2State {
    return cloneState(this.state);
  }

  /** A deep copy of the underlying Markov2 model. */
  getModel(): Markov2Model {
    return JSON.parse(JSON.stringify(this.state.model)) as Markov2Model;
  }

  /**
   * Fold new sessions into the counts — no full retrain. When a
   * half-life is configured, existing evidence is first decayed up to
   * `now`; every context row the new traces touch is then stamped with
   * `now` as its last-updated time.
   */
  addTraces(traces: Trace[], now: number = Date.now()): void {
    this.addSequences(traces.map(toKeySequence), now);
  }

  /** Sequence-level twin of addTraces. */
  addSequences(sequences: string[][], now: number = Date.now()): void {
    if (sequences.length === 0) return;
    if (this.state.halfLifeDays !== null) this.decayTo(now);

    const before = this.state.model.contextTotals;
    const beforeTotals = new Map<string, Map<string, number>>();
    for (const [order, rows] of Object.entries(before)) {
      beforeTotals.set(order, new Map(Object.entries(rows)));
    }

    this.state.model = extendMarkov2FromSequences(this.state.model, sequences);

    for (const [order, rows] of Object.entries(this.state.model.contextTotals)) {
      for (const [contextKey, total] of Object.entries(rows)) {
        if (beforeTotals.get(order)?.get(contextKey) !== total) {
          if (!this.state.contextUpdatedAt[order]) this.state.contextUpdatedAt[order] = {};
          this.state.contextUpdatedAt[order][contextKey] = now;
        }
      }
    }
    this.state.unigramUpdatedAt = now;
    this.state.updatedAt = now;
  }

  /**
   * Down-weight all evidence by half-life: a context row last updated
   * `halfLifeDays` before `now` keeps exactly half its counts. Also
   * sets the half-life used by future addTraces calls. Rows never move
   * backwards in time: a row stamped in the future is left untouched.
   */
  applyDecay(halfLifeDays: number, now: number = Date.now()): void {
    if (!(halfLifeDays > 0)) throw new RangeError('selfTuning: halfLifeDays must be > 0');
    this.state.halfLifeDays = halfLifeDays;
    this.decayTo(now);
    this.state.updatedAt = now;
  }

  private decayFactor(updatedAt: number, now: number): number {
    const halfLifeMs = (this.state.halfLifeDays ?? 0) * DAY_MS;
    if (halfLifeMs <= 0 || now <= updatedAt) return 1;
    return Math.pow(0.5, (now - updatedAt) / halfLifeMs);
  }

  private decayTo(now: number): void {
    if (this.state.halfLifeDays === null) return;
    const model = this.state.model;
    for (const [order, contexts] of Object.entries(model.counts)) {
      for (const [contextKey, row] of Object.entries(contexts)) {
        const ts = this.state.contextUpdatedAt[order]?.[contextKey] ?? this.state.createdAt;
        const factor = this.decayFactor(ts, now);
        if (factor >= 1) continue;
        for (const action of Object.keys(row)) row[action] *= factor;
        if (model.contextTotals[order]?.[contextKey] !== undefined) {
          model.contextTotals[order][contextKey] *= factor;
        }
        if (!this.state.contextUpdatedAt[order]) this.state.contextUpdatedAt[order] = {};
        this.state.contextUpdatedAt[order][contextKey] = now;
      }
    }
    const unigramFactor = this.decayFactor(this.state.unigramUpdatedAt, now);
    if (unigramFactor < 1) {
      for (const action of Object.keys(model.unigram)) {
        model.unigram[action] *= unigramFactor;
      }
      model.totalTokens = Object.values(model.unigram).reduce((a, b) => a + b, 0);
      this.state.unigramUpdatedAt = now;
    }
  }

  /** Predict the next actions from the current (possibly decayed) counts. */
  predict(context: string[], k = 3): Markov2Prediction[] {
    return predictNextMarkov2(this.state.model, context, k);
  }
}

/** Serialize an OnlineMarkov2 state to a JSON string. */
export function serializeOnlineMarkov2(state: OnlineMarkov2State): string {
  return JSON.stringify(state);
}

/** Restore a state serialized with serializeOnlineMarkov2. */
export function deserializeOnlineMarkov2(json: string): OnlineMarkov2State {
  const parsed = JSON.parse(json) as OnlineMarkov2State;
  if (
    !parsed ||
    parsed.version !== 1 ||
    !parsed.model ||
    typeof parsed.model.totalTokens !== 'number' ||
    typeof parsed.createdAt !== 'number'
  ) {
    throw new Error('selfTuning: invalid serialized OnlineMarkov2 state');
  }
  return parsed;
}
