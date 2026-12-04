/**
 * temporal.ts — TEMPORAL + CONTEXT intelligence (brain v3, part 1).
 *
 * Pure deterministic classical statistics over the timestamps the recorder
 * already captures — no ML, no dependencies:
 *
 *  - Time features: local hour-of-day, day-of-week, weekday/weekend and the
 *    event's position inside its session.
 *  - A TIME-CONDITIONED action model: next-action probabilities sliced by
 *    (hour + day-type) with count-based backoff to (hour) and then to the
 *    global distribution. Every prediction names the slice that produced
 *    it and how big that slice is.
 *  - TIMING prediction: per-transition inter-action gap distributions
 *    (median / p25 / p75 / MAD) — "after opening the inbox, the user
 *    usually clicks compose within ~40-90s" — plus an expected total
 *    session length estimate for a session in progress.
 *  - ROUTINE detection: sessions grouped deterministically by start hour +
 *    dominant platform, each routine carrying its modal action signature,
 *    typical start window and frequency.
 *  - DEVIATION alerts: a routine that should have happened by now but
 *    didn't, a routine-like session starting at an unusual time, and
 *    actions that are improbable for their time slice — each with the
 *    evidence numbers behind it.
 *
 * All times are LOCAL (the user's wall clock — routines live on local
 * time, not UTC). The model is a plain JSON-serializable object.
 */

import { actionKey, type Trace, type TraceEvent } from './patterns.js';
import { median } from './mathAssist.js';
import { medianAbsoluteDeviation } from './robustStats.js';

const SEP = '\u0001';

// ---------------------------------------------------------------------------
// Time features
// ---------------------------------------------------------------------------

export type DayType = 'weekday' | 'weekend';

export interface TimeFeatures {
  /** Local hour of day, 0-23. */
  hour: number;
  /** Local day of week, 0 = Sunday .. 6 = Saturday. */
  dayOfWeek: number;
  /** Saturday/Sunday -> 'weekend', otherwise 'weekday'. */
  dayType: DayType;
  /** 0-based position of the event inside its session. */
  sessionPosition: number;
}

export function hourOfDay(timestamp: number): number {
  return new Date(timestamp).getHours();
}

export function dayOfWeekOf(timestamp: number): number {
  return new Date(timestamp).getDay();
}

export function dayTypeOf(timestamp: number): DayType {
  const dow = dayOfWeekOf(timestamp);
  return dow === 0 || dow === 6 ? 'weekend' : 'weekday';
}

/** Minutes since local midnight (0..1439). */
export function minuteOfDay(timestamp: number): number {
  const d = new Date(timestamp);
  return d.getHours() * 60 + d.getMinutes();
}

/** Extract the time features of one event (position supplied by the caller). */
export function timeFeatures(timestamp: number, sessionPosition = 0): TimeFeatures {
  return {
    hour: hourOfDay(timestamp),
    dayOfWeek: dayOfWeekOf(timestamp),
    dayType: dayTypeOf(timestamp),
    sessionPosition,
  };
}

// ---------------------------------------------------------------------------
// Time-conditioned action model
// ---------------------------------------------------------------------------

export interface TimeSliceStats {
  /** fromAction -> toAction -> count, within this slice only. */
  transitions: Record<string, Record<string, number>>;
  /** fromAction -> total transitions out of it within this slice. */
  fromTotals: Record<string, number>;
  /** Total transitions observed in this slice. */
  transitionCount: number;
}

function emptySlice(): TimeSliceStats {
  return { transitions: {}, fromTotals: {}, transitionCount: 0 };
}

export interface TemporalModel {
  version: 1;
  /** Slice key `hour=<0-23>`. */
  byHour: Record<string, TimeSliceStats>;
  /** Slice key `hour=<0-23>|daytype=<weekday|weekend>`. */
  byHourDayType: Record<string, TimeSliceStats>;
  /** Unconditional (all-times) slice — the final backoff level. */
  global: TimeSliceStats;
  /** Gap samples (ms) per transition, key `from<SEP>to`. */
  gapsByTransition: Record<string, number[]>;
  /** Gap samples (ms) per from-action, all destinations pooled. */
  gapsByFrom: Record<string, number[]>;
  /** Total session length (events) of training sessions that reached position p. */
  totalStepsByPosition: Record<string, number[]>;
  /** Total session duration (ms) of training sessions that reached position p. */
  totalDurationByPosition: Record<string, number[]>;
  traceCount: number;
  transitionCount: number;
}

