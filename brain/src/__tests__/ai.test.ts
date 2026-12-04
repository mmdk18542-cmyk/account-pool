import { describe, expect, it, vi } from 'vitest';
import { createAIProvider } from '../ai/index.js';
import { mergeEnhancement } from '../ai/merge.js';
import { NoneProvider, noneProvider } from '../ai/noneProvider.js';
import { OllamaProvider } from '../ai/ollamaProvider.js';
import { OpenAICompatibleProvider } from '../ai/openaiCompatibleProvider.js';
import type { EnhanceInput } from '../ai/types.js';

const INPUT: EnhanceInput = {
  context: ['open@dashboard', 'click@accounts'],
  suggestions: [
    { action: 'click@connect', probability: 2 / 3, count: 2 },
    { action: 'click@disconnect', probability: 1 / 3, count: 1 },
  ],
  patterns: [
    { sequence: ['open@dashboard', 'click@accounts', 'click@connect'], support: 2, count: 2 },
  ],
};

const ENRICHMENT_JSON = JSON.stringify({
  explanations: { 'click@connect': 'You usually connect right after opening accounts.' },
  patternNames: { 'open@dashboard -> click@accounts -> click@connect': 'Connect flow' },
  summary: 'Connecting is the most likely next step.',
});

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

/** A fetch that never answers and rejects when the caller aborts (timeout). */
function hangingFetch(): typeof fetch {
  return ((_url: unknown, init?: { signal?: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () =>
        reject(new Error('The operation was aborted')),
      );
    })) as unknown as typeof fetch;
}

describe('NoneProvider (AI off by default)', () => {
  it('is never configured and always returns null', async () => {
    const p = new NoneProvider();
    expect(p.id).toBe('none');
    expect(p.isConfigured()).toBe(false);
    await expect(p.enhanceSuggestions(INPUT)).resolves.toBeNull();
    await expect(p.chat!('hello')).resolves.toBeNull();
    expect(noneProvider.isConfigured()).toBe(false);
  });

  it('createAIProvider defaults to none for missing/unknown providers', () => {
    expect(createAIProvider().id).toBe('none');
    expect(createAIProvider({ provider: 'none' }).id).toBe('none');
    expect(createAIProvider({ provider: 'something-else' }).id).toBe('none');
    expect(createAIProvider({ provider: 'ollama', model: 'm' }).id).toBe('ollama');
    expect(
      createAIProvider({ provider: 'openai', model: 'm', baseUrl: 'http://x', apiKey: 'k' }).id,
    ).toBe('openai');
  });
});

describe('OllamaProvider (mocked fetch)', () => {
  it('parses a well-formed JSON-mode reply and posts only action data', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({ message: { role: 'assistant', content: ENRICHMENT_JSON } }),
    ) as unknown as typeof fetch;
    const p = new OllamaProvider({ model: 'llama3.1', fetchFn });
    expect(p.isConfigured()).toBe(true);
    const out = await p.enhanceSuggestions(INPUT);
    expect(out?.explanations?.['click@connect']).toContain('usually connect');
    expect(out?.patternNames?.['open@dashboard -> click@accounts -> click@connect']).toBe(
      'Connect flow',
    );
    expect(out?.summary).toContain('most likely');
    // Endpoint + payload shape: /api/chat, format json, prompt has action keys only.
    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe('http://localhost:11434/api/chat');
    const body = JSON.parse((init as { body: string }).body);
    expect(body.format).toBe('json');
    expect(body.messages[1].content).toContain('click@connect');
    expect(body.messages[1].content).not.toContain('password');
    expect(body.messages[1].content).not.toContain('token');
  });

  it('tolerates code fences around the JSON', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({ message: { content: '```json\n' + ENRICHMENT_JSON + '\n```' } }),
    ) as unknown as typeof fetch;
    const p = new OllamaProvider({ model: 'm', fetchFn });
    const out = await p.enhanceSuggestions(INPUT);
    expect(out?.summary).toContain('most likely');
  });

  it('returns null (never throws) on malformed JSON content', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({ message: { content: 'sorry, no json here' } }),
    ) as unknown as typeof fetch;
    const p = new OllamaProvider({ model: 'm', fetchFn });
    await expect(p.enhanceSuggestions(INPUT)).resolves.toBeNull();
  });

  it('returns null on HTTP errors and network failures', async () => {
    const httpErr = new OllamaProvider({
      model: 'm',
      fetchFn: vi.fn(async () => jsonResponse({}, false, 500)) as unknown as typeof fetch,
    });
    await expect(httpErr.enhanceSuggestions(INPUT)).resolves.toBeNull();

    const netErr = new OllamaProvider({
      model: 'm',
      fetchFn: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch,
    });
    await expect(netErr.enhanceSuggestions(INPUT)).resolves.toBeNull();
    await expect(netErr.chat!('ping')).resolves.toBeNull();
  });

  it('returns null on timeout instead of hanging', async () => {
    const p = new OllamaProvider({ model: 'm', fetchFn: hangingFetch(), timeoutMs: 20 });
    await expect(p.enhanceSuggestions(INPUT)).resolves.toBeNull();
  });

  it('is unconfigured without a model and makes no calls', async () => {
    const fetchFn = vi.fn() as unknown as typeof fetch;
    const p = new OllamaProvider({ fetchFn });
    expect(p.isConfigured()).toBe(false);
    await expect(p.enhanceSuggestions(INPUT)).resolves.toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('chat returns the assistant text', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({ message: { content: 'ok' } }),
    ) as unknown as typeof fetch;
    const p = new OllamaProvider({ model: 'm', fetchFn });
    await expect(p.chat!('Reply with the single word: ok')).resolves.toBe('ok');
  });
});

