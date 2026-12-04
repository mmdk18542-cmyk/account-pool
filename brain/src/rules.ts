/**
 * rules.ts — association-rule mining over action contexts (brain v2).
 *
 * From recorded traces we build one *sample* per action transition: the
 * context features of the current action (preceding action, host/platform,
 * time-of-day bucket, session position) paired with the NEXT action as the
 * consequent. Apriori-style mining then finds rules of the form
 *
 *   {prev=click@buy, tod=morning} -> click@pay
 *     support 2, confidence 0.67, lift 2.67
 *
 * i.e. explainable knowledge: "when X in context Y, you usually do Z".
 * Pure deterministic counting — no ML, no dependencies.
 */

import { actionKey, type Trace } from './patterns.js';

// ---------------------------------------------------------------------------
// Context features
// ---------------------------------------------------------------------------

export interface RuleContext {
  /** Action key of the preceding (current) action. */
  prevAction?: string;
  /** Host/platform the action happened on, e.g. "shop.com". */
  host?: string;
  /** Epoch ms used to derive the time-of-day bucket (UTC). */
  timestamp?: number;
  /** True when the preceding action is the first of its session. */
  isFirst?: boolean;
}

export type TimeOfDayBucket = 'night' | 'morning' | 'afternoon' | 'evening';

/** Bucket an epoch-ms timestamp by UTC hour: 0-5 night, 6-11 morning, 12-17 afternoon, 18-23 evening. */
export function timeOfDayBucket(timestamp: number): TimeOfDayBucket {
  const h = new Date(timestamp).getUTCHours();
  if (h < 6) return 'night';
  if (h < 12) return 'morning';
  if (h < 18) return 'afternoon';
  return 'evening';
}

/** Reduce a context to its canonical feature strings. */
export function featuresForContext(ctx: RuleContext): string[] {
  const features: string[] = [];
  if (ctx.prevAction) features.push(`prev=${ctx.prevAction}`);
  if (ctx.host) features.push(`host=${ctx.host}`);
  if (ctx.timestamp !== undefined) features.push(`tod=${timeOfDayBucket(ctx.timestamp)}`);
  if (ctx.isFirst) features.push('pos=first');
  return features;
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).host || undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Samples (transactions)
// ---------------------------------------------------------------------------

export interface RuleSample {
  /** Context feature strings of the current action. */
  features: string[];
  /** The action that actually followed. */
  consequent: string;
}

/**
 * Build one sample per transition in every trace: features describe the
 * current action's context, the consequent is the next action's key.
 */
export function buildRuleSamples(traces: Trace[]): RuleSample[] {
  const samples: RuleSample[] = [];
  for (const trace of traces) {
    for (let i = 1; i < trace.length; i++) {
      const current = trace[i - 1];
      const next = trace[i];
      samples.push({
        features: featuresForContext({
          prevAction: actionKey(current),
          host: hostOf(current.url) ?? hostOf(next.url),
          timestamp: current.timestamp,
          isFirst: i - 1 === 0,
        }),
        consequent: actionKey(next),
      });
    }
  }
  return samples;
}

// ---------------------------------------------------------------------------
// Apriori-style rule mining
// ---------------------------------------------------------------------------

export interface AssociationRule {
  /** Antecedent feature strings (sorted). */
  antecedent: string[];
  /** Consequent action key. */
  consequent: string;
  /** Samples matching antecedent AND consequent. */
  support: number;
  /** Samples matching the antecedent (any consequent). */
  antecedentSupport: number;
  /** Samples whose consequent is this action (any context). */
  consequentSupport: number;
  /** Total samples mined. */
  sampleCount: number;
  /** support / antecedentSupport — P(consequent | antecedent). */
  confidence: number;
  /** confidence / P(consequent) — > 1 means the context raises the odds. */
  lift: number;
  /** Ranking score: lift * confidence. */
  score: number;
}

export interface MineRulesOptions {
  /** Minimum joint support (samples), default 2. */
  minSupport?: number;
  /** Minimum confidence, default 0.5. */
  minConfidence?: number;
  /** Minimum lift, default 1. */
  minLift?: number;
  /** Largest antecedent size (Apriori levels), default 2. */
  maxAntecedentSize?: number;
  /** Cap on rules returned (after sorting), default 100. */
  limit?: number;
}

