/**
 * platformBrains.ts — PER-PLATFORM sub-brains (brain v4, part 2).
 *
 * One global brain is a blunt instrument: the way the user operates
 * Facebook is not the way he operates Telegram. This module partitions
 * the recorded traces by platform and trains one markov2 model per
 * platform PLUS one global model over everything, then blends them with
 * an m-estimate (prior-strength) smoothing:
 *
 *     p(action | context, platform) =
 *         (count_platform + m * p_global) / (n_platform + m)
 *
 * where count_platform / n_platform are the platform model's own counts
 * for the context (its own backoff order, exactly like markov2) and
 * p_global is the global model's probability for the same action. A
 * data-rich platform barely notices the prior (m/(n+m) -> 0); a platform
 * with two recorded sessions borrows most of its distribution from the
 * global model instead of hallucinating certainty from nothing. The
 * report function names the data-starved platforms explicitly, so the
 * user knows where the brain is mostly guessing from the global prior.
 *
 * Platform identity comes from the trace URLs' hosts via a small
 * known-host table for the six pool platforms (google-workspace,
 * facebook, instagram, tiktok, x, telegram); anything else is 'other'.
 * A trace's platform is the dominant (modal) platform of its events.
 *
 * Pure deterministic statistics, zero dependencies, plain-JSON models.
 */

import {
  trainMarkov2,
  type Markov2Model,
  type Markov2Options,
} from './markov2.js';
import { actionKey, type Trace, type TraceEvent } from './patterns.js';

const SEP = '\u0001';

// ---------------------------------------------------------------------------
// Host -> platform mapping
// ---------------------------------------------------------------------------

/** The six pool platforms plus the catch-all bucket. */
export type BrainPlatformId =
  | 'google-workspace'
  | 'facebook'
  | 'instagram'
  | 'tiktok'
  | 'x'
  | 'telegram'
  | 'other';

/** All platform ids, in pool order ('other' last). */
export const BRAIN_PLATFORMS: BrainPlatformId[] = [
  'google-workspace',
  'facebook',
  'instagram',
  'tiktok',
  'x',
  'telegram',
  'other',
];

interface HostRule {
  platform: Exclude<BrainPlatformId, 'other'>;
  /** Domain suffixes: a host matches when it equals the suffix or is a
   *  subdomain of it. */
  suffixes: string[];
}

/**
 * Known hosts of the six pool platforms. Suffix-matched, so
 * `mail.google.com`, `www.facebook.com`, `web.telegram.org` all resolve.
 * Google Workspace is identified by the google.com service hosts the
 * pool links (mail / drive / docs / calendar / admin / accounts).
 */
export const PLATFORM_HOST_TABLE: HostRule[] = [
  {
    platform: 'google-workspace',
    suffixes: ['google.com', 'googleapis.com', 'gstatic.com'],
  },
  { platform: 'facebook', suffixes: ['facebook.com', 'fb.com', 'messenger.com'] },
  { platform: 'instagram', suffixes: ['instagram.com'] },
  { platform: 'tiktok', suffixes: ['tiktok.com'] },
  { platform: 'x', suffixes: ['x.com', 'twitter.com'] },
  { platform: 'telegram', suffixes: ['telegram.org', 't.me', 'telegram.me'] },
];

/** Map a bare host (e.g. "mail.google.com") to a pool platform. */
export function platformForHost(host: string | null | undefined): BrainPlatformId {
  if (!host) return 'other';
  const h = host.trim().toLowerCase().replace(/:\d+$/, '');
  if (!h) return 'other';
  for (const rule of PLATFORM_HOST_TABLE) {
    for (const suffix of rule.suffixes) {
      if (h === suffix || h.endsWith(`.${suffix}`)) return rule.platform;
    }
  }
  return 'other';
}

/** Map a full URL to a pool platform ('other' when unparseable/absent). */
export function platformForUrl(url: string | undefined): BrainPlatformId {
  if (!url) return 'other';
  try {
    return platformForHost(new URL(url).host);
  } catch {
    return 'other';
  }
}

/** Platform of a single trace event (from its URL). */
export function platformForEvent(event: TraceEvent): BrainPlatformId {
  return platformForUrl(event.url);
}

/**
 * Platform of a whole trace: the dominant (modal) platform across its
 * events; ties break to the platform of the earliest event. 'other' for
 * empty traces or traces without any URL.
 */
export function platformForTrace(trace: Trace): BrainPlatformId {
  if (trace.length === 0) return 'other';
  const counts = new Map<BrainPlatformId, number>();
  const firstSeen = new Map<BrainPlatformId, number>();
  trace.forEach((event, i) => {
    const p = platformForEvent(event);
    counts.set(p, (counts.get(p) ?? 0) + 1);
    if (!firstSeen.has(p)) firstSeen.set(p, i);
  });
  let best: BrainPlatformId = 'other';
  let bestCount = -1;
  let bestFirst = Infinity;
  for (const [p, count] of counts) {
    const first = firstSeen.get(p) ?? Infinity;
    if (count > bestCount || (count === bestCount && first < bestFirst)) {
      best = p;
      bestCount = count;
      bestFirst = first;
    }
  }
  return best;
}

