/**
 * markov2.ts — higher-order Markov next-action predictor (brain v2).
 *
 * Extends the v1 first-order chain (patterns.ts) with:
 *  - configurable order 1..3 (contexts of up to 3 previous actions),
 *  - BACKOFF: prediction tries the highest available order first and falls
 *    back order by order down to the unigram distribution,
 *  - add-k smoothing (optional, k = 0 disables it = plain MLE),
 *  - per-prediction EXPLANATIONS: which order matched, the exact context
 *    used, and the raw counts behind the probability.
 *
 * Pure deterministic classical statistics — no ML, no dependencies.
 * The model is a plain JSON-serializable object.
 */

import { toKeySequence, type Trace } from './patterns.js';

const SEP = '';

export interface Markov2Options {
  /** Maximum context order, 1..3. Default 2. */
  maxOrder?: number;
  /** Add-k smoothing constant (>= 0). Default 0 (no smoothing). */
  smoothing?: number;
}

export interface Markov2Model {
  maxOrder: number;
  smoothing: number;
  /** counts[order][contextKey][nextAction] = count. Orders stored as "1".."3". */
  counts: Record<string, Record<string, Record<string, number>>>;
  /** contextTotals[order][contextKey] = times that context was observed. */
  contextTotals: Record<string, Record<string, number>>;
  /** Unigram action frequencies (the order-0 backoff distribution). */
  unigram: Record<string, number>;
  /** Total tokens (events) trained on. */
  totalTokens: number;
  /** Distinct action keys seen. */
  vocabSize: number;
  traceCount: number;
}

export interface PredictionExplanation {
  /** Order that produced this prediction (0 = unigram backoff). */
  order: number;
  /** The context actually used (suffix of the supplied context). */
  context: string[];
  /** Times that context was observed in training. */
  contextCount: number;
  /** Raw count of (context -> action) in training. */
  count: number;
  /** Smoothing constant applied (0 = raw frequencies). */
  smoothing: number;
}

export interface Markov2Prediction {
  action: string;
  probability: number;
  /** Raw (context -> action) count behind the probability. */
  count: number;
  explanation: PredictionExplanation;
}

export function emptyMarkov2Model(options: Markov2Options = {}): Markov2Model {
  const maxOrder = options.maxOrder ?? 2;
  if (!Number.isInteger(maxOrder) || maxOrder < 1 || maxOrder > 3) {
    throw new RangeError('markov2: maxOrder must be an integer in 1..3');
  }
  const smoothing = options.smoothing ?? 0;
  if (!(smoothing >= 0)) throw new RangeError('markov2: smoothing must be >= 0');
  return {
    maxOrder,
    smoothing,
    counts: {},
    contextTotals: {},
    unigram: {},
    totalTokens: 0,
    vocabSize: 0,
    traceCount: 0,
  };
}

function cloneModel(model: Markov2Model): Markov2Model {
  return JSON.parse(JSON.stringify(model)) as Markov2Model;
}

function trainSequencesInto(model: Markov2Model, sequences: string[][]): void {
  for (const keys of sequences) {
    model.traceCount += 1;
    for (const key of keys) {
      if (!(key in model.unigram)) model.vocabSize += 1;
      model.unigram[key] = (model.unigram[key] ?? 0) + 1;
      model.totalTokens += 1;
    }
    for (let order = 1; order <= model.maxOrder; order++) {
      const orderKey = String(order);
      if (!model.counts[orderKey]) model.counts[orderKey] = {};
      if (!model.contextTotals[orderKey]) model.contextTotals[orderKey] = {};
      for (let i = order; i < keys.length; i++) {
        const context = keys.slice(i - order, i).join(SEP);
        const next = keys[i];
        if (!model.counts[orderKey][context]) model.counts[orderKey][context] = {};
        model.counts[orderKey][context][next] =
          (model.counts[orderKey][context][next] ?? 0) + 1;
        model.contextTotals[orderKey][context] =
          (model.contextTotals[orderKey][context] ?? 0) + 1;
      }
    }
  }
}

/** Train a higher-order Markov model on action-key sequences. */
export function trainMarkov2FromSequences(
  sequences: string[][],
  options: Markov2Options = {},
): Markov2Model {
  const model = emptyMarkov2Model(options);
  trainSequencesInto(model, sequences);
  return model;
}

/** Train a higher-order Markov model on recorded traces. */
export function trainMarkov2(traces: Trace[], options: Markov2Options = {}): Markov2Model {
  return trainMarkov2FromSequences(traces.map(toKeySequence), options);
}

/** Extend an existing model with more sequences (same order/smoothing). */
export function extendMarkov2FromSequences(
  model: Markov2Model,
  sequences: string[][],
): Markov2Model {
  const next = cloneModel(model);
  trainSequencesInto(next, sequences);
  return next;
}

/** Extend an existing model with more traces. */
export function extendMarkov2(model: Markov2Model, traces: Trace[]): Markov2Model {
  return extendMarkov2FromSequences(model, traces.map(toKeySequence));
}

function smoothedRow(
  row: Record<string, number>,
  total: number,
  model: Markov2Model,
  order: number,
  context: string[],
  k: number,
): Markov2Prediction[] {
  const s = model.smoothing;
  const vocab = Object.keys(model.unigram);
  const denom = total + s * model.vocabSize;
  const preds: Markov2Prediction[] = [];
  for (const action of vocab) {
    const count = row[action] ?? 0;
    const probability = denom > 0 ? (count + s) / denom : 0;
    if (probability <= 0) continue;
    preds.push({
      action,
      probability,
      count,
      explanation: { order, context, contextCount: total, count, smoothing: s },
    });
  }
  preds.sort(
    (a, b) =>
      b.probability - a.probability || b.count - a.count || a.action.localeCompare(b.action),
  );
  return preds.slice(0, Math.max(0, k));
}

/**
 * Predict the top-k next actions after `context` (a list of action keys,
 * most recent last). Backoff: the highest order whose context was seen in
 * training wins; if no order matches, the unigram distribution is used.
 * With smoothing k > 0 the returned probabilities are over the full
 * vocabulary and sum to 1 when k >= vocabSize; with k = 0 they are the
 * observed conditional frequencies and also sum to 1 over observed actions.
 */
export function predictNextMarkov2(
  model: Markov2Model,
  context: string[],
  k = 3,
): Markov2Prediction[] {
  if (model.totalTokens === 0 || model.vocabSize === 0) return [];
  const highest = Math.min(model.maxOrder, context.length);
  for (let order = highest; order >= 1; order--) {
    const ctx = context.slice(context.length - order);
    const row = model.counts[String(order)]?.[ctx.join(SEP)];
    const total = model.contextTotals[String(order)]?.[ctx.join(SEP)] ?? 0;
    if (row && total > 0) return smoothedRow(row, total, model, order, ctx, k);
  }
  // Order-0 backoff: unigram frequencies.
  return smoothedRow(model.unigram, model.totalTokens, model, 0, [], k);
}

/** Serialize a model to a JSON string (store it in the user's own DB). */
export function serializeMarkov2(model: Markov2Model): string {
  return JSON.stringify(model);
}

/** Restore a model serialized with serializeMarkov2. */
export function deserializeMarkov2(json: string): Markov2Model {
  const parsed = JSON.parse(json) as Markov2Model;
  if (
    !parsed ||
    typeof parsed.maxOrder !== 'number' ||
    !parsed.counts ||
    !parsed.unigram ||
    typeof parsed.totalTokens !== 'number'
  ) {
    throw new Error('markov2: invalid serialized model');
  }
  return parsed;
}
