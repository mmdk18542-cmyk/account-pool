import { useCallback, useEffect, useState } from 'react';
import { Card, btnGhost, btnPrimary, inputCls, labelCls } from './pool-ui';
import { timeAgo } from './pool-shared';
import {
  DEFAULT_SERVER_URL,
  ServerHttpError,
  getServerConfig,
  setServerConfig,
  testServerConnection,
} from '../core/serverClient';
import { getSyncManager, syncNow, useSyncStatus } from '../core/sync';

/**
 * "Backend server" card for Platform Settings.
 *
 * The self-hosted backend (server/) is the hub the extension, CLI and
 * brain already use; here the user points the web app at it. The API
 * token is kept in the app's local Dexie database (appSettings) — it
 * is never written to localStorage, the audit log, or shown again in
 * full. Platform credentials are NOT affected by this card: they stay
 * in the local encrypted vault and are never sent to the server.
 */
export default function BackendServerCard() {
  const status = useSyncStatus();
  const [url, setUrl] = useState(DEFAULT_SERVER_URL);
  const [token, setToken] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [note, setNote] = useState('');
  const [noteTone, setNoteTone] = useState<'ok' | 'error' | 'info'>('info');
  const [busy, setBusy] = useState<'test' | 'save' | 'sync' | null>(null);

  useEffect(() => {
    let alive = true;
    void getServerConfig().then((config) => {
      if (!alive) return;
      if (config) {
        setUrl(config.baseUrl);
        setToken(config.token);
      }
      setLoaded(true);
    });
    return () => {
      alive = false;
    };
  }, []);

  const say = useCallback((tone: 'ok' | 'error' | 'info', text: string) => {
    setNoteTone(tone);
    setNote(text);
  }, []);

  async function onTest() {
    setBusy('test');
    say('info', 'Testing…');
    try {
      const { health, platforms } = await testServerConnection({ baseUrl: url, token });
      const accounts = platforms.reduce((n, p) => n + p.accountCount, 0);
      say(
        'ok',
        `Connected to ${health.service} at ${url} — token accepted. Server holds ${accounts} account(s) across ${platforms.length} platforms.`,
      );
    } catch (e) {
      if (e instanceof ServerHttpError && e.status === 401) {
        say('error', 'The server answered but rejected the API token (401). Paste the token printed by the server on its first run.');
      } else {
        say('error', e instanceof Error ? e.message : 'Connection test failed.');
      }
    }
    setBusy(null);
  }

  async function onSave() {
    setBusy('save');
    try {
      await setServerConfig({ baseUrl: url, token });
      say('info', 'Saved. Reconnecting…');
      await getSyncManager().init();
      say('ok', 'Server settings saved and sync restarted.');
    } catch (e) {
      say('error', e instanceof Error ? e.message : 'Could not save the server settings.');
    }
    setBusy(null);
  }

  async function onSyncNow() {
    setBusy('sync');
    const outcome = await syncNow();
    if (outcome.status === 'synced') {
      say(
        'ok',
        `Sync complete — pulled ${outcome.pulled} account(s), pushed ${outcome.pushed}` +
          (outcome.conflicts > 0
            ? `, resolved ${outcome.conflicts} conflict(s) (${outcome.serverWins} won by the server).`
            : '.'),
      );
    } else if (outcome.status === 'offline') {
      say('error', `Server unreachable — working offline. ${outcome.error}`);
    } else {
      say('info', 'No backend configured yet — save a URL and token first.');
    }
    setBusy(null);
  }

  const dot =
    status.connection === 'online'
      ? 'bg-emerald-400'
      : status.connection === 'syncing'
        ? 'bg-sky-400'
        : status.connection === 'offline' || status.connection === 'error'
          ? 'bg-red-400'
          : 'bg-zinc-400';
  const connectionLabel =
    status.connection === 'online'
      ? 'Online'
      : status.connection === 'syncing'
        ? 'Syncing…'
        : status.connection === 'offline'
          ? 'Offline — local data only'
          : status.connection === 'error'
            ? 'Sync error'
            : 'Not configured';

  return (
    <Card className="mb-6 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold text-pool-text">Backend server</h2>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-pool-border bg-pool-surface-2 px-2.5 py-0.5 text-xs text-pool-muted">
          <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
          {connectionLabel}
        </span>
      </div>
      <p className="mt-1 text-sm text-pool-muted">
        Your self-hosted Account Pool backend (the same hub the Chrome extension, CLI and brain use).
        Accounts and audit sync with it; the app keeps working offline and pushes local edits when the
        server comes back. Platform credentials stay in the local vault — they are never sent to the server.
      </p>

      <div className="mt-4 grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
        <div>
          <label className={labelCls} htmlFor="backend-url">Server URL</label>
          <input
            id="backend-url"
            type="text"
            className={inputCls}
            placeholder={DEFAULT_SERVER_URL}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            autoComplete="off"
          />
        </div>
        <div>
          <label className={labelCls} htmlFor="backend-token">API token</label>
          <input
            id="backend-token"
            type="password"
            className={inputCls}
            placeholder="Token printed by the server on first run"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            autoComplete="off"
          />
        </div>
        <div className="flex gap-2">
          <button type="button" className={btnGhost} disabled={!loaded || busy !== null} onClick={() => void onTest()}>
            {busy === 'test' ? 'Testing…' : 'Test connection'}
          </button>
          <button type="button" className={btnPrimary} disabled={!loaded || busy !== null || !url.trim() || !token.trim()} onClick={() => void onSave()}>
            {busy === 'save' ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-pool-muted">
        <span>
          Last sync: {status.lastSyncAt ? timeAgo(status.lastSyncAt) : 'never'}
        </span>
        <span>Pending pushes: {status.pendingPushes}</span>
        {status.serverPlatforms && (
          <span>
            On server: {status.serverPlatforms.reduce((n, p) => n + p.accountCount, 0)} account(s) ·{' '}
            {status.serverPlatforms.filter((p) => p.credentialsConfigured).length}/
            {status.serverPlatforms.length} platforms with server-side credentials
          </span>
        )}
        <button
          type="button"
          className="text-pool-accent hover:underline"
          disabled={busy !== null}
          onClick={() => void onSyncNow()}
        >
          {busy === 'sync' ? 'Syncing…' : 'Sync now'}
        </button>
      </div>

      {status.lastError && status.connection !== 'online' && (
        <div className="mt-3 rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-300">{status.lastError}</div>
      )}
      {note && (
        <div
          className={`mt-3 rounded-lg px-3 py-2 text-xs ${
            noteTone === 'ok'
              ? 'bg-emerald-500/10 text-emerald-300'
              : noteTone === 'error'
                ? 'bg-red-500/10 text-red-300'
                : 'bg-pool-surface-2 text-pool-muted'
          }`}
        >
          {note}
        </div>
      )}
      <p className="mt-3 text-[11px] leading-snug text-pool-muted">
        The token is stored only in this app's local database (Dexie appSettings) and is never logged
        or written to the audit trail.
      </p>
    </Card>
  );
}
