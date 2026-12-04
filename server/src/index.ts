/**
 * Account Pool — self-hosted backend API.
 *
 * Plain node:http (zero runtime dependencies) + node:sqlite.
 * Control surface for the web app, the Chrome extension and console agents:
 * REST (JSON) + SSE live event stream. Token auth on everything but /api/health.
 *
 * Port: env PORT, default 47831. DB: server/data/account-pool.db (one file).
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { appendAudit, DATA_DIR, getDb, nowIso, stmt } from './db.js';
import { decryptSecret, encryptSecret, generateApiToken, hashToken } from './crypto.js';
import {
  aiChat,
  aiEnhance,
  aiIsConfigured,
  aiStatus,
  clearAIKey,
  loadAIConfig,
  mergeEnhancement,
  saveAIConfig,
  saveAIKey,
  type AIConfig,
  type EnhanceInput,
  type EnhancePattern,
  type EnhanceSuggestion,
} from './ai.js';

const PORT = Number(process.env.PORT || 47831);
const PLATFORMS = ['google-workspace', 'facebook', 'instagram', 'tiktok', 'x', 'telegram'] as const;
type PlatformId = (typeof PLATFORMS)[number];

const PLATFORM_HOME: Record<PlatformId, string> = {
  'google-workspace': 'https://workspace.google.com/',
  facebook: 'https://www.facebook.com/',
  instagram: 'https://www.instagram.com/',
  tiktok: 'https://www.tiktok.com/',
  x: 'https://x.com/',
  telegram: 'https://web.telegram.org/',
};

/* ---------------- auth ---------------- */

function ensureBootstrapToken(): void {
  const row = stmt('SELECT COUNT(*) AS n FROM api_tokens').get() as { n: number };
  if (row.n > 0) return;
  const token = generateApiToken();
  stmt('INSERT INTO api_tokens (name, token_hash, created_at) VALUES (?, ?, ?)').run(
    'bootstrap',
    hashToken(token),
    nowIso(),
  );
  // Printed exactly once — only the SHA-256 hash is kept in the database.
  console.log('\n============================================================');
  console.log('  Account Pool API token (shown ONCE — save it now):');
  console.log('  ' + token);
  console.log('  Use it as:  Authorization: Bearer <token>');
  console.log('============================================================\n');
}

function isAuthorized(req: IncomingMessage): boolean {
  const header = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(header);
  if (!m) return false;
  const row = stmt('SELECT id FROM api_tokens WHERE token_hash = ?').get(hashToken(m[1].trim())) as
    | { id: number }
    | undefined;
  if (!row) return false;
  stmt('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(nowIso(), row.id);
  return true;
}

/* ---------------- SSE ---------------- */

const sseClients = new Set<ServerResponse>();
export function broadcast(event: string, data: unknown): void {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(frame);
    } catch {
      sseClients.delete(res);
    }
  }
}

/* ---------------- helpers ---------------- */

function corsOrigin(req: IncomingMessage): string | null {
  const origin = req.headers.origin;
  if (!origin) return null;
  if (origin.startsWith('chrome-extension://')) return origin;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin;
  return null;
}

function sendJson(res: ServerResponse, code: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > 10 * 1024 * 1024) reject(new Error('body too large'));
      else chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text) as Record<string, unknown>);
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function readRawBody(req: IncomingMessage, maxBytes = 256 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > maxBytes) reject(new Error('body too large'));
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * Normalize one recorded event into the server's { at, type, payload } shape.
 * Accepts the server shape as-is, and the extension recorder's shape
 * { t (ms offset from session start), kind, element/field/... }.
 */
function normalizeTraceEvent(
  e: Record<string, unknown>,
  sessionStartedAt: string,
): { at: string; type: string; payload: Record<string, unknown> } {
  const type = String(e.type || e.kind || 'event');
  let at: string;
  if (typeof e.at === 'string' && e.at) at = e.at;
  else if (typeof e.t === 'number' && Number.isFinite(e.t)) {
    const base = Date.parse(sessionStartedAt);
    at = Number.isFinite(base) ? new Date(base + e.t).toISOString() : nowIso();
  } else if (typeof e.timestamp === 'number' && Number.isFinite(e.timestamp)) at = new Date(e.timestamp).toISOString();
  else at = nowIso();
  let payload: Record<string, unknown>;
  if (e.payload && typeof e.payload === 'object' && !Array.isArray(e.payload)) {
    payload = { ...(e.payload as Record<string, unknown>) };
  } else {
    payload = {};
    for (const [k, v] of Object.entries(e)) {
      if (k === 't' || k === 'kind' || k === 'at' || k === 'type' || k === 'payload' || k === 'timestamp') continue;
      payload[k] = v;
    }
  }
  return { at, type, payload };
}

/** Derive a brain-friendly target descriptor from a stored trace payload. */
function traceTarget(payload: Record<string, unknown>): string | undefined {
  if (typeof payload.target === 'string' && payload.target) return payload.target;
  const el = payload.element as Record<string, unknown> | undefined;
  if (el && typeof el === 'object') {
    if (typeof el.selector === 'string' && el.selector) return el.selector;
    const tag = typeof el.tag === 'string' ? el.tag : '';
    if (tag) return el.id ? `${tag}#${el.id}` : el.name ? `${tag}[name="${el.name}"]` : tag;
  }
  const f = payload.field as Record<string, unknown> | undefined;
  if (f && typeof f === 'object') {
    const tag = typeof f.tag === 'string' ? f.tag : 'input';
    if (f.id) return `${tag}#${f.id}`;
    if (f.name) return `${tag}[name="${f.name}"]`;
    return tag;
  }
  return undefined;
}

/**
 * Brain action key for a stored trace row: `type@target`, where target is
 * the traceTarget() descriptor, falling back to the payload URL's host.
 * Minimal port of brain/src/patterns.ts actionKey() — the server keeps
 * its own small ports of brain logic (see ai.ts) instead of importing the
 * brain package; the brain package remains the canonical implementation.
 */
function traceActionKey(type: string, payload: Record<string, unknown>): string {
  let target = traceTarget(payload);
  if (!target && typeof payload.url === 'string' && payload.url) {
    try {
      target = new URL(payload.url).host || undefined;
    } catch {
      target = payload.url;
    }
  }
  return target ? `${type}@${target}` : type;
}

function actorOf(req: IncomingMessage): string {
  const a = req.headers['x-pool-actor'];
  return typeof a === 'string' && a ? a.slice(0, 40) : 'api';
}

