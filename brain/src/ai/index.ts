/**
 * ai/ — the OPTIONAL pluggable AI advisor layer of the Account Pool brain.
 *
 * The deterministic core never depends on this module. Providers only
 * enrich and explain core results, return null on any failure, and are
 * off by default (NoneProvider).
 */

export * from './types.js';
export * from './merge.js';
export { NoneProvider, noneProvider } from './noneProvider.js';
export { OllamaProvider, DEFAULT_OLLAMA_BASE_URL, type OllamaProviderOptions } from './ollamaProvider.js';
export {
  OpenAICompatibleProvider,
  type OpenAICompatibleProviderOptions,
} from './openaiCompatibleProvider.js';

import { NoneProvider } from './noneProvider.js';
import { OllamaProvider } from './ollamaProvider.js';
import { OpenAICompatibleProvider } from './openaiCompatibleProvider.js';
import type { BrainAIProvider, HttpProviderOptions } from './types.js';

export interface AIProviderSettings extends HttpProviderOptions {
  /** Provider id: 'none' | 'ollama' | 'openai'. Anything else -> none. */
  provider?: string;
  /** API key (openai provider only). In-memory only. */
  apiKey?: string;
}

/** Build the provider for a settings object; unknown/off -> NoneProvider. */
export function createAIProvider(settings: AIProviderSettings = {}): BrainAIProvider {
  switch (settings.provider) {
    case 'ollama':
      return new OllamaProvider(settings);
    case 'openai':
      return new OpenAICompatibleProvider(settings);
    default:
      return new NoneProvider();
  }
}