function combinations(items: string[], size: number): string[][] {
  const out: string[][] = [];
  const pick: string[] = [];
  const walk = (start: number) => {
    if (pick.length === size) {
      out.push([...pick]);
      return;
    }
    for (let i = start; i < items.length; i++) {
      pick.push(items[i]);
      walk(i + 1);
      pick.pop();
    }
  };
  walk(0);
  return out;
}

function compareRules(a: AssociationRule, b: AssociationRule): number {
  return (
    b.score - a.score ||
    b.confidence - a.confidence ||
    b.lift - a.lift ||
    a.antecedent.length - b.antecedent.length ||
    a.antecedent.join(',').localeCompare(b.antecedent.join(',')) ||
    a.consequent.localeCompare(b.consequent)
  );
}

/**
 * Mine association rules from samples. Candidate antecedents are generated
 * Apriori-style: only items frequent enough to reach minSupport on their
 * own are combined into larger antecedents.
 */
export function mineAssociationRules(
  samples: RuleSample[],
  options: MineRulesOptions = {},
): AssociationRule[] {
  const minSupport = options.minSupport ?? 2;
  const minConfidence = options.minConfidence ?? 0.5;
  const minLift = options.minLift ?? 1;
  const maxAntecedentSize = Math.max(1, options.maxAntecedentSize ?? 2);
  const limit = options.limit ?? 100;
  const n = samples.length;
  if (n === 0) return [];

  const featureSets = samples.map((s) => new Set(s.features));

  // Level-1: item occurrence counts (Apriori frequent items).
  const itemCounts = new Map<string, number>();
  for (const set of featureSets) {
    for (const item of set) itemCounts.set(item, (itemCounts.get(item) ?? 0) + 1);
  }
  const frequentItems = [...itemCounts.entries()]
    .filter(([, c]) => c >= minSupport)
    .map(([item]) => item)
    .sort();

  // Candidate antecedents of every size up to maxAntecedentSize.
  const candidates: string[][] = [];
  for (let size = 1; size <= maxAntecedentSize; size++) {
    for (const combo of combinations(frequentItems, size)) candidates.push(combo);
  }

  const consequentCounts = new Map<string, number>();
  for (const s of samples) {
    consequentCounts.set(s.consequent, (consequentCounts.get(s.consequent) ?? 0) + 1);
  }

  const rules: AssociationRule[] = [];
  for (const antecedent of candidates) {
    let antecedentSupport = 0;
    const joint = new Map<string, number>();
    for (let i = 0; i < n; i++) {
      if (antecedent.every((f) => featureSets[i].has(f))) {
        antecedentSupport += 1;
        const c = samples[i].consequent;
        joint.set(c, (joint.get(c) ?? 0) + 1);
      }
    }
    if (antecedentSupport < minSupport) continue;
    for (const [consequent, support] of joint) {
      if (support < minSupport) continue;
      const confidence = support / antecedentSupport;
      if (confidence < minConfidence) continue;
      const consequentSupport = consequentCounts.get(consequent) ?? 0;
      const lift = consequentSupport > 0 ? confidence / (consequentSupport / n) : 0;
      if (lift < minLift) continue;
      rules.push({
        antecedent,
        consequent,
        support,
        antecedentSupport,
        consequentSupport,
        sampleCount: n,
        confidence,
        lift,
        score: lift * confidence,
      });
    }
  }

  rules.sort(compareRules);
  return rules.slice(0, Math.max(0, limit));
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

/**
 * Return the rules that fire for a context (antecedent ⊆ context features),
 * ranked by lift * confidence (then confidence, lift, simpler-first).
 * Accepts either a RuleContext or a ready-made feature list.
 */
export function matchAssociationRules(
  rules: AssociationRule[],
  context: RuleContext | string[],
): AssociationRule[] {
  const features = new Set(Array.isArray(context) ? context : featuresForContext(context));
  return rules
    .filter((r) => r.antecedent.every((f) => features.has(f)))
    .sort(compareRules);
}

/** Human-readable one-liner for a rule, e.g. for logs and agent prompts. */
export function describeRule(rule: AssociationRule): string {
  return (
    `when ${rule.antecedent.join(' + ')} -> ${rule.consequent} ` +
    `(conf ${rule.confidence.toFixed(2)}, lift ${rule.lift.toFixed(2)}, support ${rule.support})`
  );
}
