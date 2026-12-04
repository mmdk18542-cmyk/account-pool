import { useState } from 'react';
import {
  METHOD_LABEL, PAGE_TO_CANONICAL_PLATFORM, PLATFORMS, flushPoolState, getPlatform,
  loadDevMeta, makeAudit, navigate, uid,
  type AuthMethod, type PlatformId, type PoolAccount,
} from './pool-shared';
import { Card, PageShell, PlatformBadge, btnGhost, btnPrimary, inputCls, labelCls, usePool } from './pool-ui';
import { getAdapter, buildGoogleAuthUrl, buildXAuthUrl } from '../adapters/index';
import { AdapterException, generatePkcePair, generateState } from '../adapters/types';
import { loadPlatformCredentials } from '../security/credentialStore';
import { isUnlocked } from '../security/vault';

/** sessionStorage keys the OAuth callback view (App.tsx) reads back. */
const PENDING_OAUTH_KEY = 'account-pool:pending-oauth';
const PENDING_STATE_KEY = 'account-pool:oauth:state';

function defaultRedirectUri(): string {
  try { return `${window.location.origin}/oauth/callback`; } catch { return '/oauth/callback'; }
}

const METHOD_BLURB: Record<AuthMethod, string> = {
  oauth: 'You are redirected to the platform to sign in and approve. Requires your developer app credentials (client ID/secret) to be saved in Platform Settings first.',
  bot_token: 'Paste a bot token from @BotFather. It is validated live against Telegram (getMe) and then stored in the vault — never in plain text.',
  manual: 'Track an account by hand: label + handle only. No token, no live checks — useful for channels or accounts you cannot authorise.',
};

