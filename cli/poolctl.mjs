#!/usr/bin/env node
/**
 * poolctl — console control for the self-hosted Account Pool backend.
 *
 * Zero dependencies (Node 20+ global fetch only). Talks to the user's own
 * backend (default http://localhost:47831) with a Bearer token taken from
 * the ACCOUNT_POOL_TOKEN environment variable or ~/.account-pool-cli.json:
 *
 *   { "token": "...", "baseUrl": "http://localhost:47831" }
 *
 * ACCOUNT_POOL_URL overrides the base URL. Every command accepts --json
 * for stable machine-readable output (see cli/README.md for the contract).
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const CLI_DIR = dirname(fileURLToPath(import.meta.url));
const LOCAL_MODEL_PATH = join(CLI_DIR, 'brain-model.json');
const CONFIG_PATH = join(homedir(), '.account-pool-cli.json');
const DEFAULT_BASE_URL = 'http://localhost:47831';

// ---------------------------------------------------------------------------
// Config + tiny API client
// ---------------------------------------------------------------------------

function loadConfig() {
  let fileCfg = {};
  try {
    if (existsSync(CONFIG_PATH)) fileCfg = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    // A malformed config file is ignored; env vars still apply.
  }
  return {
    baseUrl: (process.env.ACCOUNT_POOL_URL || fileCfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, ''),
    token: process.env.ACCOUNT_POOL_TOKEN || fileCfg.token || '',
  };
}

class ApiError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

async function api(cfg, path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(cfg.baseUrl + path, {
      method,
      headers: {
        ...(cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new ApiError(
      'unreachable',
      `Cannot reach the Account Pool server at ${cfg.baseUrl} (${err.cause?.code || err.message}). Is the backend running?`,
    );
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const msg =
      (data && typeof data === 'object' && (data.error?.message || data.message)) ||
      (data && typeof data === 'object' && typeof data.error === 'string' ? data.error : null) ||
      `HTTP ${res.status} ${res.statusText}`;
    throw new ApiError('http_error', msg, res.status);
  }
  return data;
}

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

function printTable(rows, columns) {
  if (!rows.length) {
    console.log('(none)');
    return;
  }
  const widths = columns.map((c) =>
    Math.max(c.label.length, ...rows.map((r) => String(r[c.key] ?? '').length)),
  );
  const fmt = (vals) => vals.map((v, i) => String(v ?? '').padEnd(widths[i])).join('  ').trimEnd();
  console.log(fmt(columns.map((c) => c.label)));
  console.log(fmt(columns.map((_, i) => '-'.repeat(widths[i]))));
  for (const r of rows) console.log(fmt(columns.map((c) => r[c.key])));
}

function asArray(data, ...keys) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') {
    for (const k of keys) if (Array.isArray(data[k])) return data[k];
  }
  return [];
}

// ---------------------------------------------------------------------------
// Brain (JS port of brain/ Markov + frequent sequences — same semantics)
// ---------------------------------------------------------------------------

function actionKey(e) {
  let target = (e.target || '').trim();
  if (!target && e.url) {
    try {
      target = new URL(e.url).host;
    } catch {
      target = e.url;
    }
  }
  return target ? `${e.type}@${target}` : e.type;
}

function trainBrain(traces, { minSupport = 2, maxLength = 4 } = {}) {
  const transitions = {};
  const stateCounts = {};
  let eventCount = 0;
  const seqStats = new Map();
  for (const trace of traces) {
    const keys = trace.map(actionKey);
    eventCount += keys.length;
    for (let i = 0; i + 1 < keys.length; i++) {
      const from = keys[i];
      const to = keys[i + 1];
      (transitions[from] ??= {})[to] = (transitions[from][to] || 0) + 1;
      stateCounts[from] = (stateCounts[from] || 0) + 1;
    }
    const seen = new Set();
    for (let len = 2; len <= maxLength; len++) {
      for (let i = 0; i + len <= keys.length; i++) {
        const seq = keys.slice(i, i + len);
        const id = seq.join('');
        let s = seqStats.get(id);
        if (!s) seqStats.set(id, (s = { sequence: seq, support: 0, count: 0 }));
        s.count += 1;
        if (!seen.has(id)) {
          seen.add(id);
          s.support += 1;
        }
      }
    }
  }
  const patterns = [...seqStats.values()]
    .filter((p) => p.support >= minSupport)
    .map((p) => ({ ...p, supportRatio: traces.length ? p.support / traces.length : 0 }))
    .sort((a, b) => b.support - a.support || b.count - a.count)
    .slice(0, 50);
  return {
    version: 1,
    trainedAt: Date.now(),
    markov: { transitions, stateCounts, traceCount: traces.length, eventCount },
    patterns,
  };
}

function predictNext(model, current, k = 3) {
  const row = model?.markov?.transitions?.[current];
  if (!row) return [];
  const total =
    model.markov.stateCounts[current] || Object.values(row).reduce((a, b) => a + b, 0);
  return Object.entries(row)
    .map(([action, count]) => ({ action, count, probability: count / total }))
    .sort((a, b) => b.probability - a.probability || b.count - a.count)
    .slice(0, k);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function cmdStatus(cfg, json) {
  const health = await api(cfg, '/api/health');
  let accounts = [];
  try {
    accounts = asArray(await api(cfg, '/api/accounts'), 'accounts');
  } catch {
    // Counts are best-effort; health alone is a valid status.
  }
  const byStatus = {};
  const byPlatform = {};
  for (const a of accounts) {
    byStatus[a.status || 'unknown'] = (byStatus[a.status || 'unknown'] || 0) + 1;
    const platform = a.platformId || a.platform || 'unknown';
    byPlatform[platform] = (byPlatform[platform] || 0) + 1;
  }
  const out = {
    ok: true,
    server: cfg.baseUrl,
    health,
    counts: { accounts: accounts.length, byStatus, byPlatform },
  };
  if (json) return out;
  console.log(`Server:  ${cfg.baseUrl}`);
  console.log(`Health:  ${health?.status || health?.ok === true ? 'ok' : JSON.stringify(health)}`);
  console.log(`Accounts: ${accounts.length}`);
  for (const [k, v] of Object.entries(byStatus)) console.log(`  ${k}: ${v}`);
  return out;
}

async function cmdServerBackup(cfg, json) {
  const data = await api(cfg, '/api/admin/backup', { method: 'POST', body: {} });
  const out = { ok: true, ...data };
  if (json) return out;
  console.log(`Backup created: ${data.name} (${data.sizeBytes} bytes)`);
  return out;
}

async function cmdServerBackups(cfg, json) {
  const data = await api(cfg, '/api/admin/backups');
  const backups = asArray(data, 'backups');
  const out = { ok: true, backups };
  if (json) return out;
  printTable(
    backups.map((b) => ({ name: b.name, size: b.sizeBytes, created: b.createdAt })),
    [
      { key: 'name', label: 'NAME' },
      { key: 'size', label: 'BYTES' },
      { key: 'created', label: 'CREATED' },
    ],
  );
  return out;
}

async function cmdServerRestore(cfg, json, name) {
  if (!name) throw new ApiError('usage', 'server restore needs a backup name (see: poolctl server backups).');
  const data = await api(cfg, '/api/admin/restore', { method: 'POST', body: { name } });
  const out = { ok: true, ...data };
  if (json) return out;
  console.log(
    `Restored database from ${data.restored} (${data.accounts} account(s)). Pre-restore safety backup: ${data.safetyBackup}`,
  );
  return out;
}

async function cmdAccountsList(cfg, json, flags) {
  const qs = new URLSearchParams();
  if (flags.platform) qs.set('platform', flags.platform);
  if (flags.status) qs.set('status', flags.status);
  const data = await api(cfg, '/api/accounts' + (qs.toString() ? `?${qs}` : ''));
  const accounts = asArray(data, 'accounts');
  if (json) return { ok: true, accounts };
  printTable(
    accounts.map((a) => ({
      ...a,
      platform: a.platformId || a.platform || '',
      method: a.connectionMethod || a.method || '',
    })),
    [
    { key: 'id', label: 'ID' },
    { key: 'platform', label: 'PLATFORM' },
    { key: 'label', label: 'LABEL' },
    { key: 'handle', label: 'HANDLE' },
    { key: 'status', label: 'STATUS' },
    { key: 'method', label: 'METHOD' },
  ]);
  return { ok: true, accounts };
}

async function cmdAccountsShow(cfg, json, id) {
  const data = await api(cfg, `/api/accounts/${encodeURIComponent(id)}`);
  const account = data?.account ?? data;
  if (json) return { ok: true, account };
  for (const [k, v] of Object.entries(account || {})) {
    console.log(`${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`);
  }
  return { ok: true, account };
}

async function cmdOpen(cfg, json, id) {
  const data = await api(cfg, '/api/control/open', { method: 'POST', body: { accountId: id } });
  if (json) return { ok: true, ...(data && typeof data === 'object' ? data : { result: data }) };
  const url = data?.launchUrl || data?.url;
  console.log(`Account: ${id}`);
  if (url) console.log(`Launch:  ${url}`);
  if (data?.message) console.log(`Info:    ${data.message}`);
  if (!url && !data?.message) console.log(JSON.stringify(data, null, 2));
  return { ok: true, ...(data || {}) };
}

async function cmdCheck(cfg, json, id) {
  const data = await api(cfg, '/api/control/check', { method: 'POST', body: { accountId: id } });
  if (json) return { ok: true, ...(data && typeof data === 'object' ? data : { result: data }) };
  console.log(`Account: ${id}`);
  console.log(`Status:  ${data?.status ?? JSON.stringify(data)}`);
  if (data?.message) console.log(`Info:    ${data.message}`);
  if (data?.checkedAt) console.log(`Checked: ${data.checkedAt}`);
  return { ok: true, ...(data || {}) };
}

async function cmdRecordingsList(cfg, json) {
  const data = await api(cfg, '/api/recordings');
  const recordings = asArray(data, 'recordings');
  if (json) return { ok: true, recordings };
  // Server rows are snake_case (started_at, trace_count, ended_at); camelCase
  // fallbacks keep older/other backends readable.
  printTable(
    recordings.map((r) => ({
      id: r.id ?? '',
      label: r.label ?? r.title ?? '',
      started: r.started_at ?? r.startedAt ?? '',
      traces: r.trace_count ?? r.traceCount ?? r.events ?? '',
      chunks: r.chunk_count ?? r.chunkCount ?? '',
      ended: r.ended_at ?? r.endedAt ?? '',
    })),
    [
      { key: 'id', label: 'ID' },
      { key: 'label', label: 'LABEL' },
      { key: 'started', label: 'STARTED' },
      { key: 'traces', label: 'TRACES' },
      { key: 'chunks', label: 'CHUNKS' },
      { key: 'ended', label: 'ENDED' },
    ],
  );
  return { ok: true, recordings };
}

async function cmdPatternsList(cfg, json) {
  const data = await api(cfg, '/api/patterns');
  const patterns = asArray(data, 'patterns');
  if (json) return { ok: true, patterns };
  printTable(
    patterns.map((p) => ({
      sequence: (p.sequence || p.pattern || []).join(' -> '),
      support: p.support,
      count: p.count,
    })),
    [
      { key: 'sequence', label: 'SEQUENCE' },
      { key: 'support', label: 'SUPPORT' },
      { key: 'count', label: 'COUNT' },
    ],
  );
  return { ok: true, patterns };
}

async function cmdRunsList(cfg, json) {
  const data = await api(cfg, '/api/algorithms/runs');
  const runs = asArray(data, 'runs');
  if (json) return { ok: true, runs };
  printTable(
    runs.map((r) => ({
      id: r.id ?? '',
      algorithm: r.algorithm ?? '',
      params: r.params ? JSON.stringify(r.params) : r.inputs ? JSON.stringify(r.inputs) : '',
      score: r.score ?? r.metrics?.score ?? '',
      timestamp: r.timestamp ?? r.createdAt ?? r.created_at ?? '',
    })),
    [
      { key: 'id', label: 'ID' },
      { key: 'algorithm', label: 'ALGORITHM' },
      { key: 'params', label: 'PARAMS' },
      { key: 'score', label: 'SCORE' },
      { key: 'timestamp', label: 'TIME' },
    ],
  );
  return { ok: true, runs };
}

async function cmdBrainTrain(cfg, json) {
  let data;
  try {
    data = await api(cfg, '/api/traces');
  } catch (err) {
    throw new ApiError(
      'traces_unavailable',
      `Could not load recorded traces from the server (${err.message}). Is the backend running and does it expose GET /api/traces?`,
      err.status,
    );
  }
  const traces = asArray(data, 'traces');
  const model = trainBrain(traces);
  let savedTo = null;
  try {
    await api(cfg, '/api/brain/model', { method: 'POST', body: model });
    savedTo = 'server';
  } catch {
    writeFileSync(LOCAL_MODEL_PATH, JSON.stringify(model, null, 2));
    savedTo = LOCAL_MODEL_PATH;
  }
  const out = {
    ok: true,
    traces: traces.length,
    events: model.markov.eventCount,
    savedTo,
    topPatterns: model.patterns.slice(0, 10),
    model,
  };
  if (json) return out;
  console.log(`Trained on ${traces.length} traces (${model.markov.eventCount} events).`);
  console.log(`Model saved: ${savedTo === 'server' ? 'backend (POST /api/brain/model)' : savedTo}`);
  console.log('Top patterns:');
  printTable(
    model.patterns.slice(0, 10).map((p) => ({
      sequence: p.sequence.join(' -> '),
      support: p.support,
      count: p.count,
    })),
    [
      { key: 'sequence', label: 'SEQUENCE' },
      { key: 'support', label: 'SUPPORT' },
      { key: 'count', label: 'COUNT' },
    ],
  );
  return out;
}

async function cmdBrainSuggest(cfg, json, csv, flags) {
  let model = null;
  if (existsSync(LOCAL_MODEL_PATH)) {
    try {
      model = JSON.parse(readFileSync(LOCAL_MODEL_PATH, 'utf8'));
    } catch {
      model = null;
    }
  }
  if (!model) {
    const data = await api(cfg, '/api/brain/model').catch(() => null);
    model = data?.model ?? data;
  }
  if (!model?.markov) {
    throw new ApiError(
      'no_model',
      'No trained brain model found (looked in cli/brain-model.json and GET /api/brain/model). Run: poolctl brain train',
    );
  }
  const actions = csv.split(',').map((s) => s.trim()).filter(Boolean);
  if (!actions.length) throw new ApiError('usage', 'brain suggest needs a comma-separated list of past actions.');
  const current = actions[actions.length - 1];
  const suggestions = predictNext(model, current, Number(flags.k || 3));
  const out = { ok: true, current, suggestions };
  if (json) return out;
  if (!suggestions.length) {
    console.log(`No suggestions — "${current}" was never seen in training.`);
  } else {
    printTable(
      suggestions.map((s) => ({ action: s.action, probability: s.probability.toFixed(3), count: s.count })),
      [
        { key: 'action', label: 'NEXT ACTION' },
        { key: 'probability', label: 'PROBABILITY' },
        { key: 'count', label: 'COUNT' },
      ],
    );
  }
  return out;
}

async function cmdBrainAiStatus(cfg, json) {
  const data = await api(cfg, '/api/brain/ai');
  if (json) return { ok: true, ...data };
  console.log(`AI advisor: ${data.enabled ? 'ON' : 'OFF (deterministic brain only)'}`);
  console.log(`Provider:   ${data.provider}`);
  if (data.model) console.log(`Model:      ${data.model}`);
  if (data.baseUrl) console.log(`Base URL:   ${data.baseUrl}`);
  console.log(`API key:    ${data.hasKey ? 'stored (encrypted, never shown)' : 'not set'}`);
  console.log(`Configured: ${data.configured ? 'yes' : 'no'}`);
  return { ok: true, ...data };
}

async function cmdBrainAiConfig(cfg, json, flags) {
  const provider = flags.provider;
  if (provider && provider !== 'ollama' && provider !== 'openai') {
    throw new ApiError('usage', 'brain ai config needs --provider ollama|openai.');
  }
  const body = { enabled: true };
  if (provider) body.provider = provider;
  if (flags.model) body.model = flags.model;
  if (flags['base-url']) body.baseUrl = flags['base-url'];
  // The key goes to the server once, over the local authenticated API; the
  // server stores it AES-256-GCM encrypted and never returns it.
  if (flags['api-key']) body.apiKey = flags['api-key'];
  const data = await api(cfg, '/api/brain/ai/config', { method: 'POST', body });
  if (json) return { ok: true, ...data };
  console.log(`AI advisor: ${data.enabled ? 'ON' : 'OFF'}`);
  console.log(`Provider:   ${data.provider}`);
  if (data.model) console.log(`Model:      ${data.model}`);
  if (data.baseUrl) console.log(`Base URL:   ${data.baseUrl}`);
  console.log(`API key:    ${data.hasKey ? 'stored (encrypted, never shown)' : 'not set'}`);
  return { ok: true, ...data };
}

async function cmdBrainAiTest(cfg, json) {
  const data = await api(cfg, '/api/brain/ai/test', { method: 'POST', body: {} });
  if (!data?.ok) {
    throw new ApiError(
      'ai_test_failed',
      data?.error || 'AI provider test failed.',
      undefined,
    );
  }
  if (json) return { ok: true, ...data };
  console.log(`AI provider OK: ${data.provider} (${data.model}) in ${data.latencyMs} ms`);
  if (data.reply) console.log(`Reply: ${String(data.reply).slice(0, 120)}`);
  return { ok: true, ...data };
}

async function cmdBrainAiOff(cfg, json) {
  const data = await api(cfg, '/api/brain/ai/config', {
    method: 'POST',
    body: { enabled: false },
  });
  if (json) return { ok: true, ...data };
  console.log('AI advisor: OFF (deterministic brain only). Config and key are kept.');
  return { ok: true, ...data };
}

async function cmdBrainInsights(cfg, json) {
  const data = await api(cfg, '/api/brain/insights');
  const out = { ok: true, ...data };
  if (json) return out;
  console.log(`Sessions analysed: ${data.sessionCount ?? 0}`);
  console.log(`Routines detected: ${data.routineCount ?? 0}`);
  for (const r of data.routines || []) {
    console.log(`  - ${String(r.startHour).padStart(2, '0')}:00 ${r.platform || '(local)'} x${r.frequency}`);
  }
  console.log('Top habits:');
  printTable(
    (data.topHabits || []).map((h) => ({
      sequence: h.sequence.join(' -> '),
      support: h.support,
      count: h.count,
    })),
    [
      { key: 'sequence', label: 'SEQUENCE' },
      { key: 'support', label: 'SUPPORT' },
      { key: 'count', label: 'COUNT' },
    ],
  );
  const health = data.predictionHealth;
  console.log(
    health
      ? `Prediction health: hit@1 ${(health.hitRateAt1 * 100).toFixed(1)}%  hit@3 ${(health.hitRateAt3 * 100).toFixed(1)}%  MRR ${health.mrr.toFixed(3)}`
      : 'Prediction health: not evaluated yet (train + self-evaluate in the brain).',
  );
  console.log(`Pending proposals: ${data.pendingProposals ?? 0}`);
  return out;
}

// JS port of brain planner.ts planWorkflowCompletion over the stored
// model's frequent sequences (prefix preferred, subsequence fallback).
function planFromPatterns(patterns, partial) {
  const plans = [];
  for (const p of patterns || []) {
    const seq = p.sequence || [];
    if (!seq.length || !partial.length) continue;
    let consumed = -1;
    let mode = null;
    let quality = 0;
    if (partial.length <= seq.length && partial.every((s, i) => seq[i] === s)) {
      consumed = partial.length;
      mode = 'prefix';
      quality = 1;
    } else {
      let pi = 0;
      let cons = 0;
      for (let i = 0; i < seq.length && pi < partial.length; i++) {
        if (seq[i] === partial[pi]) {
          pi += 1;
          cons = i + 1;
        }
      }
      if (pi === partial.length) {
        consumed = cons;
        mode = 'subsequence';
        quality = cons > 0 ? partial.length / cons : 0;
      }
    }
    if (consumed < 0) continue;
    plans.push({
      workflow: seq,
      source: 'frequent-sequence',
      support: p.support,
      supportRatio: p.supportRatio,
      matchMode: mode,
      matchQuality: quality,
      matchedSteps: consumed,
      completionRatio: seq.length ? consumed / seq.length : 0,
      completionPercent: seq.length ? (consumed / seq.length) * 100 : 0,
      remainingSteps: seq.slice(consumed),
      nextStep: seq[consumed] ?? null,
    });
  }
  const byWorkflow = new Map();
  for (const plan of plans) {
    const key = plan.workflow.join('\u0001');
    const existing = byWorkflow.get(key);
    if (
      !existing ||
      plan.completionRatio > existing.completionRatio ||
      (plan.completionRatio === existing.completionRatio && plan.support > existing.support)
    ) {
      byWorkflow.set(key, plan);
    }
  }
  return [...byWorkflow.values()].sort(
    (a, b) => b.completionRatio - a.completionRatio || b.support - a.support,
  );
}

async function cmdBrainPlan(cfg, json, csv) {
  let model = null;
  if (existsSync(LOCAL_MODEL_PATH)) {
    try {
      model = JSON.parse(readFileSync(LOCAL_MODEL_PATH, 'utf8'));
    } catch {
      model = null;
    }
  }
  if (!model) {
    const data = await api(cfg, '/api/brain/model').catch(() => null);
    model = data?.model ?? data;
  }
  if (!model?.patterns) {
    throw new ApiError(
      'no_model',
      'No trained brain model found (looked in cli/brain-model.json and GET /api/brain/model). Run: poolctl brain train',
    );
  }
  const partial = csv.split(',').map((s) => s.trim()).filter(Boolean);
  if (!partial.length) throw new ApiError('usage', 'brain plan needs a comma-separated list of actions so far.');
  const plans = planFromPatterns(model.patterns, partial);
  const out = { ok: true, partial, plans };
  if (json) return out;
  if (!plans.length) {
    console.log(`No known workflow matches: ${partial.join(' -> ')}`);
  } else {
    printTable(
      plans.map((p) => ({
        workflow: p.workflow.join(' -> '),
        done: `${p.completionPercent.toFixed(0)}%`,
        next: p.nextStep ?? '(complete)',
        remaining: p.remainingSteps.join(' -> '),
      })),
      [
        { key: 'workflow', label: 'WORKFLOW' },
        { key: 'done', label: 'DONE' },
        { key: 'next', label: 'NEXT STEP' },
        { key: 'remaining', label: 'REMAINING' },
      ],
    );
  }
  return out;
}

async function cmdBrainProposalsList(cfg, json) {
  const data = await api(cfg, '/api/brain/proposals');
  const proposals = asArray(data, 'proposals');
  const out = { ok: true, proposals, trust: data?.trust ?? {} };
  if (json) return out;
  printTable(
    proposals.map((p) => ({
      id: p.id,
      kind: p.kind,
      risk: p.risk,
      state: p.state || 'proposed',
      confidence: typeof p.confidence === 'number' ? p.confidence.toFixed(2) : '',
      steps: (p.steps || []).join(' -> '),
    })),
    [
      { key: 'id', label: 'ID' },
      { key: 'kind', label: 'KIND' },
      { key: 'risk', label: 'RISK' },
      { key: 'state', label: 'STATE' },
      { key: 'confidence', label: 'CONF' },
      { key: 'steps', label: 'STEPS' },
    ],
  );
  return out;
}

// Execution journal views — READ-ONLY. Actual macro execution is driven
// by the user's agent through the brain executor library
// (brain/src/executor.ts) with its own ActionDriver; the server only
// stores the journal of record, and poolctl only displays it.
async function cmdBrainExecutionsList(cfg, json) {
  const data = await api(cfg, '/api/brain/executions');
  const executions = asArray(data, 'executions');
  const out = { ok: true, executions };
  if (json) return out;
  printTable(
    executions.map((e) => ({
      id: e.id,
      proposal: e.proposalId,
      status: e.status,
      steps: Array.isArray(e.journal) ? e.journal.length : 0,
      started: e.startedAt || '',
      ended: e.endedAt || '',
    })),
    [
      { key: 'id', label: 'ID' },
      { key: 'proposal', label: 'PROPOSAL' },
      { key: 'status', label: 'STATUS' },
      { key: 'steps', label: 'STEPS' },
      { key: 'started', label: 'STARTED' },
      { key: 'ended', label: 'ENDED' },
    ],
  );
  return out;
}

async function cmdBrainExecutionsShow(cfg, json, id) {
  const data = await api(cfg, `/api/brain/executions/${encodeURIComponent(id)}`);
  const out = { ok: true, ...data };
  if (json) return out;
  console.log(`Execution ${data.id}`);
  console.log(`  Proposal: ${data.proposalId}   Status: ${data.status}   Actor: ${data.actor || ''}`);
  console.log(`  Started: ${data.startedAt || ''}   Ended: ${data.endedAt || '(running)'}`);
  const journal = Array.isArray(data.journal) ? data.journal : [];
  printTable(
    journal.map((s) => ({
      idx: s.stepIndex,
      action: s.action,
      status: s.status,
      attempts: s.attempts,
      detail: s.detail || '',
    })),
    [
      { key: 'idx', label: '#' },
      { key: 'action', label: 'ACTION' },
      { key: 'status', label: 'STATUS' },
      { key: 'attempts', label: 'TRIES' },
      { key: 'detail', label: 'DETAIL' },
    ],
  );
  return out;
}

async function cmdBrainFeedback(cfg, json, id, decisionWord) {
  if (!['approve', 'reject'].includes(decisionWord || '')) {
    throw new ApiError('usage', 'brain feedback needs: poolctl brain feedback <id> approve|reject');
  }
  const data = await api(cfg, `/api/brain/proposals/${encodeURIComponent(id)}/feedback`, {
    method: 'POST',
    body: { decision: decisionWord },
  });
  const out = { ok: true, ...data };
  if (json) return out;
  console.log(
    `Proposal ${id}: ${decisionWord === 'approve' ? 'APPROVED' : 'REJECTED'} (state=${data.proposal?.state}, pattern trust=${data.trust})`,
  );
  return out;
}

// ---------------------------------------------------------------------------
// Brain v5 — workflow library views, sensitivity + forecast
//
// sensitivity/forecast FIRST delegate to the true brain library via
// brain/cli-bridge.mjs (which imports the compiled brain/dist and runs
// the real explain.ts functions). Only when brain/dist is missing or
// the bridge fails do the built-in ports below answer. The JSON
// `implementation` field says which engine answered:
// 'brain-library' | 'cli-port'.
// ---------------------------------------------------------------------------

const BRAIN_BRIDGE_PATH = join(CLI_DIR, '..', 'brain', 'cli-bridge.mjs');
const BRAIN_DIST_EXPLAIN = join(CLI_DIR, '..', 'brain', 'dist', 'explain.js');

/**
 * Run one brain-bridge command ({ command, ...payload } as JSON on
 * stdin). Resolves the parsed { ok: true, ... } stdout object, or null
 * when the bridge is unavailable/fails — callers then fall back to
 * their ports. Never throws.
 */
