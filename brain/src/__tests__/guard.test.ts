import { describe, expect, it } from 'vitest';
import {
  assessSession,
  createSessionGuard,
  learnBehaviorBand,
  scoreSession,
  trainBehaviorModel,
} from '../sessionGuard.js';
import {
  deserializePlatformBrains,
  platformActionProbability,
  platformBrainsReport,
  platformForHost,
  platformForTrace,
  platformForUrl,
  predictPlatformNext,
  serializePlatformBrains,
  trainPlatformBrains,
} from '../platformBrains.js';
import type { Trace, TraceEvent } from '../patterns.js';

// ---------------------------------------------------------------------------
// Session guard corpus
//
// The user's habit: a mail session at ~09:00 on mail.example.com, always
//   act@inbox -> act@compose -> act@field -> act@send   (60s apart)
// 10 training sessions on Jan 5..14 2026, starting 09:00 / 09:05 / 09:10
// in rotation (4x 09:00, 3x 09:05, 3x 09:10). The chain is deterministic,
// so with add-k 0.1 smoothing over a 4-action vocabulary every step has
// p = 10.1 / 10.4 ~= 0.9712 -> surprise ~= 0.0421 bits. The routine's
// median start is minute 545 (09:05); on-time sessions deviate 0-5 min.
// ---------------------------------------------------------------------------

function ts(day: number, hour: number, minute = 0, second = 0): number {
  return new Date(2026, 0, day, hour, minute, second).getTime();
}

const MAIL = 'https://mail.example.com/inbox';

function mailSession(day: number, hour: number, minute: number): Trace {
  const targets = ['inbox', 'compose', 'field', 'send'];
  return targets.map((target, i) => ({
    type: 'act',
    target,
    url: MAIL,
    timestamp: ts(day, hour, minute, i * 60),
  }));
}

function trainingSessions(): Trace[] {
  const starts = [0, 5, 10];
  const out: Trace[] = [];
  for (let i = 0; i < 10; i++) out.push(mailSession(5 + i, 9, starts[i % 3]));
  return out;
}

describe('sessionGuard — behavioral anomaly', () => {
  const traces = trainingSessions();
  const model = trainBehaviorModel(traces);
  const band = learnBehaviorBand(model, traces);

  it('learns a tight normal band from the historical sessions', () => {
    expect(band.sessionCount).toBe(10);
    expect(band.sessionScores).toHaveLength(10);
    expect(band.p50).toBeLessThanOrEqual(band.p90);
    expect(band.p90).toBeLessThanOrEqual(band.p99);
    // Deterministic habit: every historical score is small (< 0.2 bits).
    expect(band.p99).toBeLessThan(0.2);
  });

  it('scores a normal in-distribution session as normal', () => {
    const normal = mailSession(15, 9, 5);
    const scored = scoreSession(model, normal);
    expect(scored.transitionCount).toBe(3);
    expect(scored.zeroProbabilityShare).toBe(0);
    expect(scored.meanSurprise).toBeCloseTo(0.0421, 3);
    expect(scored.startDeviationMinutes).toBe(0);
    expect(scored.timePenalty).toBe(0);

    const verdict = assessSession(model, band, normal);
    expect(verdict.verdict).toBe('normal');
    expect(verdict.score).toBeLessThanOrEqual(verdict.unusualAbove);
  });

  it('flags a session of foreign actions as anomalous, with the foreign steps as evidence', () => {
    const foreignTargets = ['steal', 'exfil', 'wipe', 'backdoor'];
    const foreign: Trace = foreignTargets.map((target, i) => ({
      type: 'act',
      target,
      url: 'https://evil.example.com/x',
      timestamp: ts(15, 9, 5, i * 60),
    }));
    const verdict = assessSession(model, band, foreign);
    expect(verdict.verdict).toBe('anomalous');
    expect(verdict.score).toBeGreaterThan(verdict.anomalousAbove);
    expect(verdict.zeroProbabilityShare).toBe(1);
    expect(verdict.zeroProbabilitySteps).toBe(3);
    // Every step is zero-probability, and the evidence names them.
    expect(verdict.topEvidence).toHaveLength(3);
    for (const step of verdict.topEvidence) {
      expect(step.zeroProbability).toBe(true);
      expect(step.probability).toBe(0);
      expect(step.surprise).toBeGreaterThan(19);
    }
    expect(verdict.topEvidence.map((s) => s.action).sort()).toEqual([
      'act@backdoor',
      'act@exfil',
      'act@wipe',
    ]);
  });

  it('raises the score through the time term for a session at a bizarre hour', () => {
    const onTime = assessSession(model, band, mailSession(15, 9, 5));
    const bizarre = assessSession(model, band, mailSession(15, 3, 0));
    // Same actions (same tiny surprise), but 03:00 is 365 minutes from
    // the routine's typical 09:05 start -> ~6.08 bits of time penalty.
    expect(bizarre.meanSurprise).toBeCloseTo(onTime.meanSurprise, 10);
    expect(bizarre.startDeviationMinutes).toBe(365);
    expect(bizarre.timePenalty).toBeCloseTo(365 / 60, 6);
    expect(bizarre.timePenalty).toBeGreaterThan(onTime.timePenalty + 5);
    expect(bizarre.score).toBeGreaterThan(onTime.score + 5);
    expect(bizarre.verdict).toBe('anomalous');
  });

  it('createSessionGuard wires model + band together', () => {
    const guard = createSessionGuard(trainingSessions());
    expect(guard.band.sessionCount).toBe(10);
    expect(guard.model.routines).toHaveLength(1);
    expect(guard.assess(mailSession(16, 9, 0)).verdict).toBe('normal');
  });
});

