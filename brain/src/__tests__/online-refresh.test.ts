/**
 * online-refresh.test.ts — the v4 bounded trace tail + learnOnline
 * batch-layer refresh (Brain v5-completion item 1).
 *
 * Before this change, BrainV4.learnOnline updated only the v3 core:
 * the batch layers (suffix tree, platform brains, session guard) went
 * stale until the next full learnFromTraces. Now the v4 model keeps a
 * bounded raw-trace tail (default: the last 200 sessions) and
 * learnOnline rebuilds the batch layers from (retained tail + new
 * traces) — no caller-resent history, bounded memory.
 */
import { describe, expect, it } from 'vitest';
import {
  BrainV4,
  BrainV5,
  DEFAULT_TRACE_TAIL_CAP,
  type Trace,
} from '../brain.js';

const at = (day: number, hour: number, minute = 0): number =>
  new Date(2026, 0, day, hour, minute, 0).getTime();

function session(
  day: number,
  hour: number,
  host: string,
  steps: Array<[string, string]>,
  gapMs = 30_000,
  minute = 0,
): Trace {
  const start = at(day, hour, minute);
  return steps.map(([type, target], i) => ({
    type,
    target,
    url: `https://${host}/page`,
    timestamp: start + i * gapMs,
  }));
}

// Google Workspace mail sessions (mail.google.com -> google-workspace).
const GOOGLE_STEPS: Array<[string, string]> = [
  ['open', 'inbox'],
  ['click', 'button#compose'],
  ['input', 'input[name=to]'],
  ['click', 'button#send'],
  ['click', 'button#refresh'],
];
const googleCorpus = (days: number[]): Trace[] =>
  days.map((d) => session(d, 9, 'mail.google.com', GOOGLE_STEPS, 60_000));

// Telegram sessions (web.telegram.org -> telegram): a 10-step chain.
const TELEGRAM_STEPS: Array<[string, string]> = [
  ['open', 'chats'],
  ['click', 'chat#anna'],
  ['click', 'messages'],
  ['input', 'input[name=message]'],
  ['click', 'button#send'],
  ['click', 'chat#bob'],
  ['click', 'messages'],
  ['input', 'input[name=message]'],
  ['click', 'button#send'],
  ['click', 'button#back'],
];
const telegramSessions = (days: number[]): Trace[] =>
  days.map((d) => session(d, 21, 'web.telegram.org', TELEGRAM_STEPS, 20_000));

// The guard corpus: a deterministic 09:0x mail habit (act chain).
function mailSession(day: number, minute: number): Trace {
  const start = at(day, 9, minute);
  return ['inbox', 'compose', 'field', 'send'].map((target, i) => ({
    type: 'act',
    target,
    url: 'https://mail.example.com/inbox',
    timestamp: start + i * 60_000,
  }));
}
const mailCorpus = (): Trace[] => {
  const starts = [0, 5, 10];
  return Array.from({ length: 10 }, (_, i) => mailSession(5 + i, starts[i % 3]));
};

// The NEW routine: an evening chat habit on Telegram.
function chatSession(day: number): Trace {
  const start = at(day, 21, 0);
  return [
    ['open', 'chats'],
    ['click', 'chat#anna'],
    ['input', 'input[name=message]'],
    ['click', 'button#send'],
  ].map(([type, target], i) => ({
    type,
    target,
    url: 'https://web.telegram.org/k',
    timestamp: start + i * 30_000,
  }));
}

