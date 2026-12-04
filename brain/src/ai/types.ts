/**
 * types.ts — the pluggable AI advisor contract for the Account Pool brain.
 *
 * The deterministic brain (Markov predictor + pattern mining + math
 * assist) is the core and works 100% on its own. An AI provider is an
 * OPTIONAL advisor plugged in on top: it only *enriches and explains*
 * results the deterministic core already produced. It never changes a
 * probability, a ranking or a pattern — it adds words, not numbers.
 *
 * Contract rules every provider must obey:
 *  - AI is OFF by default (see noneProvider.ts).
 *  - Any failure — not configured, network error, timeout, malformed
 *    response — resolves to `null`. Providers NEVER throw into the core
 *    flow, so a dead/absent AI can never break a suggestion.
 *  - Privacy: the only data ever sent to a provider is the enhance input
 *    below — action keys (`type@target`), probabilities, counts and
 *    pattern sequences. No account labels, handles, credentials, tokens
 *    or secrets of any kind are part of this contract.
 */

import type { FrequentSequence, NextActionPrediction } from '../patterns.js';

/** One deterministic next-action suggestion, as produced by the core. */
export interface AISuggestionInput {
  action: string;
  probability?: number;
  count?: number;
}

/** One mined workflow pattern, as produced by the core. */
export interface AIPatternInput {
  sequence: string[];
  support?: number;
  count?: number;
  supportRatio?: number;
}

/** Everything a provider may see. Action keys + numbers — nothing else. */
export interface EnhanceInput {
  /** Recent action keys, oldest first; the last one is the current state. */
  context: string[];
  suggestions: AISuggestionInput[];
  patterns: AIPatternInput[];
}

/**
 * What a provider may give back: words only.
 *  - `explanations`: keyed by suggested action key.
 *  - `patternNames`: keyed by the pattern's sequence joined with ' -> '.
 *  - `summary`: one short paragraph about the whole suggestion set.
 */
export interface AIEnrichment {
  explanations?: Record<string, string>;
  patternNames?: Record<string, string>;
  summary?: string;
}

/** Stable key under which a pattern appears in `patternNames`. */
export function patternKey(sequence: string[]): string {
  return sequence.join(' -> ');
}

export interface BrainAIProvider {
  /** Stable provider id: 'none' | 'ollama' | 'openai' | custom. */
  readonly id: string;
  /** True when everything the provider needs (endpoint, model, key) is set. */
  isConfigured(): boolean;
  /**
   * Ask the AI to explain/name the deterministic results.
   * Resolves to null on ANY problem — never throws.
   */
  enhanceSuggestions(input: EnhanceInput): Promise<AIEnrichment | null>;
  /** Optional free-form chat. Same never-throws / null-on-failure rule. */
  chat?(prompt: string): Promise<string | null>;
}

/** Options shared by the HTTP providers. */
export interface HttpProviderOptions {
  /** Endpoint base URL, e.g. http://localhost:11434 (no trailing slash needed). */
  baseUrl?: string;
  /** Model name as the endpoint knows it. */
  model?: string;
  /** Hard timeout per request, ms. Default 15000. */
  timeoutMs?: number;
  /** Fetch implementation — injectable for tests. Defaults to global fetch. */
  fetchFn?: typeof fetch;
}

export const DEFAULT_AI_TIMEOUT_MS = 15_000;

/** Convenience adapters from the core's own result types. */
export function toSuggestionInput(p: NextActionPrediction): AISuggestionInput {
  return { action: p.action, probability: p.probability, count: p.count };
}

export function toPatternInput(p: FrequentSequence): AIPatternInput {
  return {
    sequence: p.sequence,
    support: p.support,
    count: p.count,
    supportRatio: p.supportRatio,
  };
}