export function emptyTemporalModel(): TemporalModel {
  return {
    version: 1,
    byHour: {},
    byHourDayType: {},
    global: emptySlice(),
    gapsByTransition: {},
    gapsByFrom: {},
    totalStepsByPosition: {},
    totalDurationByPosition: {},
    traceCount: 0,
    transitionCount: 0,
  };
}

export function hourSliceKey(hour: number): string {
  return `hour=${hour}`;
}

export function hourDayTypeSliceKey(hour: number, dayType: DayType): string {
  return `hour=${hour}|daytype=${dayType}`;
}

function recordTransition(slice: TimeSliceStats, from: string, to: string): void {
  if (!slice.transitions[from]) slice.transitions[from] = {};
  slice.transitions[from][to] = (slice.transitions[from][to] ?? 0) + 1;
  slice.fromTotals[from] = (slice.fromTotals[from] ?? 0) + 1;
  slice.transitionCount += 1;
}

function pushTo(map: Record<string, number[]>, key: string, value: number): void {
  if (!map[key]) map[key] = [];
  map[key].push(value);
}

/**
 * Train the temporal model on recorded traces. Each trace is processed in
 * timestamp order; a transition is filed under the time slice of its
 * FROM event (the moment the user was about to act).
 */
export function trainTemporalModel(traces: Trace[]): TemporalModel {
  const model = emptyTemporalModel();
  for (const trace of traces) {
    if (trace.length === 0) continue;
    const sorted = [...trace].sort((a, b) => a.timestamp - b.timestamp);
    model.traceCount += 1;

    const durationMs = sorted[sorted.length - 1].timestamp - sorted[0].timestamp;
    for (let p = 0; p < sorted.length; p++) {
      pushTo(model.totalStepsByPosition, String(p), sorted.length);
      pushTo(model.totalDurationByPosition, String(p), durationMs);
    }

    for (let i = 0; i + 1 < sorted.length; i++) {
      const fromEvent = sorted[i];
      const toEvent = sorted[i + 1];
      const from = actionKey(fromEvent);
      const to = actionKey(toEvent);
      const hour = hourOfDay(fromEvent.timestamp);
      const dayType = dayTypeOf(fromEvent.timestamp);

      recordTransition(model.global, from, to);
      const hk = hourSliceKey(hour);
      if (!model.byHour[hk]) model.byHour[hk] = emptySlice();
      recordTransition(model.byHour[hk], from, to);
      const hdk = hourDayTypeSliceKey(hour, dayType);
      if (!model.byHourDayType[hdk]) model.byHourDayType[hdk] = emptySlice();
      recordTransition(model.byHourDayType[hdk], from, to);
      model.transitionCount += 1;

      const gap = toEvent.timestamp - fromEvent.timestamp;
      pushTo(model.gapsByTransition, `${from}${SEP}${to}`, gap);
      pushTo(model.gapsByFrom, from, gap);
    }
  }
  return model;
}

// ---------------------------------------------------------------------------
// Time-conditioned prediction (backoff: hour+daytype -> hour -> global)
// ---------------------------------------------------------------------------

export type TemporalSliceLevel = 'hour+daytype' | 'hour' | 'global';

export interface TemporalQuery {
  /** Epoch ms — hour and day-type are derived from it (local time). */
  timestamp?: number;
  /** Explicit local hour 0-23 (wins over timestamp). */
  hour?: number;
  /** Explicit day type (wins over timestamp). Without one, the
   *  hour+daytype level is skipped (a bare hour cannot pick a day type). */
  dayType?: DayType;
}