function accountRowToJson(r: Record<string, unknown>): Record<string, unknown> {
  return {
    id: r.id,
    platformId: r.platform_id,
    label: r.label,
    handle: r.handle ?? undefined,
    externalId: r.external_id ?? undefined,
    purpose: r.purpose ?? undefined,
    tags: JSON.parse(String(r.tags || '[]')),
    status: r.status,
    connectionMethod: r.connection_method,
    connectedAt: r.connected_at ?? undefined,
    lastCheckedAt: r.last_checked_at ?? undefined,
    lastError: r.last_error ?? undefined,
    grantedScopes: JSON.parse(String(r.granted_scopes || '[]')),
    archived: r.archived === 1,
    metadata: JSON.parse(String(r.metadata || '{}')),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const ACCOUNT_COLUMNS: Record<string, string> = {
  label: 'label',
  handle: 'handle',
  externalId: 'external_id',
  purpose: 'purpose',
  status: 'status',
  connectionMethod: 'connection_method',
  connectedAt: 'connected_at',
  lastCheckedAt: 'last_checked_at',
  lastError: 'last_error',
};

/* ---------------- server ---------------- */

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const origin = corsOrigin(req);
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Pool-Actor, X-Chunk-Index');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  try {
    if (path === '/api/health' && req.method === 'GET') {
      getDb();
      return sendJson(res, 200, { ok: true, service: 'account-pool', db: 'sqlite (own file)', time: nowIso() });
    }

    if (!isAuthorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    const actor = actorOf(req);

    /* ---- SSE live stream ---- */
    if (path === '/api/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`event: ready\ndata: ${JSON.stringify({ time: nowIso() })}\n\n`);
      sseClients.add(res);
      const ping = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(ping);
        }
      }, 25000);
      req.on('close', () => {
        clearInterval(ping);
        sseClients.delete(res);
      });
      return;
    }

    /* ---- platforms ---- */
    if (path === '/api/platforms' && req.method === 'GET') {
      const creds = stmt('SELECT platform_id, updated_at FROM platform_credentials').all() as {
        platform_id: string;
        updated_at: string;
      }[];
      const configured = new Map(creds.map((c) => [c.platform_id, c.updated_at]));
      const counts = stmt(
        'SELECT platform_id, COUNT(*) AS n FROM accounts WHERE archived = 0 GROUP BY platform_id',
      ).all() as { platform_id: string; n: number }[];
      const countMap = new Map(counts.map((c) => [c.platform_id, c.n]));
      return sendJson(
        res,
        200,
        PLATFORMS.map((id) => ({
          id,
          homeUrl: PLATFORM_HOME[id],
          credentialsConfigured: configured.has(id),
          credentialsUpdatedAt: configured.get(id) ?? null,
          accountCount: countMap.get(id) ?? 0,
        })),
      );
    }

    const credMatch = /^\/api\/platforms\/([^/]+)\/credentials$/.exec(path);
    if (credMatch) {
      const platformId = decodeURIComponent(credMatch[1]);
      if (!PLATFORMS.includes(platformId as PlatformId))
        return sendJson(res, 400, { error: 'unknown platform' });
      if (req.method === 'GET') {
        const row = stmt('SELECT updated_at FROM platform_credentials WHERE platform_id = ?').get(platformId) as
          | { updated_at: string }
          | undefined;
        // Never return values — only whether credentials exist.
        return sendJson(res, 200, { platformId, configured: !!row, updatedAt: row?.updated_at ?? null });
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        const values = (body.values ?? body) as Record<string, unknown>;
        const ciphertext = encryptSecret(JSON.stringify(values));
        stmt(
          `INSERT INTO platform_credentials (platform_id, ciphertext, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(platform_id) DO UPDATE SET ciphertext = excluded.ciphertext, updated_at = excluded.updated_at`,
        ).run(platformId, ciphertext, nowIso());
        appendAudit(actor, 'credentials.updated', platformId, { fields: Object.keys(values) });
        broadcast('credentials.updated', { platformId });
        return sendJson(res, 200, { ok: true, platformId, stored: 'aes-256-gcm ciphertext' });
      }
    }

    /* ---- accounts ---- */
    if (path === '/api/accounts' && req.method === 'GET') {
      const where: string[] = [];
      const params: unknown[] = [];
      if (url.searchParams.get('includeArchived') !== '1') where.push('archived = 0');
      if (url.searchParams.get('platform')) {
        where.push('platform_id = ?');
        params.push(url.searchParams.get('platform'));
      }
      if (url.searchParams.get('status')) {
        where.push('status = ?');
        params.push(url.searchParams.get('status'));
      }
      const sql = 'SELECT * FROM accounts' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY created_at';
      const rows = stmt(sql).all(...(params as never[])) as Record<string, unknown>[];
      return sendJson(res, 200, rows.map(accountRowToJson));
    }

    if (path === '/api/accounts' && req.method === 'POST') {
      const body = await readBody(req);
      const platformId = String(body.platformId || '');
      if (!PLATFORMS.includes(platformId as PlatformId))
        return sendJson(res, 400, { error: 'platformId must be one of ' + PLATFORMS.join(', ') });
      if (!body.label) return sendJson(res, 400, { error: 'label is required' });
      const t = nowIso();
      const id = randomUUID();
      stmt(
        `INSERT INTO accounts (id, platform_id, label, handle, external_id, purpose, tags, status,
           connection_method, connected_at, granted_scopes, metadata, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        platformId,
        String(body.label),
        (body.handle as string) ?? null,
        (body.externalId as string) ?? null,
        (body.purpose as string) ?? null,
        JSON.stringify(body.tags ?? []),
        String(body.status ?? 'pending'),
        String(body.connectionMethod ?? 'manual'),
        (body.connectedAt as string) ?? null,
        JSON.stringify(body.grantedScopes ?? []),
        JSON.stringify(body.metadata ?? {}),
        t,
        t,
      );
      const row = stmt('SELECT * FROM accounts WHERE id = ?').get(id) as Record<string, unknown>;
      appendAudit(actor, 'account.added', id, { platformId });
      broadcast('account.added', accountRowToJson(row));
      return sendJson(res, 201, accountRowToJson(row));
    }

    const accountMatch = /^\/api\/accounts\/([^/]+)$/.exec(path);
    if (accountMatch && req.method === 'GET') {
      const row = stmt('SELECT * FROM accounts WHERE id = ?').get(accountMatch[1]) as
        | Record<string, unknown>
        | undefined;
      if (!row) return sendJson(res, 404, { error: 'account not found' });
      return sendJson(res, 200, accountRowToJson(row));
    }
    if (accountMatch && req.method === 'PATCH') {
      const id = accountMatch[1];
      const existing = stmt('SELECT id FROM accounts WHERE id = ?').get(id);
      if (!existing) return sendJson(res, 404, { error: 'account not found' });
      const body = await readBody(req);
      const sets: string[] = [];
      const params: unknown[] = [];
      for (const [key, col] of Object.entries(ACCOUNT_COLUMNS)) {
        if (key in body) {
          sets.push(`${col} = ?`);
          params.push((body[key] as string) ?? null);
        }
      }
      if ('tags' in body) {
        sets.push('tags = ?');
        params.push(JSON.stringify(body.tags ?? []));
      }
      if ('grantedScopes' in body) {
        sets.push('granted_scopes = ?');
        params.push(JSON.stringify(body.grantedScopes ?? []));
      }
      if ('metadata' in body) {
        sets.push('metadata = ?');
        params.push(JSON.stringify(body.metadata ?? {}));
      }
      if ('archived' in body) {
        sets.push('archived = ?');
        params.push(body.archived ? 1 : 0);
      }
      if (!sets.length) return sendJson(res, 400, { error: 'no updatable fields' });
      sets.push('updated_at = ?');
      params.push(nowIso(), id);
      stmt(`UPDATE accounts SET ${sets.join(', ')} WHERE id = ?`).run(...(params as never[]));
      const row = stmt('SELECT * FROM accounts WHERE id = ?').get(id) as Record<string, unknown>;
      appendAudit(actor, 'account.updated', id, { fields: Object.keys(body) });
      broadcast('account.updated', accountRowToJson(row));
      return sendJson(res, 200, accountRowToJson(row));
    }

    const archiveMatch = /^\/api\/accounts\/([^/]+)\/archive$/.exec(path);
    if (archiveMatch && req.method === 'POST') {
      const id = archiveMatch[1];
      const info = stmt('UPDATE accounts SET archived = 1, updated_at = ? WHERE id = ?').run(nowIso(), id) as {
        changes: number;
      };
      if (!info.changes) return sendJson(res, 404, { error: 'account not found' });
      appendAudit(actor, 'account.archived', id);
      broadcast('account.archived', { id });
      return sendJson(res, 200, { ok: true, id, archived: true });
    }

    const statusMatch = /^\/api\/accounts\/([^/]+)\/status-check$/.exec(path);
    if (statusMatch && req.method === 'POST') {
      const id = statusMatch[1];
      const row = stmt('SELECT * FROM accounts WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      if (!row) return sendJson(res, 404, { error: 'account not found' });
      // The server itself holds no live platform session; it stamps the check
      // time and keeps the last known status. Real verification happens in the
      // browser/extension (which holds the session) and is PATCHed back here.
      stmt('UPDATE accounts SET last_checked_at = ?, updated_at = ? WHERE id = ?').run(nowIso(), nowIso(), id);
      const updated = stmt('SELECT * FROM accounts WHERE id = ?').get(id) as Record<string, unknown>;
      appendAudit(actor, 'account.status_checked', id, { status: updated.status });
      broadcast('account.status_checked', accountRowToJson(updated));
      return sendJson(res, 200, accountRowToJson(updated));
    }

    /* ---- control: launch info for browser / extension ---- */
    if (path === '/api/control/open' && req.method === 'POST') {
      const body = await readBody(req);
      const id = String(body.accountId || '');
      const row = stmt('SELECT * FROM accounts WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      if (!row) return sendJson(res, 404, { error: 'account not found' });
      const account = accountRowToJson(row);
      appendAudit(actor, 'control.open', id, { platformId: row.platform_id });
      broadcast('control.open', { id });
      const homeUrl = PLATFORM_HOME[row.platform_id as PlatformId];
      return sendJson(res, 200, {
        accountId: id,
        platformId: row.platform_id,
        label: row.label,
        handle: row.handle ?? null,
        url: homeUrl,
        launchUrl: homeUrl,
        connectionMethod: row.connection_method,
        status: row.status,
        note: 'Open this URL in the browser profile/session that owns the account; the extension attaches to that tab.',
      });
    }

    /* Alias of POST /api/accounts/:id/status-check with body { accountId } —
       the shape the CLI (`poolctl check`) and the extension both call. */
    if (path === '/api/control/check' && req.method === 'POST') {
      const body = await readBody(req);
      const id = String(body.accountId || body.id || '');
      const row = stmt('SELECT * FROM accounts WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      if (!row) return sendJson(res, 404, { error: 'account not found' });
      stmt('UPDATE accounts SET last_checked_at = ?, updated_at = ? WHERE id = ?').run(nowIso(), nowIso(), id);
      const updated = stmt('SELECT * FROM accounts WHERE id = ?').get(id) as Record<string, unknown>;
      appendAudit(actor, 'account.status_checked', id, { status: updated.status, via: 'control/check' });
      broadcast('account.status_checked', accountRowToJson(updated));
      return sendJson(res, 200, { ...accountRowToJson(updated), checkedAt: updated.last_checked_at });
    }

    /* ---- audit ---- */
    if (path === '/api/audit' && req.method === 'GET') {
      const limit = Math.min(Number(url.searchParams.get('limit') || 100), 1000);
      const rows = stmt('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit) as Record<string, unknown>[];
      return sendJson(
        res,
        200,
        rows.map((r) => ({ ...r, metadata: JSON.parse(String(r.metadata || '{}')) })),
      );
    }

    /* ---- recordings + traces (opt-in operation recording) ---- */
    if (path === '/api/recordings' && req.method === 'GET') {
      const rows = stmt(
        `SELECT s.*, (SELECT COUNT(*) FROM action_traces t WHERE t.session_id = s.id) AS trace_count
         FROM recording_sessions s ORDER BY s.created_at DESC`,
      ).all() as Record<string, unknown>[];
      return sendJson(
        res,
        200,
        rows.map((r) => {
          let metadata: unknown = {};
          try {
            metadata = JSON.parse(String(r.metadata || '{}'));
          } catch {
            metadata = {};
          }
          return { ...r, metadata };
        }),
      );
    }
    if (path === '/api/recordings' && req.method === 'POST') {
      const body = await readBody(req);
      const id = randomUUID();
      const t = nowIso();
      // The extension sends { title, tabUrl }; older callers send { label }.
      const label = (body.title as string) ?? (body.label as string) ?? null;
      const metadata: Record<string, unknown> = {
        ...((body.metadata as Record<string, unknown>) ?? {}),
      };
      if (body.tabUrl) metadata.tabUrl = body.tabUrl;
      if (body.url && !metadata.tabUrl) metadata.tabUrl = body.url;
      const startedAt = (body.startedAt as string) ?? t;
      stmt(
        'INSERT INTO recording_sessions (id, label, started_at, created_at, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run(id, label, startedAt, t, JSON.stringify(metadata));
      appendAudit(actor, 'recording.started', id);
      broadcast('recording.started', { id });
      return sendJson(res, 201, { id, label, startedAt, metadata });
    }
    const tracesMatch = /^\/api\/recordings\/([^/]+)\/traces$/.exec(path);
    if (tracesMatch && req.method === 'POST') {
      const sessionId = tracesMatch[1];
      const session = stmt('SELECT id, started_at FROM recording_sessions WHERE id = ?').get(sessionId) as
        | { id: string; started_at: string }
        | undefined;
      if (!session) return sendJson(res, 404, { error: 'recording session not found' });
      const body = await readBody(req);
      // Accept { traces: [...] } (extension), { events: [...] } (server shape),
      // or a bare array body.
      const rawEvents: Record<string, unknown>[] = Array.isArray(body)
        ? (body as unknown as Record<string, unknown>[])
        : Array.isArray(body.traces)
          ? (body.traces as Record<string, unknown>[])
          : Array.isArray(body.events)
            ? (body.events as Record<string, unknown>[])
            : [];
      const events = rawEvents.map((e) => normalizeTraceEvent(e, session.started_at));
      const insert = stmt('INSERT INTO action_traces (session_id, at, type, payload) VALUES (?, ?, ?, ?)');
      getDb().exec('BEGIN');
      try {
        for (const e of events) {
          insert.run(sessionId, e.at, e.type, JSON.stringify(e.payload));
        }
        getDb().exec('COMMIT');
      } catch (err) {
        getDb().exec('ROLLBACK');
        throw err;
      }
      appendAudit(actor, 'recording.traces_added', sessionId, { count: events.length });
      broadcast('recording.traces_added', { sessionId, count: events.length });
      return sendJson(res, 201, { ok: true, inserted: events.length });
    }
    const chunkMatch = /^\/api\/recordings\/([^/]+)\/chunk$/.exec(path);
    if (chunkMatch && req.method === 'POST') {
      const sessionId = chunkMatch[1];
      const session = stmt('SELECT id FROM recording_sessions WHERE id = ?').get(sessionId);
      if (!session) return sendJson(res, 404, { error: 'recording session not found' });
      const data = await readRawBody(req);
      const dir = join(DATA_DIR, 'recordings');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${sessionId}.webm`);
      appendFileSync(file, data);
      const info = stmt('UPDATE recording_sessions SET chunk_count = chunk_count + 1 WHERE id = ?').run(
        sessionId,
      ) as { changes: number };
      void info;
      const row = stmt('SELECT chunk_count FROM recording_sessions WHERE id = ?').get(sessionId) as {
        chunk_count: number;
      };
      const size = statSync(file).size;
      appendAudit(actor, 'recording.chunk_added', sessionId, {
        chunkIndex: req.headers['x-chunk-index'] ?? null,
        bytes: data.length,
      });
      broadcast('recording.chunk_added', { sessionId, chunks: row.chunk_count, bytes: size });
      return sendJson(res, 201, {
        ok: true,
        sessionId,
        chunkIndex: req.headers['x-chunk-index'] ?? null,
        chunks: row.chunk_count,
        bytes: size,
      });
    }
    const stopMatch = /^\/api\/recordings\/([^/]+)\/stop$/.exec(path);
    if (stopMatch && req.method === 'POST') {
      const sessionId = stopMatch[1];
      const body = await readBody(req);
      const endedAt = (body.stoppedAt as string) ?? (body.endedAt as string) ?? nowIso();
      const info = stmt('UPDATE recording_sessions SET ended_at = ? WHERE id = ?').run(endedAt, sessionId) as {
        changes: number;
      };
      if (!info.changes) return sendJson(res, 404, { error: 'recording session not found' });
      const row = stmt(
        `SELECT s.*, (SELECT COUNT(*) FROM action_traces t WHERE t.session_id = s.id) AS trace_count
         FROM recording_sessions s WHERE s.id = ?`,
      ).get(sessionId) as Record<string, unknown>;
      appendAudit(actor, 'recording.stopped', sessionId);
      broadcast('recording.stopped', { id: sessionId });
      return sendJson(res, 200, row);
    }
    if (tracesMatch && req.method === 'GET') {
      const rows = stmt('SELECT * FROM action_traces WHERE session_id = ? ORDER BY id').all(tracesMatch[1]) as Record<
        string,
        unknown
      >[];
      return sendJson(
        res,
        200,
        rows.map((r) => ({ ...r, payload: JSON.parse(String(r.payload || '{}')) })),
      );
    }

    /* ---- all traces, grouped per session (brain training input) ---- */
    if (path === '/api/traces' && req.method === 'GET') {
      const onlySession = url.searchParams.get('sessionId');
      const sessions = (
        onlySession
          ? stmt('SELECT id FROM recording_sessions WHERE id = ?').all(onlySession)
          : stmt('SELECT id FROM recording_sessions ORDER BY created_at').all()
      ) as { id: string }[];
      const traces: Record<string, unknown>[][] = [];
      for (const s of sessions) {
        const rows = stmt('SELECT * FROM action_traces WHERE session_id = ? ORDER BY id').all(s.id) as Record<
          string,
          unknown
        >[];
        if (!rows.length) continue;
        traces.push(
          rows.map((r) => {
            let payload: Record<string, unknown> = {};
            try {
              payload = JSON.parse(String(r.payload || '{}')) as Record<string, unknown>;
            } catch {
              payload = {};
            }
            const target = traceTarget(payload);
            return {
              ...payload,
              type: r.type,
              at: r.at,
              timestamp: Date.parse(String(r.at)) || undefined,
              sessionId: s.id,
              ...(target ? { target } : {}),
            };
          }),
        );
      }
      return sendJson(res, 200, { traces });
    }

    /* ---- brain model storage (trained by poolctl / brain, read by suggest) ---- */
    if (path === '/api/brain/model' && req.method === 'GET') {
      const row = stmt("SELECT value, updated_at FROM kv WHERE key = 'brain:model'").get() as
        | { value: string; updated_at: string }
        | undefined;
      if (!row) return sendJson(res, 200, { model: null });
      let model: unknown = null;
      try {
        model = JSON.parse(row.value);
      } catch {
        model = null;
      }
      return sendJson(res, 200, { model, updatedAt: row.updated_at });
    }
    if (path === '/api/brain/model' && req.method === 'POST') {
      const body = await readBody(req);
      const model = (body.model ?? body) as Record<string, unknown>;
      stmt(
        `INSERT INTO kv (key, value, updated_at) VALUES ('brain:model', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(JSON.stringify(model), nowIso());
      appendAudit(actor, 'brain.model_saved', undefined, {
        traces: (model.markov as Record<string, unknown> | undefined)?.traceCount ?? null,
      });
      broadcast('brain.model_saved', {});
      return sendJson(res, 200, { ok: true, stored: 'kv:brain:model' });
    }

    /* ---- brain v4: generic brain kv (model publishing) ----
       BrainV4.publishToServer stores the serialized v4 model under
       'brain:model:v4' and the latest self-eval health under
       'brain:health' — the key GET /api/brain/insights below reads as
       predictionHealth. Keys are restricted to the 'brain:' namespace;
       values are stored as JSON, exactly like the kvSet helper used by
       the insights/proposals endpoints. */
    if (path.startsWith('/api/brain/kv/') && (req.method === 'GET' || req.method === 'PUT')) {
      const key = decodeURIComponent(path.slice('/api/brain/kv/'.length));
      if (!key.startsWith('brain:') || key.length > 200) {
        return sendJson(res, 400, { error: 'kv key must start with brain:' });
      }
      if (req.method === 'GET') {
        const row = stmt('SELECT value, updated_at FROM kv WHERE key = ?').get(key) as
          | { value: string; updated_at: string }
          | undefined;
        if (!row) return sendJson(res, 200, { key, value: null });
        let value: unknown = null;
        try {
          value = JSON.parse(row.value);
        } catch {
          value = null;
        }
        return sendJson(res, 200, { key, value, updatedAt: row.updated_at });
      }
      const body = await readBody(req);
      const value = (body as { value?: unknown }).value ?? null;
      stmt(
        `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(key, JSON.stringify(value), nowIso());
      appendAudit(actor, 'brain.kv_saved', undefined, { key });
      return sendJson(res, 200, { ok: true, stored: `kv:${key}` });
    }

    /* ---- optional AI advisor (OFF by default; deterministic brain is the core) ---- */
    if (path === '/api/brain/ai' && req.method === 'GET') {
      // Status only — the key itself is NEVER returned, just hasKey.
      return sendJson(res, 200, aiStatus());
    }
    if (path === '/api/brain/ai/config' && req.method === 'POST') {
      const body = await readBody(req);
      const current = loadAIConfig();
      const providerRaw = typeof body.provider === 'string' ? body.provider : current.provider;
      if (providerRaw !== 'none' && providerRaw !== 'ollama' && providerRaw !== 'openai') {
        return sendJson(res, 400, { error: 'provider must be one of: none, ollama, openai' });
      }
      const next: AIConfig = {
        enabled: typeof body.enabled === 'boolean' ? body.enabled : current.enabled,
        provider: providerRaw,
        model: typeof body.model === 'string' ? body.model : current.model,
        baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl.replace(/\/+$/, '') : current.baseUrl,
      };
      // Provider 'none' always means off, whatever the enabled flag says.
      if (next.provider === 'none') next.enabled = false;
      saveAIConfig(next);
      // The key is stored separately, AES-256-GCM encrypted — never logged,
      // never returned. Only a non-empty string updates it.
      let keyUpdated = false;
      if (typeof body.apiKey === 'string' && body.apiKey.length > 0) {
        saveAIKey(body.apiKey);
        keyUpdated = true;
      }
      appendAudit(actor, 'brain.ai_config_updated', undefined, {
        provider: next.provider,
        model: next.model,
        baseUrl: next.baseUrl,
        enabled: next.enabled,
        keyUpdated,
      });
      broadcast('brain.ai_config_updated', { provider: next.provider, enabled: next.enabled });
      return sendJson(res, 200, aiStatus());
    }
    if (path === '/api/brain/ai/key' && req.method === 'DELETE') {
      clearAIKey();
      appendAudit(actor, 'brain.ai_key_cleared');
      broadcast('brain.ai_config_updated', { keyCleared: true });
      return sendJson(res, 200, aiStatus());
    }
    if (path === '/api/brain/ai/test' && req.method === 'POST') {
      const cfg = loadAIConfig();
      if (!aiIsConfigured(cfg)) {
        return sendJson(res, 200, {
          ok: false,
          provider: cfg.provider,
          model: cfg.model,
          error:
            cfg.provider === 'none'
              ? 'AI provider is not configured (provider is "none"). Set one with POST /api/brain/ai/config.'
              : 'AI provider is incompletely configured (needs baseUrl + model' +
                (cfg.provider === 'openai' ? ' + apiKey' : '') +
                ').',
        });
      }
      const started = Date.now();
      const reply = await aiChat('Reply with the single word: ok', 10_000);
      const latencyMs = Date.now() - started;
      appendAudit(actor, 'brain.ai_test', undefined, {
        provider: cfg.provider,
        model: cfg.model,
        ok: reply !== null,
        latencyMs,
      });
      if (reply === null) {
        return sendJson(res, 200, {
          ok: false,
          provider: cfg.provider,
          model: cfg.model,
          latencyMs,
          error: `No usable response from ${cfg.provider} endpoint within the timeout — check that it is running and the baseUrl/model are correct. The deterministic brain is unaffected.`,
        });
      }
      return sendJson(res, 200, {
        ok: true,
        provider: cfg.provider,
        model: cfg.model,
        latencyMs,
        reply: reply.slice(0, 200),
      });
    }
    if (path === '/api/brain/enhance' && req.method === 'POST') {
      const body = await readBody(req);
      const input: EnhanceInput = {
        context: Array.isArray(body.context) ? (body.context as string[]).map(String) : [],
        suggestions: Array.isArray(body.suggestions)
          ? (body.suggestions as EnhanceSuggestion[])
          : [],
        patterns: Array.isArray(body.patterns) ? (body.patterns as EnhancePattern[]) : [],
      };
      const cfg = loadAIConfig();
      // AI off / unconfigured / failed -> input returned unchanged.
      const enrichment = cfg.enabled ? await aiEnhance(input) : null;
      const merged = mergeEnhancement(input, enrichment);
      appendAudit(actor, 'brain.enhance', undefined, { aiUsed: merged.aiUsed });
      return sendJson(res, 200, {
        ...merged,
        ...(merged.aiUsed ? { provider: cfg.provider, model: cfg.model } : {}),
      });
    }

    /* ---- automation candidates, mined from stored traces ----
       Server-side minimal port of brain workflowGraph.findAutomationCandidates
       (+ patterns.extractFrequentSequences): frequent step sequences of
       length >= 3, ranked by frequency * length. Query params: minLength
       (3), maxLength (6), minFrequency (3), limit (10). */
    if (path === '/api/brain/automation-candidates' && req.method === 'GET') {
      const numParam = (name: string, fallback: number, min: number, max: number) => {
        const raw = Number(url.searchParams.get(name));
        return Number.isFinite(raw) && raw >= min ? Math.min(max, Math.floor(raw)) : fallback;
      };
      const minLength = numParam('minLength', 3, 1, 12);
      const maxLength = Math.max(minLength, numParam('maxLength', 6, 1, 12));
      const minFrequency = numParam('minFrequency', 3, 1, 100000);
      const limit = numParam('limit', 10, 1, 100);

      const sessions = stmt('SELECT id FROM recording_sessions ORDER BY created_at').all() as {
        id: string;
      }[];
      const sequences: string[][] = [];
      let eventCount = 0;
      for (const s of sessions) {
        const rows = stmt('SELECT type, payload FROM action_traces WHERE session_id = ? ORDER BY id').all(
          s.id,
        ) as Record<string, unknown>[];
        if (!rows.length) continue;
        const keys = rows.map((r) => {
          let payload: Record<string, unknown> = {};
          try {
            payload = JSON.parse(String(r.payload || '{}')) as Record<string, unknown>;
          } catch {
            payload = {};
          }
          return traceActionKey(String(r.type), payload);
        });
        eventCount += keys.length;
        sequences.push(keys);
      }

      // N-gram counting with document-frequency support (brain port).
      const stats = new Map<string, { support: number; count: number; sequence: string[] }>();
      for (const keys of sequences) {
        const seenInTrace = new Set<string>();
        for (let len = minLength; len <= maxLength; len++) {
          for (let i = 0; i + len <= keys.length; i++) {
            const seq = keys.slice(i, i + len);
            const id = seq.join('');
            let entry = stats.get(id);
            if (!entry) {
              entry = { support: 0, count: 0, sequence: seq };
              stats.set(id, entry);
            }
            entry.count += 1;
            if (!seenInTrace.has(id)) {
              seenInTrace.add(id);
              entry.support += 1;
            }
          }
        }
      }
      const sessionCount = sequences.length;
      const candidates = [...stats.values()]
        .filter((e) => e.count >= minFrequency)
        .map((e) => ({
          steps: e.sequence,
          length: e.sequence.length,
          frequency: e.count,
          support: e.support,
          supportRatio: sessionCount > 0 ? e.support / sessionCount : 0,
          score: e.count * e.sequence.length,
        }))
        .sort(
          (a, b) =>
            b.score - a.score ||
            b.frequency - a.frequency ||
            b.length - a.length ||
            a.steps.join(',').localeCompare(b.steps.join(',')),
        )
        .slice(0, limit);
      return sendJson(res, 200, {
        candidates,
        sessionCount,
        eventCount,
        implementation: 'server-port of brain workflowGraph.findAutomationCandidates',
      });
    }

    /* ---- brain v3: insights + decision-layer proposals (kv-backed) ---- */
    // Server-side ports over the stored traces/runs, following the
    // automation-candidates pattern above: the brain package
    // (brain/src/brain.ts BrainV3) is the canonical implementation; these
    // endpoints expose its aggregate shapes to the CLI / extension /
    // agent without importing the TS package.
    const kvGet = (key: string): unknown => {
      const row = stmt('SELECT value FROM kv WHERE key = ?').get(key) as
        | { value: string }
        | undefined;
      if (!row) return null;
      try {
        return JSON.parse(row.value);
      } catch {
        return null;
      }
    };
    const kvSet = (key: string, value: unknown): void => {
      stmt(
        `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(key, JSON.stringify(value), nowIso());
    };
    const loadSessionKeys = (): { keys: string[]; startAt: string; hosts: string[] }[] => {
      const sessions = stmt('SELECT id FROM recording_sessions ORDER BY created_at').all() as {
        id: string;
      }[];
      const out: { keys: string[]; startAt: string; hosts: string[] }[] = [];
      for (const s of sessions) {
        const rows = stmt('SELECT at, type, payload FROM action_traces WHERE session_id = ? ORDER BY id').all(
          s.id,
        ) as Record<string, unknown>[];
        if (!rows.length) continue;
        const keys: string[] = [];
        const hosts: string[] = [];
        for (const r of rows) {
          let payload: Record<string, unknown> = {};
          try {
            payload = JSON.parse(String(r.payload || '{}')) as Record<string, unknown>;
          } catch {
            payload = {};
          }
          keys.push(traceActionKey(String(r.type), payload));
          if (typeof payload.url === 'string' && payload.url) {
            try {
              hosts.push(new URL(payload.url).host);
            } catch {
              /* no host */
            }
          }
        }
        out.push({ keys, startAt: String(rows[0].at), hosts });
      }
      return out;
    };

    if (path === '/api/brain/insights' && req.method === 'GET') {
      const sessionData = loadSessionKeys();
      const sessionCount = sessionData.length;

      // Top habits: n-gram mining (len 2..4, min support 2), brain port.
      const habitStats = new Map<string, { support: number; count: number; sequence: string[] }>();
      for (const { keys } of sessionData) {
        const seen = new Set<string>();
        for (let len = 2; len <= 4; len++) {
          for (let i = 0; i + len <= keys.length; i++) {
            const seq = keys.slice(i, i + len);
            const id = seq.join('\u0001');
            let e = habitStats.get(id);
            if (!e) {
              e = { support: 0, count: 0, sequence: seq };
              habitStats.set(id, e);
            }
            e.count += 1;
            if (!seen.has(id)) {
              seen.add(id);
              e.support += 1;
            }
          }
        }
      }
      const topHabits = [...habitStats.values()]
        .filter((e) => e.support >= 2)
        .map((e) => ({
          sequence: e.sequence,
          support: e.support,
          count: e.count,
          supportRatio: sessionCount > 0 ? e.support / sessionCount : 0,
        }))
        .sort((a, b) => b.support - a.support || b.count - a.count)
        .slice(0, 5);

      // Routines: sessions grouped by (local start hour, dominant host).
      const routineGroups = new Map<string, { startHour: number; platform: string | null; frequency: number }>();
      for (const s of sessionData) {
        const startHour = new Date(s.startAt).getHours();
        const hostCounts = new Map<string, number>();
        for (const h of s.hosts) hostCounts.set(h, (hostCounts.get(h) ?? 0) + 1);
        let platform: string | null = null;
        let best = -1;
        for (const [h, c] of hostCounts) {
          if (c > best) {
            best = c;
            platform = h;
          }
        }
        const key = `${startHour}|${platform ?? ''}`;
        let g = routineGroups.get(key);
        if (!g) {
          g = { startHour, platform, frequency: 0 };
          routineGroups.set(key, g);
        }
        g.frequency += 1;
      }
      const routines = [...routineGroups.values()]
        .filter((g) => g.frequency >= 2)
        .sort((a, b) => b.frequency - a.frequency || a.startHour - b.startHour);

      // Drift status per algorithm series (score = metrics.score ?? outputs.score).
      const runRows = stmt('SELECT algorithm, metrics, outputs FROM algorithm_runs ORDER BY id').all() as Record<
        string,
        unknown
      >[];
      const series = new Map<string, number[]>();
      for (const r of runRows) {
        let metrics: Record<string, unknown> = {};
        let outputs: Record<string, unknown> = {};
        try {
          metrics = JSON.parse(String(r.metrics || '{}')) as Record<string, unknown>;
        } catch {
          metrics = {};
        }
        try {
          outputs = JSON.parse(String(r.outputs || '{}')) as Record<string, unknown>;
        } catch {
          outputs = {};
        }
        const score = Number(metrics.score ?? outputs.score);
        if (!Number.isFinite(score)) continue;
        const name = String(r.algorithm);
        if (!series.has(name)) series.set(name, []);
        series.get(name)!.push(score);
      }
      let driftStatus: Record<string, unknown> | null = null;
      if (series.size > 0) {
        driftStatus = {};
        for (const [name, scores] of series) {
          if (scores.length < 4) {
            driftStatus[name] = { runCount: scores.length, driftDetected: false };
            continue;
          }
          const recentCount = Math.max(1, Math.floor(scores.length * 0.3));
          const baseline = scores.slice(0, scores.length - recentCount);
          const recent = scores.slice(scores.length - recentCount);
          const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
          const sd = (xs: number[]) => {
            const m = mean(xs);
            return xs.length > 1 ? Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1)) : 0;
          };
          const baselineMean = mean(baseline);
          const recentMean = mean(recent);
          const sigma = sd(baseline);
          driftStatus[name] = {
            runCount: scores.length,
            baselineMean,
            recentMean,
            driftScore: sigma > 0 ? Math.abs(recentMean - baselineMean) / sigma : 0,
            driftDetected: sigma > 0 && Math.abs(recentMean - baselineMean) > sigma,
          };
        }
      }

      const proposals = (kvGet('brain:proposals') as Record<string, unknown>[] | null) ?? [];
      const pendingProposals = proposals.filter(
        (p) => ((p.state as string | undefined) ?? 'proposed') === 'proposed',
      ).length;

      return sendJson(res, 200, {
        topHabits,
        routineCount: routines.length,
        routines,
        predictionHealth: kvGet('brain:health'),
        driftStatus,
        pendingProposals,
        sessionCount,
        implementation: 'server-port of brain BrainV3.insights',
      });
    }

    if (path === '/api/brain/proposals' && req.method === 'GET') {
      const proposals = (kvGet('brain:proposals') as Record<string, unknown>[] | null) ?? [];
      const trust = (kvGet('brain:trust') as Record<string, number> | null) ?? {};
      return sendJson(res, 200, { proposals, trust });
    }
    if (path === '/api/brain/proposals' && req.method === 'POST') {
      const body = await readBody(req);
      const proposals = (body.proposals ?? body) as unknown;
      if (!Array.isArray(proposals)) {
        return sendJson(res, 400, { error: 'proposals must be an array' });
      }
      kvSet('brain:proposals', proposals);
      appendAudit(actor, 'brain.proposals_saved', undefined, { count: proposals.length });
      return sendJson(res, 200, { ok: true, stored: 'kv:brain:proposals', count: proposals.length });
    }
    /* ---- brain v5: semantic workflow library storage ----
       The versioned workflow library (brain/src/workflowLibrary.ts) is
       stored whole under kv 'brain:workflows' — the same key BrainV5's
       publishToServer writes through the generic brain-kv endpoint, so
       both paths serve one library. PUT replaces the library; the
       payload must be a library object ({ entries: [...], nextId }). */
    if (path === '/api/brain/workflows' && req.method === 'GET') {
      const library = kvGet('brain:workflows');
      return sendJson(res, 200, { library: library ?? null });
    }
    if (path === '/api/brain/workflows' && req.method === 'PUT') {
      const body = await readBody(req);
      const library = (body as { library?: unknown }).library ?? body;
      if (
        !library ||
        typeof library !== 'object' ||
        !Array.isArray((library as { entries?: unknown }).entries)
      ) {
        return sendJson(res, 400, {
          error: 'workflows payload must be a workflow library ({ entries: [...] })',
        });
      }
      kvSet('brain:workflows', library);
      const count = (library as { entries: unknown[] }).entries.length;
      appendAudit(actor, 'brain.workflows_saved', undefined, { count });
      return sendJson(res, 200, { ok: true, stored: 'kv:brain:workflows', count });
    }

    const proposalFeedbackMatch = path.match(/^\/api\/brain\/proposals\/([^/]+)\/feedback$/);
    if (proposalFeedbackMatch && req.method === 'POST') {
      const id = decodeURIComponent(proposalFeedbackMatch[1]);
      const body = await readBody(req);
      const decision = String(body.decision ?? '');
      const stateByDecision: Record<string, string> = {
        approve: 'approved',
        approved: 'approved',
        reject: 'rejected',
        rejected: 'rejected',
        execute: 'executed',
        executed: 'executed',
      };
      const state = stateByDecision[decision];
      if (!state) {
        return sendJson(res, 400, { error: 'decision must be approve | reject | execute' });
      }
      const proposals = ((kvGet('brain:proposals') as Record<string, unknown>[] | null) ?? []).slice();
      const index = proposals.findIndex((p) => String(p.id) === id);
      if (index < 0) return sendJson(res, 404, { error: `unknown proposal: ${id}` });
      const proposal: Record<string, unknown> = {
        ...proposals[index],
        state,
        decision,
        decidedAt: nowIso(),
      };
      proposals[index] = proposal;
      kvSet('brain:proposals', proposals);
      // Same multiplicative trust rule as brain/src/decisions.ts:
      // reject x0.5, approve/execute x1.1, clamped to [0.05, 1.5].
      const patternKey = String(proposal.patternKey ?? JSON.stringify(proposal.steps ?? []));
      const trust = { ...(((kvGet('brain:trust') as Record<string, number> | null) ?? {})) };
      const current = typeof trust[patternKey] === 'number' ? trust[patternKey] : 1;
      const factor = decision.startsWith('reject') ? 0.5 : 1.1;
      trust[patternKey] = Math.min(1.5, Math.max(0.05, current * factor));
      kvSet('brain:trust', trust);
      appendAudit(actor, 'brain.proposal_feedback', id, { decision, state, trust: trust[patternKey] });
      broadcast('brain.proposal_feedback', { id, state });
      return sendJson(res, 200, { ok: true, proposal, trust: trust[patternKey] });
    }

    /* ---- brain v4: macro execution journal (journal of record) ----
       The actual stepping happens client-side: the user's agent/extension
       runs brain/src/executor.ts with its own ActionDriver against an
       APPROVED proposal. The server never executes steps — it enforces
       the create gate (proposal exists and is approved; elevated risk
       additionally requires confirmElevated: true) and stores the journal
       the client appends as the run progresses. */
    const executionRowToJson = (r: Record<string, unknown>): Record<string, unknown> => {
      let journal: unknown = [];
      try {
        journal = JSON.parse(String(r.journal || '[]'));
      } catch {
        journal = [];
      }
      return {
        id: r.id,
        proposalId: r.proposal_id,
        status: r.status,
        startedAt: r.started_at,
        endedAt: r.ended_at ?? null,
        journal,
        actor: r.actor,
      };
    };

    if (path === '/api/brain/executions' && req.method === 'POST') {
      const body = await readBody(req);
      const proposalId = String(body.proposalId ?? '');
      if (!proposalId) return sendJson(res, 400, { error: 'proposalId is required' });
      const stored = (kvGet('brain:proposals') as Record<string, unknown>[] | null) ?? [];
      const found = stored.find((p) => String(p.id) === proposalId);
      if (!found) return sendJson(res, 404, { error: `unknown proposal: ${proposalId}` });
      const state = String(found.state ?? 'proposed');
      if (state !== 'approved') {
        return sendJson(res, 409, { error: `proposal is not approved (state: ${state})`, state });
      }
      const elevated = found.risk === 'elevated' || found.requiresApproval === true;
      if (elevated && body.confirmElevated !== true) {
        return sendJson(res, 403, { error: 'elevated-risk proposal requires confirmElevated: true' });
      }
      const id = randomUUID();
      const t = nowIso();
      stmt(
        'INSERT INTO execution_runs (id, proposal_id, status, started_at, journal, actor) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(id, proposalId, 'running', t, '[]', actor);
      const row = stmt('SELECT * FROM execution_runs WHERE id = ?').get(id) as Record<string, unknown>;
      appendAudit(actor, 'brain.execution_started', id, { proposalId, risk: found.risk ?? null });
      broadcast('brain.execution_started', { id, proposalId });
      return sendJson(res, 201, executionRowToJson(row));
    }
    if (path === '/api/brain/executions' && req.method === 'GET') {
      const limit = Math.min(Number(url.searchParams.get('limit') || 100), 1000);
      const proposalId = url.searchParams.get('proposalId');
      const rows = (
        proposalId
          ? stmt('SELECT * FROM execution_runs WHERE proposal_id = ? ORDER BY started_at DESC LIMIT ?').all(
              proposalId,
              limit,
            )
          : stmt('SELECT * FROM execution_runs ORDER BY started_at DESC LIMIT ?').all(limit)
      ) as Record<string, unknown>[];
      return sendJson(res, 200, { executions: rows.map(executionRowToJson) });
    }
    const executionStepsMatch = /^\/api\/brain\/executions\/([^/]+)\/steps$/.exec(path);
    if (executionStepsMatch && req.method === 'POST') {
      const id = decodeURIComponent(executionStepsMatch[1]);
      const row = stmt('SELECT * FROM execution_runs WHERE id = ?').get(id) as
        | Record<string, unknown>
        | undefined;
      if (!row) return sendJson(res, 404, { error: 'execution run not found' });
      const body = await readBody(req);
      const incoming: unknown[] = Array.isArray(body)
        ? (body as unknown as unknown[])
        : Array.isArray(body.steps)
          ? (body.steps as unknown[])
          : body.step !== undefined
            ? [body.step]
            : [];
      let journal: unknown[] = [];
      try {
        const parsed = JSON.parse(String(row.journal || '[]')) as unknown;
        if (Array.isArray(parsed)) journal = parsed;
      } catch {
        journal = [];
      }
      journal.push(...incoming);
      stmt('UPDATE execution_runs SET journal = ? WHERE id = ?').run(JSON.stringify(journal), id);
      appendAudit(actor, 'brain.execution_steps', id, { appended: incoming.length, total: journal.length });
      broadcast('brain.execution_steps', { id, total: journal.length });
      return sendJson(res, 200, { ok: true, id, appended: incoming.length, journalLength: journal.length });
    }
    const executionFinishMatch = /^\/api\/brain\/executions\/([^/]+)\/finish$/.exec(path);
    if (executionFinishMatch && req.method === 'POST') {
      const id = decodeURIComponent(executionFinishMatch[1]);
      const body = await readBody(req);
      const status = String(body.status ?? '');
      if (!['completed', 'aborted', 'failed', 'dry-run'].includes(status)) {
        return sendJson(res, 400, { error: 'status must be completed | aborted | failed | dry-run' });
      }
      const info = stmt('UPDATE execution_runs SET status = ?, ended_at = ? WHERE id = ?').run(
        status,
        nowIso(),
        id,
      ) as { changes: number };
      if (!info.changes) return sendJson(res, 404, { error: 'execution run not found' });
      const row = stmt('SELECT * FROM execution_runs WHERE id = ?').get(id) as Record<string, unknown>;
      appendAudit(actor, 'brain.execution_finished', id, { status });
      broadcast('brain.execution_finished', { id, status });
      return sendJson(res, 200, executionRowToJson(row));
    }
    const executionMatch = /^\/api\/brain\/executions\/([^/]+)$/.exec(path);
    if (executionMatch && req.method === 'GET') {
      const row = stmt('SELECT * FROM execution_runs WHERE id = ?').get(
        decodeURIComponent(executionMatch[1]),
      ) as Record<string, unknown> | undefined;
      if (!row) return sendJson(res, 404, { error: 'execution run not found' });
      return sendJson(res, 200, executionRowToJson(row));
    }

    /* ---- workflow patterns (mined by the local brain) ---- */
    if (path === '/api/patterns' && req.method === 'GET') {
      const rows = stmt('SELECT * FROM workflow_patterns ORDER BY support DESC').all() as Record<string, unknown>[];
      const total = stmt('SELECT COUNT(*) AS n FROM recording_sessions').get() as { n: number };
      return sendJson(
        res,
        200,
        rows.map((r) => {
          const sequence = JSON.parse(String(r.pattern || '[]')) as string[];
          const support = Number(r.support ?? 0);
          // Server keys (pattern/support/last_seen) AND the CLI contract keys
          // (sequence/count/supportRatio) — both key sets, same row.
          return {
            ...r,
            pattern: sequence,
            sequence,
            count: support,
            supportRatio: total.n > 0 ? support / total.n : 0,
          };
        }),
      );
    }
    if (path === '/api/patterns' && req.method === 'POST') {
      const body = await readBody(req);
      const t = nowIso();
      const info = stmt(
        'INSERT INTO workflow_patterns (pattern, support, last_seen, created_at) VALUES (?, ?, ?, ?)',
      ).run(JSON.stringify(body.pattern ?? []), Number(body.support ?? 1), t, t) as { lastInsertRowid: number | bigint };
      return sendJson(res, 201, { ok: true, id: Number(info.lastInsertRowid) });
    }

    /* ---- algorithm runs (the user's fixed math algorithms) ---- */
    if (path === '/api/algorithms/runs' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.algorithm) return sendJson(res, 400, { error: 'algorithm is required' });
      const info = stmt(
        'INSERT INTO algorithm_runs (algorithm, inputs, outputs, metrics, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(
        String(body.algorithm),
        JSON.stringify(body.inputs ?? {}),
        JSON.stringify(body.outputs ?? {}),
        JSON.stringify(body.metrics ?? {}),
        typeof body.durationMs === 'number' ? body.durationMs : null,
        nowIso(),
      ) as { lastInsertRowid: number | bigint };
      appendAudit(actor, 'algorithm.run', String(body.algorithm));
      broadcast('algorithm.run', { algorithm: body.algorithm });
      return sendJson(res, 201, { ok: true, id: Number(info.lastInsertRowid) });
    }
    if (path === '/api/algorithms/runs' && req.method === 'GET') {
      const limit = Math.min(Number(url.searchParams.get('limit') || 100), 1000);
      const algo = url.searchParams.get('algorithm');
      const rows = (
        algo
          ? stmt('SELECT * FROM algorithm_runs WHERE algorithm = ? ORDER BY id DESC LIMIT ?').all(algo, limit)
          : stmt('SELECT * FROM algorithm_runs ORDER BY id DESC LIMIT ?').all(limit)
      ) as Record<string, unknown>[];
      return sendJson(
        res,
        200,
        rows.map((r) => ({
          ...r,
          inputs: JSON.parse(String(r.inputs || '{}')),
          outputs: JSON.parse(String(r.outputs || '{}')),
          metrics: JSON.parse(String(r.metrics || '{}')),
        })),
      );
    }

    return sendJson(res, 404, { error: 'not found', path });
  } catch (err) {
    return sendJson(res, 500, { error: err instanceof Error ? err.message : 'internal error' });
  }
});

getDb();
ensureBootstrapToken();
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Account Pool server listening on http://127.0.0.1:${PORT}`);
  console.log('Database: server/data/account-pool.db (single file — copy it to back up)');
});

// Keep decryptSecret referenced for future credential-read endpoints.
void decryptSecret;