/** Partition traces by their dominant platform. */
export function partitionTracesByPlatform(
  traces: Trace[],
): Record<BrainPlatformId, Trace[]> {
  const out = {} as Record<BrainPlatformId, Trace[]>;
  for (const p of BRAIN_PLATFORMS) out[p] = [];
  for (const trace of traces) out[platformForTrace(trace)].push(trace);
  return out;
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

export interface PlatformBrainsOptions {
  /** Prior strength m of the m-estimate blend toward the global model.
   *  Default 10 (a platform context seen 10 times trusts itself ~50/50). */
  m?: number;
  /** Markov order for every sub-model. Default 2. */
  maxOrder?: number;
  /** Add-k smoothing inside each markov2 sub-model. Default 0. */
  smoothing?: number;
  /** A platform with fewer transitions than this is "data-starved".
   *  Default 25. */
  starvedBelowTransitions?: number;
}

export interface PlatformSampleStats {
  platform: BrainPlatformId;
  /** Traces whose dominant platform this is. */
  traces: number;
  /** Total events (tokens) in those traces. */
  tokens: number;
  /** Total context observations (transitions) in the sub-model. */
  transitions: number;
  /** True when transitions < the starved threshold. */
  starved: boolean;
}

export interface PlatformBrainsModel {
  /** Prior strength used at prediction time. */
  m: number;
  starvedBelowTransitions: number;
  /** Global model trained on ALL traces. */
  global: Markov2Model;
  /** One model per platform that has at least one trace. */
  platforms: Partial<Record<BrainPlatformId, Markov2Model>>;
  samples: Record<BrainPlatformId, PlatformSampleStats>;
  traceCount: number;
}

function countTransitions(model: Markov2Model): number {
  let total = 0;
  for (const orderCounts of Object.values(model.contextTotals)) {
    for (const n of Object.values(orderCounts)) total += n;
  }
  return total;
}

function sampleStats(
  platform: BrainPlatformId,
  traces: Trace[],
  model: Markov2Model | undefined,
  starvedBelow: number,
): PlatformSampleStats {
  const transitions = model ? countTransitions(model) : 0;
  return {
    platform,
    traces: traces.length,
    tokens: traces.reduce((a, t) => a + t.length, 0),
    transitions,
    starved: transitions < starvedBelow,
  };
}

/** Train the global model + one sub-model per platform present. */
export function trainPlatformBrains(
  traces: Trace[],
  options: PlatformBrainsOptions = {},
): PlatformBrainsModel {
  const m = options.m ?? 10;
  if (!(m > 0)) throw new RangeError('platformBrains: m must be > 0');
  const starvedBelow = options.starvedBelowTransitions ?? 25;
  const markovOptions: Markov2Options = {
    maxOrder: options.maxOrder ?? 2,
    smoothing: options.smoothing ?? 0,
  };

  const partitioned = partitionTracesByPlatform(traces);
  const global = trainMarkov2(traces, markovOptions);
  const platforms: Partial<Record<BrainPlatformId, Markov2Model>> = {};
  const samples = {} as Record<BrainPlatformId, PlatformSampleStats>;
  for (const p of BRAIN_PLATFORMS) {
    const sub = partitioned[p];
    if (sub.length > 0) platforms[p] = trainMarkov2(sub, markovOptions);
    samples[p] = sampleStats(p, sub, platforms[p], starvedBelow);
  }
  return { m, starvedBelowTransitions: starvedBelow, global, platforms, samples, traceCount: traces.length };
}

// ---------------------------------------------------------------------------
// Probability plumbing (mirrors markov2's own backoff + smoothing)
// ---------------------------------------------------------------------------

interface RawProbability {
  probability: number;
  count: number;
  /** Observations of the context that produced the probability. */
  contextCount: number;
  /** Backoff order used (0 = unigram). */
  order: number;
}

/**
 * Probability of `action` after `context` under one markov2 model,
 * using the model's own highest-matching-order backoff and its own
 * add-k smoothing — identical arithmetic to predictNextMarkov2, but for
 * one named action (0 when the action is outside the model's support).
 */
function markovActionProbability(
  model: Markov2Model,
  context: string[],
  action: string,
): RawProbability {
  if (model.totalTokens === 0 || model.vocabSize === 0) {
    return { probability: 0, count: 0, contextCount: 0, order: 0 };
  }
  const s = model.smoothing;
  const vocab = model.vocabSize;
  // Smoothing spreads mass across the model's vocabulary only; an
  // out-of-vocabulary action has probability exactly 0 (its count and
  // the context total are still reported for the blend arithmetic).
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
  };
}

// ---------------------------------------------------------------------------
// Blended prediction
// ---------------------------------------------------------------------------

