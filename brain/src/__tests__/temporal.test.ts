import { describe, expect, it } from 'vitest';
import {
  dayTypeOf,
  deserializeTemporalModel,
  detectDeviations,
  detectRoutines,
  estimateSessionLength,
  gapStatsForSamples,
  hourOfDay,
  predictNextTemporal,
  predictTimeToNext,
  probabilityOfTemporalAction,
  serializeTemporalModel,
  sessionStartInfo,
  timeFeatures,
  trainTemporalModel,
} from '../temporal.js';
import type { Trace, TraceEvent } from '../patterns.js';

// All timestamps are built with LOCAL Date constructors (Jan 2026, no DST
// anywhere relevant): 2026-01-03 = Saturday, 01-05 = Monday, 01-06 = Tue,
// 01-07 = Wed, 01-12 = Monday.

function ts(day: number, hour: number, minute = 0, second = 0, ms = 0): number {
  return new Date(2026, 0, day, hour, minute, second, ms).getTime();
}

function ev(target: string, timestamp: number, extra: Partial<TraceEvent> = {}): TraceEvent {
  return { type: 'act', target, timestamp, ...extra };
}

// ---------------------------------------------------------------------------
// Time features
// ---------------------------------------------------------------------------

describe('temporal time features', () => {
  it('extracts local hour / day-of-week / day-type / position', () => {
    const monday = timeFeatures(ts(5, 9, 30), 4);
    expect(monday).toEqual({ hour: 9, dayOfWeek: 1, dayType: 'weekday', sessionPosition: 4 });
    const saturday = timeFeatures(ts(3, 22, 15));
    expect(saturday.hour).toBe(22);
    expect(saturday.dayOfWeek).toBe(6);
    expect(saturday.dayType).toBe('weekend');
    expect(saturday.sessionPosition).toBe(0);
    expect(dayTypeOf(ts(4, 12))).toBe('weekend'); // Sunday
    expect(hourOfDay(ts(5, 0, 5))).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Time-conditioned model
//
// Corpus T1 (action A at three kinds of time):
//   Mon 09:xx (weekday morning) x3: A -> B
//   Mon 20:xx (weekday evening) x3: A -> C
//   Sat 09:xx (weekend morning) x2: A -> D
// Slices for from=A:
//   hour=9|daytype=weekday: B x3 (size 3)   hour=9|daytype=weekend: D x2 (size 2)
//   hour=9: B x3, D x2 (total 5)            hour=20: C x3
//   global: B x3, C x3, D x2 (total 8)
// ---------------------------------------------------------------------------

function corpusT1(): Trace[] {
  const traces: Trace[] = [];
  for (const m of [0, 10, 20]) traces.push([ev('A', ts(5, 9, m)), ev('B', ts(5, 9, m + 1))]);
  for (const m of [0, 10, 20]) traces.push([ev('A', ts(5, 20, m)), ev('C', ts(5, 20, m + 1))]);
  for (const m of [0, 10]) traces.push([ev('A', ts(3, 9, m)), ev('D', ts(3, 9, m + 1))]);
  return traces;
}

describe('temporal time-conditioned predictions', () => {
  it('predicts B in the weekday-morning slice and C in the evening', () => {
    const model = trainTemporalModel(corpusT1());
    const morning = predictNextTemporal(model, 'act@A', { timestamp: ts(5, 9, 30) });
    expect(morning).toHaveLength(1);
    expect(morning[0].action).toBe('act@B');
    expect(morning[0].probability).toBe(1);
    expect(morning[0].explanation.slice).toBe('hour+daytype');
    expect(morning[0].explanation.sliceKey).toBe('hour=9|daytype=weekday');
    expect(morning[0].explanation.sliceSize).toBe(3);
    expect(morning[0].explanation.contextCount).toBe(3);
    expect(morning[0].explanation.count).toBe(3);

    const evening = predictNextTemporal(model, 'act@A', { timestamp: ts(5, 20, 30) });
    expect(evening[0].action).toBe('act@C');
    expect(evening[0].probability).toBe(1);
  });

  it('separates weekday from weekend inside the same hour', () => {
    const model = trainTemporalModel(corpusT1());
    const weekend = predictNextTemporal(model, 'act@A', { timestamp: ts(3, 9, 30) });
    expect(weekend[0].action).toBe('act@D');
    expect(weekend[0].probability).toBe(1);
    expect(weekend[0].explanation.sliceKey).toBe('hour=9|daytype=weekend');
    expect(weekend[0].explanation.sliceSize).toBe(2);
  });

  it('a bare hour (no day type) uses the hour slice, blending both day types by counts', () => {
    const model = trainTemporalModel(corpusT1());
    const preds = predictNextTemporal(model, 'act@A', { hour: 9 });
    expect(preds).toHaveLength(2);
    expect(preds[0].action).toBe('act@B');
    expect(preds[0].probability).toBeCloseTo(3 / 5, 10);
    expect(preds[0].explanation.slice).toBe('hour');
    expect(preds[0].explanation.sliceSize).toBe(5);
    expect(preds[1].action).toBe('act@D');
    expect(preds[1].probability).toBeCloseTo(2 / 5, 10);
  });

  it('backs off to the global distribution for an unseen hour', () => {
    const model = trainTemporalModel(corpusT1());
    const preds = predictNextTemporal(model, 'act@A', { hour: 14 });
    expect(preds.map((p) => p.action)).toEqual(['act@B', 'act@C', 'act@D']);
    expect(preds[0].probability).toBeCloseTo(3 / 8, 10);
    expect(preds[2].probability).toBeCloseTo(2 / 8, 10);
    expect(preds[0].explanation.slice).toBe('global');
    expect(preds[0].explanation.sliceSize).toBe(8);
  });

  it('reports exact probabilities for single actions, incl. never-seen ones', () => {
    const model = trainTemporalModel(corpusT1());
    const seen = probabilityOfTemporalAction(model, 'act@A', 'act@B', { hour: 9 });
    expect(seen.probability).toBeCloseTo(0.6, 10);
    expect(seen.contextCount).toBe(5);
    const unseen = probabilityOfTemporalAction(model, 'act@A', 'act@C', { hour: 9 });
    expect(unseen.probability).toBe(0);
    expect(unseen.count).toBe(0);
    expect(unseen.contextCount).toBe(5);
    const unknownFrom = probabilityOfTemporalAction(model, 'act@ZZZ', 'act@B', { hour: 9 });
    expect(unknownFrom.probability).toBe(0);
    expect(unknownFrom.contextCount).toBe(0);
    expect(predictNextTemporal(model, 'act@ZZZ', { hour: 9 })).toEqual([]);
  });

  it('survives a serialize/deserialize round trip; garbage is rejected', () => {
    const model = trainTemporalModel(corpusT1());
    const restored = deserializeTemporalModel(serializeTemporalModel(model));
    const preds = predictNextTemporal(restored, 'act@A', { hour: 9 });
    expect(preds[0].action).toBe('act@B');
    expect(preds[0].probability).toBeCloseTo(0.6, 10);
    expect(() => deserializeTemporalModel('{"version":99}')).toThrow();
    expect(() => deserializeTemporalModel('not json')).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Timing prediction
//
// Corpus T2 (Mon, hour 10): A->B gaps [1000, 2000, 3000, 4000], A->C [10000]
//   A->B: median 2500, p25 1750, p75 3250, MAD 1000
//   A->*: [1000,2000,3000,4000,10000] median 3000, p25 2000, p75 4000, MAD 1000
// ---------------------------------------------------------------------------

function corpusT2(): Trace[] {
  const traces: Trace[] = [];
  const gaps = [1000, 2000, 3000, 4000];
  gaps.forEach((gap, i) => {
    const base = ts(5, 10, i * 5);
    traces.push([ev('A', base), ev('B', base + gap)]);
  });
  const base = ts(5, 10, 30);
  traces.push([ev('A', base), ev('C', base + 10000)]);
  return traces;
}

describe('temporal timing prediction', () => {
  it('computes hand-checked gap distributions per transition', () => {
    const model = trainTemporalModel(corpusT2());
    const ab = predictTimeToNext(model, 'act@A', 'act@B');
    expect(ab).toEqual({ medianMs: 2500, p25Ms: 1750, p75Ms: 3250, madMs: 1000, samples: 4 });
    const ac = predictTimeToNext(model, 'act@A', 'act@C');
    expect(ac).toEqual({ medianMs: 10000, p25Ms: 10000, p75Ms: 10000, madMs: 0, samples: 1 });
  });

  it('pools all destinations when no target action is given; unknown -> null', () => {
    const model = trainTemporalModel(corpusT2());
    const any = predictTimeToNext(model, 'act@A');
    expect(any).toEqual({ medianMs: 3000, p25Ms: 2000, p75Ms: 4000, madMs: 1000, samples: 5 });
    expect(predictTimeToNext(model, 'act@B')).toBeNull();
    expect(predictTimeToNext(model, 'act@A', 'act@ZZZ')).toBeNull();
    expect(gapStatsForSamples([])).toBeNull();
    expect(gapStatsForSamples([500])).toEqual({
      medianMs: 500,
      p25Ms: 500,
      p75Ms: 500,
      madMs: 0,
      samples: 1,
    });
  });

  it('estimates total session length from a partial session', () => {
    // 3 sessions x 4 events, gaps of 1000 ms -> duration 3000, steps 4.
    const traces: Trace[] = [];
    for (const m of [0, 10, 20]) {
      const base = ts(5, 9, m);
      traces.push([0, 1000, 2000, 3000].map((off, i) => ev(`S${i}`, base + off)));
    }
    const model = trainTemporalModel(traces);
    const partial: Trace = [ev('S0', ts(5, 12, 0)), ev('S1', ts(5, 12, 0) + 1000)];
    const est = estimateSessionLength(model, partial);
    expect(est.afterEvents).toBe(2);
    expect(est.expectedTotalSteps).toBe(4);
    expect(est.expectedTotalDurationMs).toBe(3000);
    expect(est.expectedRemainingMs).toBe(2000);
    expect(est.basedOnSessions).toBe(3);
    const fresh = estimateSessionLength(model, []);
    expect(fresh.expectedTotalSteps).toBe(4);
    expect(fresh.expectedRemainingMs).toBe(3000);
  });
});

// ---------------------------------------------------------------------------
// Routines
//
// Corpus T4:
//   mail.com hour 9, Mon/Tue/Wed at 09:00 / 09:10 / 09:05,
//     actions open@inbox -> click@compose -> click@send   (routine, freq 3)
//   social.com hour 21, Mon/Tue, open@feed -> click@post   (routine, freq 2)
//   one lone session on other.com (no routine)
// ---------------------------------------------------------------------------

function mailSession(day: number, hour: number, minute: number, id: string): Trace {
  const base = ts(day, hour, minute);
  return [
    { type: 'open', target: 'inbox', url: 'https://mail.com/inbox', timestamp: base, sessionId: id },
    { type: 'click', target: 'compose', url: 'https://mail.com/compose', timestamp: base + 60_000 },
    { type: 'click', target: 'send', url: 'https://mail.com/compose', timestamp: base + 120_000 },
  ];
}

function socialSession(day: number, hour: number, minute: number, id: string): Trace {
  const base = ts(day, hour, minute);
  return [
    { type: 'open', target: 'feed', url: 'https://social.com/feed', timestamp: base, sessionId: id },
    { type: 'click', target: 'post', url: 'https://social.com/feed', timestamp: base + 30_000 },
  ];
}

function corpusT4(): Trace[] {
  return [
    mailSession(5, 9, 0, 'm1'),
    mailSession(6, 9, 10, 'm2'),
    mailSession(7, 9, 5, 'm3'),
    socialSession(5, 21, 0, 'e1'),
    socialSession(6, 21, 15, 'e2'),
    [{ type: 'open', target: 'x', url: 'https://other.com/x', timestamp: ts(8, 15, 0), sessionId: 'x1' }],
  ];
}

describe('temporal routine detection', () => {
  it('detects the planted morning-mail routine with its signature and window', () => {
    const routines = detectRoutines(corpusT4());
    expect(routines).toHaveLength(2);
    const morning = routines[0];
    expect(morning.id).toBe('routine-9-mail-com-open-inbox');
    expect(morning.startHour).toBe(9);
    expect(morning.platform).toBe('mail.com');
    expect(morning.signature).toEqual(['open@inbox', 'click@compose']);
    expect(morning.frequency).toBe(3);
    expect(morning.daysObserved).toBe(3);
    expect(morning.shareOfSessions).toBeCloseTo(0.5, 10);
    expect(morning.startWindow).toEqual({
      earliestMinuteOfDay: 540,
      latestMinuteOfDay: 550,
      medianMinuteOfDay: 545,
    });
    expect(morning.exampleSessionIds).toEqual(['m1', 'm2', 'm3']);
    const evening = routines[1];
    expect(evening.startHour).toBe(21);
    expect(evening.platform).toBe('social.com');
    expect(evening.frequency).toBe(2);
    expect(evening.signature).toEqual(['open@feed', 'click@post']);
  });

  it('respects minSessions and session start info is exact', () => {
    expect(detectRoutines(corpusT4(), { minSessions: 3 })).toHaveLength(1);
    const info = sessionStartInfo(mailSession(5, 9, 5, 'mx'));
    expect(info).not.toBeNull();
    expect(info!.startHour).toBe(9);
    expect(info!.minuteOfDay).toBe(545);
    expect(info!.platform).toBe('mail.com');
    expect(info!.firstAction).toBe('open@inbox');
    expect(info!.steps).toBe(3);
    expect(info!.durationMs).toBe(120_000);
    expect(sessionStartInfo([])).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Deviation alerts — history is the 3 morning mail sessions (Mon-Wed).
// Routine: median start minute 545 (09:05). Model slices (hour 9, weekday):
//   open@inbox -> click@compose x3, click@compose -> click@send x3.
// ---------------------------------------------------------------------------

function historyT5(): { model: ReturnType<typeof trainTemporalModel>; routines: ReturnType<typeof detectRoutines> } {
  const history = [mailSession(5, 9, 0, 'm1'), mailSession(6, 9, 10, 'm2'), mailSession(7, 9, 5, 'm3')];
  return { model: trainTemporalModel(history), routines: detectRoutines(history) };
}

describe('temporal deviation alerts', () => {
  it('fires a missing-routine alert once the typical start has passed', () => {
    const { model, routines } = historyT5();
    const alerts = detectDeviations(model, routines, [], { now: ts(12, 12, 0) });
    expect(alerts).toHaveLength(1);
    expect(alerts[0].type).toBe('missing-routine');
    expect(alerts[0].routineId).toBe(routines[0].id);
    expect(alerts[0].evidence.typicalStartMinuteOfDay).toBe(545);
    expect(alerts[0].evidence.nowMinuteOfDay).toBe(720);
    expect(alerts[0].evidence.minutesOverdue).toBe(175);
    expect(alerts[0].evidence.routineFrequency).toBe(3);
    // Not due yet at 08:00 -> silence.
    expect(detectDeviations(model, routines, [], { now: ts(12, 8, 0) })).toEqual([]);
  });

  it('flags a routine-like session that starts far from its typical time', () => {
    const { model, routines } = historyT5();
    const late = mailSession(12, 11, 30, 'late1');
    const alerts = detectDeviations(model, routines, [late], { now: ts(12, 12, 0) });
    const startAlert = alerts.find((a) => a.type === 'unusual-start-time');
    expect(startAlert).toBeDefined();
    expect(startAlert!.evidence.typicalStartMinuteOfDay).toBe(545);
    expect(startAlert!.evidence.actualStartMinuteOfDay).toBe(690);
    expect(startAlert!.evidence.deviationMinutes).toBe(145);
    expect(startAlert!.sessionId).toBe('late1');
  });

  it('flags an action that never happens at that time of day', () => {
    const { model, routines } = historyT5();
    const base = ts(12, 9, 3);
    const odd: Trace = [
      { type: 'open', target: 'inbox', url: 'https://mail.com/inbox', timestamp: base, sessionId: 'odd1' },
      { type: 'click', target: 'delete', url: 'https://mail.com/inbox', timestamp: base + 30_000 },
    ];
    const alerts = detectDeviations(model, routines, [odd], { now: ts(12, 10, 0) });
    expect(alerts).toHaveLength(1);
    expect(alerts[0].type).toBe('unusual-action');
    expect(alerts[0].action).toBe('click@delete');
    expect(alerts[0].sessionId).toBe('odd1');
    expect(alerts[0].evidence.probability).toBe(0);
    expect(alerts[0].evidence.contextCount).toBe(3);
    expect(alerts[0].evidence.slice).toBe('hour+daytype');
  });

  it('stays silent for a normal on-time routine session', () => {
    const { model, routines } = historyT5();
    const normal = mailSession(12, 9, 4, 'ok1');
    expect(detectDeviations(model, routines, [normal], { now: ts(12, 10, 0) })).toEqual([]);
  });
});