export interface TemporalPredictionExplanation {
  /** Backoff level that produced the prediction. */
  slice: TemporalSliceLevel;
  /** Slice key, e.g. "hour=9|daytype=weekday", "hour=9" or "global". */
  sliceKey: string;
  /** Total transitions in the slice (its size). */
  sliceSize: number;
  /** Times the from-action was observed in the slice. */
  contextCount: number;
  /** Raw (from -> action) count in the slice. */
  count: number;
}

export interface TemporalPrediction {
  action: string;
  probability: number;
  count: number;
  explanation: TemporalPredictionExplanation;
}

interface SliceChoice {
  level: TemporalSliceLevel;
  key: string;
  stats: TimeSliceStats;
  contextCount: number;
}

/** Most specific slice (by backoff order) in which `from` was observed. */
function chooseSlice(
  model: TemporalModel,
  from: string,
  query: TemporalQuery,
): SliceChoice | null {
  const hour = query.hour ?? (query.timestamp !== undefined ? hourOfDay(query.timestamp) : undefined);
  const dayType =
    query.dayType ?? (query.timestamp !== undefined ? dayTypeOf(query.timestamp) : undefined);

  if (hour !== undefined && dayType !== undefined) {
    const key = hourDayTypeSliceKey(hour, dayType);
    const stats = model.byHourDayType[key];
    const contextCount = stats?.fromTotals[from] ?? 0;
    if (stats && contextCount > 0) return { level: 'hour+daytype', key, stats, contextCount };
  }
  if (hour !== undefined) {
    const key = hourSliceKey(hour);
    const stats = model.byHour[key];
    const contextCount = stats?.fromTotals[from] ?? 0;
    if (stats && contextCount > 0) return { level: 'hour', key, stats, contextCount };
  }
  const contextCount = model.global.fromTotals[from] ?? 0;
  if (contextCount > 0) {
    return { level: 'global', key: 'global', stats: model.global, contextCount };
  }
  return null;
}

/**
 * Predict the top-k next actions after `currentAction` at the queried
 * time. Backoff: the most specific slice in which the action was observed
 * (hour+daytype, then hour, then global) supplies the whole distribution.
 * Returns [] when the action was never observed as a from-action.
 */
export function predictNextTemporal(
  model: TemporalModel,
  currentAction: string,
  query: TemporalQuery,
  k = 3,
): TemporalPrediction[] {
  const choice = chooseSlice(model, currentAction, query);
  if (!choice) return [];
  const row = choice.stats.transitions[currentAction] ?? {};
  return Object.entries(row)
    .map(([action, count]) => ({
      action,
      count,
      probability: count / choice.contextCount,
      explanation: {
        slice: choice.level,
        sliceKey: choice.key,
        sliceSize: choice.stats.transitionCount,
        contextCount: choice.contextCount,
        count,
      },
    }))
    .sort(
      (a, b) =>
        b.probability - a.probability || b.count - a.count || a.action.localeCompare(b.action),
    )
    .slice(0, Math.max(0, k));
}

export interface TemporalActionProbability {
  probability: number;
  /** (from -> action) count in the chosen slice (0 = never seen there). */
  count: number;
  /** Times the from-action was observed in the chosen slice. */
  contextCount: number;
  slice: TemporalSliceLevel;
  sliceKey: string;
  sliceSize: number;
}

/**
 * Time-conditioned probability of one specific transition — the evidence
 * behind "this action is unusual for this time of day". When the
 * from-action was never observed anywhere, probability is 0 with the
 * global slice reported and contextCount 0.
 */
export function probabilityOfTemporalAction(
  model: TemporalModel,
  fromAction: string,
  action: string,
  query: TemporalQuery,
): TemporalActionProbability {
  const choice = chooseSlice(model, fromAction, query);
  if (!choice) {
    return {
      probability: 0,
      count: 0,
      contextCount: 0,
      slice: 'global',
      sliceKey: 'global',
      sliceSize: model.global.transitionCount,
    };
  }
  const count = choice.stats.transitions[fromAction]?.[action] ?? 0;
  return {
    probability: count / choice.contextCount,
    count,
    contextCount: choice.contextCount,
    slice: choice.level,
    sliceKey: choice.key,
    sliceSize: choice.stats.transitionCount,
  };
}

