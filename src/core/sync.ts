/* ------------------------------------------------------------------ */
/* sync.ts — web app <-> backend sync engine.                          */
/*                                                                     */
/* The self-hosted backend (server/) is the system hub; this engine    */
/* makes the web app a first-class client of it while keeping the      */
/* app fully usable offline:                                           */
/*                                                                     */
/*  - Reads are server-first: syncNow() pulls accounts, platform       */
/*    status and audit from the server and reconciles them into the    */
/*    local Dexie DB (which remains the pages' only data source via    */
/*    pool-shared.ts — pages are unchanged).                           */
/*  - Local edits made offline are tracked as a dirty map (Dexie       */
/*    appSettings, maintained by pool-shared.saveState) and pushed     */
/*    on reconnect: PATCH for accounts the server knows, POST for      */
/*    local-only rows (the server assigns its own id; the local row    */
/*    is replaced and audit references are rewritten).                 */
/*  - Conflicts (both sides changed since the last sync): the row      */
/*    with the newer updatedAt wins — the server's updatedAt vs the    */
/*    local edit time recorded in the dirty map. Ties go to the        */
/*    server.                                                          */
/*  - The SSE /api/events stream keeps the UI live: any event from     */
/*    the extension / CLI / brain sets the refresh flag and schedules  */
/*    a debounced syncNow().                                           */
/*                                                                     */
/* Platform credentials are NOT synced: the Connect wizard keeps       */
/* using the local encrypted vault exactly as before.                  */
/* ------------------------------------------------------------------ */

import { useSyncExternalStore } from 'react';
import { db } from '../db/schema';
import type {
  AuditAction,
  AuditEntry as CanonicalAuditEntry,
  PlatformId as CanonicalPlatformId,
  PoolAccount as CanonicalAccount,
} from '../types/pool';
import {
  adoptSyncedState,
  clearDirtyAccountIds,
  getDirtyAccountIds,
} from '../pages/pool-shared';
import {
  ServerUnavailableError,
  createServerClient,
  getServerConfig,
  type ServerAuditRow,
  type ServerClient,
  type ServerPlatformStatus,
} from './serverClient';

/* ------------------------------ meta ------------------------------- */

export const SYNC_META_KEY = 'sync:meta:v1';

export interface SyncMeta {
  lastSyncAt: string | null;
  /** accountId -> server updatedAt observed at the last successful sync. */
  serverBase: Record<string, string>;
  /** localId -> serverId for rows pushed via POST (server assigns ids). */
  idMap: Record<string, string>;
  /** Latest platform status snapshot pulled from the server. */
  serverPlatforms: ServerPlatformStatus[] | null;
}

const emptyMeta = (): SyncMeta => ({
  lastSyncAt: null,
  serverBase: {},
  idMap: {},
  serverPlatforms: null,
});

/* --------------------------- store iface ---------------------------- */

export interface SyncStore {
  loadAccounts(): Promise<CanonicalAccount[]>;
  loadAudit(): Promise<CanonicalAuditEntry[]>;
  loadMeta(): Promise<SyncMeta>;
  saveMeta(meta: SyncMeta): Promise<void>;
  /** accountId -> ISO time of latest unsynced local edit. */
  getDirty(): Promise<Record<string, string>>;
  clearDirty(ids: string[]): Promise<void>;
  /** Persist the reconciled rows and refresh the page-facing cache. */
  adopt(
    accounts: CanonicalAccount[],
    audit: CanonicalAuditEntry[],
    removeAccountIds: string[],
  ): Promise<void>;
}

