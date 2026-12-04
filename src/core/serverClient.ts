/* ------------------------------------------------------------------ */
/* serverClient.ts — typed client for the self-hosted backend          */
/* (server/, plain node:http + SQLite, port 47831 by default).         */
/*                                                                     */
/* The backend is the system's hub: the Chrome extension, the CLI and  */
/* the brain already speak to it. This client makes the web app a      */
/* first-class citizen of the same hub.                                */
/*                                                                     */
/* Config (base URL + API token) lives in the Dexie appSettings table  */
/* under `sync:server:v1` — on-device storage only. The token is       */
/* NEVER written to localStorage, the audit log, or the console.       */
/*                                                                     */
/* Error model:                                                          */
/*  - ServerNotConfiguredError — no base URL/token saved yet.          */
/*  - ServerUnavailableError   — network failure / timeout / abort     */
/*    (the sync engine treats this as "offline", never as data loss).  */
/*  - ServerHttpError          — the server answered with an HTTP      */
/*    error status (401 bad token, 400 bad payload, …).                */
/* ------------------------------------------------------------------ */

import { db } from '../db/schema';
import type { PlatformId, PoolAccount } from '../types/pool';

export const SERVER_CONFIG_KEY = 'sync:server:v1';
export const DEFAULT_SERVER_URL = 'http://localhost:47831';

export interface ServerConfig {
  baseUrl: string;
  token: string;
}

export class ServerNotConfiguredError extends Error {
  constructor(message = 'Backend server is not configured (set its URL and API token in Platform Settings).') {
    super(message);
    this.name = 'ServerNotConfiguredError';
  }
}

export class ServerUnavailableError extends Error {
  constructor(message = 'Backend server is unreachable.') {
    super(message);
    this.name = 'ServerUnavailableError';
  }
}

export class ServerHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ServerHttpError';
    this.status = status;
  }
}

/* ------------------------------ config ------------------------------ */

export function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export async function getServerConfig(): Promise<ServerConfig | null> {
  try {
    const row = await db.appSettings.get(SERVER_CONFIG_KEY);
    const value = row?.value as Partial<ServerConfig> | undefined;
    if (!value || typeof value.baseUrl !== 'string' || typeof value.token !== 'string') {
      return null;
    }
    const baseUrl = normalizeBaseUrl(value.baseUrl);
    if (!baseUrl || !value.token) return null;
    return { baseUrl, token: value.token };
  } catch {
    return null; // Dexie unavailable — treat as unconfigured
  }
}

export async function setServerConfig(config: ServerConfig): Promise<void> {
  await db.appSettings.put({
    key: SERVER_CONFIG_KEY,
    value: { baseUrl: normalizeBaseUrl(config.baseUrl), token: config.token.trim() },
    updatedAt: new Date().toISOString(),
  });
}

export async function clearServerConfig(): Promise<void> {
  await db.appSettings.delete(SERVER_CONFIG_KEY);
}

/* --------------------------- wire shapes ---------------------------- */

/** GET /api/platforms row. `credentialsConfigured` describes credentials
 *  stored ON THE SERVER (extension/agent flows) — unrelated to the local
 *  encrypted vault, which stays client-side. */
export interface ServerPlatformStatus {
  id: PlatformId;
  homeUrl: string;
  credentialsConfigured: boolean;
  credentialsUpdatedAt: string | null;
  accountCount: number;
}

/** GET /api/audit row (SQLite audit_log, metadata already parsed). */
export interface ServerAuditRow {
  id: number;
  at: string;
  actor: string;
  action: string;
  target: string | null;
  metadata: Record<string, unknown>;
}

export interface ServerEvent {
  type: string;
  data: unknown;
}

/** Fields the server accepts on POST /api/accounts (id is server-assigned). */
export type ServerAccountCreate = Omit<PoolAccount, 'id' | 'createdAt' | 'updatedAt'> &
  Partial<Pick<PoolAccount, 'createdAt' | 'updatedAt'>>;

/** Fields the server accepts on PATCH /api/accounts/:id. */
export type ServerAccountPatch = Partial<
  Pick<
    PoolAccount,
    | 'label'
    | 'handle'
    | 'externalId'
    | 'purpose'
    | 'tags'
    | 'status'
    | 'connectionMethod'
    | 'connectedAt'
    | 'lastCheckedAt'
    | 'lastError'
    | 'grantedScopes'
    | 'metadata'
    | 'archived'
  >
>;

export interface ServerClient {
  readonly config: ServerConfig;
  /** GET /api/health — the only unauthenticated route. */
  health(): Promise<{ ok: boolean; service: string; time: string }>;
  /** Authenticated probe (GET /api/platforms) — proves the token works. */
  probe(): Promise<ServerPlatformStatus[]>;
  listAccounts(options?: { includeArchived?: boolean }): Promise<PoolAccount[]>;
  getAccount(id: string): Promise<PoolAccount>;
  createAccount(input: ServerAccountCreate): Promise<PoolAccount>;
  updateAccount(id: string, patch: ServerAccountPatch): Promise<PoolAccount>;
  archiveAccount(id: string): Promise<void>;
  listPlatforms(): Promise<ServerPlatformStatus[]>;
  platformCredentialsStatus(platformId: PlatformId): Promise<{ configured: boolean; updatedAt: string | null }>;
  listAudit(limit?: number): Promise<ServerAuditRow[]>;
  brainInsights(): Promise<Record<string, unknown>>;
  brainWorkflows(): Promise<{ library: unknown }>;
  brainProposals(): Promise<{ proposals: unknown[]; trust: Record<string, number> }>;
  /**
   * Subscribe to the SSE /api/events stream. The server requires Bearer
   * auth on this route and EventSource cannot send headers, so the
   * stream is consumed with fetch + a ReadableStream reader.
   * Returns an unsubscribe function. Transport failures are reported
   * via onError (the caller decides about reconnect/backoff).
   */
  openEventStream(
    onEvent: (event: ServerEvent) => void,
    onError?: (error: Error) => void,
  ): () => void;
}