/** Serialize a model to a JSON string (store it in the user's own DB). */
export function serializeTemporalModel(model: TemporalModel): string {
  return JSON.stringify(model);
}

/** Restore a model serialized with serializeTemporalModel. */
export function deserializeTemporalModel(json: string): TemporalModel {
  const parsed = JSON.parse(json) as TemporalModel;
  if (
    !parsed ||
    parsed.version !== 1 ||
    !parsed.global ||
    !parsed.byHour ||
    !parsed.byHourDayType ||
    typeof parsed.traceCount !== 'number'
  ) {
    throw new Error('temporal: invalid serialized model');
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Timing prediction (gap distributions + expected session length)
// ---------------------------------------------------------------------------

export interface GapStats {
  medianMs: number;
  p25Ms: number;
  p75Ms: number;
  /** Median absolute deviation of the gaps. */
  madMs: number;
  /** Number of gap samples behind the stats. */
  samples: number;
}

/** Linear-interpolation percentile (same convention as mathAssist). */
function percentileOfSorted(sorted: number[], q: number): number {
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return sorted[base + 1] !== undefined
    ? sorted[base] + rest * (sorted[base + 1] - sorted[base])
    : sorted[base];
}

/** Gap distribution of a sample list; null when there are no samples. */
export function gapStatsForSamples(samples: number[]): GapStats | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    medianMs: percentileOfSorted(sorted, 0.5),
    p25Ms: percentileOfSorted(sorted, 0.25),
    p75Ms: percentileOfSorted(sorted, 0.75),
    madMs: medianAbsoluteDeviation(samples),
    samples: samples.length,
  };
}

/**
 * Predict how long the user typically takes to go from `fromAction` to
 * `toAction` (or to ANY next action when `toAction` is omitted).
 * Returns null when the transition was never observed.
 */
export function predictTimeToNext(
  model: TemporalModel,
  fromAction: string,
  toAction?: string,
): GapStats | null {
  const samples =
    toAction !== undefined
      ? model.gapsByTransition[`${fromAction}${SEP}${toAction}`]
      : model.gapsByFrom[fromAction];
  return gapStatsForSamples(samples ?? []);
}

export interface SessionLengthEstimate {
  /** Events observed so far in the partial session. */
  afterEvents: number;
  /** Median total length (events) of training sessions that reached this point. */
  expectedTotalSteps: number | null;
  /** Median total duration (ms) of training sessions that reached this point. */
  expectedTotalDurationMs: number | null;
  /** max(0, expectedTotalDurationMs - elapsed so far); null without data. */
  expectedRemainingMs: number | null;
  /** Training sessions behind the estimate. */
  basedOnSessions: number;
}

/**
 * Estimate the eventual length of a session in progress: among training
 * sessions that reached the partial session's current position, the
 * median total steps / duration. Remaining time is the expected total
 * duration minus the time already elapsed in the partial session.
 */
export function estimateSessionLength(
  model: TemporalModel,
  partial: Trace,
): SessionLengthEstimate {
  const afterEvents = partial.length;
  const position = Math.max(0, afterEvents - 1);
  const steps = model.totalStepsByPosition[String(position)] ?? [];
  const durations = model.totalDurationByPosition[String(position)] ?? [];
  const expectedTotalSteps = steps.length ? median(steps) : null;
  const expectedTotalDurationMs = durations.length ? median(durations) : null;
  let expectedRemainingMs: number | null = null;
  if (expectedTotalDurationMs !== null) {
    let elapsed = 0;
    if (partial.length >= 2) {
      const sorted = [...partial].sort((a, b) => a.timestamp - b.timestamp);
      elapsed = sorted[sorted.length - 1].timestamp - sorted[0].timestamp;
    }
    expectedRemainingMs = Math.max(0, expectedTotalDurationMs - elapsed);
  }
  return {
    afterEvents,
    expectedTotalSteps,
    expectedTotalDurationMs,
    expectedRemainingMs,
    basedOnSessions: steps.length,
  };
}

// ---------------------------------------------------------------------------
// Session start info + routine detection
// ---------------------------------------------------------------------------

function hostOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

