/**
 * Web app <-> backend sync tests (src/core/sync.ts + serverClient.ts).
 *
 * Everything is mocked at the ServerClient interface level: a fake
 * in-memory server client and an in-memory SyncStore stand in for the
 * real backend and Dexie. No network, no IndexedDB.
 *
 * Covered:
 *  - pull of new/changed server accounts into the local store
 *  - conflict resolution by updatedAt: server wins when its row is
 *    newer than the local edit (and when it is not, the local edit is
 *    pushed with PATCH)
 *  - offline behaviour: sync reports `offline` and touches nothing;
 *    an account created offline is POSTed on reconnect, its local id
 *    is replaced by the server-assigned id, and audit references are
 *    rewritten
 *  - SSE events set the refresh flag and schedule a refresh sync
 *  - the real HTTP client: Bearer header, error normalization
 *    (ServerUnavailableError / ServerHttpError)
 */

import { describe, it, expect, vi } from 'vitest';
import type { AuditEntry as CanonicalAuditEntry, PoolAccount } from '../types/pool';
import {
  ServerHttpError,
  ServerUnavailableError,
  createServerClient,
  type ServerAuditRow,
  type ServerClient,
  type ServerEvent,
  type ServerPlatformStatus,
} from '../core/serverClient';
import {
  SyncManager,
  createSyncEngine,
  getSyncStatus,
  serverAuditToCanonical,
  subscribeSyncStatus,
  type SyncMeta,
  type SyncStore,
} from '../core/sync';

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

function acct(partial: Partial<PoolAccount> & { id: string }): PoolAccount {
  return {
    platformId: 'telegram',
    label: 'Account',
    tags: [],
    status: 'connected',
    connectionMethod: 'manual',
    archived: false,
    metadata: {},
    createdAt: '2026-01-01T08:00:00.000Z',
    updatedAt: '2026-01-01T09:00:00.000Z',
    ...partial,
  };
}

/* --------------------------- fake server --------------------------- */

class FakeServerClient implements ServerClient {
  readonly config = { baseUrl: 'http://fake:47831', token: 'test-token' };
  online = true;
  accounts = new Map<string, PoolAccount>();
  auditRows: ServerAuditRow[] = [];
  platforms: ServerPlatformStatus[] = [];
  /** Server clock used to stamp rows it creates/updates. */
  clock = '2026-01-01T12:00:00.000Z';
  private createSeq = 0;
  calls = {
    create: [] as Record<string, unknown>[],
    update: [] as { id: string; patch: Record<string, unknown> }[],
    archive: [] as string[],
  };
  private eventHandler: ((event: ServerEvent) => void) | null = null;

  private guard(): void {
    if (!this.online) throw new ServerUnavailableError('fake server is down');
  }

  async health() {
    this.guard();
    return { ok: true, service: 'account-pool', time: this.clock };
  }
  async probe() {
    return this.listPlatforms();
  }
  async listAccounts() {
    this.guard();
    return [...this.accounts.values()].map(clone);
  }
  async getAccount(id: string) {
    this.guard();
    const found = this.accounts.get(id);
    if (!found) throw new ServerHttpError(404, 'account not found');
    return clone(found);
  }
  async createAccount(input: Record<string, unknown>) {
    this.guard();
    this.calls.create.push(clone(input));
    const account = acct({
      ...(input as Partial<PoolAccount>),
      id: `srv-gen-${++this.createSeq}`,
      createdAt: this.clock,
      updatedAt: this.clock,
    });
    this.accounts.set(account.id, account);
    return clone(account);
  }
  async updateAccount(id: string, patch: Record<string, unknown>) {
    this.guard();
    const existing = this.accounts.get(id);
    if (!existing) throw new ServerHttpError(404, 'account not found');
    this.calls.update.push({ id, patch: clone(patch) });
    const updated: PoolAccount = {
      ...existing,
      ...(patch as Partial<PoolAccount>),
      id,
      updatedAt: this.clock,
    };
    this.accounts.set(id, updated);
    return clone(updated);
  }
  async archiveAccount(id: string) {
    this.guard();
    this.calls.archive.push(id);
    const existing = this.accounts.get(id);
    if (existing) this.accounts.set(id, { ...existing, archived: true, updatedAt: this.clock });
  }
  async listPlatforms() {
    this.guard();
    return clone(this.platforms);
  }
  async platformCredentialsStatus() {
    this.guard();
    return { configured: false, updatedAt: null };
  }
  async listAudit() {
    this.guard();
    return clone(this.auditRows);
  }
  async brainInsights() {
    return {};
  }
  async brainWorkflows() {
    return { library: null };
  }
  async brainProposals() {
    return { proposals: [], trust: {} };
  }
  openEventStream(onEvent: (event: ServerEvent) => void) {
    this.eventHandler = onEvent;
    return () => {
      this.eventHandler = null;
    };
  }
  emit(type: string, data: unknown): void {
    this.eventHandler?.({ type, data });
  }
}