/* ------------------------------ client ------------------------------ */

type FetchImpl = typeof fetch;

const REQUEST_TIMEOUT_MS = 10_000;

export function createServerClient(config: ServerConfig, fetchImpl: FetchImpl = fetch): ServerClient {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const token = config.token;

  async function request<T>(path: string, init: RequestInit = {}, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'X-Pool-Actor': 'web',
          ...(init.headers ?? {}),
        },
      });
    } catch (e) {
      throw new ServerUnavailableError(
        `Cannot reach the backend at ${baseUrl} (${e instanceof Error ? e.message : 'network error'}).`,
      );
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text().catch(() => '');
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    if (!res.ok) {
      const message =
        body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
          ? (body as { error: string }).error
          : `HTTP ${res.status}`;
      throw new ServerHttpError(res.status, message);
    }
    return body as T;
  }

  function openEventStream(
    onEvent: (event: ServerEvent) => void,
    onError?: (error: Error) => void,
  ): () => void {
    const controller = new AbortController();
    let closed = false;
    const fail = (e: unknown) => {
      if (closed) return;
      closed = true;
      onError?.(
        e instanceof ServerUnavailableError
          ? e
          : new ServerUnavailableError(e instanceof Error ? e.message : 'Event stream failed.'),
      );
    };
    void (async () => {
      let res: Response;
      try {
        res = await fetchImpl(`${baseUrl}/api/events`, {
          signal: controller.signal,
          headers: { Authorization: `Bearer ${token}`, 'X-Pool-Actor': 'web' },
        });
      } catch (e) {
        fail(e);
        return;
      }
      if (!res.ok || !res.body) {
        fail(new ServerHttpError(res.status, `Event stream rejected (HTTP ${res.status}).`));
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let sep = buffer.indexOf('\n\n');
          while (sep >= 0) {
            const frame = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            let type = 'message';
            let dataText = '';
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) type = line.slice(6).trim();
              else if (line.startsWith('data:')) dataText += line.slice(5).trim();
              // ':' comment lines are keep-alive pings — ignored.
            }
            if (dataText) {
              let data: unknown = dataText;
              try {
                data = JSON.parse(dataText);
              } catch { /* keep raw text */ }
              if (!closed) onEvent({ type, data });
            }
            sep = buffer.indexOf('\n\n');
          }
        }
        fail(new ServerUnavailableError('Event stream closed by the server.'));
      } catch (e) {
        if (!controller.signal.aborted) fail(e);
      }
    })();
    return () => {
      closed = true;
      controller.abort();
    };
  }

  const client: ServerClient = {
    config: { baseUrl, token },

    async health() {
      // /api/health is unauthenticated on the server, but sending the
      // standard headers is harmless and keeps one code path.
      return request<{ ok: boolean; service: string; time: string }>('/api/health', {}, 5_000);
    },

    async probe() {
      return client.listPlatforms();
    },

    async listAccounts(options) {
      const qs = options?.includeArchived ? '?includeArchived=1' : '';
      return request<PoolAccount[]>(`/api/accounts${qs}`);
    },

    async getAccount(id) {
      return request<PoolAccount>(`/api/accounts/${encodeURIComponent(id)}`);
    },

    async createAccount(input) {
      return request<PoolAccount>('/api/accounts', {
        method: 'POST',
        body: JSON.stringify(input),
      });
    },

    async updateAccount(id, patch) {
      return request<PoolAccount>(`/api/accounts/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
    },

    async archiveAccount(id) {
      await request(`/api/accounts/${encodeURIComponent(id)}/archive`, { method: 'POST' });
    },

    async listPlatforms() {
      return request<ServerPlatformStatus[]>('/api/platforms');
    },

    async platformCredentialsStatus(platformId) {
      const res = await request<{ configured: boolean; updatedAt: string | null }>(
        `/api/platforms/${encodeURIComponent(platformId)}/credentials`,
      );
      return { configured: res.configured, updatedAt: res.updatedAt };
    },

    async listAudit(limit = 200) {
      return request<ServerAuditRow[]>(`/api/audit?limit=${Math.max(1, Math.min(limit, 1000))}`);
    },

    async brainInsights() {
      return request<Record<string, unknown>>('/api/brain/insights');
    },

    async brainWorkflows() {
      return request<{ library: unknown }>('/api/brain/workflows');
    },

    async brainProposals() {
      return request<{ proposals: unknown[]; trust: Record<string, number> }>('/api/brain/proposals');
    },

    openEventStream,
  };
  return client;
}

/** Build a client from the saved Dexie config, or null when unconfigured. */
export async function getConfiguredClient(): Promise<ServerClient | null> {
  const config = await getServerConfig();
  return config ? createServerClient(config) : null;
}

/**
 * One-shot connection test for arbitrary URL/token (Settings card):
 * health first (unauthenticated), then an authenticated probe so a
 * wrong token is reported as such instead of a false "online".
 */
export async function testServerConnection(
  config: ServerConfig,
  fetchImpl?: FetchImpl,
): Promise<{ health: { service: string; time: string }; platforms: ServerPlatformStatus[] }> {
  const client = createServerClient(
    { baseUrl: normalizeBaseUrl(config.baseUrl), token: config.token.trim() },
    fetchImpl,
  );
  const health = await client.health();
  const platforms = await client.probe();
  return { health, platforms };
}