export interface SessionStartInfo {
  startTimestamp: number;
  startHour: number;
  /** Minutes since local midnight at session start. */
  minuteOfDay: number;
  dayOfWeek: number;
  dayType: DayType;
  /** Dominant URL host of the session (mode; ties -> first encountered). */
  platform: string | null;
  /** Action key of the first event. */
  firstAction: string | null;
  steps: number;
  durationMs: number;
}

/** Summarise a session's start + identity features; null for empty traces. */
export function sessionStartInfo(trace: Trace): SessionStartInfo | null {
  if (trace.length === 0) return null;
  const sorted = [...trace].sort((a, b) => a.timestamp - b.timestamp);
  const start = sorted[0].timestamp;

  const hostCounts = new Map<string, number>();
  const hostFirstSeen = new Map<string, number>();
  sorted.forEach((e, i) => {
    const host = hostOf(e.url);
    if (!host) return;
    hostCounts.set(host, (hostCounts.get(host) ?? 0) + 1);
    if (!hostFirstSeen.has(host)) hostFirstSeen.set(host, i);
  });
  let platform: string | null = null;
  let bestCount = -1;
  let bestFirst = Infinity;
  for (const [host, count] of hostCounts) {
    const first = hostFirstSeen.get(host) ?? Infinity;
    if (count > bestCount || (count === bestCount && first < bestFirst)) {
      bestCount = count;
      bestFirst = first;
      platform = host;
    }
  }

  return {
    startTimestamp: start,
    startHour: hourOfDay(start),
    minuteOfDay: minuteOfDay(start),
    dayOfWeek: dayOfWeekOf(start),
    dayType: dayTypeOf(start),
    platform,
    firstAction: actionKey(sorted[0]),
    steps: sorted.length,
    durationMs: sorted[sorted.length - 1].timestamp - start,
  };
}

function sessionIdOf(trace: Trace, index: number, provided?: string[]): string {
  return provided?.[index] ?? trace[0]?.sessionId ?? `session-${index + 1}`;
}

/** Modal (most frequent) key; ties break to the lexicographically smallest. */
function modalKey(values: string[]): string | null {
  if (values.length === 0) return null;
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: string | null = null;
  let bestCount = -1;
  for (const [key, count] of counts) {
    if (count > bestCount || (count === bestCount && best !== null && key < best)) {
      best = key;
      bestCount = count;
    }
  }
  return best;
}