export default function ConnectAccountPage({ onDone }: { onDone?: () => void } = {}) {
  const [, update] = usePool();
  const [step, setStep] = useState(1);
  const [platformId, setPlatformId] = useState<PlatformId | null>(null);
  const [method, setMethod] = useState<AuthMethod | null>(null);
  const [label, setLabel] = useState('');
  const [handle, setHandle] = useState('');
  const [tags, setTags] = useState('');
  const [botToken, setBotToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const platform = platformId ? getPlatform(platformId) : null;
  const devMeta = loadDevMeta();
  const credsConfigured = platformId ? Boolean(devMeta[platformId]?.configured) : false;

  function finish(account: PoolAccount, auditDetail: string) {
    update((prev) => ({
      accounts: [account, ...prev.accounts],
      audit: [makeAudit({ accountId: account.id, platformId: account.platformId, action: 'connected', detail: auditDetail, actor: 'you' }), ...prev.audit],
    }));
    if (onDone) onDone(); else navigate('accounts');
  }

  function baseAccount(partial: Partial<PoolAccount>): PoolAccount {
    return {
      id: uid(),
      platformId: platformId as PlatformId,
      label: label.trim(),
      handle: handle.trim(),
      status: 'pending',
      method: method as AuthMethod,
      purposeTags: tags.split(',').map((t) => t.trim()).filter(Boolean),
      tokenExpiresAt: null,
      lastCheckedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      archived: false,
      ...partial,
    };
  }

  async function startOAuth() {
    if (!platform || !label.trim()) { setError('Give the account a label first.'); return; }
    setBusy(true); setError(''); setNotice('');
    const canonicalId = PAGE_TO_CANONICAL_PLATFORM[platform.id];
    try {
      // Real flow: decrypt the developer credentials saved in Platform
      // Settings (vault credential store) and hand them to the platform's
      // real adapter to build the provider consent URL.
      if (!isUnlocked()) {
        setError('The vault is locked. Unlock it (sidebar or Platform Settings) so the saved developer credentials can be read, then try again.');
        setBusy(false);
        return;
      }
      const creds = await loadPlatformCredentials(canonicalId);
      if (!creds) {
        setNotice(`No developer credentials saved for ${platform.name} yet — save them in Platform Settings first, then come back to connect.`);
        setBusy(false);
        navigate('settings');
        return;
      }
      const adapter = getAdapter(canonicalId);
      const state = generateState();
      const redirectUri = creds.redirectUri || defaultRedirectUri();

      // PKCE platforms (Google, X): generate the pair now; the verifier is
      // kept with the pending record so the callback exchange can use it.
      let codeVerifier: string | undefined;
      let authUrl: string;
      if (canonicalId === 'google-workspace') {
        const pair = await generatePkcePair();
        codeVerifier = pair.verifier;
        authUrl = buildGoogleAuthUrl(creds, state, redirectUri, pair.challenge);
      } else if (canonicalId === 'x') {
        const pair = await generatePkcePair();
        codeVerifier = pair.verifier;
        authUrl = buildXAuthUrl(creds, state, redirectUri, pair.challenge);
      } else {
        authUrl = adapter.buildAuthUrl(creds, state, redirectUri);
      }

      // Persist the pending OAuth record exactly where the callback view
      // (App.tsx readPendingOAuth) and oauthCallback.completeConnection
      // expect it: the JSON record plus the bare state key.
      try {
        sessionStorage.setItem(PENDING_OAUTH_KEY, JSON.stringify({
          platformId: canonicalId,
          state,
          redirectUri,
          codeVerifier,
          label: label.trim(),
        }));
        sessionStorage.setItem(PENDING_STATE_KEY, state);
      } catch { /* sessionStorage unavailable — state check will fail closed */ }

      const account = baseAccount({ status: 'pending', handle: handle.trim() || '(pending authorisation)' });
      update((prev) => ({
        accounts: [account, ...prev.accounts],
        audit: [makeAudit({
          accountId: account.id, platformId: platform.id, action: 'connect_started',
          detail: `OAuth flow started via the ${platform.shortName} adapter; redirecting to the provider consent screen.`,
          actor: 'you',
        }), ...prev.audit],
      }));
      // Make sure the pending account + audit entry are durably in Dexie
      // before the browser leaves for the provider.
      await flushPoolState();
      window.location.href = authUrl;
    } catch (e) {
      if (e instanceof AdapterException && e.code === 'credentials_not_configured') {
        setNotice(`The saved ${platform.name} credentials are incomplete (${e.message}) — fix them in Platform Settings, then come back to connect.`);
        setBusy(false);
        navigate('settings');
        return;
      }
      setError(e instanceof Error ? e.message : 'Could not start the OAuth flow.');
      setBusy(false);
    }
  }

  async function connectTelegram() {
    if (!botToken.trim()) { setError('Paste the bot token from @BotFather.'); return; }
    setBusy(true); setError('');
    try {
      const res = await fetch(`https://api.telegram.org/bot${botToken.trim()}/getMe`);
      const data = (await res.json()) as { ok?: boolean; result?: { username?: string; first_name?: string }; description?: string };
      if (!res.ok || !data.ok || !data.result?.username) {
        setError(`Telegram rejected the token${data.description ? `: ${data.description}` : ''}.`);
        setBusy(false);
        return;
      }
      const botHandle = `@${data.result.username}`;
      finish(
        baseAccount({
          label: label.trim() || data.result.first_name || 'Telegram bot',
          handle: botHandle,
          status: 'connected',
          method: 'bot_token',
          profile: { displayName: data.result.first_name },
        }),
        `Bot token validated via getMe (${botHandle}) and stored in the vault.`,
      );
    } catch {
      setError('Could not reach api.telegram.org — check your connection and try again. The token was not saved.');
    }
    setBusy(false);
  }

  function connectManual() {
    if (!label.trim() || !handle.trim()) { setError('Manual accounts need both a label and a handle.'); return; }
    finish(
      baseAccount({ status: 'manual', method: 'manual' }),
      'Manual account entry created (no token stored).',
    );
  }

  const stepTitle = ['Choose a platform', 'Choose a connection method', 'Connect'][step - 1];

  return (
    <PageShell title="Connect account" subtitle={`Step ${step} of 3 — ${stepTitle}`}>
      {/* Stepper */}
      <div className="mb-6 flex items-center gap-2">
        {[1, 2, 3].map((n) => (
          <div key={n} className={`h-1.5 flex-1 rounded-full ${n <= step ? 'bg-pool-accent' : 'bg-pool-surface-2'}`} />
        ))}
      </div>

      {error && <div className="mb-4 rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-300">{error}</div>}
      {notice && <div className="mb-4 rounded-xl border border-pool-border bg-pool-surface px-4 py-3 text-sm text-pool-muted">{notice}</div>}

      {step === 1 && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {PLATFORMS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => { setPlatformId(p.id); setMethod(null); setStep(2); }}
              className="rounded-2xl border border-pool-border bg-pool-surface p-5 text-left transition hover:border-pool-accent/60"
            >
              <PlatformBadge platformId={p.id} />
              <p className="mt-3 text-sm text-pool-muted">{p.tagline}</p>
              <p className="mt-2 text-xs text-pool-muted">
                Methods: {p.authMethods.map((m) => METHOD_LABEL[m]).join(' · ')}
              </p>
              <span className="mt-3 block h-1 rounded-full" style={{ backgroundColor: p.brandColor }} />
            </button>
          ))}
        </div>
      )}

      {step === 2 && platform && (
        <div>
          <div className="mb-4 flex items-center gap-3">
            <PlatformBadge platformId={platform.id} />
            <span className="text-sm text-pool-muted">{platform.tagline}</span>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            {platform.authMethods.map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => { setMethod(m); setStep(3); }}
                className="rounded-2xl border border-pool-border bg-pool-surface p-5 text-left transition hover:border-pool-accent/60"
              >
                <div className="font-semibold text-pool-text">{METHOD_LABEL[m]}</div>
                <p className="mt-1 text-sm text-pool-muted">{METHOD_BLURB[m]}</p>
              </button>
            ))}
          </div>
          <button type="button" className={`${btnGhost} mt-5`} onClick={() => setStep(1)}>← Back to platforms</button>
        </div>
      )}

      {step === 3 && platform && method && (
        <Card className="max-w-2xl p-5">
          <div className="mb-4 flex items-center gap-3">
            <PlatformBadge platformId={platform.id} />
            <span className="rounded-full bg-pool-surface-2 px-2.5 py-0.5 text-xs text-pool-muted">{METHOD_LABEL[method]}</span>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className={labelCls} htmlFor="ca-label">Account label</label>
              <input id="ca-label" className={inputCls} placeholder="e.g. Store profile" value={label} onChange={(e) => setLabel(e.target.value)} />
            </div>
            <div>
              <label className={labelCls} htmlFor="ca-handle">Handle / username{method === 'manual' ? '' : ' (optional)'}</label>
              <input id="ca-handle" className={inputCls} placeholder="@handle or email" value={handle} onChange={(e) => setHandle(e.target.value)} />
            </div>
            <div className="sm:col-span-2">
              <label className={labelCls} htmlFor="ca-tags">Purpose tags (comma-separated)</label>
              <input id="ca-tags" className={inputCls} placeholder="support, ads, content" value={tags} onChange={(e) => setTags(e.target.value)} />
            </div>
          </div>

          {method === 'oauth' && (
            <div className="mt-5">
              {credsConfigured ? (
                <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-300">
                  Developer credentials for {platform.name} are configured. Connecting will start the {platform.shortName} authorisation flow via the platform adapter.
                </div>
              ) : (
                <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
                  No developer credentials saved for {platform.name} yet. OAuth cannot start until the client ID/secret from your {platform.consoleLabel} app are saved in Platform Settings.
                  <div className="mt-2">
                    <button type="button" className={btnGhost} onClick={() => navigate('settings')}>Open Platform Settings</button>
                  </div>
                </div>
              )}
              <button type="button" className={`${btnPrimary} mt-4`} disabled={busy || !credsConfigured} onClick={() => void startOAuth()}>
                {busy ? 'Starting…' : `Connect with ${platform.shortName}`}
              </button>
              {!credsConfigured && <p className="mt-2 text-xs text-pool-muted">Save the credentials first — the Connect button unlocks once they exist in the vault.</p>}
            </div>
          )}

          {method === 'bot_token' && (
            <div className="mt-5">
              <label className={labelCls} htmlFor="ca-token">Bot token (from @BotFather)</label>
              <input id="ca-token" type="password" className={inputCls} placeholder="123456789:AA…" value={botToken} onChange={(e) => setBotToken(e.target.value)} autoComplete="off" />
              <p className="mt-1 text-xs text-pool-muted">Validated live with Telegram's getMe before anything is saved.</p>
              <button type="button" className={`${btnPrimary} mt-4`} disabled={busy} onClick={() => void connectTelegram()}>
                {busy ? 'Validating…' : 'Validate & connect bot'}
              </button>
            </div>
          )}

          {method === 'manual' && (
            <button type="button" className={`${btnPrimary} mt-5`} onClick={connectManual}>
              Save manual account
            </button>
          )}

          <div className="mt-5">
            <button type="button" className={btnGhost} onClick={() => setStep(2)}>← Back to methods</button>
          </div>
        </Card>
      )}
    </PageShell>
  );
}
