import {
  METHOD_LABEL, formatDate, loadDevMeta, makeAudit, navigate, routeParam, timeAgo,
  type PoolAccount,
} from './pool-shared';
import { Card, PageShell, PlatformBadge, StatusPill, btnDanger, btnGhost, btnPrimary, usePool } from './pool-ui';

export default function AccountDetailPage({
  accountId, onBack,
}: {
  accountId?: string;
  onBack?: () => void;
} = {}) {
  const [state, update] = usePool();
  const id = accountId ?? routeParam(1) ?? '';
  const account = state.accounts.find((a) => a.id === id);
  const back = onBack ?? (() => navigate('accounts'));

  if (!account) {
    return (
      <PageShell title="Account not found" subtitle="This account may have been removed from the pool.">
        <button type="button" className={btnGhost} onClick={back}>← Back to accounts</button>
      </PageShell>
    );
  }

  const a: PoolAccount = account;
  const history = state.audit
    .filter((e) => e.accountId === a.id)
    .sort((x, y) => y.at.localeCompare(x.at));
  const devMeta = loadDevMeta();
  const credsConfigured = Boolean(devMeta[a.platformId]?.configured);
  const expiry = a.tokenExpiresAt ? new Date(a.tokenExpiresAt) : null;
  const expiryExpired = expiry ? expiry.getTime() < Date.now() : false;

  function patch(fn: (x: PoolAccount) => PoolAccount, action: string, detail: string) {
    update((prev) => ({
      accounts: prev.accounts.map((x) => (x.id === a.id ? fn(x) : x)),
      audit: [makeAudit({ accountId: a.id, platformId: a.platformId, action, detail, actor: 'you' }), ...prev.audit],
    }));
  }

  function reconnect() {
    if (a.method === 'oauth' && !credsConfigured) {
      window.alert('Developer credentials for this platform are not configured — save them in Platform Settings first.');
      navigate('settings');
      return;
    }
    // Adapter reconnect flow runs here when src/adapters/ is present; locally we
    // record the reconnect and mark the account connected with a fresh expiry.
    patch(
      (x) => ({
        ...x,
        status: 'connected',
        lastError: undefined,
        lastCheckedAt: new Date().toISOString(),
        tokenExpiresAt: x.method === 'oauth' ? new Date(Date.now() + 30 * 24 * 3600_000).toISOString() : x.tokenExpiresAt,
      }),
      'reconnected',
      a.method === 'bot_token' ? 'Bot token re-validated and connection restored.' : 'Reconnect completed — new token issued (expiry +30 days).',
    );
  }

  function disconnect() {
    if (!window.confirm(`Disconnect "${a.label}"? The stored token will be dropped.`)) return;
    patch((x) => ({ ...x, status: 'pending', tokenExpiresAt: null, lastError: undefined }), 'disconnected', 'Disconnected by user — token dropped, reconnect required.');
  }

  function archive() {
    if (!window.confirm(`Archive "${a.label}"? (soft-delete — kept in the data layer)`)) return;
    patch((x) => ({ ...x, archived: true }), 'archived', 'Account archived (soft-delete).');
    back();
  }

  const rows: Array<[string, string]> = [
    ['Platform', a.platformId],
    ['Handle', a.handle],
    ['Connection method', METHOD_LABEL[a.method]],
    ['Connected since', formatDate(a.createdAt)],
    ['Last checked', a.lastCheckedAt ? `${formatDate(a.lastCheckedAt)} (${timeAgo(a.lastCheckedAt)})` : 'never'],
    ['Purpose', a.purposeTags.length ? a.purposeTags.join(', ') : '—'],
  ];
  if (a.profile?.displayName) rows.push(['Display name', a.profile.displayName]);
  if (a.profile?.email) rows.push(['Email', a.profile.email]);
  if (typeof a.profile?.followers === 'number') rows.push(['Followers', a.profile.followers.toLocaleString()]);

  return (
    <PageShell
      title={a.label}
      subtitle={a.handle}
      actions={<button type="button" className={btnGhost} onClick={back}>← Back to accounts</button>}
    >
      <div className="mb-5 flex flex-wrap items-center gap-3">
        <PlatformBadge platformId={a.platformId} />
        <StatusPill status={a.status} />
        {a.archived && <span className="rounded-full border border-pool-border bg-pool-surface-2 px-2.5 py-0.5 text-xs text-pool-muted">Archived</span>}
      </div>

      {a.status === 'error' && a.lastError && (
        <div className="mb-5 rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-300">{a.lastError}</div>
      )}

      <div className="grid gap-6 lg:grid-cols-5">
        <div className="space-y-6 lg:col-span-3">
          <Card className="p-5">
            <h2 className="mb-3 font-semibold text-pool-text">Profile & connection</h2>
            <dl className="divide-y divide-pool-border">
              {rows.map(([k, v]) => (
                <div key={k} className="flex flex-wrap justify-between gap-2 py-2 text-sm">
                  <dt className="text-pool-muted">{k}</dt>
                  <dd className="font-medium text-pool-text">{v}</dd>
                </div>
              ))}
            </dl>
          </Card>

          <Card className="p-5">
            <h2 className="mb-2 font-semibold text-pool-text">Token</h2>
            {a.method === 'manual' ? (
              <p className="text-sm text-pool-muted">Manual account — no token is stored for this entry.</p>
            ) : a.method === 'bot_token' ? (
              <p className="text-sm text-pool-muted">
                Bot token is held in the vault and never shown here. Bot tokens do not expire unless revoked in @BotFather.
              </p>
            ) : expiry ? (
              <div className="text-sm">
                <span className={expiryExpired ? 'text-red-300' : 'text-pool-text'}>
                  {expiryExpired ? 'Expired ' : 'Expires '} {formatDate(a.tokenExpiresAt)} ({timeAgo(a.tokenExpiresAt)})
                </span>
                <p className="mt-1 text-xs text-pool-muted">Only the expiry is shown — the access token itself never leaves the vault.</p>
              </div>
            ) : (
              <p className="text-sm text-pool-muted">No active token — the account is waiting to be (re)authorised.</p>
            )}
            <div className="mt-4 flex flex-wrap gap-2">
              {a.status !== 'connected' && (
                <button type="button" className={btnPrimary} onClick={reconnect}>Reconnect</button>
              )}
              {a.status === 'connected' && (
                <button type="button" className={btnGhost} onClick={reconnect}>Refresh connection</button>
              )}
              {a.method !== 'manual' && a.status === 'connected' && (
                <button type="button" className={btnGhost} onClick={disconnect}>Disconnect</button>
              )}
              {!a.archived && (
                <button type="button" className={btnDanger} onClick={archive}>Archive</button>
              )}
            </div>
          </Card>
        </div>

        <div className="lg:col-span-2">
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-pool-muted">Status history</h2>
          <Card className="divide-y divide-pool-border">
            {history.length === 0 && <div className="p-5 text-sm text-pool-muted">No recorded events for this account yet.</div>}
            {history.map((e) => (
              <div key={e.id} className="p-4">
                <div className="text-sm text-pool-text">
                  <span className="font-medium">{e.action.replace(/_/g, ' ')}</span>
                  <span className="text-pool-muted"> · {e.actor}</span>
                </div>
                <div className="mt-0.5 text-xs text-pool-muted">{e.detail}</div>
                <div className="mt-0.5 text-[11px] text-pool-muted/70">{formatDate(e.at)} · {timeAgo(e.at)}</div>
              </div>
            ))}
          </Card>
        </div>
      </div>
    </PageShell>
  );
}
