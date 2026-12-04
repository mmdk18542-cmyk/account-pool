/**
 * common.ts — shared plumbing for the HTTP AI providers.
 *
 * Everything here is defensive by design: fetches are time-boxed with an
 * AbortController, response parsing tolerates code fences and surrounding
 * prose, and every failure path returns null instead of throwing.
 */

import {
  DEFAULT_AI_TIMEOUT_MS,
  patternKey,
  type AIEnrichment,
  type EnhanceInput,
} from './types.js';

/** POST JSON with a hard timeout. Returns the parsed body, or null on any failure. */
export async function postJson(
  fetchFn: typeof fetch,
  url: string,
  body: unknown,
  headers: Record<string, string>,
  timeoutMs: number = DEFAULT_AI_TIMEOUT_MS,
): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return (await res.json()) as unknown;
  } catch {
    return null; // network error, timeout/abort, bad JSON — all become null
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Extract a JSON object from model output that may be wrapped in code
 * fences or surrounded by prose. Returns null when nothing parses.
 */
export function parseJsonObject(text: string): Record<string, unknown> | null {
  if (!text) return null;
  const candidates: string[] = [];
  const trimmed = text.trim();
  candidates.push(trimmed);
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced) candidates.push(fenced[1].trim());
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1));
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // try the next candidate
    }
  }
  return null;
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string' && v.trim()) out[k] = v.trim();
  }
  return Object.keys(out).length ? out : undefined;
}

/** Validate/coerce a parsed model reply into an AIEnrichment (or null). */
export function toEnrichment(parsed: Record<string, unknown> | null): AIEnrichment | null {
  if (!parsed) return null;
  const enrichment: AIEnrichment = {};
  const explanations = stringRecord(parsed.explanations);
  if (explanations) enrichment.explanations = explanations;
  const patternNames = stringRecord(parsed.patternNames ?? parsed.pattern_names);
  if (patternNames) enrichment.patternNames = patternNames;
  if (typeof parsed.summary === 'string' && parsed.summary.trim()) {
    enrichment.summary = parsed.summary.trim();
  }
  return enrichment.explanations || enrichment.patternNames || enrichment.summary
    ? enrichment
    : null;
}

export const ENHANCE_SYSTEM_PROMPT =
  'You are an explainer for a deterministic workflow-prediction engine. ' +
  'You receive action keys (type@target), probabilities, counts and repeated action sequences. ' +
  'You must NOT invent new actions, change numbers, or suggest anything outside the given data. ' +
  'Reply with a single JSON object and nothing else: ' +
  '{"explanations": {"<action>": "<one short sentence>"}, ' +
  '"patternNames": {"<sequence joined by \' -> \'": "<short human name>"}, ' +
  '"summary": "<one or two sentences>"}.';

/**
 * Build the user prompt for an enhance request.
 *
 * PRIVACY: this is the complete payload — context action keys, suggestion
 * action keys with their probability/count, and pattern sequences with
 * support/count. No credentials, account labels, handles, tokens or any
 * other account data are ever included.
 */
export function buildEnhancePrompt(input: EnhanceInput): string {
  const lines: string[] = [];
  lines.push('Recent actions (oldest first):');
  lines.push(input.context.length ? input.context.join(', ') : '(none)');
  lines.push('');
  lines.push('Deterministic next-action suggestions:');
  if (input.suggestions.length) {
    for (const s of input.suggestions) {
      const bits = [`action: ${s.action}`];
      if (s.probability !== undefined) bits.push(`probability: ${s.probability}`);
      if (s.count !== undefined) bits.push(`count: ${s.count}`);
      lines.push('- ' + bits.join(', '));
    }
  } else {
    lines.push('(none)');
  }
  lines.push('');
  lines.push('Frequent workflow patterns:');
  if (input.patterns.length) {
    for (const p of input.patterns) {
      const bits = [`sequence: ${patternKey(p.sequence)}`];
      if (p.support !== undefined) bits.push(`support: ${p.support}`);
      if (p.count !== undefined) bits.push(`count: ${p.count}`);
      lines.push('- ' + bits.join(', '));
    }
  } else {
    lines.push('(none)');
  }
  lines.push('');
  lines.push(
    'Explain each suggestion, give each pattern a short human name (keyed by its exact sequence string), and write a brief summary. JSON only.',
  );
  return lines.join('\n');
}
