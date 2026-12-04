import { useEffect, useState } from 'react';
import {
  PLATFORMS, getVault, loadDevMeta, maskSecret, saveDevMeta, vaultKey,
  type PlatformId, type VaultLike,
} from './pool-shared';
import { Card, PageShell, PlatformBadge, btnDanger, btnGhost, btnPrimary, inputCls, labelCls } from './pool-ui';
import BackendServerCard from './BackendServerCard';

function redirectUri(): string {
  try { return `${window.location.origin}/oauth/callback`; } catch { return '/oauth/callback'; }
}

export default function PlatformSettingsPage() {
  const [vault, setVault] = useState<VaultLike | null>(null);
  const [unlocked, setUnlocked] = useState(false);
  const [password, setPassword] = useState('');
  const [unlockError, setUnlockError] = useState('');
  const [meta, setMeta] = useState(loadDevMeta);
  const [drafts, setDrafts] = useState<Partial<Record<PlatformId, Record<string, string>>>>({});
  const [savedNote, setSavedNote] = useState('');
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState<PlatformId | null>(null);

  useEffect(() => {
    let alive = true;
    void getVault().then((v) => { if (alive) { setVault(v); setUnlocked(v.isUnlocked()); } });
    return () => { alive = false; };
  }, []);

  async function unlock() {
    if (!vault) return;
    setUnlockError('');
    const ok = await vault.unlock(password);
    if (ok) { setUnlocked(true); setPassword(''); }
    else setUnlockError('Unlock failed — that is not the vault password set on this device.');
  }

  function setDraft(platformId: PlatformId, key: string, value: string) {
    setDrafts((prev) => ({ ...prev, [platformId]: { ...(prev[platformId] ?? {}), [key]: value } }));
  }

  async function savePlatform(platformId: PlatformId) {
    if (!vault) return;
    const platform = PLATFORMS.find((p) => p.id === platformId);
    if (!platform) return;
    const draft = drafts[platformId] ?? {};
    const entries = Object.entries(draft).filter(([, v]) => v.trim() !== '');
    if (entries.length === 0) { setSavedNote(`Nothing new to save for ${platform.name}.`); return; }
    setBusy(platformId);
    try {
      const masked: Record<string, string> = { ...(meta[platformId]?.masked ?? {}) };
      for (const [key, value] of entries) {
        await vault.set(vaultKey(platformId, key), value.trim());
        masked[key] = maskSecret(value.trim());
      }
      const next = { ...meta, [platformId]: { configured: true, masked, updatedAt: new Date().toISOString() } };
      saveDevMeta(next);
      setMeta(next);
      setDrafts((prev) => ({ ...prev, [platformId]: {} }));
      setSavedNote(`${platform.name} credentials saved to the vault. Secrets are never shown again — only masked hints.`);
    } catch {
      setSavedNote(`Could not save ${platform.name} credentials — the vault rejected the write.`);
    }
    setBusy(null);
  }

  async function removePlatform(platformId: PlatformId) {
    if (!vault) return;
    const platform = PLATFORMS.find((p) => p.id === platformId);
    if (!platform) return;
    if (!window.confirm(`Remove the saved developer credentials for ${platform.name} from the vault?`)) return;
    for (const f of platform.credentialFields) await vault.remove(vaultKey(platformId, f.key));
    const next = { ...meta };
    delete next[platformId];
    saveDevMeta(next);
    setMeta(next);
    setSavedNote(`${platform.name} credentials removed from the vault.`);
  }

  async function copyRedirect() {
    try { await navigator.clipboard.writeText(redirectUri()); setCopied(true); window.setTimeout(() => setCopied(false), 1500); } catch { /* clipboard unavailable */ }
  }

  if (!unlocked) {
    return (
      <PageShell title="Platform Settings" subtitle="Developer credentials live in the encrypted vault. Unlock it to view or change them.">
        <BackendServerCard />
        <Card className="max-w-md p-6">
          <h2 className="text-lg font-semibold text-pool-text">Vault locked</h2>
          <p className="mt-1 text-sm text-pool-muted">
            Client secrets and bot tokens are stored only in the vault and are never displayed back in plaintext.
            Enter the vault password to continue.
          </p>
          <label className={`${labelCls} mt-4`} htmlFor="vault-pw">Vault password</label>
          <input
            id="vault-pw" type="password" className={inputCls} value={password} autoComplete="current-password"
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void unlock(); }}
          />
          {unlockError && <div className="mt-3 rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-300">{unlockError}</div>}
          <button type="button" className={`${btnPrimary} mt-4`} disabled={!vault || password.length === 0} onClick={() => void unlock()}>
            Unlock vault
          </button>
        </Card>
      </PageShell>
    );
  }

  return (
    <PageShell
      title="Platform Settings"
      subtitle="One developer app per platform. Secrets go straight into the vault; saved values show as masked hints only."
      actions={
        <button type="button" className={btnGhost} onClick={() => { vault?.lock(); setUnlocked(false); }}>
          Lock vault
        </button>
      }
    >
      {savedNote && <div className="mb-4 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-300">{savedNote}</div>}

      <BackendServerCard />

      {/* Redirect URI — shared by all OAuth platforms */}
      <Card className="mb-6 p-5">
        <h2 className="font-semibold text-pool-text">OAuth redirect URI</h2>
        <p className="mt-1 text-sm text-pool-muted">Copy this exact URL into every platform developer console (Google, Meta, TikTok, X) as the authorised redirect / callback URI.</p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <code className="flex-1 break-all rounded-xl border border-pool-border bg-pool-surface-2 px-3 py-2 text-sm text-pool-accent">{redirectUri()}</code>
          <button type="button" className={btnGhost} onClick={() => void copyRedirect()}>{copied ? 'Copied ✓' : 'Copy'}</button>
        </div>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        {PLATFORMS.map((p) => {
          const m = meta[p.id];
          return (
            <Card key={p.id} className="p-5">
              <div className="flex items-center justify-between gap-2">
                <PlatformBadge platformId={p.id} />
                {m?.configured
                  ? <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-xs text-emerald-300">Configured</span>
                  : <span className="rounded-full border border-pool-border bg-pool-surface-2 px-2.5 py-0.5 text-xs text-pool-muted">Not configured</span>}
              </div>
              <p className="mt-2 text-xs leading-relaxed text-pool-muted">{p.notes}</p>
              <a className="mt-1 inline-block text-xs text-pool-accent hover:underline" href={p.consoleUrl} target="_blank" rel="noreferrer">
                Open {p.consoleLabel} ↗
              </a>

              <div className="mt-4 space-y-3">
                {p.credentialFields.map((f) => (
                  <div key={f.key}>
                    <label className={labelCls} htmlFor={`ps-${p.id}-${f.key}`}>{f.label}</label>
                    <input
                      id={`ps-${p.id}-${f.key}`}
                      type={f.secret ? 'password' : 'text'}
                      className={inputCls}
                      placeholder={m?.masked[f.key] ? `Saved: ${m.masked[f.key]} — type to replace` : f.placeholder ?? ''}
                      value={drafts[p.id]?.[f.key] ?? ''}
                      onChange={(e) => setDraft(p.id, f.key, e.target.value)}
                      autoComplete="off"
                    />
                  </div>
                ))}
              </div>

              {m && (
                <div className="mt-3 text-xs text-pool-muted">
                  Saved {new Date(m.updatedAt).toLocaleString()} · hints: {Object.entries(m.masked).map(([k, v]) => `${k}: ${v}`).join(' · ')}
                </div>
              )}

              <div className="mt-4 flex gap-2">
                <button type="button" className={btnPrimary} disabled={busy === p.id} onClick={() => void savePlatform(p.id)}>
                  {busy === p.id ? 'Saving…' : 'Save to vault'}
                </button>
                {m?.configured && (
                  <button type="button" className={btnDanger} onClick={() => void removePlatform(p.id)}>Remove</button>
                )}
              </div>
            </Card>
          );
        })}
      </div>
    </PageShell>
  );
}