/* --------------------------- fake store ---------------------------- */

class MemoryStore implements SyncStore {
  accounts = new Map<string, PoolAccount>();
  audit = new Map<string, CanonicalAuditEntry>();
  meta: SyncMeta = { lastSyncAt: null, serverBase: {}, idMap: {}, serverPlatforms: null };
  dirty: Record<string, string> = {};
  adoptCalls: { removeIds: string[] }[] = [];

  async loadAccounts() {
    return [...this.accounts.values()].map(clone);
  }
  async loadAudit() {
    return [...this.audit.values()].map(clone);
  }
  async loadMeta() {
    return clone(this.meta);
  }
  async saveMeta(meta: SyncMeta) {
    this.meta = clone(meta);
  }
  async getDirty() {
    return { ...this.dirty };
  }
  async clearDirty(ids: string[]) {
    for (const id of ids) delete this.dirty[id];
  }
  async adopt(accounts: PoolAccount[], audit: CanonicalAuditEntry[], removeIds: string[]) {
    for (const id of removeIds) this.accounts.delete(id);
    for (const a of accounts) this.accounts.set(a.id, clone(a));
    this.audit = new Map(audit.map((e) => [e.id, clone(e)]));
    this.adoptCalls.push({ removeIds: [...removeIds] });
  }
}

/* ------------------------------ tests ------------------------------ */

describe('sync engine — pull', () => {
  it('adopts accounts that only exist on the server', async () => {
    const client = new FakeServerClient();
    const serverAccount = acct({ id: 'srv-1', label: 'From extension' });
    client.accounts.set('srv-1', serverAccount);
    const store = new MemoryStore();

    const outcome = await createSyncEngine({ client, store }).syncNow();

    expect(outcome.status).toBe('synced');
    expect(store.accounts.get('srv-1')?.label).toBe('From extension');
    expect(store.meta.serverBase['srv-1']).toBe(serverAccount.updatedAt);
    expect(store.meta.lastSyncAt).not.toBeNull();
  });

  it('merges server audit rows under srv: ids with a pageAction for the UI', async () => {
    const client = new FakeServerClient();
    client.auditRows = [
      {
        id: 7,
        at: '2026-01-01T09:30:00.000Z',
        actor: 'extension',
        action: 'account.added',
        target: 'srv-1',
        metadata: { platformId: 'telegram' },
      },
    ];
    const store = new MemoryStore();

    await createSyncEngine({ client, store }).syncNow();

    const entry = store.audit.get('srv:7');
    expect(entry).toBeDefined();
    expect(entry?.accountId).toBe('srv-1');
    expect(entry?.metadata?.origin).toBe('server');
    expect(entry?.metadata?.pageAction).toBe('account.added');
    expect(entry?.metadata?.actor).toBe('extension');
  });
});