// ---------------------------------------------------------------------------
// Platform brains corpus
//
// Context is always open@app; the next action is click@alpha or
// click@beta. Counts for (open@app -> next):
//   facebook  (100 traces): alpha 90, beta 10
//   tiktok    (  2 traces): alpha 0,  beta 2     <- data-starved
//   instagram (200 traces): alpha 40, beta 160
//   global    (302 traces): alpha 130, beta 172
// p_global(alpha) = 130/302 ~= 0.4305, p_global(beta) = 172/302 ~= 0.5695.
// Blend (m = 10): p = (count_p + 10 * p_global) / (n_p + 10).
// ---------------------------------------------------------------------------

const FB = 'https://www.facebook.com/home';
const IG = 'https://www.instagram.com/home';
const TT = 'https://www.tiktok.com/home';

function platformTrace(url: string, second: string, base: number): Trace {
  const events: TraceEvent[] = [
    { type: 'open', target: 'app', url, timestamp: base },
    { type: 'click', target: second, url, timestamp: base + 1000 },
  ];
  return events;
}

function platformCorpus(): Trace[] {
  const traces: Trace[] = [];
  let base = 1_700_000_000_000;
  const push = (url: string, second: string, n: number) => {
    for (let i = 0; i < n; i++) {
      traces.push(platformTrace(url, second, base));
      base += 10_000;
    }
  };
  push(FB, 'alpha', 90);
  push(FB, 'beta', 10);
  push(TT, 'beta', 2);
  push(IG, 'alpha', 40);
  push(IG, 'beta', 160);
  return traces;
}

describe('platformBrains — host mapping', () => {
  it('maps known hosts of the six pool platforms', () => {
    expect(platformForUrl('https://mail.google.com/mail/u/0')).toBe('google-workspace');
    expect(platformForUrl('https://drive.google.com/drive')).toBe('google-workspace');
    expect(platformForHost('admin.google.com')).toBe('google-workspace');
    expect(platformForUrl('https://www.facebook.com/home')).toBe('facebook');
    expect(platformForUrl('https://www.instagram.com/home')).toBe('instagram');
    expect(platformForUrl('https://www.tiktok.com/home')).toBe('tiktok');
    expect(platformForUrl('https://x.com/home')).toBe('x');
    expect(platformForUrl('https://twitter.com/home')).toBe('x');
    expect(platformForUrl('https://web.telegram.org/a')).toBe('telegram');
    expect(platformForUrl('https://t.me/channel')).toBe('telegram');
  });

  it('falls back to other for unknown or missing hosts', () => {
    expect(platformForUrl('https://unknown.example.org/')).toBe('other');
    expect(platformForUrl(undefined)).toBe('other');
    expect(platformForHost(null)).toBe('other');
    expect(platformForHost('notfacebook.com')).toBe('other');
  });

  it('takes the dominant platform of a trace', () => {
    const mixed: Trace = [
      { type: 'open', target: 'app', url: FB, timestamp: 1 },
      { type: 'click', target: 'alpha', url: FB, timestamp: 2 },
      { type: 'click', target: 'beta', url: IG, timestamp: 3 },
    ];
    expect(platformForTrace(mixed)).toBe('facebook');
    expect(platformForTrace([])).toBe('other');
  });
});

