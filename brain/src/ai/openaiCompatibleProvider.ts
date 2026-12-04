/**
 * openaiCompatibleProvider.ts — AI advisor backed by any OpenAI-compatible
 * endpoint the USER chooses (POST {baseUrl}/chat/completions).
 *
 * The endpoint, model and API key are all supplied by the user. The key is
 * held in memory by the caller (the server decrypts it from the user's own
 * database per request) and passed in here — it is never logged, never
 * persisted by this provider, and only ever sent as the Authorization
 * header to the user's own configured endpoint.
 *
 * The request payload contains only the enhance prompt (action keys +
 * counts — see common.ts); no credentials or account secrets are included.
 * Every failure resolves to null; this provider never throws.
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

export interface OpenAICompatibleProviderOptions extends HttpProviderOptions {
  /** The user's API key for his chosen endpoint. In-memory only. */
  apiKey?: string;
}

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: unknown } }>;
}

export class OpenAICompatibleProvider implements BrainAIProvider {
  readonly id = 'openai';
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: OpenAICompatibleProviderOptions = {}) {
    this.baseUrl = (options.baseUrl || '').replace(/\/+$/, '');
    this.model = options.model || '';
    this.apiKey = options.apiKey || '';
    this.timeoutMs = options.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  }

  isConfigured(): boolean {
    return Boolean(this.baseUrl && this.model && this.apiKey);
  }

  private async complete(messages: Array<{ role: string; content: string }>): Promise<string | null> {
    if (!this.isConfigured()) return null;
    const data = (await postJson(
      this.fetchFn,
      `${this.baseUrl}/chat/completions`,
      { model: this.model, temperature: 0.2, messages },
      { Authorization: `Bearer ${this.apiKey}` },
      this.timeoutMs,
    )) as ChatCompletionResponse | null;
    const content = data?.choices?.[0]?.message?.content;
    return typeof content === 'string' && content.trim() ? content : null;
  }

  async chat(prompt: string): Promise<string | null> {
    return this.complete([{ role: 'user', content: prompt }]);
  }

  async enhanceSuggestions(input: EnhanceInput): Promise<AIEnrichment | null> {
    const content = await this.complete([
      { role: 'system', content: ENHANCE_SYSTEM_PROMPT },
      { role: 'user', content: buildEnhancePrompt(input) },
    ]);
    if (content === null) return null;
    return toEnrichment(parseJsonObject(content));
  }
}
