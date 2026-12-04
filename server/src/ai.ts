/**
 * Account Pool server — OPTIONAL pluggable AI advisor.
 *
 * The deterministic brain is the core and works 100% with AI absent,
 * disabled or failing. This module only lets an AI *explain* results the
 * core already produced. AI is OFF by default.
 *
 * Everything is user-supplied: the provider, endpoint and model are set
 * via the API, and the API key lives AES-256-GCM-encrypted in the user's
 * own kv table — it is decrypted in memory per request, never logged,
 * and only ever sent as the Authorization header to the user's own
 * configured endpoint. The enhance payload contains ONLY action keys,
 * probabilities, counts and pattern sequences — no credentials, account
 * labels, handles or secrets.
 *
 * Every call here resolves to null on any failure (unconfigured, network
 * error, timeout, malformed reply) — it never throws into a route.
 */
import { decryptSecret, encryptSecret } from './crypto.js';
import { nowIso, stmt } from './db.js';

export type AIProviderId = 'none' | 'ollama' | 'openai';

export interface AIConfig {
  enabled: boolean;
  provider: AIProviderId;
  model: string;
  baseUrl: string;
}

export const DEFAULT_AI_CONFIG: AIConfig = {
  enabled: false,
  provider: 'none',
  model: '',
  baseUrl: '',
};

const CONFIG_KEY = 'brain:ai:config';
const API_KEY_KEY = 'brain:ai:key';
export const AI_TIMEOUT_MS = 15_000;
export const DEFAULT_OLLAMA_BASE_URL = 'http://localhost:11434';

/* ---------------- config storage (kv table) ---------------- */

