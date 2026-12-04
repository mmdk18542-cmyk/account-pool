/**
 * noneProvider.ts — the default AI provider: no AI at all.
 *
 * AI is OFF by default in the Account Pool brain. With this provider the
 * system behaves exactly like the pure deterministic core: enhance calls
 * return null (nothing to merge) and nothing ever leaves the machine.
 */

import type { AIEnrichment, BrainAIProvider, EnhanceInput } from './types.js';

export class NoneProvider implements BrainAIProvider {
  readonly id = 'none';

  isConfigured(): boolean {
    return false;
  }

  async enhanceSuggestions(_input: EnhanceInput): Promise<AIEnrichment | null> {
    void _input;
    return null;
  }

  async chat(_prompt: string): Promise<string | null> {
    void _prompt;
    return null;
  }
}

export const noneProvider = new NoneProvider();