/** Production store: Dexie tables + pool-shared's cache adoption. */
export function createDexieSyncStore(): SyncStore {
  return {
    async loadAccounts() {
      return db.accounts.toArray();
    },
    async loadAudit() {
      return db.auditLog.toArray();
    },
    async loadMeta() {
      try {
        const row = await db.appSettings.get(SYNC_META_KEY);
        if (row?.value && typeof row.value === 'object') {
          return { ...emptyMeta(), ...(row.value as Partial<SyncMeta>) };
        }
      } catch { /* fall through to empty meta */ }
      return emptyMeta();
    },
    async saveMeta(meta) {
      await db.appSettings.put({
        key: SYNC_META_KEY,
        value: meta,
        updatedAt: new Date().toISOString(),
      });
    },
    getDirty: () => getDirtyAccountIds(),
    clearDirty: (ids) => clearDirtyAccountIds(ids),
    adopt: (accounts, audit, removeIds) => adoptSyncedState(accounts, audit, removeIds),
  };
}

/* ------------------------- audit conversion ------------------------- */

const CANONICAL_ACTIONS: ReadonlySet<string> = new Set<AuditAction>([
  'account.added',
  'account.updated',
  'account.connected',
  'account.disconnected',
  'account.status_changed',
  'account.archived',
  'account.restored',
  'credentials.updated',
  'credentials.cleared',
  'vault.initialized',
  'vault.unlocked',
  'vault.locked',
]);

const PLATFORM_IDS: ReadonlySet<string> = new Set([
  'google-workspace',
  'facebook',
  'instagram',
  'tiktok',
  'x',
  'telegram',
]);

/**
 * Convert one server audit_log row into a canonical Dexie audit entry.
 * The id is namespaced (`srv:<n>`) so it can never collide with local
 * string ids. `metadata.pageAction` + `metadata.actor` are set so the
 * entry surfaces in the pages' audit views (pool-shared only displays
 * entries carrying a pageAction) — external activity from the
 * extension/CLI/brain becomes visible in the web UI.
 */
export function serverAuditToCanonical(row: ServerAuditRow): CanonicalAuditEntry {
  const action: AuditAction = CANONICAL_ACTIONS.has(row.action)
    ? (row.action as AuditAction)
    : row.action === 'account.status_checked'
      ? 'account.status_changed'
      : 'account.updated';
  const meta = row.metadata ?? {};
  const platformFromMeta =
    typeof meta.platformId === 'string' && PLATFORM_IDS.has(meta.platformId)
      ? (meta.platformId as CanonicalPlatformId)
      : undefined;
  const isAccountAction = row.action.startsWith('account.');
  return {
    id: `srv:${row.id}`,
    at: Date.parse(row.at) || Date.now(),
    action,
    platformId: platformFromMeta ?? (row.action.startsWith('credentials.') && row.target && PLATFORM_IDS.has(row.target) ? (row.target as CanonicalPlatformId) : undefined),
    accountId: isAccountAction && row.target ? row.target : undefined,
    detail:
      typeof meta.detail === 'string'
        ? meta.detail
        : `Server event ${row.action}${row.target ? ` · ${row.target}` : ''} (via ${row.actor}).`,
    metadata: {
      origin: 'server',
      serverAction: row.action,
      pageAction: row.action,
      actor: row.actor,
      ...meta,
    },
  };
}

/* ------------------------------ engine ------------------------------ */

export type SyncOutcome =
  | { status: 'unconfigured' }
  | { status: 'offline'; error: string }
  | {
      status: 'synced';
      pulled: number;
      pushed: number;
      conflicts: number;
      serverWins: number;
    };

export interface SyncEngineDeps {
  /** Null when no backend has been configured yet. */
  client: ServerClient | null;
  store: SyncStore;
}

export interface SyncEngine {
  syncNow(): Promise<SyncOutcome>;
}

function accountPatch(account: CanonicalAccount) {
  return {
    label: account.label,
    handle: account.handle,
    externalId: account.externalId,
    purpose: account.purpose,
    tags: account.tags,
    status: account.status,
    connectionMethod: account.connectionMethod,
    connectedAt: account.connectedAt,
    lastCheckedAt: account.lastCheckedAt,
    lastError: account.lastError,
    grantedScopes: account.grantedScopes,
    metadata: account.metadata,
    archived: account.archived,
  };
}