describe('sync engine — conflicts (updatedAt decides, ties to the server)', () => {
  const base = '2026-01-01T09:00:00.000Z';

  function setup(localLabel: string, serverLabel: string, serverUpdatedAt: string, dirtyAt: string) {
    const client = new FakeServerClient();
    client.accounts.set('a1', acct({ id: 'a1', label: serverLabel, updatedAt: serverUpdatedAt }));
    const store = new MemoryStore();
    store.accounts.set('a1', acct({ id: 'a1', label: localLabel, updatedAt: base }));
    store.meta.serverBase = { a1: base };
    store.dirty = { a1: dirtyAt };
    return { client, store };
  }

  it('server wins when its row is newer than the local edit', async () => {
    const { client, store } = setup(
      'Local edit',
      'Server edit',
      '2026-01-01T11:00:00.000Z', // server changed after base…
      '2026-01-01T10:00:00.000Z', // …and after the local edit
    );
    const outcome = await createSyncEngine({ client, store }).syncNow();

    expect(outcome).toMatchObject({ status: 'synced', conflicts: 1, serverWins: 1, pushed: 0 });
    expect(store.accounts.get('a1')?.label).toBe('Server edit');
    expect(client.calls.update).toHaveLength(0);
    expect(store.dirty).toEqual({}); // losing edit is resolved, not re-pushed forever
  });

  it('local edit is PATCHed when the server row did not change since base', async () => {
    const { client, store } = setup('Local edit', 'Base label', base, '2026-01-01T10:00:00.000Z');
    const outcome = await createSyncEngine({ client, store }).syncNow();

    expect(outcome).toMatchObject({ status: 'synced', conflicts: 0, pushed: 1 });
    expect(client.calls.update).toHaveLength(1);
    expect(client.calls.update[0].patch.label).toBe('Local edit');
    // Local row now carries the server-stamped updatedAt from the PATCH response.
    expect(store.accounts.get('a1')?.updatedAt).toBe(client.clock);
    expect(store.dirty).toEqual({});
  });

  it('local edit wins a true conflict when it is newer than the server row', async () => {
    const { client, store } = setup(
      'Local edit',
      'Server edit',
      '2026-01-01T10:30:00.000Z',
      '2026-01-01T11:00:00.000Z',
    );
    const outcome = await createSyncEngine({ client, store }).syncNow();

    expect(outcome).toMatchObject({ status: 'synced', conflicts: 1, serverWins: 0, pushed: 1 });
    expect(store.accounts.get('a1')?.label).toBe('Local edit');
  });
});

describe('sync engine — offline create, push on reconnect', () => {
  it('reports offline without touching local data, then POSTs the local-only row', async () => {
    const client = new FakeServerClient();
    client.online = false;
    const store = new MemoryStore();
    const localOnly = acct({ id: 'loc-1', label: 'Created offline' });
    store.accounts.set('loc-1', localOnly);
    store.dirty = { 'loc-1': '2026-01-01T10:00:00.000Z' };
    store.audit.set('audit-1', {
      id: 'audit-1',
      at: Date.parse('2026-01-01T10:00:00.000Z'),
      action: 'account.added',
      accountId: 'loc-1',
      metadata: { pageAction: 'connect_started', actor: 'you' },
    });
    const engine = createSyncEngine({ client, store });

    const offlineOutcome = await engine.syncNow();
    expect(offlineOutcome.status).toBe('offline');
    expect(store.accounts.get('loc-1')).toBeDefined();
    expect(store.dirty).toEqual({ 'loc-1': '2026-01-01T10:00:00.000Z' });
    expect(store.adoptCalls).toHaveLength(0);

    client.online = true;
    const outcome = await engine.syncNow();

    expect(outcome).toMatchObject({ status: 'synced', pushed: 1 });
    expect(client.calls.create).toHaveLength(1);
    expect(client.calls.create[0].label).toBe('Created offline');
    // Local id replaced by the server-assigned id everywhere.
    expect(store.accounts.has('loc-1')).toBe(false);
    expect(store.accounts.get('srv-gen-1')?.label).toBe('Created offline');
    expect(store.adoptCalls.at(-1)?.removeIds).toEqual(['loc-1']);
    expect(store.meta.idMap['loc-1']).toBe('srv-gen-1');
    expect(store.audit.get('audit-1')?.accountId).toBe('srv-gen-1');
    expect(store.dirty).toEqual({});
  });

  it('returns unconfigured when no client exists', async () => {
    const outcome = await createSyncEngine({ client: null, store: new MemoryStore() }).syncNow();
    expect(outcome).toEqual({ status: 'unconfigured' });
  });
});