function localDateKey(timestamp: number): string {
  const d = new Date(timestamp);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

function slug(text: string): string {
  return text.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'x';
}

export interface Routine {
  id: string;
  /** Local start hour shared by every member session (the grouping bucket). */
  startHour: number;
  /** Dominant platform shared by every member session. */
  platform: string | null;
  /** Modal action keys at session positions 0 and 1 — the routine's opening moves. */
  signature: string[];
  /** Number of member sessions. */
  frequency: number;
  /** Distinct local calendar days the routine was observed on. */
  daysObserved: number;
  /** frequency / total sessions considered. */
  shareOfSessions: number;
  startWindow: {
    earliestMinuteOfDay: number;
    latestMinuteOfDay: number;
    medianMinuteOfDay: number;
  };
  /** All member session ids, in input order. */
  sessionIds: string[];
  /** First few member session ids (cap 5). */
  exampleSessionIds: string[];
}

export interface DetectRoutinesOptions {
  /** Minimum member sessions for a group to count as a routine. Default 2. */
  minSessions?: number;
  /** Explicit session ids (parallel to `traces`); else event sessionId / generated. */
  sessionIds?: string[];
}

/**
 * Detect routines: deterministic grouping of sessions by (start hour,
 * dominant platform) — no clustering randomness. Groups with at least
 * `minSessions` members become routines, sorted by frequency desc, then
 * start hour, then platform.
 */
export function detectRoutines(traces: Trace[], options: DetectRoutinesOptions = {}): Routine[] {
  const minSessions = options.minSessions ?? 2;

  interface Member {
    id: string;
    info: SessionStartInfo;
    keys: string[];
    dateKey: string;
  }
  const groups = new Map<string, Member[]>();
  let considered = 0;
  traces.forEach((trace, index) => {
    const info = sessionStartInfo(trace);
    if (!info) return;
    considered += 1;
    const key = `${info.startHour}|${info.platform ?? ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push({
      id: sessionIdOf(trace, index, options.sessionIds),
      info,
      keys: [...trace]
        .sort((a, b) => a.timestamp - b.timestamp)
        .map((e: TraceEvent) => actionKey(e)),
      dateKey: localDateKey(info.startTimestamp),
    });
  });

  const routines: Routine[] = [];
  const usedIds = new Set<string>();
  for (const members of groups.values()) {
    if (members.length < minSessions) continue;
    const first = members[0].info;
    const signature: string[] = [];
    for (const pos of [0, 1]) {
      const atPos = members.filter((m) => m.keys.length > pos).map((m) => m.keys[pos]);
      const modal = modalKey(atPos);
      if (modal !== null) signature.push(modal);
    }
    const minutes = members.map((m) => m.info.minuteOfDay).sort((a, b) => a - b);
    const sessionIds = members.map((m) => m.id);
    let id = `routine-${slug(
      `${first.startHour}-${first.platform ?? 'local'}-${signature[0] ?? 'session'}`,
    )}`;
    if (usedIds.has(id)) {
      let n = 2;
      while (usedIds.has(`${id}-${n}`)) n += 1;
      id = `${id}-${n}`;
    }
    usedIds.add(id);
    routines.push({
      id,
      startHour: first.startHour,
      platform: first.platform,
      signature,
      frequency: members.length,
      daysObserved: new Set(members.map((m) => m.dateKey)).size,
      shareOfSessions: considered ? members.length / considered : 0,
      startWindow: {
        earliestMinuteOfDay: minutes[0],
        latestMinuteOfDay: minutes[minutes.length - 1],
        medianMinuteOfDay: percentileOfSorted(minutes, 0.5),
      },
      sessionIds,
      exampleSessionIds: sessionIds.slice(0, 5),
    });
  }

  routines.sort(
    (a, b) =>
      b.frequency - a.frequency ||
      a.startHour - b.startHour ||
      (a.platform ?? '').localeCompare(b.platform ?? ''),
  );
  return routines;
}

// ---------------------------------------------------------------------------
// Deviation alerts
// ---------------------------------------------------------------------------

export type DeviationAlertType = 'missing-routine' | 'unusual-start-time' | 'unusual-action';

export interface DeviationAlert {
  type: DeviationAlertType;
  severity: 'warning' | 'info';
  message: string;
  /** The numbers behind the alert (probabilities, minutes, counts). */
  evidence: Record<string, number | string | null>;
  routineId?: string;
  sessionId?: string;
  action?: string;
}

export interface DetectDeviationsOptions {
  /** "Now" for missing-routine checks (epoch ms). Default: the latest
   *  timestamp among the given sessions; checks are skipped without one. */
  now?: number;
  /** Explicit session ids (parallel to `sessions`). */
  sessionIds?: string[];
  /** Time-conditioned probability below which an action is unusual. Default 0.05. */
  unusualActionThreshold?: number;
  /** Minimum slice context count before an unusual-action alert can fire. Default 3. */
  minContextCount?: number;
  /** Start-time deviation (minutes) beyond which a routine-like session is unusual. Default 60. */
  startTimeToleranceMinutes?: number;
}

function matchesRoutine(info: SessionStartInfo, routine: Routine): boolean {
  return (
    info.startHour === routine.startHour &&
    info.platform === routine.platform &&
    (routine.signature.length === 0 || info.firstAction === routine.signature[0])
  );
}

function resemblesRoutine(info: SessionStartInfo, routine: Routine): boolean {
  return (
    info.platform === routine.platform &&
    (routine.signature.length === 0 || info.firstAction === routine.signature[0])
  );
}

/**
 * Compare a set of sessions (e.g. today's) against the learned temporal
 * model + routines and report deviations, each with evidence:
 *  - missing-routine: the routine's typical start time has passed (by
 *    `now`) and no given session matches it;
 *  - unusual-start-time: a session resembling the routine started more
 *    than the tolerance away from its typical start;
 *  - unusual-action: a transition whose time-conditioned probability is
 *    below the threshold on a slice with enough context.
 */
export function detectDeviations(
  model: TemporalModel,
  routines: Routine[],
  sessions: Trace[],
  options: DetectDeviationsOptions = {},
): DeviationAlert[] {
  const threshold = options.unusualActionThreshold ?? 0.05;
  const minContextCount = options.minContextCount ?? 3;
  const tolerance = options.startTimeToleranceMinutes ?? 60;
  const alerts: DeviationAlert[] = [];

  const infos = sessions.map((s) => sessionStartInfo(s));
  let now = options.now;
  if (now === undefined) {
    let latest = -Infinity;
    for (const s of sessions) {
      for (const e of s) if (e.timestamp > latest) latest = e.timestamp;
    }
    now = latest === -Infinity ? undefined : latest;
  }

  // 1) Missing routines.
  if (now !== undefined) {
    const nowMinute = minuteOfDay(now);
    for (const routine of routines) {
      const typical = routine.startWindow.medianMinuteOfDay;
      if (typical > nowMinute) continue; // not due yet today
      const seen = infos.some((info) => info !== null && matchesRoutine(info, routine));
      if (seen) continue;
      alerts.push({
        type: 'missing-routine',
        severity: 'warning',
        message:
          `Routine ${routine.id} usually starts around minute ${typical} of the day ` +
          `(${routine.frequency} sessions) but no matching session was seen by minute ${nowMinute}.`,
        evidence: {
          typicalStartMinuteOfDay: typical,
          nowMinuteOfDay: nowMinute,
          minutesOverdue: nowMinute - typical,
          routineFrequency: routine.frequency,
          platform: routine.platform,
        },
        routineId: routine.id,
      });
    }
  }

  // 2) + 3) Per-session alerts.
  sessions.forEach((session, index) => {
    const info = infos[index];
    if (!info) return;
    const sessionId = sessionIdOf(session, index, options.sessionIds);

    for (const routine of routines) {
      if (!resemblesRoutine(info, routine)) continue;
      const deviation = Math.abs(info.minuteOfDay - routine.startWindow.medianMinuteOfDay);
      if (deviation > tolerance) {
        alerts.push({
          type: 'unusual-start-time',
          severity: 'info',
          message:
            `Session ${sessionId} looks like routine ${routine.id} but started at minute ` +
            `${info.minuteOfDay} of the day, ${deviation} min away from its typical ` +
            `${routine.startWindow.medianMinuteOfDay}.`,
          evidence: {
            typicalStartMinuteOfDay: routine.startWindow.medianMinuteOfDay,
            actualStartMinuteOfDay: info.minuteOfDay,
            deviationMinutes: deviation,
            toleranceMinutes: tolerance,
          },
          routineId: routine.id,
          sessionId,
        });
      }
      break; // one start-time verdict per session (first resembling routine)
    }

    const sorted = [...session].sort((a, b) => a.timestamp - b.timestamp);
    const reported = new Set<string>();
    for (let i = 0; i + 1 < sorted.length; i++) {
      const from = actionKey(sorted[i]);
      const to = actionKey(sorted[i + 1]);
      const dedupeKey = `${from}${SEP}${to}`;
      if (reported.has(dedupeKey)) continue;
      const p = probabilityOfTemporalAction(model, from, to, {
        timestamp: sorted[i].timestamp,
      });
      if (p.contextCount >= minContextCount && p.probability < threshold) {
        reported.add(dedupeKey);
        alerts.push({
          type: 'unusual-action',
          severity: 'info',
          message:
            `Action ${to} after ${from} is unusual at this time of day ` +
            `(time-conditioned probability ${p.probability.toFixed(3)} on slice ${p.sliceKey}).`,
          evidence: {
            fromAction: from,
            probability: p.probability,
            count: p.count,
            contextCount: p.contextCount,
            slice: p.slice,
            sliceKey: p.sliceKey,
            sliceSize: p.sliceSize,
            threshold,
          },
          sessionId,
          action: to,
        });
      }
    }
  });

  return alerts;
}