export function createSyncEngine(deps: SyncEngineDeps): SyncEngine {
  const { store } = deps;
  let inFlight: Promise<SyncOutcome> | null = null;

  async function runSync(): Promise<SyncOutcome> {
    const client = deps.client;
    if (!client) return { status: 'unconfigured' };

    // 1) Reachability first — a failed health check means "offline",
    //    and nothing local is touched.
    try {
      await client.health();
    } catch (e) {
      return {
        status: 'offline',
        error: e instanceof Error ? e.message : 'Backend unreachable.',
      };
    }

    let serverAccounts: CanonicalAccount[];
    let serverPlatforms: ServerPlatformStatus[];
    let serverAuditRows: ServerAuditRow[];
    try {
      [serverAccounts, serverPlatforms, serverAuditRows] = await Promise.all([
        client.listAccounts({ includeArchived: true }),
        client.listPlatforms(),
        client.listAudit(300),
      ]);
    } catch (e) {
      if (e instanceof ServerUnavailableError) {
        return { status: 'offline', error: e.message };
      }
      throw e;
    }

    const [localAccounts, localAudit, meta, dirty] = await Promise.all([
      store.loadAccounts(),
      store.loadAudit(),
      store.loadMeta(),
      store.getDirty(),
    ]);

    const serverById = new Map(serverAccounts.map((a) => [a.id, a]));
    const localById = new Map(localAccounts.map((a) => [a.id, a]));
    const finalById = new Map<string, CanonicalAccount>();
    const removeIds: string[] = [];
    const pushedIds: string[] = [];
    let pushed = 0;
    let conflicts = 0;
    let serverWins = 0;

    const pushUpdate = async (local: CanonicalAccount): Promise<CanonicalAccount> => {
      const updated = await client.updateAccount(local.id, accountPatch(local));
      pushed += 1;
      pushedIds.push(local.id);
      return updated;
    };

    // 2) Reconcile every account the server knows.
    for (const server of serverAccounts) {
      const local = localById.get(server.id);
      const dirtyAt = dirty[server.id];
      if (!local) {
        if (dirtyAt !== undefined) {
          // Deleted locally while offline — archive it on the server
          // (the server has no hard delete; archived is its soft-delete).
          await client.archiveAccount(server.id);
          pushed += 1;
          pushedIds.push(server.id);
          continue;
        }
        finalById.set(server.id, server); // brand-new from the server
        continue;
      }
      if (dirtyAt === undefined) {
        finalById.set(server.id, server); // no local edit: server copy rules
        continue;
      }
      const serverChanged = meta.serverBase[server.id] !== server.updatedAt;
      if (!serverChanged) {
        finalById.set(server.id, await pushUpdate(local));
      } else {
        // Both sides changed since the last sync — updatedAt decides,
        // ties go to the server.
        conflicts += 1;
        if (server.updatedAt >= dirtyAt) {
          serverWins += 1;
          finalById.set(server.id, server);
          pushedIds.push(server.id); // dirty flag resolved (discarded)
        } else {
          finalById.set(server.id, await pushUpdate(local));
        }
      }
    }

    // 3) Local rows the server does not know.
    for (const local of localAccounts) {
      if (serverById.has(local.id) || finalById.has(local.id)) continue;
      const knownToServer = meta.serverBase[local.id] !== undefined;
      if (!knownToServer) {
        // Local-only row (created offline / before first sync): push it.
        // The server assigns its own id — adopt the returned row, drop
        // the local-id row, and rewrite audit references below.
        const { id: _localId, createdAt: _c, updatedAt: _u, ...createInput } = local;
        const created = await client.createAccount(createInput);
        pushed += 1;
        pushedIds.push(local.id);
        meta.idMap[local.id] = created.id;
        removeIds.push(local.id);
        finalById.set(created.id, created);
      }
      // Rows the server knew at base time but no longer returns were
      // removed server-side (defensive; the API never hard-deletes) —
      // server wins: drop them locally (via removeIds, so they do not
      // resurrect from Dexie on the next hydration).
      else {
        removeIds.push(local.id);
      }
    }

    // 4) Audit: append-only merge. Local entries stay; server entries
    //    are added under their `srv:` ids. References to pushed local
    //    ids are rewritten to the server-assigned ids.
    const auditById = new Map<string, CanonicalAuditEntry>();
    for (const entry of localAudit) {
      const mappedId = entry.accountId ? (meta.idMap[entry.accountId] ?? entry.accountId) : undefined;
      auditById.set(entry.id, mappedId !== entry.accountId ? { ...entry, accountId: mappedId } : entry);
    }
    for (const row of serverAuditRows) {
      const entry = serverAuditToCanonical(row);
      if (!auditById.has(entry.id)) auditById.set(entry.id, entry);
    }

    // 5) Persist + refresh the page cache.
    const finalAccounts = [...finalById.values()];
    await store.adopt(finalAccounts, [...auditById.values()], removeIds);
    if (pushedIds.length > 0) await store.clearDirty(pushedIds);

    meta.serverBase = Object.fromEntries(finalAccounts.map((a) => [a.id, a.updatedAt]));
    meta.serverPlatforms = serverPlatforms;
    meta.lastSyncAt = new Date().toISOString();
    await store.saveMeta(meta);

    return {
      status: 'synced',
      pulled: finalAccounts.length,
      pushed,
      conflicts,
      serverWins,
    };
  }

  return {
    syncNow() {
      if (!inFlight) {
        inFlight = runSync().finally(() => {
          inFlight = null;
        });
      }
      return inFlight;
    },
  };
}

