/**
 * patterns.ts — workflow pattern mining over recorded action traces.
 *
 * Pure functions, zero dependencies. A "trace" is one recorded session:
 * an ordered list of events produced by the recorder (browser extension /
 * console agent). Each event is reduced to an *action key* of the form
 * `type@target` (target = element descriptor, falling back to the URL host)
 * and all mining happens over those key sequences.
 */

export interface TraceEvent {
  /** Action type, e.g. "click", "input", "navigate", "open", "submit". */
  type: string;
  /** Element descriptor, e.g. "button#connect", "input[name=email]". */
  target?: string;
  /** Page URL where the action happened. */
  url?: string;
  /** Epoch milliseconds. */
  timestamp: number;
  /** Optional session identifier (informational only). */
  sessionId?: string;
}

export type Trace = TraceEvent[];

/** Reduce an event to its canonical action key: `type@target`. */
export function actionKey(event: TraceEvent): string {
  let target = event.target?.trim();
  if (!target && event.url) {
    try {
      target = new URL(event.url).host;
    } catch {
      target = event.url;
    }
  }
  return target ? `${event.type}@${target}` : event.type;
}

/** Map a trace to its sequence of action keys. */
export function toKeySequence(trace: Trace): string[] {
  return trace.map(actionKey);
}

// ---------------------------------------------------------------------------
// Frequent sequence extraction (n-gram counting, PrefixSpan-lite)
// ---------------------------------------------------------------------------

export interface FrequentSequence {
  /** The action-key sequence, in order. */
  sequence: string[];
  /** Number of traces containing this sequence at least once. */
  support: number;
  /** Total occurrences across all traces (overlaps counted). */
  count: number;
  /** support / number of traces, in (0, 1]. */
  supportRatio: number;
}

export interface FrequentSequenceOptions {
  /** Minimum number of traces that must contain the sequence. Default 2. */
  minSupport?: number;
  /** Shortest sequence length considered. Default 2. */
  minLength?: number;
  /** Longest sequence length considered. Default 4. */
  maxLength?: number;
  /** Cap on results returned (after sorting). Default 50. */
  limit?: number;
}

/**
 * Extract frequent contiguous action sequences across traces.
 *
 * This is a PrefixSpan-lite: instead of recursive projected databases it
 * counts every n-gram (minLength..maxLength) per trace, which is exact for
 * contiguous patterns and more than fast enough for recorded-session sizes.
 * Support is document frequency (traces containing the pattern), so one
 * looping session cannot dominate the ranking.
 */
export function extractFrequentSequences(
  traces: Trace[],
  options: FrequentSequenceOptions = {},
): FrequentSequence[] {
  const minSupport = options.minSupport ?? 2;
  const minLength = options.minLength ?? 2;
  const maxLength = options.maxLength ?? 4;
  const limit = options.limit ?? 50;
  if (traces.length === 0 || maxLength < minLength) return [];

  const stats = new Map<string, { support: number; count: number; sequence: string[] }>();

  for (const trace of traces) {
    const keys = toKeySequence(trace);
    const seenInTrace = new Set<string>();
    for (let len = minLength; len <= maxLength; len++) {
      for (let i = 0; i + len <= keys.length; i++) {
        const seq = keys.slice(i, i + len);
        const id = seq.join('');
        let entry = stats.get(id);
        if (!entry) {
          entry = { support: 0, count: 0, sequence: seq };
          stats.set(id, entry);
        }
        entry.count += 1;
        if (!seenInTrace.has(id)) {
          seenInTrace.add(id);
          entry.support += 1;
        }
      }
    }
  }

  const results: FrequentSequence[] = [];
  for (const entry of stats.values()) {
    if (entry.support >= minSupport) {
      results.push({
        sequence: entry.sequence,
        support: entry.support,
        count: entry.count,
        supportRatio: entry.support / traces.length,
      });
    }
  }

  results.sort(
    (a, b) =>
      b.support - a.support ||
      b.count - a.count ||
      b.sequence.length - a.sequence.length ||
      a.sequence.join('').localeCompare(b.sequence.join('')),
  );
  return results.slice(0, limit);
}

// ---------------------------------------------------------------------------
// First-order Markov chain next-action predictor
// ---------------------------------------------------------------------------

/** Serializable transition counts: from-state -> to-state -> count. */
export type TransitionCounts = Record<string, Record<string, number>>;

export interface MarkovModel {
  transitions: TransitionCounts;
  /** How many times each state was observed as a "from" state. */
  stateCounts: Record<string, number>;
  /** Number of traces the model was trained on. */
  traceCount: number;
  /** Total events across all training traces. */
  eventCount: number;
}

export function emptyMarkovModel(): MarkovModel {
  return { transitions: {}, stateCounts: {}, traceCount: 0, eventCount: 0 };
}

