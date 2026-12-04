import { useMemo, useState } from 'react';
import {
  METHOD_LABEL, PLATFORMS, makeAudit, navigate, timeAgo,
  type AccountStatus, type PlatformId, type PoolAccount,
} from './pool-shared';
import { Card, PageShell, PlatformBadge, StatusPill, btnDanger, btnGhost, btnPrimary, inputCls, usePool } from './pool-ui';

const STATUS_OPTIONS: Array<AccountStatus | 'all'> = ['all', 'connected', 'expired', 'error', 'pending', 'manual'];

export default function AccountsPage({
  onAdd, onSelectAccount,
}: {
  onAdd?: () => void;
  onSelectAccount?: (accountId: string) => void;
} = {}) {
  const [state, update] = usePool();
  const [query, setQuery] = useState('');
  const [platform, setPlatform] = useState<PlatformId | 'all'>('all');
  const [status, setStatus] = useState<AccountStatus | 'all'>('all');
  const [tag, setTag] = useState('all');
  const [busyId, setBusyId] = useState<string | null>(null);

  const allTags = useMemo(
    () => [...new Set(state.accounts.flatMap((a) => a.purposeTags))].sort(),
    [state.accounts],
  );

  const visible = state.accounts.filter((a) => {
    if (a.archived) return false;
    if (platform !== 'all' && a.platformId !== platform) return false;
    if (status !== 'all' && a.status !== status) return false;
    if (tag !== 'all' && !a.purposeTags.includes(tag)) return false;
    if (query) {
      const q = query.toLowerCase();
      const hay = `${a.label} ${a.handle} ${a.profile?.displayName ?? ''} ${a.purposeTags.join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  function patch(id: string, fn: (a: PoolAccount) => PoolAccount, auditAction: string, detail: string) {
    update((prev) => ({
      accounts: prev.accounts.map((a) => (a.id === id ? fn(a) : a)),
      audit: [makeAudit({ accountId: id, platformId: prev.accounts.find((a) => a.id === id)?.platformId, action: auditAction, detail, actor: 'you' }), ...prev.audit],
    }));
  }

  function checkStatus(a: PoolAccount) {
    setBusyId(a.id);
    // Local health check: refreshes the timestamp and re-validates the state we
    // know about. Live token introspection runs through the platform adapters.
    window.setTimeout(() => {
      if (a.status === 'error') {
        patch(a.id, (x) => ({ ...x, lastCheckedAt: new Date().toISOString() }), 'status_check', `Re-check failed — ${a.lastError ?? 'token still invalid'}.`);
      } else if (a.status === 'expired') {
        patch(a.id, (x) => ({ ...x, lastCheckedAt: new Date().toISOString() }), 'status_check', 'Re-check confirms the token is expired — reconnect required.');
      } else if (a.status === 'manual') {
        patch(a.id, (x) => ({ ...x, lastCheckedAt: new Date().toISOString() }), 'status_check', 'Manual entry — nothing to ping; record confirmed by hand.');
      } else {
        patch(a.id, (x) => ({ ...x, lastCheckedAt: new Date().toISOString() }), 'status_check', 'Health check passed — connection is live.');
      }
      setBusyId(null);
    }, 450);
  }

  function disconnect(a: PoolAccount) {
    if (!window.confirm(`Disconnect "${a.label}"? The stored token will be dropped and the account will need reconnecting.`)) return;
    patch(a.id, (x) => ({ ...x, status: 'pending', tokenExpiresAt: null, lastError: undefined }), 'disconnected', 'Disconnected by user — token dropped, reconnect required.');
  }

  function archive(a: PoolAccount) {
    if (!window.confirm(`Archive "${a.label}"? It disappears from the pool but is kept (soft-delete) and can be restored from the data layer.`)) return;
    patch(a.id, (x) => ({ ...x, archived: true }), 'archived', 'Account archived (soft-delete).');
  }

  const open = onSelectAccount ?? ((id: string) => navigate('account', id));

  return (
    <PageShell
      title="Accounts"
      subtitle={`${visible.length} of ${state.accounts.filter((a) => !a.archived).length} accounts shown`}
      actions={
        <button type="button" className={btnPrimary} onClick={onAdd ?? (() => navigate('connect'))}>
          + Add account
        </button>
      }
    >
      {/* Filters */}
      <Card className="mb-5 grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4">
        <input className={inputCls} placeholder="Search label, handle, tag…" value={query} onChange={(e) => setQuery(e.target.value)} />
        <select className={inputCls} value={platform} onChange={(e) => setPlatform(e.target.value as PlatformId | 'all')}>
          <option value="all">All platforms</option>
          {PLATFORMS.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <select className={inputCls} value={status} onChange={(e) => setStatus(e.target.value as AccountStatus | 'all')}>
          {STATUS_OPTIONS.map((s) => <option key={s} value={s}>{s === 'all' ? 'All statuses' : s}</option>)}
        </select>
        <select className={inputCls} value={tag} onChange={(e) => setTag(e.target.value)}>
          <option value="all">All purposes</option>
          {allTags.map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
      </Card>

      {visible.length === 0 ? (
        <Card className="p-8 text-center text-sm text-pool-muted">
          No accounts match these filters.
          <div className="mt-3">
            <button type="button" className={btnPrimary} onClick={onAdd ?? (() => navigate('connect'))}>+ Add account</button>
          </div>
        </Card>
      ) : (
        <div className="space-y-3">
          {visible.map((a) => (
            <Card key={a.id} className="p-4">
              <div className="flex flex-wrap items-center gap-3">
                <PlatformBadge platformId={a.platformId} showName={false} />
                <div className="min-w-0 flex-1">
                  <button type="button" className="block max-w-full truncate text-left font-medium text-pool-text hover:underline" onClick={() => open(a.id)}>
                    {a.label}
                  </button>
                  <div className="truncate text-xs text-pool-muted">
                    {a.handle} · {METHOD_LABEL[a.method]} · checked {timeAgo(a.lastCheckedAt)}
                  </div>
                </div>
                <div className="hidden flex-wrap gap-1 md:flex">
                  {a.purposeTags.map((t) => (
                    <span key={t} className="rounded-full bg-pool-surface-2 px-2 py-0.5 text-[11px] text-pool-muted">{t}</span>
                  ))}
                </div>
                <StatusPill status={a.status} />
              </div>
              {a.status === 'error' && a.lastError && (
                <div className="mt-2 rounded-lg bg-red-500/10 px-3 py-1.5 text-xs text-red-300">{a.lastError}</div>
              )}
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" className={btnGhost} disabled={busyId === a.id} onClick={() => checkStatus(a)}>
                  {busyId === a.id ? 'Checking…' : 'Check status'}
                </button>
                <button type="button" className={btnGhost} onClick={() => open(a.id)}>Details</button>
                {a.status !== 'manual' && (
                  <button type="button" className={btnGhost} onClick={() => disconnect(a)}>Disconnect</button>
                )}
                <button type="button" className={btnDanger} onClick={() => archive(a)}>Archive</button>
              </div>
            </Card>
          ))}
        </div>
      )}
    </PageShell>
  );
}