describe('platformBrains — m-estimate blending toward the global prior', () => {
  const model = trainPlatformBrains(platformCorpus());
  const globalAlpha = 130 / 302;
  const globalBeta = 172 / 302;
  const ctx = ['open@app'];

  it('a platform with 2 samples borrows heavily from the global prior', () => {
    const beta = platformActionProbability(model, 'tiktok', ctx, 'click@beta');
    // Platform-only would be 2/2 = 1; the blend must sit strictly
    // between the global value and the platform-only value.
    expect(beta.count).toBe(2);
    expect(beta.contextCount).toBe(2);
    expect(beta.platformProbability).toBe(1);
    expect(beta.globalProbability).toBeCloseTo(globalBeta, 10);
    expect(beta.probability).toBeCloseTo((2 + 10 * globalBeta) / 12, 10);
    expect(beta.probability).toBeGreaterThan(globalBeta);
    expect(beta.probability).toBeLessThan(1);
    expect(beta.priorWeight).toBeCloseTo(10 / 12, 10);
    expect(beta.priorWeight).toBeGreaterThan(0.8);

    const alpha = platformActionProbability(model, 'tiktok', ctx, 'click@alpha');
    // Never seen on tiktok (platform-only 0), pulled up toward global.
    expect(alpha.platformProbability).toBe(0);
    expect(alpha.probability).toBeCloseTo((0 + 10 * globalAlpha) / 12, 10);
    expect(alpha.probability).toBeGreaterThan(0);
    expect(alpha.probability).toBeLessThan(globalAlpha);
  });

  it('a platform with 200 samples barely moves from its own distribution', () => {
    const beta = platformActionProbability(model, 'instagram', ctx, 'click@beta');
    expect(beta.count).toBe(160);
    expect(beta.contextCount).toBe(200);
    expect(beta.platformProbability).toBeCloseTo(0.8, 10);
    expect(beta.probability).toBeCloseTo((160 + 10 * globalBeta) / 210, 10);
    expect(Math.abs(beta.probability - 0.8)).toBeLessThan(0.05);
    expect(beta.probability).toBeGreaterThan(globalBeta);
    expect(beta.probability).toBeLessThan(0.8);
    expect(beta.priorWeight).toBeCloseTo(10 / 210, 10);
    expect(beta.priorWeight).toBeLessThan(0.06);
  });

  it('predicts with the blended distribution (sums to 1)', () => {
    const preds = predictPlatformNext(model, 'instagram', ctx, 10);
    expect(preds[0].action).toBe('click@beta');
    expect(preds.reduce((a, p) => a + p.probability, 0)).toBeCloseTo(1, 10);
    const tt = predictPlatformNext(model, 'tiktok', ctx, 10);
    expect(tt.reduce((a, p) => a + p.probability, 0)).toBeCloseTo(1, 10);
  });

  it('reports sample sizes and names the data-starved platforms', () => {
    const report = platformBrainsReport(model);
    expect(report.global.traces).toBe(302);

    const byPlatform = new Map(report.platforms.map((s) => [s.platform, s]));
    expect(byPlatform.get('tiktok')).toMatchObject({
      traces: 2,
      tokens: 4,
      transitions: 2,
      starved: true,
    });
    expect(byPlatform.get('instagram')).toMatchObject({
      traces: 200,
      transitions: 200,
      starved: false,
    });
    expect(byPlatform.get('facebook')?.starved).toBe(false);
    expect(byPlatform.get('telegram')).toMatchObject({ traces: 0, starved: true });

    expect(report.starved).toContain('tiktok');
    expect(report.starved).toContain('telegram');
    expect(report.starved).toContain('google-workspace');
    expect(report.starved).not.toContain('facebook');
    expect(report.starved).not.toContain('instagram');
  });

  it('round-trips through serialization without changing predictions', () => {
    const restored = deserializePlatformBrains(serializePlatformBrains(model));
    const before = platformActionProbability(model, 'tiktok', ctx, 'click@beta');
    const after = platformActionProbability(restored, 'tiktok', ctx, 'click@beta');
    expect(after.probability).toBeCloseTo(before.probability, 12);
    expect(after.priorWeight).toBeCloseTo(before.priorWeight, 12);
  });
});