/** Train (or extend) a first-order Markov chain over action-key sequences. */
export function trainMarkov(traces: Trace[], base?: MarkovModel): MarkovModel {
  const model: MarkovModel = base
    ? {
        transitions: JSON.parse(JSON.stringify(base.transitions)) as TransitionCounts,
        stateCounts: { ...base.stateCounts },
        traceCount: base.traceCount,
        eventCount: base.eventCount,
      }
    : emptyMarkovModel();

  for (const trace of traces) {
    const keys = toKeySequence(trace);
    model.traceCount += 1;
    model.eventCount += keys.length;
    for (let i = 0; i + 1 < keys.length; i++) {
      const from = keys[i];
      const to = keys[i + 1];
      if (!model.transitions[from]) model.transitions[from] = {};
      model.transitions[from][to] = (model.transitions[from][to] ?? 0) + 1;
      model.stateCounts[from] = (model.stateCounts[from] ?? 0) + 1;
    }
  }
  return model;
}

export interface NextActionPrediction {
  action: string;
  probability: number;
  count: number;
}

/**
 * Predict the top-k most likely next actions after `current`
 * (an action key, or the last event of a context trace).
 * Returns [] when the state was never seen in training.
 */
export function predictNext(
  model: MarkovModel,
  current: string,
  k = 3,
): NextActionPrediction[] {
  const row = model.transitions[current];
  if (!row) return [];
  const total = model.stateCounts[current] ?? Object.values(row).reduce((a, b) => a + b, 0);
  if (total <= 0) return [];
  return Object.entries(row)
    .map(([action, count]) => ({ action, count, probability: count / total }))
    .sort((a, b) => b.probability - a.probability || b.count - a.count || a.action.localeCompare(b.action))
    .slice(0, Math.max(0, k));
}

// ---------------------------------------------------------------------------
// Session summarization
// ---------------------------------------------------------------------------

export interface SessionSummary {
  steps: number;
  /** Wall-clock span of the session, ms (0 for <2 events). */
  durationMs: number;
  /** Mean gap between consecutive events, ms (0 for <2 events). */
  avgDwellMs: number;
  /** Median gap between consecutive events, ms. */
  medianDwellMs: number;
  /** Distinct action keys used. */
  uniqueActions: number;
  /** Most frequent action key (null for an empty session). */
  topAction: string | null;
  /** Number of times the URL host changed between consecutive events. */
  platformSwitches: number;
  /** Distinct URL hosts visited, in first-visit order. */
  platforms: string[];
  startTime: number | null;
  endTime: number | null;
}

function hostOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

export function summarizeSession(trace: Trace): SessionSummary {
  const steps = trace.length;
  if (steps === 0) {
    return {
      steps: 0,
      durationMs: 0,
      avgDwellMs: 0,
      medianDwellMs: 0,
      uniqueActions: 0,
      topAction: null,
      platformSwitches: 0,
      platforms: [],
      startTime: null,
      endTime: null,
    };
  }

  const sorted = [...trace].sort((a, b) => a.timestamp - b.timestamp);
  const startTime = sorted[0].timestamp;
  const endTime = sorted[sorted.length - 1].timestamp;

  const gaps: number[] = [];
  for (let i = 1; i < sorted.length; i++) gaps.push(sorted[i].timestamp - sorted[i - 1].timestamp);
  const avgDwellMs = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : 0;
  const sortedGaps = [...gaps].sort((a, b) => a - b);
  const medianDwellMs = gaps.length
    ? sortedGaps.length % 2 === 1
      ? sortedGaps[(sortedGaps.length - 1) / 2]
      : (sortedGaps[sortedGaps.length / 2 - 1] + sortedGaps[sortedGaps.length / 2]) / 2
    : 0;

  const counts = new Map<string, number>();
  for (const e of sorted) {
    const key = actionKey(e);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let topAction: string | null = null;
  let topCount = -1;
  for (const [key, count] of counts) {
    if (count > topCount) {
      topCount = count;
      topAction = key;
    }
  }

  const platforms: string[] = [];
  let platformSwitches = 0;
  let prevHost: string | null = null;
  for (const e of sorted) {
    const host = hostOf(e.url);
    if (host && !platforms.includes(host)) platforms.push(host);
    if (host && prevHost && host !== prevHost) platformSwitches += 1;
    if (host) prevHost = host;
  }

  return {
    steps,
    durationMs: endTime - startTime,
    avgDwellMs,
    medianDwellMs,
    uniqueActions: counts.size,
    topAction,
    platformSwitches,
    platforms,
    startTime,
    endTime,
  };
}

export interface CorpusSummary {
  sessions: number;
  totalSteps: number;
  totalDurationMs: number;
  avgStepsPerSession: number;
  avgPlatformSwitchesPerSession: number;
  platforms: string[];
  perSession: SessionSummary[];
}

export function summarizeTraces(traces: Trace[]): CorpusSummary {
  const perSession = traces.map(summarizeSession);
  const platformSet: string[] = [];
  for (const s of perSession) {
    for (const p of s.platforms) if (!platformSet.includes(p)) platformSet.push(p);
  }
  const sessions = traces.length;
  return {
    sessions,
    totalSteps: perSession.reduce((a, s) => a + s.steps, 0),
    totalDurationMs: perSession.reduce((a, s) => a + s.durationMs, 0),
    avgStepsPerSession: sessions ? perSession.reduce((a, s) => a + s.steps, 0) / sessions : 0,
    avgPlatformSwitchesPerSession: sessions
      ? perSession.reduce((a, s) => a + s.platformSwitches, 0) / sessions
      : 0,
    platforms: platformSet,
    perSession,
  };
}
