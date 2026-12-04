/**
 * ollamaProvider.ts — AI advisor backed by a LOCAL Ollama-compatible
 * endpoint (default http://localhost:11434, POST /api/chat).
 *
 * The user runs the model on his own machine; nothing is sent to any
 * third party. The only payload is the enhance prompt built from action
 * keys + counts (see common.ts) — never credentials or account secrets.
 *
 * Every failure (endpoint down, timeout, malformed reply) resolves to
 * null; this provider never throws into the core flow.
 */

import {
  buildEnhancePrompt,
  ENHANCE_SYSTEM_PROMPT,
  parseJsonObject,
  postJson,
  toEnrichment,
} from './common.js';
import {
  DEFAULT_AI_TIMEOUT_MS,
  type AIEnrichment,
  type BrainAIProvider,
  type EnhanceInput,
  type HttpProviderOptions,
} from './types.js';

export const DEFAULT_OLLAMA_BASE_URL = 'http://localhost:11434';

export interface OllamaProviderOptions extends HttpProviderOptions {}

export class OllamaProvider implements BrainAIProvider {
  readonly id = 'ollama';
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: OllamaProviderOptions = {}) {
    this.baseUrl = (options.baseUrl || DEFAULT_OLLAMA_BASE_URL).replace(/\/+$/, '');
    this.model = options.model || '';
    this.timeoutMs = options.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  }

  isConfigured(): boolean {
    return Boolean(this.baseUrl && this.model);
  }

  /** Raw chat round-trip; returns the assistant text or null on any failure. */
  async chat(prompt: string): Promise<string | null> {
    if (!this.isConfigured()) return null;
    const data = (await postJson(
      this.fetchFn,
      `${this.baseUrl}/api/chat`,
      {
        model: this.model,
        stream: false,
        messages: [{ role: 'user', content: prompt }],
      },
      {},
      this.timeoutMs,
    )) as { message?: { content?: unknown } } | null;
    const content = data?.message?.content;
    return typeof content === 'string' && content.trim() ? content : null;
  }

  async enhanceSuggestions(input: EnhanceInput): Promise<AIEnrichment | null> {
    if (!this.isConfigured()) return null;
    const data = (await postJson(
      this.fetchFn,
      `${this.baseUrl}/api/chat`,
      {
        model: this.model,
        stream: false,
        format: 'json',
        messages: [
          { role: 'system', content: ENHANCE_SYSTEM_PROMPT },
          { role: 'user', content: buildEnhancePrompt(input) },
        ],
      },
      {},
      this.timeoutMs,
    )) as { message?: { content?: unknown } } | null;
    const content = data?.message?.content;
    if (typeof content !== 'string') return null;
    return toEnrichment(parseJsonObject(content));
  }
}