async function tryBrainBridge(command, payload) {
  if (!existsSync(BRAIN_BRIDGE_PATH) || !existsSync(BRAIN_DIST_EXPLAIN)) return null;
  try {
    const stdout = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [BRAIN_BRIDGE_PATH], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
      timer.unref?.();
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(out);
        else reject(new Error(`brain bridge exited ${code}: ${err.trim()}`));
      });
      child.stdin.end(JSON.stringify({ command, ...payload }));
    });
    const parsed = JSON.parse(stdout);
    return parsed && parsed.ok === true ? parsed : null;
  } catch {
    return null;
  }
}

async function cmdBrainWorkflowsList(cfg, json) {
  const data = await api(cfg, '/api/brain/workflows');
  const library = data?.library ?? null;
  const out = { ok: true, library };
  if (json) return out;
  if (!library || !Array.isArray(library.entries) || library.entries.length === 0) {
    console.log('(no workflow library published yet — train + publish with BrainV5.publishToServer)');
    return out;
  }
  printTable(
    library.entries.map((e) => ({
      id: e.id,
      name: e.name,
      ver: e.versions?.length ? e.versions[e.versions.length - 1].version : 1,
      support: e.support,
      platforms: (e.platforms || []).join(','),
      steps: (e.semanticSteps || []).join(' -> '),
    })),
    [
      { key: 'id', label: 'ID' },
      { key: 'name', label: 'NAME' },
      { key: 'ver', label: 'VER' },
      { key: 'support', label: 'SUPPORT' },
      { key: 'platforms', label: 'PLATFORMS' },
      { key: 'steps', label: 'STEPS' },
    ],
  );
  return out;
}

