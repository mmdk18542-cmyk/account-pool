/**
 * Account Pool — self-hosted backend database.
 *
 * One single SQLite file (server/data/account-pool.db) owned entirely by the
 * user: no cloud, no third-party company, backup = copy one file.
 * Uses Node's built-in node:sqlite — zero external dependencies.
 * WAL mode + prepared statements + indexes for clean performance.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Data directory: server/data by default; override with the
 * ACCOUNT_POOL_DATA_DIR env var (absolute or relative path) to keep the
 * database somewhere else (e.g. a synced folder or a separate disk).
 */
export const DATA_DIR = process.env.ACCOUNT_POOL_DATA_DIR
  ? resolve(process.env.ACCOUNT_POOL_DATA_DIR)
  : join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
export const DB_PATH = join(DATA_DIR, 'account-pool.db');

let db: DatabaseSync | null = null;
const stmtCache = new Map<string, ReturnType<DatabaseSync['prepare']>>();

export function getDb(): DatabaseSync {
  if (db) return db;
  mkdirSync(DATA_DIR, { recursive: true });
  db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

/** Cached prepared statement — the only way queries run here. */
export function stmt(sql: string) {
  let s = stmtCache.get(sql);
  if (!s) {
    s = getDb().prepare(sql);
    stmtCache.set(sql, s);
  }
  return s;
}

/**
 * Checkpoint the WAL into the main DB file and close the connection.
 * Used by graceful shutdown and by backup-restore (which swaps the DB
 * file). The next getDb() call transparently reopens the database.
 */
export function closeDb(): void {
  if (!db) return;
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch {
    // Checkpoint is best-effort; closing still flushes what it can.
  }
  try {
    db.close();
  } catch {
    // Already closed — nothing to do.
  }
  db = null;
  stmtCache.clear();
}

export function nowIso(): string {
  return new Date().toISOString();
}

function migrate(d: DatabaseSync): void {
  d.exec(`
  CREATE TABLE IF NOT EXISTS accounts (
    id                TEXT PRIMARY KEY,
    platform_id       TEXT NOT NULL,
    label             TEXT NOT NULL,
    handle            TEXT,
    external_id       TEXT,
    purpose           TEXT,
    tags              TEXT NOT NULL DEFAULT '[]',        -- JSON array
    status            TEXT NOT NULL DEFAULT 'pending',   -- connected|expired|error|pending|manual
    connection_method TEXT NOT NULL DEFAULT 'manual',    -- oauth2|oauth2-pkce|bot-token|manual
    connected_at      TEXT,
    last_checked_at   TEXT,
    last_error        TEXT,
    granted_scopes    TEXT NOT NULL DEFAULT '[]',        -- JSON array
    archived          INTEGER NOT NULL DEFAULT 0,        -- soft-delete only
    metadata          TEXT NOT NULL DEFAULT '{}',        -- JSON object
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_accounts_platform ON accounts(platform_id);
  CREATE INDEX IF NOT EXISTS idx_accounts_status   ON accounts(status);
  CREATE INDEX IF NOT EXISTS idx_accounts_archived ON accounts(archived);

  CREATE TABLE IF NOT EXISTS platform_credentials (
    platform_id TEXT PRIMARY KEY,
    ciphertext  TEXT NOT NULL,                            -- AES-256-GCM, base64(iv|tag|data)
    updated_at  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS audit_log (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    at       TEXT NOT NULL,
    actor    TEXT NOT NULL DEFAULT 'api',                 -- api|extension|cli|brain|system
    action   TEXT NOT NULL,
    target   TEXT,
    metadata TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at);

  CREATE TABLE IF NOT EXISTS recording_sessions (
    id         TEXT PRIMARY KEY,
    label      TEXT,
    started_at TEXT NOT NULL,
    ended_at   TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS action_traces (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES recording_sessions(id),
    at         TEXT NOT NULL,
    type       TEXT NOT NULL,                             -- click|input|navigate|submit|...
    payload    TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS idx_traces_session ON action_traces(session_id, at);

  CREATE TABLE IF NOT EXISTS workflow_patterns (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    pattern    TEXT NOT NULL,                             -- JSON: ordered action-type sequence
    support    INTEGER NOT NULL DEFAULT 1,                -- times observed
    last_seen  TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS algorithm_runs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    algorithm   TEXT NOT NULL,
    inputs      TEXT NOT NULL DEFAULT '{}',
    outputs     TEXT NOT NULL DEFAULT '{}',
    metrics     TEXT NOT NULL DEFAULT '{}',
    duration_ms REAL,
    created_at  TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_algo_name_time ON algorithm_runs(algorithm, created_at);

  CREATE TABLE IF NOT EXISTS api_tokens (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    name         TEXT NOT NULL,
    token_hash   TEXT NOT NULL UNIQUE,                   -- SHA-256 hex, never the token itself
    created_at   TEXT NOT NULL,
    last_used_at TEXT
  );

  CREATE TABLE IF NOT EXISTS kv (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,                             -- JSON
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS execution_runs (
    id          TEXT PRIMARY KEY,
    proposal_id TEXT NOT NULL,                            -- brain decision-layer proposal id
    status      TEXT NOT NULL DEFAULT 'running',          -- running|completed|aborted|failed|dry-run
    started_at  TEXT NOT NULL,
    ended_at    TEXT,
    journal     TEXT NOT NULL DEFAULT '[]',               -- JSON: executor journal entries
    actor       TEXT NOT NULL DEFAULT 'api'
  );
  CREATE INDEX IF NOT EXISTS idx_exec_runs_proposal ON execution_runs(proposal_id);
  CREATE INDEX IF NOT EXISTS idx_exec_runs_started  ON execution_runs(started_at);
  `);
  // Additive columns on recording_sessions for DBs created before they existed.
  const recCols = (d.prepare('PRAGMA table_info(recording_sessions)').all() as { name: string }[]).map(
    (c) => c.name,
  );
  if (!recCols.includes('chunk_count'))
    d.exec('ALTER TABLE recording_sessions ADD COLUMN chunk_count INTEGER NOT NULL DEFAULT 0');
  if (!recCols.includes('metadata'))
    d.exec("ALTER TABLE recording_sessions ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}'");
}

export function appendAudit(actor: string, action: string, target?: string, metadata?: unknown): void {
  stmt(
    'INSERT INTO audit_log (at, actor, action, target, metadata) VALUES (?, ?, ?, ?, ?)',
  ).run(nowIso(), actor, action, target ?? null, JSON.stringify(metadata ?? {}));
}
