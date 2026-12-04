/**
 * merge.ts — fold an AI enrichment into deterministic results.
 *
 * Pure and total: a null enrichment returns the input data unchanged with
 * `aiUsed: false`. The deterministic numbers (probability, count,
 * support) are never altered — the AI only attaches `explanation` /
 * `name` / `summary` text.
 */

import { patternKey, type AIEnrichment, type AIPatternInput, type AISuggestionInput, type EnhanceInput } from './types.js';

export interface EnhancedSuggestion extends AISuggestionInput {
  explanation?: string;
}

export interface EnhancedPattern extends AIPatternInput {
  name?: string;
}

export interface EnhanceResult {
  context: string[];
  suggestions: EnhancedSuggestion[];
  patterns: EnhancedPattern[];
  summary?: string;
  /** True only when an enrichment was actually merged in. */
  aiUsed: boolean;
}

export function mergeEnhancement(
  input: EnhanceInput,
  enrichment: AIEnrichment | null,
): EnhanceResult {
  const suggestions: EnhancedSuggestion[] = input.suggestions.map((s) => {
    const explanation = enrichment?.explanations?.[s.action];
    return explanation ? { ...s, explanation } : { ...s };
  });
  const patterns: EnhancedPattern[] = input.patterns.map((p) => {
    const name = enrichment?.patternNames?.[patternKey(p.sequence)];
    return name ? { ...p, name } : { ...p };
  });
  const result: EnhanceResult = {
    context: [...input.context],
    suggestions,
    patterns,
    aiUsed: enrichment !== null,
  };
  if (enrichment?.summary) result.summary = enrichment.summary;
  return result;
}