describe('trace tail — the bounded raw-trace buffer', () => {
  it('seeds from learnFromTraces at the default cap and keeps the sessions', () => {
    const brain = new BrainV4();
    brain.learnFromTraces(googleCorpus([5, 6, 7]));
    const model = brain.getModel();
    expect(model.traceTailCap).toBe(DEFAULT_TRACE_TAIL_CAP);
    expect(model.traceTail).toHaveLength(3);
    expect(model.traceTail[0][0].timestamp).toBe(at(5, 9));
  });

  it('keeps only the LAST cap sessions when the corpus is larger', () => {
    const days = Array.from({ length: 13 }, (_, i) => 5 + i);
    const corpus = googleCorpus(days);
    const brain = new BrainV4();
    brain.learnFromTraces(corpus, { tailCap: 5 });
    const model = brain.getModel();
    expect(model.traceTailCap).toBe(5);
    expect(model.traceTail).toHaveLength(5);
    // The tail holds sessions 9..13 (days 13..17), oldest first.
    expect(model.traceTail[0][0].timestamp).toBe(corpus[8][0].timestamp);
    expect(model.traceTail[4][0].timestamp).toBe(corpus[12][0].timestamp);
  });

  it('learnOnline appends to the tail and trims it to the cap in force', () => {
    const brain = new BrainV4();
    brain.learnFromTraces(googleCorpus([5, 6, 7]), { tailCap: 4 });
    brain.learnOnline(googleCorpus([8]));
    expect(brain.getModel().traceTail).toHaveLength(4);
    brain.learnOnline(googleCorpus([9]));
    const tail = brain.getModel().traceTail;
    expect(tail).toHaveLength(4);
    // Sessions kept: days 6,7,8,9 — day 5 was trimmed off the front.
    expect(tail[0][0].timestamp).toBe(at(6, 9));
    expect(tail[3][0].timestamp).toBe(at(9, 9));
  });

  it('survives a JSON round-trip; the loaded brain keeps learning online', () => {
    const brain = new BrainV4();
    brain.learnFromTraces(googleCorpus([5, 6, 7]), { tailCap: 10 });
    const loaded = BrainV4.fromJSON(brain.toJSON());
    expect(loaded.getModel().traceTailCap).toBe(10);
    expect(loaded.getModel().traceTail).toHaveLength(3);
    loaded.learnOnline(telegramSessions([20, 21]));
    expect(loaded.getModel().traceTail).toHaveLength(5);
    // Two 10-step telegram sessions = 34 transitions >= the starved
    // threshold: the loaded brain's platform layer rebuilt too.
    expect(loaded.platformReport().starved).not.toContain('telegram');
  });
});

describe('learnOnline batch-layer refresh', () => {
  it('platformPredict + platformReport reflect online data: a starved platform gets fed', () => {
    const brain = new BrainV4();
    brain.learnFromTraces(googleCorpus([5, 6, 7, 8, 9, 10]));

    // Before: telegram was never seen — starved, pure global prior.
    expect(brain.platformReport().starved).toContain('telegram');
    const before = brain.platformPredict(['open@chats'], 'telegram', 3);
    expect(before.length).toBeGreaterThan(0);
    expect(before.every((p) => p.priorWeight === 1)).toBe(true);

    // Online: three telegram sessions arrive (no history resent).
    brain.learnOnline(telegramSessions([11, 12, 13]));

    // After: the platform layer was rebuilt from the tail — telegram
    // has its own evidence now (51 transitions >= the 25 threshold).
    const report = brain.platformReport();
    expect(report.starved).not.toContain('telegram');
    const tg = report.platforms.find((p) => p.platform === 'telegram');
    expect(tg?.traces).toBe(3);
    expect(tg?.transitions).toBeGreaterThanOrEqual(25);

    const after = brain.platformPredict(['open@chats'], 'telegram', 3);
    expect(after[0].action).toBe('click@chat#anna');
    expect(after[0].platformProbability).toBeGreaterThan(0.9);
    expect(after[0].priorWeight).toBeLessThan(1);
  });

  it("guardVerdict: a new routine's sessions score anomalous before, normal after learnOnline", () => {
    const brain = new BrainV4();
    brain.learnFromTraces(mailCorpus());

    // The evening chat routine is completely foreign to the guard.
    const foreign = brain.guardVerdict(chatSession(15));
    expect(foreign.verdict).toBe('anomalous');
    expect(foreign.zeroProbabilityShare).toBe(1);

    // The routine repeats online, ten evenings in a row.
    brain.learnOnline(Array.from({ length: 10 }, (_, i) => chatSession(16 + i)));

    // Now the guard's behavior model + band were rebuilt from the
    // tail: the same routine is the user's own habit — normal.
    const settled = brain.guardVerdict(chatSession(26));
    expect(settled.zeroProbabilityShare).toBe(0);
    expect(settled.startDeviationMinutes).toBe(0);
    expect(settled.verdict).toBe('normal');
    expect(brain.scoreSession(chatSession(27)).meanSurprise).toBeLessThan(0.5);
  });

  it('BrainV5 learnOnline refreshes the v4 batch layers through the facade', () => {
    const brain = new BrainV5();
    brain.learnFromTraces(googleCorpus([5, 6, 7, 8]));
    expect(brain.platformReport().starved).toContain('telegram');
    brain.learnOnline(telegramSessions([11, 12, 13]));
    expect(brain.platformReport().starved).not.toContain('telegram');
    expect(brain.getModel().core.traceTail).toHaveLength(7);
    const preds = brain.platformPredict(['open@chats'], 'telegram', 3);
    expect(preds[0].action).toBe('click@chat#anna');
    expect(preds[0].priorWeight).toBeLessThan(1);
  });
});