/* --------------------- status store + manager ----------------------- */

export type SyncConnectionState =
  | 'unconfigured'
  | 'offline'
  | 'syncing'
  | 'online'
  | 'error';

export interface SyncStatus {
  connection: SyncConnectionState;
  /** ISO time of the last successful sync, null before the first one. */
  lastSyncAt: string | null;
  /** Local edits waiting to be pushed. */
  pendingPushes: number;
  lastError: string | null;
  /** True after an SSE event arrived and before the refresh sync ran. */
  refreshRequested: boolean;
  serverPlatforms: ServerPlatformStatus[] | null;
}

const initialStatus: SyncStatus = {
  connection: 'unconfigured',
  lastSyncAt: null,
  pendingPushes: 0,
  lastError: null,
  refreshRequested: false,
  serverPlatforms: null,
};

let statusSnapshot: SyncStatus = initialStatus;
const statusListeners = new Set<() => void>();

function setStatus(patch: Partial<SyncStatus>): void {
  statusSnapshot = { ...statusSnapshot, ...patch };
  for (const listener of [...statusListeners]) listener();
}

export function getSyncStatus(): SyncStatus {
  return statusSnapshot;
}

export function subscribeSyncStatus(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

/** React hook: live sync status for banners / the Settings card. */
export function useSyncStatus(): SyncStatus {
  return useSyncExternalStore(subscribeSyncStatus, getSyncStatus, getSyncStatus);
}

const SSE_DEBOUNCE_MS = 800;
const SSE_RECONNECT_MS = 5_000;

export interface SyncManagerOptions {
  /** Injectable scheduler (tests); defaults to setTimeout. */
  schedule?: (fn: () => void, ms: number) => void;
}

/**
 * Owns the live wiring: builds the engine from the saved config,
 * runs an initial sync, subscribes to the SSE stream and turns
 * external events (extension / CLI / brain activity) into debounced
 * refresh syncs. Re-call initSync() after the server config changes.
 */
export class SyncManager {
  private engine: SyncEngine | null = null;
  private client: ServerClient | null = null;
  private store: SyncStore;
  private scheduleFn: (fn: () => void, ms: number) => void;
  private closeStream: (() => void) | null = null;
  private refreshScheduled = false;
  private started = false;

  constructor(store?: SyncStore, options?: SyncManagerOptions) {
    this.store = store ?? createDexieSyncStore();
    this.scheduleFn =
      options?.schedule ??
      ((fn, ms) => {
        setTimeout(fn, ms);
      });
  }

  /** Build a manager around an explicit client (tests / connection test).
   *  The manager is pre-started: noteServerEvent/openStream work without
   *  a separate init() (which would rebuild the client from Dexie). */
  static withClient(client: ServerClient | null, store: SyncStore, options?: SyncManagerOptions): SyncManager {
    const manager = new SyncManager(store, options);
    manager.client = client;
    manager.engine = createSyncEngine({ client, store });
    manager.started = true;
    return manager;
  }

  async init(): Promise<void> {
    this.stop();
    const config = await getServerConfig();
    if (!config) {
      this.client = null;
      this.engine = null;
      setStatus({ ...initialStatus, connection: 'unconfigured' });
      return;
    }
    this.client = createServerClient(config);
    this.engine = createSyncEngine({ client: this.client, store: this.store });
    this.started = true;
    await this.refreshPendingCount();
    await this.syncNow();
    this.openStream();
  }

  stop(): void {
    this.started = false;
    this.closeStream?.();
    this.closeStream = null;
  }

  async refreshPendingCount(): Promise<void> {
    try {
      const dirty = await this.store.getDirty();
      setStatus({ pendingPushes: Object.keys(dirty).length });
    } catch { /* non-fatal */ }
  }

  async syncNow(): Promise<SyncOutcome> {
    if (!this.engine) return { status: 'unconfigured' };
    setStatus({ connection: 'syncing' });
    try {
      const outcome = await this.engine.syncNow();
      if (outcome.status === 'synced') {
        const meta = await this.store.loadMeta();
        setStatus({
          connection: 'online',
          lastSyncAt: meta.lastSyncAt,
          serverPlatforms: meta.serverPlatforms,
          lastError: null,
          refreshRequested: false,
        });
      } else if (outcome.status === 'offline') {
        setStatus({ connection: 'offline', lastError: outcome.error });
      } else {
        setStatus({ connection: 'unconfigured' });
      }
      await this.refreshPendingCount();
      return outcome;
    } catch (e) {
      setStatus({
        connection: 'error',
        lastError: e instanceof Error ? e.message : 'Sync failed.',
      });
      await this.refreshPendingCount();
      return { status: 'offline', error: e instanceof Error ? e.message : 'Sync failed.' };
    }
  }

  /**
   * An SSE event arrived from the backend (something else — extension,
   * CLI, brain — changed the pool). Flag the refresh and schedule a
   * debounced sync so the web UI picks the change up live.
   */
  noteServerEvent(_event?: { type: string; data: unknown }): void {
    if (!this.started) return;
    setStatus({ refreshRequested: true });
    if (this.refreshScheduled) return;
    this.refreshScheduled = true;
    this.scheduleFn(() => {
      this.refreshScheduled = false;
      if (this.started) void this.syncNow();
    }, SSE_DEBOUNCE_MS);
  }

  private openStream(): void {
    if (!this.client || !this.started) return;
    this.closeStream = this.client.openEventStream(
      (event) => this.noteServerEvent(event),
      () => {
        // Stream dropped (server restart, sleep, …): mark offline and
        // retry the stream after a pause while the manager lives.
        if (!this.started) return;
        setStatus({ connection: 'offline', lastError: 'Live event stream disconnected.' });
        this.scheduleFn(() => {
          if (this.started) this.openStream();
        }, SSE_RECONNECT_MS);
      },
    );
  }
}

let defaultManager: SyncManager | null = null;

export function getSyncManager(): SyncManager {
  defaultManager ??= new SyncManager();
  return defaultManager;
}

/** App-shell entry point: configure + initial sync + live stream. */
export async function initSync(): Promise<void> {
  await getSyncManager().init();
}

/** Manual "Sync now" for the Settings card / banner. */
export async function syncNow(): Promise<SyncOutcome> {
  return getSyncManager().syncNow();
}
