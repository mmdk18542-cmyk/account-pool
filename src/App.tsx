import { useCallback, useEffect, useState } from 'react';
import {
  KeyRound,
  Layers,
  LayoutDashboard,
  Link2,
  Lock,
  LockOpen,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Users,
} from 'lucide-react';
import DashboardPage from './pages/DashboardPage';
import AccountsPage from './pages/AccountsPage';
import ConnectAccountPage from './pages/ConnectAccountPage';
import PlatformSettingsPage from './pages/PlatformSettingsPage';
import AccountDetailPage from './pages/AccountDetailPage';
import { navigate } from './pages/pool-shared';
import { initSync, useSyncStatus } from './core/sync';
import {
  initializeVault,
  isUnlocked,
  isVaultInitialized,
  lock,
  unlock,
} from './security/vault';
import { appendAudit } from './core/audit';
import { parseCallbackParams, verifyState } from './adapters/oauthCallback';

/**
 * Account Pool — app shell (Unit 4).
 *
 * Hash routing, aligned with Unit 3's navigate() helper in
 * pages/pool-shared.ts:  #/<page>[/<param>]
 *   #/dashboard            pool overview (Unit 3 DashboardPage)
 *   #/accounts             all linked accounts (AccountsPage)
 *   #/connect              connect a new account (ConnectAccountPage)
 *   #/settings             per-platform developer credentials (PlatformSettingsPage)
 *   #/account/<id>         one account (AccountDetailPage)
 *   #/oauth/callback       OAuth redirect landing (OAuthCallbackView below)
 *
 * The sidebar footer is the vault gate: it always shows whether the
 * credential vault is uninitialized / locked / unlocked, and hosts the
 * setup + unlock + lock controls (Unit 1 src/security/vault.ts).
 */

type Route =
  | { page: 'dashboard' }
  | { page: 'accounts' }
  | { page: 'connect' }
  | { page: 'settings' }
  | { page: 'account'; accountId: string }
  | { page: 'oauth-callback' };

function parseRoute(): Route {
  const raw = window.location.hash.replace(/^#\//, '').replace(/^#/, '');
  const parts = raw.split('/').filter(Boolean);
  const [head, param] = parts;
  switch (head) {
    case undefined:
    case '':
    case 'dashboard':
      return { page: 'dashboard' };
    case 'accounts':
      return { page: 'accounts' };
    case 'connect':
      return { page: 'connect' };
    case 'settings':
      return { page: 'settings' };
    case 'account':
      return { page: 'account', accountId: param ?? '' };
    case 'oauth':
      return { page: 'oauth-callback' };
    default:
      return { page: 'dashboard' };
  }
}

function useHashRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseRoute());
  useEffect(() => {
    const update = () => setRoute(parseRoute());
    window.addEventListener('hashchange', update);
    window.addEventListener('pool:navigate', update);
    return () => {
      window.removeEventListener('hashchange', update);
      window.removeEventListener('pool:navigate', update);
    };
  }, []);
  return route;
}

// ---------------------------------------------------------------------------
// Vault gate (sidebar footer)
// ---------------------------------------------------------------------------

type VaultUiState = 'uninitialized' | 'locked' | 'unlocked';

function vaultUiState(): VaultUiState {
  if (!isVaultInitialized()) return 'uninitialized';
  return isUnlocked() ? 'unlocked' : 'locked';
}