export interface PlatformPrediction {
  action: string;
  /** m-estimate blended probability: (count_p + m * p_global) / (n_p + m). */
  probability: number;
  /** The platform model's own probability (its backoff distribution). */
  platformProbability: number;
  /** The global model's probability for the same action/context. */
  globalProbability: number;
  /** Platform count of (context -> action) at the platform's backoff order. */
  count: number;
  /** Platform observations of the context (n_p in the blend). */
  contextCount: number;
  /** Weight the global prior carries for this context: m / (n_p + m).
   *  Near 1 = the platform is guessing from the global model here;
   *  near 0 = the platform's own data dominates. */
  priorWeight: number;
}

/**
 * Blended probability of one action after `context` on `platform`.
 * The (count, n_p) pair is whatever the platform model's own backoff
 * yields for the context (a matched context row, or its unigram
 * distribution when the context was never seen). A platform with no
 * model at all returns the global probability untouched (priorWeight
 * 1); as the platform's own evidence for a context grows, the prior's
 * weight m/(n_p+m) shrinks toward 0.
 */
export function platformActionProbability(
  model: PlatformBrainsModel,
  platform: BrainPlatformId,
  context: string[],
  action: string,
): PlatformPrediction {
  const globalRaw = markovActionProbability(model.global, context, action);
  const sub = model.platforms[platform];
  if (!sub) {
    return {
      action,
      probability: globalRaw.probability,
      platformProbability: 0,
      globalProbability: globalRaw.probability,
      count: 0,
      contextCount: 0,
      priorWeight: 1,
    };
  }
  const platRaw = markovActionProbability(sub, context, action);
  const n = platRaw.contextCount;
  const probability =
    (platRaw.count + model.m * globalRaw.probability) / (n + model.m);
  return {
    action,
    probability,
    platformProbability: platRaw.probability,
    globalProbability: globalRaw.probability,
    count: platRaw.count,
    contextCount: n,
    priorWeight: model.m / (n + model.m),
  };
}

/**
 * Top-k blended next-action predictions for a platform. Candidates are
 * the union of the global vocabulary and the platform's; probabilities
 * sum to 1 over the full vocabulary (before the top-k cut).
 */
export function predictPlatformNext(
  model: PlatformBrainsModel,
  platform: BrainPlatformId,
  context: string[],
  k = 3,
): PlatformPrediction[] {
  if (model.global.totalTokens === 0) return [];
  const actions = new Set<string>(Object.keys(model.global.unigram));
  const sub = model.platforms[platform];
  if (sub) for (const a of Object.keys(sub.unigram)) actions.add(a);
  const preds: PlatformPrediction[] = [];
  for (const action of actions) {
    const p = platformActionProbability(model, platform, context, action);
    if (p.probability > 0) preds.push(p);
  }
  preds.sort(
    (a, b) =>
      b.probability - a.probability || b.count - a.count || a.action.localeCompare(b.action),
  );
  return preds.slice(0, Math.max(0, k));
}

/** Convenience: predict from the tail of a trace (its last events). */
export function predictPlatformNextForTrace(
  model: PlatformBrainsModel,
  platform: BrainPlatformId,
  trace: Trace,
  k = 3,
): PlatformPrediction[] {
  const keys = trace.map(actionKey);
  const order = model.global.maxOrder;
  return predictPlatformNext(model, platform, keys.slice(-order), k);
}

// ---------------------------------------------------------------------------
// Reporting: where is the brain guessing?
// ---------------------------------------------------------------------------

export interface PlatformBrainsReport {
  platforms: PlatformSampleStats[];
  /** Platforms below the starved threshold (incl. never-seen ones). */
  starved: BrainPlatformId[];
  /** Aggregate prior weight if every platform predicted from its total
   *  transition mass: m / (transitions + m) per platform is in
   *  `platforms[].transitions`; this is the global model's own size. */
  global: { traces: number; tokens: number; transitions: number };
}

/** Per-platform sample sizes + the data-starved list. */
export function platformBrainsReport(model: PlatformBrainsModel): PlatformBrainsReport {
  const platforms = BRAIN_PLATFORMS.map((p) => model.samples[p]);
  return {
    platforms,
    starved: platforms.filter((s) => s.starved).map((s) => s.platform),
    global: {
      traces: model.traceCount,
      tokens: model.global.totalTokens,
      transitions: countTransitions(model.global),
    },
  };
}

/** Serialize the whole platform-brains model to JSON. */
export function serializePlatformBrains(model: PlatformBrainsModel): string {
  return JSON.stringify(model);
}

/** Restore a model serialized with serializePlatformBrains. */
export function deserializePlatformBrains(json: string): PlatformBrainsModel {
  const parsed = JSON.parse(json) as PlatformBrainsModel;
  if (
    !parsed ||
    typeof parsed.m !== 'number' ||
    !parsed.global ||
    !parsed.samples ||
    typeof parsed.traceCount !== 'number'
  ) {
    throw new Error('platformBrains: invalid serialized model');
  }
  return parsed;
}