// Compact port of brain/src/workflowLibrary.ts diffWorkflowVersions:
// LCS-aligned step diff (anchors = LCS pairs; gaps pair removed/added
// positionally as `changed`, leftovers are plain removed/added).
function diffSteps(aSteps, bSteps) {
  const dp = Array.from({ length: aSteps.length + 1 }, () => new Array(bSteps.length + 1).fill(0));
  for (let i = 1; i <= aSteps.length; i++) {
    for (let j = 1; j <= bSteps.length; j++) {
      dp[i][j] = aSteps[i - 1] === bSteps[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  const anchors = [];
  let i = aSteps.length;
  let j = bSteps.length;
  while (i > 0 && j > 0) {
    if (aSteps[i - 1] === bSteps[j - 1]) {
      anchors.push([i - 1, j - 1]);
      i -= 1;
      j -= 1;
    } else if (dp[i - 1][j] >= dp[i][j - 1]) i -= 1;
    else j -= 1;
  }
  anchors.reverse();
  const ops = [];
  let prevA = 0;
  let prevB = 0;
  const emitGap = (aFrom, aTo, bFrom, bTo) => {
    const removed = [];
    for (let x = aFrom; x < aTo; x++) removed.push(x);
    const added = [];
    for (let y = bFrom; y < bTo; y++) added.push(y);
    const paired = Math.min(removed.length, added.length);
    for (let k = 0; k < paired; k++) ops.push({ type: 'changed', aIndex: removed[k], bIndex: added[k], a: aSteps[removed[k]], b: bSteps[added[k]] });
    for (let k = paired; k < removed.length; k++) ops.push({ type: 'removed', aIndex: removed[k], a: aSteps[removed[k]] });
    for (let k = paired; k < added.length; k++) ops.push({ type: 'added', bIndex: added[k], b: bSteps[added[k]] });
  };
  for (const [ai, bi] of anchors) {
    emitGap(prevA, ai, prevB, bi);
    ops.push({ type: 'same', aIndex: ai, bIndex: bi, a: aSteps[ai], b: bSteps[bi] });
    prevA = ai + 1;
    prevB = bi + 1;
  }
  emitGap(prevA, aSteps.length, prevB, bSteps.length);
  return {
    ops,
    added: ops.filter((o) => o.type === 'added').map((o) => o.b),
    removed: ops.filter((o) => o.type === 'removed').map((o) => o.a),
    changed: ops.filter((o) => o.type === 'changed').map((o) => ({ from: o.a, to: o.b })),
    identical: ops.every((o) => o.type === 'same'),
  };
}

async function cmdBrainWorkflowsDiff(cfg, json, id, vA, vB) {
  if (!id || !Number.isFinite(Number(vA)) || !Number.isFinite(Number(vB))) {
    throw new ApiError('usage', 'brain workflows diff needs: poolctl brain workflows diff <id> <vA> <vB>');
  }
  const data = await api(cfg, '/api/brain/workflows');
  const library = data?.library ?? null;
  const entry = library?.entries?.find((e) => e.id === id);
  if (!entry) throw new ApiError('not_found', `workflow not found in the published library: ${id}`);
  const a = entry.versions?.find((v) => v.version === Number(vA));
  const b = entry.versions?.find((v) => v.version === Number(vB));
  if (!a || !b) {
    throw new ApiError('not_found', `workflow ${id} has versions ${(entry.versions || []).map((v) => v.version).join(', ') || '(none)'} — no v${!a ? vA : vB}`);
  }
  const diff = diffSteps(a.steps || [], b.steps || []);
  const out = { ok: true, entryId: id, fromVersion: Number(vA), toVersion: Number(vB), ...diff };
  if (json) return out;
  console.log(`Workflow ${id} (${entry.name}): v${vA} -> v${vB}${diff.identical ? ' — identical' : ''}`);
  for (const op of diff.ops) {
    if (op.type === 'same') console.log(`  = ${op.a}`);
    else if (op.type === 'added') console.log(`  + ${op.b}`);
    else if (op.type === 'removed') console.log(`  - ${op.a}`);
    else console.log(`  ~ ${op.a}  ->  ${op.b}`);
  }
  return out;
}

// Stored algorithm runs, normalized to { params, score, timestamp }.
// Score convention: outputs.score, else metrics.score, else
// outputs.value / metrics.value — a finite number is required.
async function fetchStoredRuns(cfg, algorithmId) {
  const qs = algorithmId ? `?algorithm=${encodeURIComponent(algorithmId)}&limit=1000` : '?limit=1000';
  const rows = asArray(await api(cfg, `/api/algorithms/runs${qs}`));
  return rows.map((r) => {
    const outputs = r.outputs && typeof r.outputs === 'object' ? r.outputs : {};
    const metrics = r.metrics && typeof r.metrics === 'object' ? r.metrics : {};
    const score = [outputs.score, metrics.score, outputs.value, metrics.value].find(
      (v) => typeof v === 'number' && Number.isFinite(v),
    );
    return {
      params: r.inputs && typeof r.inputs === 'object' ? r.inputs : {},
      score: score ?? null,
      timestamp: r.created_at ? Date.parse(r.created_at) : undefined,
    };
  });
}

function insufficientRuns(what, total, usable) {
  return new ApiError(
    'insufficient_data',
    `${what} needs stored runs with parameter inputs and a numeric score (outputs.score or metrics.score); found ${total} run(s), ${usable} usable. Record runs with inputs via POST /api/algorithms/runs.`,
  );
}

// FALLBACK port of the tornado half of brain explain.ts oneAtATime,
// using a plain inverse-distance-weighted surrogate (the brain
// library's sensitivity() uses its local-polynomial surrogate —
// rankings agree on influential parameters; absolute swings are port
// approximations). Used only when the brain bridge is unavailable.
function tornadoPort(runs, space) {
  const norm = {};
  for (const s of space) {
    if (s.type === 'number') {
      const vals = runs.map((r) => Number(r.params[s.name])).filter(Number.isFinite);
      norm[s.name] = { min: Math.min(...vals), max: Math.max(...vals) };
    }
  }
  const dist = (a, b) => {
    let d = 0;
    for (const s of space) {
      if (s.type === 'number') {
        const range = norm[s.name].max - norm[s.name].min || 1;
        const dd = (Number(a[s.name]) - Number(b[s.name])) / range;
        d += dd * dd;
      } else if (String(a[s.name]) !== String(b[s.name])) d += 1;
    }
    return Math.sqrt(d);
  };
  const predict = (params) => {
    let sw = 0;
    let sv = 0;
    for (const r of runs) {
      const d = dist(params, r.params);
      if (d < 1e-9) return r.score;
      const w = 1 / (d * d);
      sw += w;
      sv += w * r.score;
    }
    return sv / sw;
  };
  const base = { ...runs.reduce((a, b) => (b.score > a.score ? b : a)).params };
  const ranking = space.map((s) => {
    const values =
      s.type === 'number'
        ? Array.from({ length: 9 }, (_, i) => norm[s.name].min + ((norm[s.name].max - norm[s.name].min) * i) / 8)
        : [...new Set(runs.map((r) => r.params[s.name]))];
    const preds = values.map((v) => predict({ ...base, [s.name]: v }));
    return {
      param: s.name,
      swing: Math.max(...preds) - Math.min(...preds),
      minPredicted: Math.min(...preds),
      maxPredicted: Math.max(...preds),
    };
  });
  ranking.sort((a, b) => b.swing - a.swing);
  return { baseParams: base, basePredicted: predict(base), ranking };
}

async function cmdBrainSensitivity(cfg, json, algorithmId) {
  const all = await fetchStoredRuns(cfg, algorithmId);
  const runs = all.filter(
    (r) => r.score !== null && r.params && Object.keys(r.params).length > 0,
  );
  if (runs.length === 0) throw insufficientRuns('brain sensitivity', all.length, 0);
  const keys = [...new Set(runs.flatMap((r) => Object.keys(r.params)))];
  const space = keys.map((name) => {
    const vals = runs.map((r) => r.params[name]).filter((v) => v !== undefined);
    return vals.every((v) => typeof v === 'number')
      ? { name, type: 'number' }
      : { name, type: 'categorical' };
  });
  // Preferred engine: the true brain library via brain/cli-bridge.mjs.
  const bridged = await tryBrainBridge('sensitivity', { runs, space });
  const engine = bridged ? 'brain-library' : 'cli-port';
  const tornado = bridged ? bridged.tornado : tornadoPort(runs, space);
  const out = {
    ok: true,
    algorithm: algorithmId ?? null,
    runsUsed: runs.length,
    ...tornado,
    ...(bridged ? { morris: bridged.morris, interactions: bridged.interactions } : {}),
    implementation: engine,
  };
  if (json) return out;
  console.log(
    `Sensitivity over ${runs.length} stored run(s)${algorithmId ? ` of ${algorithmId}` : ''} (${engine === 'brain-library' ? 'brain library' : 'IDW port'}):`,
  );
  printTable(
    tornado.ranking.map((e) => ({
      param: e.param,
      swing: e.swing.toFixed(3),
      min: e.minPredicted.toFixed(3),
      max: e.maxPredicted.toFixed(3),
    })),
    [
      { key: 'param', label: 'PARAM' },
      { key: 'swing', label: 'SWING' },
      { key: 'min', label: 'MIN PRED' },
      { key: 'max', label: 'MAX PRED' },
    ],
  );
  return out;
}

// FALLBACK port of brain explain.ts forecastRuns (Theil–Sen trend +
// MAD prediction intervals). The port fits the recent window only —
// the library version additionally forecasts on the last change-point
// segment when one is detected. Used only when the brain bridge is
// unavailable.
function forecastPort(scores, horizon) {
  const ys = scores.slice(-24);
  const w = ys.length;
  const slopes = [];
  for (let i = 0; i < w; i++) for (let j = i + 1; j < w; j++) slopes.push((ys[j] - ys[i]) / (j - i));
  const median = (xs) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  };
  const slope = slopes.length ? median(slopes) : 0;
  const intercept = median(ys.map((y, t) => y - slope * t));
  const level = intercept + slope * (w - 1);
  const residuals = ys.map((y, t) => y - (intercept + slope * t));
  const mad = median(residuals.map((r) => Math.abs(r - median(residuals))));
  let sigma = 1.4826 * mad;
  if (sigma === 0) {
    const m = residuals.reduce((a, b) => a + b, 0) / residuals.length;
    sigma = Math.sqrt(residuals.reduce((a, b) => a + (b - m) ** 2, 0) / residuals.length);
  }
  const best = Math.max(...scores);
  const forecasts = [];
  for (let step = 1; step <= horizon; step++) {
    const point = level + slope * step;
    forecasts.push({
      step,
      point,
      lower80: point - 1.2815515655446004 * sigma * Math.sqrt(step),
      upper80: point + 1.2815515655446004 * sigma * Math.sqrt(step),
      lower95: point - 1.959963984540054 * sigma * Math.sqrt(step),
      upper95: point + 1.959963984540054 * sigma * Math.sqrt(step),
      probBeatBest: residuals.length
        ? residuals.filter((r) => point + r > best).length / residuals.length
        : 0,
    });
  }
  return { forecasts, slopePerStep: slope, level, sigma, bestSoFar: best, basedOnPoints: w };
}

async function cmdBrainForecast(cfg, json, algorithmId, flags) {
  const horizon = Math.max(1, Math.floor(Number(flags.horizon ?? 5)) || 5);
  const all = await fetchStoredRuns(cfg, algorithmId);
  const usable = all
    .filter((r) => r.score !== null)
    .sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
  if (usable.length < 2) throw insufficientRuns('brain forecast', all.length, usable.length);
  // Preferred engine: the true brain library via brain/cli-bridge.mjs
  // (real forecastRuns — including last-segment-only fitting after a
  // change point). The port below is the fallback.
  const bridged = await tryBrainBridge('forecast', { runs: usable, horizon });
  const engine = bridged ? 'brain-library' : 'cli-port';
  const result = bridged ? bridged.forecast : forecastPort(usable.map((r) => r.score), horizon);
  const out = {
    ok: true,
    algorithm: algorithmId ?? null,
    ...result,
    implementation: engine,
  };
  if (json) return out;
  console.log(
    `Forecast over ${result.basedOnPoints} run(s)${algorithmId ? ` of ${algorithmId}` : ''} (${engine === 'brain-library' ? 'brain library' : 'port'}): slope ${result.slopePerStep.toFixed(3)}/run, best so far ${result.bestSoFar}`,
  );
  printTable(
    result.forecasts.map((f) => ({
      step: `+${f.step}`,
      point: f.point.toFixed(3),
      pi95: `${f.lower95.toFixed(3)} .. ${f.upper95.toFixed(3)}`,
      beat: `${(f.probBeatBest * 100).toFixed(0)}%`,
    })),
    [
      { key: 'step', label: 'STEP' },
      { key: 'point', label: 'POINT' },
      { key: 'pi95', label: '95% PI' },
      { key: 'beat', label: 'P(BEAT BEST)' },
    ],
  );
  return out;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const USAGE = `poolctl — Account Pool console control

Usage:
  poolctl status
  poolctl accounts list [--platform <id>] [--status <s>]
  poolctl accounts show <id>
  poolctl open <id>            Ask the backend to open/launch an account session
  poolctl check <id>           Ask the backend to re-check an account's status
  poolctl recordings list
  poolctl patterns list
  poolctl runs list
  poolctl brain train          Train the local brain on recorded traces
  poolctl brain suggest "<action,action,...>" [--k 3]
  poolctl brain ai status      Show the optional AI advisor config (never the key)
  poolctl brain ai config --provider ollama|openai --model <m> --base-url <u> [--api-key <k>]
  poolctl brain ai test        Ping the configured AI provider
  poolctl brain ai off         Disable the AI advisor (config/key kept)
  poolctl brain insights       Brain v3 aggregate: habits, routines, health, drift, proposals
  poolctl brain plan "<action,action,...>"   Plan completion of the workflow in progress
  poolctl brain proposals list List decision-layer proposals (macro/completion)
  poolctl brain feedback <id> approve|reject   Record a verdict (updates pattern trust)
  poolctl brain executions list   List macro execution runs (journal of record, read-only)
  poolctl brain executions show <id>   Show one execution run with its step journal
  poolctl brain workflows list   List the published semantic workflow library (Brain v5)
  poolctl brain workflows diff <id> <vA> <vB>   Step-level diff between two workflow versions
  poolctl server backup        Snapshot the whole DB into data/backups/ (VACUUM INTO)
  poolctl server backups       List DB backups on the server
  poolctl server restore <name>   Restore the DB from a backup (safety backup taken first;
                               refused while execution runs / recordings are in flight)
  poolctl brain sensitivity [algorithm]   Tornado sensitivity over stored runs (brain library via bridge; IDW port fallback)
  poolctl brain forecast [algorithm] [--horizon 5]   Score forecast with 95% intervals (brain library via bridge; port fallback)
                               (Execution itself is driven by the user's agent via
                                brain/src/executor.ts — poolctl never executes macros.)

Global:
  --json                       Stable machine-readable output (see cli/README.md)

Config: ACCOUNT_POOL_TOKEN env or ~/.account-pool-cli.json {"token","baseUrl"}
        ACCOUNT_POOL_URL env overrides the base URL (default ${DEFAULT_BASE_URL})`;

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') flags.json = true;
    else if (a.startsWith('--')) flags[a.slice(2)] = argv[++i];
    else positional.push(a);
  }
  return { flags, positional };
}

async function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  const json = !!flags.json;
  const cfg = loadConfig();
  const [cmd, sub, arg] = positional;

  try {
    let out;
    if (cmd === 'status') out = await cmdStatus(cfg, json);
    else if (cmd === 'accounts' && sub === 'list') out = await cmdAccountsList(cfg, json, flags);
    else if (cmd === 'accounts' && sub === 'show' && arg) out = await cmdAccountsShow(cfg, json, arg);
    else if (cmd === 'open' && sub) out = await cmdOpen(cfg, json, sub);
    else if (cmd === 'check' && sub) out = await cmdCheck(cfg, json, sub);
    else if (cmd === 'recordings' && sub === 'list') out = await cmdRecordingsList(cfg, json);
    else if (cmd === 'patterns' && sub === 'list') out = await cmdPatternsList(cfg, json);
    else if (cmd === 'runs' && sub === 'list') out = await cmdRunsList(cfg, json);
    else if (cmd === 'brain' && sub === 'train') out = await cmdBrainTrain(cfg, json);
    else if (cmd === 'brain' && sub === 'suggest' && arg) out = await cmdBrainSuggest(cfg, json, arg, flags);
    else if (cmd === 'brain' && sub === 'ai' && arg === 'status') out = await cmdBrainAiStatus(cfg, json);
    else if (cmd === 'brain' && sub === 'ai' && arg === 'config') out = await cmdBrainAiConfig(cfg, json, flags);
    else if (cmd === 'brain' && sub === 'ai' && arg === 'test') out = await cmdBrainAiTest(cfg, json);
    else if (cmd === 'brain' && sub === 'ai' && arg === 'off') out = await cmdBrainAiOff(cfg, json);
    else if (cmd === 'brain' && sub === 'insights') out = await cmdBrainInsights(cfg, json);
    else if (cmd === 'brain' && sub === 'plan' && arg) out = await cmdBrainPlan(cfg, json, arg);
    else if (cmd === 'brain' && sub === 'proposals' && arg === 'list') out = await cmdBrainProposalsList(cfg, json);
    else if (cmd === 'brain' && sub === 'feedback' && arg) out = await cmdBrainFeedback(cfg, json, arg, positional[3]);
    else if (cmd === 'brain' && sub === 'executions' && arg === 'list') out = await cmdBrainExecutionsList(cfg, json);
    else if (cmd === 'brain' && sub === 'executions' && arg === 'show' && positional[3]) out = await cmdBrainExecutionsShow(cfg, json, positional[3]);
    else if (cmd === 'brain' && sub === 'workflows' && arg === 'list') out = await cmdBrainWorkflowsList(cfg, json);
    else if (cmd === 'brain' && sub === 'workflows' && arg === 'diff') out = await cmdBrainWorkflowsDiff(cfg, json, positional[3], positional[4], positional[5]);
    else if (cmd === 'server' && sub === 'backup') out = await cmdServerBackup(cfg, json);
    else if (cmd === 'server' && sub === 'backups') out = await cmdServerBackups(cfg, json);
    else if (cmd === 'server' && sub === 'restore' && arg) out = await cmdServerRestore(cfg, json, arg);
    else if (cmd === 'brain' && sub === 'sensitivity') out = await cmdBrainSensitivity(cfg, json, arg);
    else if (cmd === 'brain' && sub === 'forecast') out = await cmdBrainForecast(cfg, json, arg, flags);
    else {
      console.error(USAGE);
      process.exit(2);
    }
    if (json && out !== undefined) console.log(JSON.stringify(out, null, 2));
  } catch (err) {
    if (json) {
      console.log(
        JSON.stringify(
          { ok: false, error: { code: err.code || 'error', message: err.message, ...(err.status ? { status: err.status } : {}) } },
          null,
          2,
        ),
      );
    } else {
      console.error(`Error: ${err.message}`);
    }
    process.exit(1);
  }
}

main();