function VaultGate() {
  const [state, setState] = useState<VaultUiState>(() => vaultUiState());
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => setState(vaultUiState()), []);
  useEffect(() => {
    window.addEventListener('hashchange', refresh);
    return () => window.removeEventListener('hashchange', refresh);
  }, [refresh]);

  const submit = async () => {
    setError(null);
    if (!password) {
      setError('Enter the vault password.');
      return;
    }
    setBusy(true);
    try {
      if (state === 'uninitialized') {
        await initializeVault(password);
        void appendAudit('vault.initialized').catch(() => undefined);
      } else {
        const okPw = await unlock(password);
        if (!okPw) {
          setError('Wrong password — vault stays locked.');
          return;
        }
        void appendAudit('vault.unlocked').catch(() => undefined);
      }
      setPassword('');
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Vault operation failed.');
    } finally {
      setBusy(false);
    }
  };

  const doLock = () => {
    lock();
    void appendAudit('vault.locked').catch(() => undefined);
    refresh();
  };

  const indicator =
    state === 'unlocked' ? (
      <span className="inline-flex items-center gap-1.5 text-emerald-400">
        <ShieldCheck className="h-4 w-4" /> Vault unlocked
      </span>
    ) : state === 'locked' ? (
      <span className="inline-flex items-center gap-1.5 text-amber-400">
        <Lock className="h-4 w-4" /> Vault locked
      </span>
    ) : (
      <span className="inline-flex items-center gap-1.5 text-pool-muted">
        <ShieldAlert className="h-4 w-4" /> Vault not set up
      </span>
    );

  return (
    <div className="border-t border-pool-border px-4 py-3">
      <div className="text-xs font-medium">{indicator}</div>
      {state === 'unlocked' ? (
        <button
          type="button"
          onClick={doLock}
          className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-pool-border px-2.5 py-1.5 text-xs text-pool-text hover:bg-pool-surface-2"
        >
          <Lock className="h-3.5 w-3.5" /> Lock vault
        </button>
      ) : (
        <form
          className="mt-2 flex gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={state === 'uninitialized' ? 'Set a vault password' : 'Vault password'}
            className="min-w-0 flex-1 rounded-lg border border-pool-border bg-pool-surface px-2.5 py-1.5 text-xs text-pool-text placeholder:text-pool-muted"
            autoComplete={state === 'uninitialized' ? 'new-password' : 'current-password'}
          />
          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center gap-1 rounded-lg bg-pool-accent px-2.5 py-1.5 text-xs font-medium text-slate-950 disabled:opacity-50"
          >
            {state === 'uninitialized' ? (
              <>
                <KeyRound className="h-3.5 w-3.5" /> Set up
              </>
            ) : (
              <>
                <LockOpen className="h-3.5 w-3.5" /> Unlock
              </>
            )}
          </button>
        </form>
      )}
      {error && <p className="mt-1.5 text-xs text-red-400">{error}</p>}
      <p className="mt-1.5 text-[11px] leading-snug text-pool-muted">
        Credentials &amp; tokens are stored only as AES-256-GCM ciphertext under this password.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// OAuth callback landing view (#/oauth/callback, or a real /oauth/callback
// redirect that the host rewrites into the hash route).
// Uses Unit 2's helpers from adapters/oauthCallback.ts.
// ---------------------------------------------------------------------------

const PENDING_OAUTH_KEY = 'account-pool:pending-oauth';

interface PendingOAuth {
  platformId?: string;
  state?: string;
  redirectUri?: string;
}

function readPendingOAuth(): PendingOAuth | null {
  try {
    const raw = sessionStorage.getItem(PENDING_OAUTH_KEY);
    if (raw) return JSON.parse(raw) as PendingOAuth;
    const state = sessionStorage.getItem('account-pool:oauth:state');
    return state ? { state } : null;
  } catch {
    return null;
  }
}

function OAuthCallbackView() {
  // Providers return to the redirect URI with ?code&state in the query
  // string; when the app is hash-routed the same params may sit after '#'.
  const searchParams = parseCallbackParams(window.location.href);
  const hashQuery = window.location.hash.includes('?')
    ? parseCallbackParams(window.location.hash.slice(window.location.hash.indexOf('?')))
    : {};
  const params = { ...hashQuery, ...searchParams };
  const pending = readPendingOAuth();
  const stateOk = verifyState(params.state, pending?.state ?? null);

  useEffect(() => {
    // State is single-use: clear the pending record once we've consumed it.
    try {
      sessionStorage.removeItem(PENDING_OAUTH_KEY);
      sessionStorage.removeItem('account-pool:oauth:state');
    } catch {
      /* non-browser */
    }
  }, []);

  let title: string;
  let body: string;
  let tone: 'ok' | 'error' | 'info' = 'info';
  if (params.error) {
    title = 'Connection denied';
    tone = 'error';
    body = `The provider returned an error: ${params.error}${
      params.errorDescription ? ` — ${params.errorDescription}` : ''
    }. No account was connected.`;
  } else if (!params.code) {
    title = 'OAuth callback';
    body =
      'This is where the provider redirects after you approve a connection. ' +
      'It carries a one-time authorization code — start from “Connect account” and approve on the provider’s page to land here with a code.';
  } else if (!stateOk) {
    title = 'State check failed';
    tone = 'error';
    body =
      'The returned OAuth state does not match the pending state stored before the redirect, ' +
      'so the code was NOT accepted (possible CSRF or an expired connect attempt). Start the connection again.';
  } else {
    title = 'Authorization received';
    tone = 'ok';
    body =
      `State verified${pending?.platformId ? ` for ${pending.platformId}` : ''} and an authorization ` +
      'code was received. The Connect flow exchanges this code for tokens using the developer ' +
      'credentials kept in the encrypted vault, then stores the account in the pool.';
  }

  return (
    <div className="mx-auto max-w-xl px-6 py-10">
      <div className="rounded-xl border border-pool-border bg-pool-surface p-6">
        <div className="mb-2 flex items-center gap-2">
          {tone === 'ok' ? (
            <ShieldCheck className="h-5 w-5 text-emerald-400" />
          ) : tone === 'error' ? (
            <ShieldAlert className="h-5 w-5 text-red-400" />
          ) : (
            <Link2 className="h-5 w-5 text-pool-accent" />
          )}
          <h1 className="text-lg font-semibold">{title}</h1>
        </div>
        <p className="text-sm leading-relaxed text-pool-muted">{body}</p>
        {params.code && (
          <p className="mt-3 break-all rounded-lg bg-pool-surface-2 px-3 py-2 font-mono text-xs text-pool-muted">
            code: {params.code.slice(0, 6)}…{params.code.slice(-4)} (single-use, not stored here)
          </p>
        )}
        <button
          type="button"
          onClick={() => navigate('connect')}
          className="mt-5 rounded-lg bg-pool-accent px-3.5 py-2 text-sm font-medium text-slate-950"
        >
          Go to Connect account
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

const NAV_ITEMS: Array<{
  page: string;
  label: string;
  icon: typeof LayoutDashboard;
  matches: (r: Route) => boolean;
}> = [
  {
    page: 'dashboard',
    label: 'Dashboard',
    icon: LayoutDashboard,
    matches: (r) => r.page === 'dashboard',
  },
  {
    page: 'accounts',
    label: 'Accounts',
    icon: Users,
    matches: (r) => r.page === 'accounts' || r.page === 'account',
  },
  { page: 'connect', label: 'Connect account', icon: Link2, matches: (r) => r.page === 'connect' },
  {
    page: 'settings',
    label: 'Platform settings',
    icon: Settings,
    matches: (r) => r.page === 'settings',
  },
];

/** Slim offline strip: visible only when a backend is configured but
 *  currently unreachable. The app keeps working on the local Dexie DB;
 *  edits are pushed when the server returns (see src/core/sync.ts). */
function OfflineBanner() {
  const status = useSyncStatus();
  if (status.connection !== 'offline' && status.connection !== 'error') return null;
  return (
    <div className="border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-300">
      Backend server unreachable — you are working offline on local data.
      {status.pendingPushes > 0 &&
        ` ${status.pendingPushes} local edit(s) will be pushed when it reconnects.`}
    </div>
  );
}

export default function App() {
  const route = useHashRoute();
  const go = useCallback((page: string, param?: string) => navigate(page, param), []);
  const openAccount = useCallback((id: string) => navigate('account', id), []);

  // Backend sync: initial pull + SSE live refresh (no-op when the user
  // has not configured a server in Platform Settings).
  useEffect(() => {
    void initSync();
  }, []);

  return (
    <div className="flex min-h-screen bg-pool-bg text-pool-text">
      {/* Sidebar */}
      <aside className="sticky top-0 flex h-screen w-60 shrink-0 flex-col border-r border-pool-border bg-pool-surface">
        <div className="flex items-center gap-3 px-4 py-4">
          <Layers className="h-6 w-6 text-pool-accent" />
          <div>
            <div className="text-base font-semibold leading-tight">Account Pool</div>
            <div className="text-xs text-pool-muted">Multi-account manager</div>
          </div>
        </div>
        <nav className="flex-1 space-y-1 px-2">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = item.matches(route);
            return (
              <button
                key={item.page}
                type="button"
                onClick={() => go(item.page)}
                className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm ${
                  active
                    ? 'bg-pool-surface-2 font-medium text-pool-text'
                    : 'text-pool-muted hover:bg-pool-surface-2 hover:text-pool-text'
                }`}
              >
                <Icon className="h-4 w-4" />
                {item.label}
              </button>
            );
          })}
        </nav>
        <VaultGate />
      </aside>

      {/* Main */}
      <main className="min-w-0 flex-1">
        <OfflineBanner />
        {route.page === 'dashboard' && (
          <DashboardPage onNavigate={go} onSelectAccount={openAccount} />
        )}
        {route.page === 'accounts' && (
          <AccountsPage onAdd={() => go('connect')} onSelectAccount={openAccount} />
        )}
        {route.page === 'connect' && <ConnectAccountPage onDone={() => go('accounts')} />}
        {route.page === 'settings' && <PlatformSettingsPage />}
        {route.page === 'account' && (
          <AccountDetailPage accountId={route.accountId} onBack={() => go('accounts')} />
        )}
        {route.page === 'oauth-callback' && <OAuthCallbackView />}
      </main>
    </div>
  );
}