describe('sync manager — SSE live refresh', () => {
  it('an SSE event sets the refresh flag, notifies listeners and schedules a sync that pulls the change', async () => {
    const client = new FakeServerClient();
    const store = new MemoryStore();
    const scheduled: { fn: () => void }[] = [];
    const manager = SyncManager.withClient(client, store, {
      schedule: (fn) => {
        scheduled.push({ fn });
      },
    });
    // Open the stream the way init() does after the initial sync.
    (manager as unknown as { openStream(): void }).openStream();

    let notifications = 0;
    const unsubscribe = subscribeSyncStatus(() => {
      notifications += 1;
    });

    // External activity: the extension adds an account on the server,
    // then the server broadcasts the event.
    client.accounts.set('srv-9', acct({ id: 'srv-9', label: 'Added by extension' }));
    client.emit('account.added', { id: 'srv-9' });

    expect(getSyncStatus().refreshRequested).toBe(true);
    expect(notifications).toBeGreaterThan(0);
    expect(scheduled).toHaveLength(1);

    // Fire the debounce timer: the refresh sync runs and pulls srv-9.
    scheduled[0].fn();
    await vi.waitFor(() => {
      expect(store.accounts.get('srv-9')?.label).toBe('Added by extension');
    });
    expect(getSyncStatus().refreshRequested).toBe(false);
    expect(getSyncStatus().connection).toBe('online');
    unsubscribe();
    manager.stop();
  });
});

describe('serverAuditToCanonical', () => {
  it('maps server-only actions onto the canonical union', () => {
    const entry = serverAuditToCanonical({
      id: 3,
      at: '2026-01-01T09:00:00.000Z',
      actor: 'cli',
      action: 'account.status_checked',
      target: 'srv-1',
      metadata: {},
    });
    expect(entry.id).toBe('srv:3');
    expect(entry.action).toBe('account.status_changed');
    expect(entry.accountId).toBe('srv-1');
  });
});

describe('HTTP server client (stub fetch)', () => {
  function stubFetch(handler: (url: string, init?: RequestInit) => Promise<unknown>) {
    return vi.fn(handler) as unknown as typeof fetch;
  }
  const jsonResponse = (status: number, body: unknown) =>
    ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
      body: null,
    }) as unknown as Response;

  it('sends the Bearer token and parses JSON', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const fetchImpl = stubFetch(async (url: string, init?: RequestInit) => {
      seenUrl = url;
      seenInit = init;
      return jsonResponse(200, { ok: true, service: 'account-pool', time: 't' });
    });
    const client = createServerClient({ baseUrl: 'http://localhost:47831/', token: 'sekrit' }, fetchImpl);
    const health = await client.health();
    expect(health.ok).toBe(true);
    expect(seenUrl).toBe('http://localhost:47831/api/health');
    expect((seenInit?.headers as Record<string, string>).Authorization).toBe('Bearer sekrit');
  });

  it('normalizes a network failure to ServerUnavailableError', async () => {
    const fetchImpl = stubFetch(async () => {
      throw new TypeError('fetch failed');
    });
    const client = createServerClient({ baseUrl: 'http://localhost:47831', token: 'x' }, fetchImpl);
    await expect(client.health()).rejects.toBeInstanceOf(ServerUnavailableError);
  });

  it('normalizes an HTTP 401 to ServerHttpError with the server message', async () => {
    const fetchImpl = stubFetch(async () => jsonResponse(401, { error: 'unauthorized' }));
    const client = createServerClient({ baseUrl: 'http://localhost:47831', token: 'bad' }, fetchImpl);
    await expect(client.listAccounts()).rejects.toMatchObject({
      name: 'ServerHttpError',
      status: 401,
      message: 'unauthorized',
    });
  });
});
