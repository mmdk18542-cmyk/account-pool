import { PLATFORMS, formatDate, navigate, timeAgo, type PoolAccount } from './pool-shared';
import { Card, PageShell, PlatformBadge, StatusPill, btnGhost, btnPrimary, usePool } from './pool-ui';

export default function DashboardPage({
  onNavigate, onSelectAccount,
}: {
  onNavigate?: (page: string, param?: string) => void;
  onSelectAccount?: (accountId: string) => void;
} = {}) {
  const [state] = usePool();
  const go = onNavigate ?? navigate;
  const openAccount = onSelectAccount ?? ((id: string) => go('account', id));

  const active = state.accounts.filter((a) => !a.archived);
  const total = active.length;
  const connected = active.filter((a) => a.status === 'connected').length;
  const attention = active.filter((a) => a.status === 'expired' || a.status === 'error');
  const healthPct = total === 0 ? 100 : Math.round((connected / total) * 100);
  const recentAudit = [...state.audit].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 8);

  const stats = [
    { label: 'Total accounts', value: total, sub: `across ${PLATFORMS.length} platforms` },
    { label: 'Connected', value: connected, sub: `${healthPct}% of the pool healthy` },
    { label: 'Need attention', value: attention.length, sub: 'expired or in error state' },
    { label: 'Manual entries', value: active.filter((a) => a.status === 'manual').length, sub: 'tracked without a live token' },
  ];

  return (
    <PageShell
      title="Account Pool"
      subtitle="Every linked account — Google Workspace, Facebook, Instagram, TikTok, X and Telegram — in one place."
      actions={
        <button type="button" className={btnPrimary} onClick={() => go('connect')}>
          + Connect account
        </button>
      }
    >
      {/* Stat strip */}
      <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {stats.map((s) => (
          <Card key={s.label} className="p-4">
            <div className="text-3xl font-bold text-pool-text">{s.value}</div>
            <div className="mt-1 text-sm font-medium text-pool-text">{s.label}</div>
            <div className="text-xs text-pool-muted">{s.sub}</div>
          </Card>
        ))}
      </div>

      {/* Per-platform cards */}
      <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-pool-muted">Platforms</h2>
      <div className="mb-8 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {PLATFORMS.map((p) => {
          const list = active.filter((a) => a.platformId === p.id);
          const ok = list.filter((a) => a.status === 'connected').length;
          const bad = list.filter((a) => a.status === 'expired' || a.status === 'error').length;
          const pct = list.length === 0 ? 0 : Math.round((ok / list.length) * 100);
          return (
            <Card key={p.id} className="p-4">
              <div className="flex items-center justify-between gap-2">
                <PlatformBadge platformId={p.id} />
                <span className="text-sm text-pool-muted">
                  <span className="font-semibold text-pool-text">{ok}</span> / {list.length} connected
                </span>
              </div>
              <div className="mt-3 h-2 overflow-hidden rounded-full bg-pool-surface-2">
                <div className="h-full rounded-full transition-all" style={{ width: `${pct}%`, backgroundColor: p.brandColor }} />
              </div>
              <div className="mt-2 flex items-center justify-between text-xs text-pool-muted">
                <span>{list.length === 0 ? 'No accounts yet' : `${pct}% healthy`}</span>
                {bad > 0 && <span className="font-medium text-amber-300">{bad} need attention</span>}
              </div>
              <div className="mt-3 flex gap-2">
                <button type="button" className={btnGhost} onClick={() => go('accounts')}>View accounts</button>
                <button type="button" className={btnGhost} onClick={() => go('connect')}>+ Add</button>
              </div>
            </Card>
          );
        })}
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        {/* Needs attention */}
        <div>
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-pool-muted">Needs attention</h2>
          {attention.length === 0 ? (
            <Card className="p-5 text-sm text-pool-muted">All accounts are healthy. Nothing expired or broken right now.</Card>
          ) : (
            <div className="space-y-3">
              {attention.map((a: PoolAccount) => (
                <Card key={a.id} className="flex flex-wrap items-center gap-3 p-4">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-pool-text">{a.label}</span>
                      <StatusPill status={a.status} />
                    </div>
                    <div className="mt-0.5 truncate text-xs text-pool-muted">
                      {a.handle} · {a.status === 'expired' ? `token expired ${timeAgo(a.tokenExpiresAt)}` : a.lastError ?? 'status check failed'}
                    </div>
                  </div>
                  <button type="button" className={btnGhost} onClick={() => openAccount(a.id)}>Open</button>
                </Card>
              ))}
            </div>
          )}
        </div>

        {/* Recent activity */}
        <div>
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-pool-muted">Recent activity</h2>
          <Card className="divide-y divide-pool-border">
            {recentAudit.length === 0 && <div className="p-5 text-sm text-pool-muted">No activity yet.</div>}
            {recentAudit.map((e) => (
              <div key={e.id} className="flex gap-3 p-4">
                <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-pool-accent" />
                <div className="min-w-0">
                  <div className="text-sm text-pool-text">
                    <span className="font-medium">{e.action.replace(/_/g, ' ')}</span>
                    <span className="text-pool-muted"> · {e.actor} · {timeAgo(e.at)}</span>
                  </div>
                  <div className="truncate text-xs text-pool-muted" title={e.detail}>{e.detail}</div>
                  <div className="text-[11px] text-pool-muted/70">{formatDate(e.at)}</div>
                </div>
              </div>
            ))}
          </Card>
        </div>
      </div>
    </PageShell>
  );
}