function kvGet(key: string): string | null {
  const row = stmt('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

function kvSet(key: string, value: string): void {
  stmt(
    `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, nowIso());
}

function kvDelete(key: string): void {
  stmt('DELETE FROM kv WHERE key = ?').run(key);
}

export function loadAIConfig(): AIConfig {
  const raw = kvGet(CONFIG_KEY);
  if (!raw) return { ...DEFAULT_AI_CONFIG };
  try {
    const parsed = JSON.parse(raw) as Partial<AIConfig>;
    return {
      enabled: parsed.enabled === true,
      provider:
        parsed.provider === 'ollama' || parsed.provider === 'openai' ? parsed.provider : 'none',
      model: typeof parsed.model === 'string' ? parsed.model : '',
      baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl : '',
    };
  } catch {
    return { ...DEFAULT_AI_CONFIG };
  }
}

export function saveAIConfig(cfg: AIConfig): void {
  kvSet(CONFIG_KEY, JSON.stringify(cfg));
}

export function hasAIKey(): boolean {
  return kvGet(API_KEY_KEY) !== null;
}

export function saveAIKey(apiKey: string): void {
  kvSet(API_KEY_KEY, encryptSecret(apiKey));
}

export function clearAIKey(): void {
  kvDelete(API_KEY_KEY);
}

/** Decrypt the stored key in memory. Never log the return value. */
function loadAIKey(): string | null {
  const ciphertext = kvGet(API_KEY_KEY);
  if (!ciphertext) return null;
  try {
    return decryptSecret(ciphertext);
  } catch {
    return null;
  }
}

function effectiveBaseUrl(cfg: AIConfig): string {
  const base = cfg.baseUrl.replace(/\/+$/, '');
  if (base) return base;
  return cfg.provider === 'ollama' ? DEFAULT_OLLAMA_BASE_URL : '';
}

/** True when the configured provider has everything it needs to be called. */
export function aiIsConfigured(cfg: AIConfig): boolean {
  if (cfg.provider === 'ollama') return Boolean(effectiveBaseUrl(cfg) && cfg.model);
  if (cfg.provider === 'openai')
    return Boolean(effectiveBaseUrl(cfg) && cfg.model && hasAIKey());
  return false;
}

/** Public status — NEVER includes the key, only whether one is stored. */
export function aiStatus(): AIConfig & { hasKey: boolean; configured: boolean } {
  const cfg = loadAIConfig();
  return { ...cfg, hasKey: hasAIKey(), configured: aiIsConfigured(cfg) };
}

/* ---------------- provider calls (never throw) ---------------- */

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return (await res.json()) as unknown;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** One chat round-trip against the configured provider; text or null. */
export async function aiChat(
  prompt: string,
  timeoutMs: number = AI_TIMEOUT_MS,
): Promise<string | null> {
  const cfg = loadAIConfig();
  if (!aiIsConfigured(cfg)) return null;
  const base = effectiveBaseUrl(cfg);
  if (cfg.provider === 'ollama') {
    const data = (await postJson(
      `${base}/api/chat`,
      { model: cfg.model, stream: false, messages: [{ role: 'user', content: prompt }] },
      {},
      timeoutMs,
    )) as { message?: { content?: unknown } } | null;
    const content = data?.message?.content;
    return typeof content === 'string' && content.trim() ? content : null;
  }
  if (cfg.provider === 'openai') {
    const key = loadAIKey();
    if (!key) return null;
    const data = (await postJson(
      `${base}/chat/completions`,
      { model: cfg.model, temperature: 0.2, messages: [{ role: 'user', content: prompt }] },
      { Authorization: `Bearer ${key}` },
      timeoutMs,
    )) as { choices?: Array<{ message?: { content?: unknown } }> } | null;
    const content = data?.choices?.[0]?.message?.content;
    return typeof content === 'string' && content.trim() ? content : null;
  }
  return null;
}

/* ---------------- enhance (explain deterministic results) ---------------- */

export interface EnhanceSuggestion {
  action: string;
  probability?: number;
  count?: number;
  [key: string]: unknown;
}

export interface EnhancePattern {
  sequence: string[];
  support?: number;
  count?: number;
  supportRatio?: number;
  [key: string]: unknown;
}

export interface EnhanceInput {
  context: string[];
  suggestions: EnhanceSuggestion[];
  patterns: EnhancePattern[];
}

export interface AIEnrichment {
  explanations?: Record<string, string>;
  patternNames?: Record<string, string>;
  summary?: string;
}

const ENHANCE_SYSTEM_PROMPT =
  'You are an explainer for a deterministic workflow-prediction engine. ' +
  'You receive action keys (type@target), probabilities, counts and repeated action sequences. ' +
  'You must NOT invent new actions, change numbers, or suggest anything outside the given data. ' +
  'Reply with a single JSON object and nothing else: ' +
  '{"explanations": {"<action>": "<one short sentence>"}, ' +
  '"patternNames": {"<sequence joined by \' -> \'": "<short human name>"}, ' +
  '"summary": "<one or two sentences>"}.';

function patternKey(sequence: string[]): string {
  return sequence.join(' -> ');
}

/**
 * The complete enhance payload. PRIVACY: action keys + numbers only —
 * no credentials, account labels, handles, tokens or secrets.
 */
function buildEnhancePrompt(input: EnhanceInput): string {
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
  } else lines.push('(none)');
  lines.push('');
  lines.push('Frequent workflow patterns:');
  if (input.patterns.length) {
    for (const p of input.patterns) {
      const bits = [`sequence: ${patternKey(p.sequence)}`];
      if (p.support !== undefined) bits.push(`support: ${p.support}`);
      if (p.count !== undefined) bits.push(`count: ${p.count}`);
      lines.push('- ' + bits.join(', '));
    }
  } else lines.push('(none)');
  lines.push('');
  lines.push(
    'Explain each suggestion, give each pattern a short human name (keyed by its exact sequence string), and write a brief summary. JSON only.',
  );
  return lines.join('\n');
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const candidates: string[] = [trimmed];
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
      // next candidate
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

function toEnrichment(parsed: Record<string, unknown> | null): AIEnrichment | null {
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

/** Ask the configured provider to explain the deterministic results. */
export async function aiEnhance(input: EnhanceInput): Promise<AIEnrichment | null> {
  const cfg = loadAIConfig();
  if (!cfg.enabled || !aiIsConfigured(cfg)) return null;
  const base = effectiveBaseUrl(cfg);
  const prompt = buildEnhancePrompt(input);
  let content: string | null = null;
  if (cfg.provider === 'ollama') {
    const data = (await postJson(
      `${base}/api/chat`,
      {
        model: cfg.model,
        stream: false,
        format: 'json',
        messages: [
          { role: 'system', content: ENHANCE_SYSTEM_PROMPT },
          { role: 'user', content: prompt },
        ],
      },
      {},
      AI_TIMEOUT_MS,
    )) as { message?: { content?: unknown } } | null;
    content = typeof data?.message?.content === 'string' ? data.message.content : null;
  } else if (cfg.provider === 'openai') {
    const key = loadAIKey();
    if (!key) return null;
    const data = (await postJson(
      `${base}/chat/completions`,
      {
        model: cfg.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: ENHANCE_SYSTEM_PROMPT },
          { role: 'user', content: prompt },
        ],
      },
      { Authorization: `Bearer ${key}` },
      AI_TIMEOUT_MS,
    )) as { choices?: Array<{ message?: { content?: unknown } }> } | null;
    content =
      typeof data?.choices?.[0]?.message?.content === 'string'
        ? data.choices[0].message.content
        : null;
  }
  if (content === null) return null;
  return toEnrichment(parseJsonObject(content));
}

/**
 * Merge an enrichment into the deterministic input. Numbers are never
 * altered; a null enrichment returns the input unchanged (aiUsed: false).
 */
export function mergeEnhancement(
  input: EnhanceInput,
  enrichment: AIEnrichment | null,
): EnhanceInput & { summary?: string; aiUsed: boolean } {
  const suggestions = input.suggestions.map((s) => {
    const explanation = enrichment?.explanations?.[s.action];
    return explanation ? { ...s, explanation } : { ...s };
  });
  const patterns = input.patterns.map((p) => {
    const name = enrichment?.patternNames?.[patternKey(p.sequence)];
    return name ? { ...p, name } : { ...p };
  });
  const out: EnhanceInput & { summary?: string; aiUsed: boolean } = {
    context: [...input.context],
    suggestions,
    patterns,
    aiUsed: enrichment !== null,
  };
  if (enrichment?.summary) out.summary = enrichment.summary;
  return out;
}