describe('OpenAICompatibleProvider (mocked fetch)', () => {
  const OPTS = { baseUrl: 'https://llm.example.test/v1', model: 'gpt-x', apiKey: 'sk-test' };

  it('parses chat-completions replies and sends the key only as a header', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: ENRICHMENT_JSON } }] }),
    ) as unknown as typeof fetch;
    const p = new OpenAICompatibleProvider({ ...OPTS, fetchFn });
    expect(p.isConfigured()).toBe(true);
    const out = await p.enhanceSuggestions(INPUT);
    expect(out?.explanations?.['click@connect']).toContain('usually connect');
    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe('https://llm.example.test/v1/chat/completions');
    const headers = (init as { headers: Record<string, string> }).headers;
    expect(headers.Authorization).toBe('Bearer sk-test');
    const body = JSON.parse((init as { body: string }).body);
    expect(JSON.stringify(body)).not.toContain('sk-test'); // key never in the payload
  });

  it('requires baseUrl + model + apiKey; without a key it makes no calls', async () => {
    const fetchFn = vi.fn() as unknown as typeof fetch;
    const p = new OpenAICompatibleProvider({ baseUrl: OPTS.baseUrl, model: OPTS.model, fetchFn });
    expect(p.isConfigured()).toBe(false);
    await expect(p.enhanceSuggestions(INPUT)).resolves.toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('returns null on malformed JSON, HTTP errors, network failures and timeouts', async () => {
    const malformed = new OpenAICompatibleProvider({
      ...OPTS,
      fetchFn: vi.fn(async () =>
        jsonResponse({ choices: [{ message: { content: '{not json' } }] }),
      ) as unknown as typeof fetch,
    });
    await expect(malformed.enhanceSuggestions(INPUT)).resolves.toBeNull();

    const httpErr = new OpenAICompatibleProvider({
      ...OPTS,
      fetchFn: vi.fn(async () => jsonResponse({}, false, 401)) as unknown as typeof fetch,
    });
    await expect(httpErr.enhanceSuggestions(INPUT)).resolves.toBeNull();

    const netErr = new OpenAICompatibleProvider({
      ...OPTS,
      fetchFn: vi.fn(async () => {
        throw new Error('socket hang up');
      }) as unknown as typeof fetch,
    });
    await expect(netErr.enhanceSuggestions(INPUT)).resolves.toBeNull();

    const slow = new OpenAICompatibleProvider({ ...OPTS, fetchFn: hangingFetch(), timeoutMs: 20 });
    await expect(slow.enhanceSuggestions(INPUT)).resolves.toBeNull();
  });
});

describe('mergeEnhancement', () => {
  it('passes the input through unchanged when enrichment is null', () => {
    const out = mergeEnhancement(INPUT, null);
    expect(out.aiUsed).toBe(false);
    expect(out.summary).toBeUndefined();
    expect(out.suggestions).toEqual(INPUT.suggestions);
    expect(out.patterns).toEqual(INPUT.patterns);
  });

  it('attaches explanations and names without touching the numbers', () => {
    const out = mergeEnhancement(INPUT, {
      explanations: { 'click@connect': 'why' },
      patternNames: { 'open@dashboard -> click@accounts -> click@connect': 'Connect flow' },
      summary: 'sum',
    });
    expect(out.aiUsed).toBe(true);
    expect(out.summary).toBe('sum');
    expect(out.suggestions[0]).toMatchObject({
      action: 'click@connect',
      probability: 2 / 3,
      count: 2,
      explanation: 'why',
    });
    expect(out.suggestions[1].explanation).toBeUndefined();
    expect(out.patterns[0].name).toBe('Connect flow');
    expect(out.patterns[0].support).toBe(2);
  });
});
