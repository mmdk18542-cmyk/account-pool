/* ------------------------------------------------------------------ */
/* pool-shared.ts — Unit 3 page-facing contracts + integration layer.  */
/*                                                                     */
/* The platform list and entity shapes below are the page-facing       */
/* mirror of Unit 1's canonical contracts (src/types/pool.ts).         */
/* Persistence and secrets are NO LONGER local to this module:         */
/*  - Pool state (accounts + audit) persists in Unit 1's Dexie DB      */
/*    (src/db/schema.ts: accounts / auditLog / appSettings tables),    */
/*    mapped to/from the canonical row shapes at this layer so the     */
/*    page-facing API (loadState/saveState, DevMeta, VaultLike)        */
/*    keeps its original synchronous shapes.                           */
/*  - Developer credentials go through the real vault                */
/*    (src/security/vault.ts) via the credential store                 */
/*    (src/security/credentialStore.ts): values are JSON-encoded,      */
/*    AES-256-GCM encrypted, and only ciphertext lands in Dexie.       */
/*    There is no dev-vault fallback anymore.                          */
/* ------------------------------------------------------------------ */

import { db, seedDatabase } from '../db/schema';
import * as vaultModule from '../security/vault';
import {
  clearPlatformCredentials,
  loadPlatformCredentials,
  savePlatformCredentials,
  storedFieldNames,
} from '../security/credentialStore';
import type {
  AuditAction,
  AuditEntry as CanonicalAuditEntry,
  PlatformId as CanonicalPlatformId,
  PoolAccount as CanonicalAccount,
} from '../types/pool';

export type PlatformId = 'google' | 'facebook' | 'instagram' | 'tiktok' | 'x' | 'telegram';

export type AuthMethod = 'oauth' | 'bot_token' | 'manual';

export type AccountStatus = 'connected' | 'expired' | 'error' | 'pending' | 'manual';

export interface CredentialField {
  key: string;
  label: string;
  secret: boolean;
  placeholder?: string;
  help?: string;
}

export interface PlatformDef {
  id: PlatformId;
  name: string;
  shortName: string;
  /** Brand accent used across the UI. */
  brandColor: string;
  tagline: string;
  authMethods: AuthMethod[];
  credentialFields: CredentialField[];
  consoleLabel: string;
  consoleUrl: string;
  notes: string;
}

export const PLATFORMS: PlatformDef[] = [
  {
    id: 'google',
    name: 'Google Workspace',
    shortName: 'Google',
    brandColor: '#4285F4',
    tagline: 'Workspace / Google accounts via Google OAuth 2.0',
    authMethods: ['oauth', 'manual'],
    credentialFields: [
      { key: 'clientId', label: 'OAuth Client ID', secret: false, placeholder: '….apps.googleusercontent.com' },
      { key: 'clientSecret', label: 'OAuth Client Secret', secret: true, placeholder: 'GOCSPX-…' },
    ],
    consoleLabel: 'Google Cloud Console',
    consoleUrl: 'https://console.cloud.google.com/apis/credentials',
    notes: 'Create an OAuth 2.0 Web client and add the redirect URI below to its authorised redirect URIs.',
  },
  {
    id: 'facebook',
    name: 'Facebook',
    shortName: 'Facebook',
    brandColor: '#1877F2',
    tagline: 'Pages & ad accounts via Meta OAuth',
    authMethods: ['oauth', 'manual'],
    credentialFields: [
      { key: 'appId', label: 'App ID', secret: false, placeholder: 'e.g. 123456789012345' },
      { key: 'appSecret', label: 'App Secret', secret: true },
    ],
    consoleLabel: 'Meta for Developers',
    consoleUrl: 'https://developers.facebook.com/apps/',
    notes: 'Add the Facebook Login product and put the redirect URI below in Valid OAuth Redirect URIs.',
  },
  {
    id: 'instagram',
    name: 'Instagram',
    shortName: 'Instagram',
    brandColor: '#E4405F',
    tagline: 'Professional accounts via Instagram / Meta OAuth',
    authMethods: ['oauth', 'manual'],
    credentialFields: [
      { key: 'appId', label: 'Instagram App ID', secret: false },
      { key: 'appSecret', label: 'Instagram App Secret', secret: true },
    ],
    consoleLabel: 'Meta for Developers',
    consoleUrl: 'https://developers.facebook.com/apps/',
    notes: 'Instagram professional accounts connect through a Meta app with the Instagram API setup.',
  },
  {
    id: 'tiktok',
    name: 'TikTok',
    shortName: 'TikTok',
    brandColor: '#FE2C55',
    tagline: 'Creator & business accounts via TikTok Login Kit',
    authMethods: ['oauth', 'manual'],
    credentialFields: [
      { key: 'clientKey', label: 'Client Key', secret: false, placeholder: 'aw…' },
      { key: 'clientSecret', label: 'Client Secret', secret: true },
    ],
    consoleLabel: 'TikTok for Developers',
    consoleUrl: 'https://developers.tiktok.com/',
    notes: 'Register the app in TikTok for Developers and add the redirect URI below to Login Kit settings.',
  },
  {
    id: 'x',
    name: 'X',
    shortName: 'X',
    brandColor: '#E7E9EA',
    tagline: 'X accounts via OAuth 2.0 (Authorization Code + PKCE)',
    authMethods: ['oauth', 'manual'],
    credentialFields: [
      { key: 'clientId', label: 'OAuth 2.0 Client ID', secret: false },
      { key: 'clientSecret', label: 'OAuth 2.0 Client Secret', secret: true },
    ],
    consoleLabel: 'X Developer Portal',
    consoleUrl: 'https://developer.x.com/en/portal/dashboard',
    notes: 'Enable OAuth 2.0 in the app settings and add the redirect URI below as a Callback URI.',
  },
  {
    id: 'telegram',
    name: 'Telegram',
    shortName: 'Telegram',
    brandColor: '#229ED9',
    tagline: 'Bots via BotFather token — no OAuth app needed',
    authMethods: ['bot_token', 'manual'],
    credentialFields: [
      { key: 'botToken', label: 'Bot Token', secret: true, placeholder: '123456789:AA…' },
    ],
    consoleLabel: 'BotFather',
    consoleUrl: 'https://t.me/BotFather',
    notes: 'Create a bot with @BotFather (/newbot) and paste its token. Telegram bots connect instantly — no redirect URI.',
  },
];

export function getPlatform(id: PlatformId): PlatformDef {
  return PLATFORMS.find((p) => p.id === id) ?? PLATFORMS[0];
}

/* ------------------------------- entities ------------------------------- */

export interface AccountProfile {
  displayName?: string;
  email?: string;
  avatarUrl?: string;
  followers?: number;
  extra?: string;
}

export interface PoolAccount {
  id: string;
  platformId: PlatformId;
  label: string;
  handle: string;
  status: AccountStatus;
  method: AuthMethod;
  purposeTags: string[];
  profile?: AccountProfile;
  /** ISO date — display only, the token itself is NEVER stored here. */
  tokenExpiresAt?: string | null;
  lastCheckedAt?: string | null;
  lastError?: string;
  createdAt: string;
  archived: boolean;
}

export interface AuditEntry {
  id: string;
  accountId?: string;
  platformId?: PlatformId;
  at: string;
  action: string;
  detail: string;
  actor: string;
}

export interface PoolState {
  accounts: PoolAccount[];
  audit: AuditEntry[];
}

export const STATUS_META: Record<AccountStatus, { label: string; pill: string; dot: string }> = {
  connected: { label: 'Connected', pill: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30', dot: 'bg-emerald-400' },
  expired: { label: 'Expired', pill: 'bg-amber-500/15 text-amber-300 border-amber-500/30', dot: 'bg-amber-400' },
  error: { label: 'Error', pill: 'bg-red-500/15 text-red-300 border-red-500/30', dot: 'bg-red-400' },
  pending: { label: 'Pending', pill: 'bg-sky-500/15 text-sky-300 border-sky-500/30', dot: 'bg-sky-400' },
  manual: { label: 'Manual', pill: 'bg-zinc-500/20 text-zinc-300 border-zinc-500/40', dot: 'bg-zinc-400' },
};

export const METHOD_LABEL: Record<AuthMethod, string> = {
  oauth: 'OAuth',
  bot_token: 'Bot token',
  manual: 'Manual entry',
};

/* -------------------------------- helpers ------------------------------- */

export function uid(): string {
  return Math.random().toString(36).slice(2, 9) + Date.now().toString(36);
}

export function timeAgo(iso?: string | null): string {
  if (!iso) return 'never';
  const diff = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(diff)) return '—';
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

export function formatDate(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

export function maskSecret(value: string): string {
  if (!value) return '';
  if (value.length <= 4) return '••••';
  return `••••••••${value.slice(-4)}`;
}

/* --------------------- canonical <-> page-shape mapping ------------------ */

export const PAGE_TO_CANONICAL_PLATFORM: Record<PlatformId, CanonicalPlatformId> = {
  google: 'google-workspace',
  facebook: 'facebook',
  instagram: 'instagram',
  tiktok: 'tiktok',
  x: 'x',
  telegram: 'telegram',
};

export const CANONICAL_TO_PAGE_PLATFORM: Record<CanonicalPlatformId, PlatformId> = {
  'google-workspace': 'google',
  facebook: 'facebook',
  instagram: 'instagram',
  tiktok: 'tiktok',
  x: 'x',
  telegram: 'telegram',
};

/** Page credential-field keys that differ from the canonical adapter keys. */
const FIELD_KEY_TO_CANONICAL: Record<string, string> = {
  appId: 'clientId',
  appSecret: 'clientSecret',
  clientKey: 'clientId',
};

export function canonicalFieldKey(pageFieldKey: string): string {
  return FIELD_KEY_TO_CANONICAL[pageFieldKey] ?? pageFieldKey;
}

const PROFILE_META_KEYS = ['displayName', 'email', 'avatarUrl', 'followers', 'extra'];

/** Canonical account fields with no page-facing counterpart, kept aside at
 *  hydration time and merged back on write so round-trips stay lossless. */
interface AccountExtras {
  externalId?: string;
  connectedAt?: string;
  grantedScopes?: string[];
  purpose?: string;
  metaLeftovers: Record<string, unknown>;
}
const accountExtras = new Map<string, AccountExtras>();

function accountToCanonical(a: PoolAccount): CanonicalAccount {
  const extras = accountExtras.get(a.id);
  const metadata: Record<string, unknown> = { ...(extras?.metaLeftovers ?? {}) };
  if (a.profile) {
    if (a.profile.displayName !== undefined) metadata.displayName = a.profile.displayName;
    if (a.profile.email !== undefined) metadata.email = a.profile.email;
    if (a.profile.avatarUrl !== undefined) metadata.avatarUrl = a.profile.avatarUrl;
    if (a.profile.followers !== undefined) metadata.followers = a.profile.followers;
    if (a.profile.extra !== undefined) metadata.extra = a.profile.extra;
  }
  metadata.tokenExpiresAt = a.tokenExpiresAt ?? null;
  return {
    id: a.id,
    platformId: PAGE_TO_CANONICAL_PLATFORM[a.platformId],
    label: a.label,
    handle: a.handle ? a.handle : undefined,
    externalId: extras?.externalId,
    purpose: extras?.purpose,
    tags: [...a.purposeTags],
    status: a.status,
    connectionMethod:
      a.method === 'oauth'
        ? a.platformId === 'x'
          ? 'oauth2-pkce'
          : 'oauth2'
        : a.method === 'bot_token'
          ? 'bot-token'
          : 'manual',
    connectedAt: extras?.connectedAt,
    lastCheckedAt: a.lastCheckedAt ?? undefined,
    lastError: a.lastError,
    grantedScopes: extras?.grantedScopes,
    archived: a.archived,
    metadata,
    createdAt: a.createdAt,
    updatedAt: new Date().toISOString(),
  };
}

function accountFromCanonical(c: CanonicalAccount): PoolAccount {
  const meta = c.metadata ?? {};
  const leftovers: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (!PROFILE_META_KEYS.includes(k) && k !== 'tokenExpiresAt') leftovers[k] = v;
  }
  accountExtras.set(c.id, {
    externalId: c.externalId,
    connectedAt: c.connectedAt,
    grantedScopes: c.grantedScopes,
    purpose: c.purpose,
    metaLeftovers: leftovers,
  });
  const profile: AccountProfile = {};
  if (typeof meta.displayName === 'string') profile.displayName = meta.displayName;
  if (typeof meta.email === 'string') profile.email = meta.email;
  if (typeof meta.avatarUrl === 'string') profile.avatarUrl = meta.avatarUrl;
  if (typeof meta.followers === 'number') profile.followers = meta.followers;
  if (typeof meta.extra === 'string') profile.extra = meta.extra;
  return {
    id: c.id,
    platformId: CANONICAL_TO_PAGE_PLATFORM[c.platformId],
    label: c.label,
    handle: c.handle ?? '',
    status: c.status,
    method:
      c.connectionMethod === 'bot-token'
        ? 'bot_token'
        : c.connectionMethod === 'manual'
          ? 'manual'
          : 'oauth',
    purposeTags: [...(c.tags ?? [])],
    profile: Object.keys(profile).length > 0 ? profile : undefined,
    tokenExpiresAt: typeof meta.tokenExpiresAt === 'string' ? meta.tokenExpiresAt : null,
    lastCheckedAt: c.lastCheckedAt ?? null,
    lastError: c.lastError,
    createdAt: c.createdAt,
    archived: c.archived,
  };
}

const PAGE_ACTION_TO_CANONICAL: Record<string, AuditAction> = {
  connected: 'account.connected',
  connect_started: 'account.added',
  disconnected: 'account.disconnected',
  archived: 'account.archived',
  restored: 'account.restored',
  status_check: 'account.status_changed',
  error: 'account.status_changed',
  token_expired: 'account.status_changed',
  token_refreshed: 'account.updated',
  updated: 'account.updated',
};

function auditToCanonical(e: AuditEntry): CanonicalAuditEntry {
  return {
    id: e.id,
    at: Date.parse(e.at) || Date.now(),
    action: PAGE_ACTION_TO_CANONICAL[e.action] ?? 'account.updated',
    platformId: e.platformId ? PAGE_TO_CANONICAL_PLATFORM[e.platformId] : undefined,
    accountId: e.accountId,
    detail: e.detail,
    // The page-level action string + actor ride in metadata so the entry
    // round-trips losslessly; core audit redaction rules still apply to
    // anything secret-looking (page entries never carry secrets).
    metadata: { pageAction: e.action, actor: e.actor },
  };
}

/** Returns null for Dexie audit rows that are not page-origin (e.g. the
 *  vault.* entries the app shell appends through src/core/audit.ts). */
function auditFromCanonical(c: CanonicalAuditEntry): AuditEntry | null {
  const pageAction = c.metadata?.pageAction;
  if (typeof pageAction !== 'string') return null;
  return {
    id: c.id,
    accountId: c.accountId,
    platformId: c.platformId ? CANONICAL_TO_PAGE_PLATFORM[c.platformId] : undefined,
    at: new Date(c.at).toISOString(),
    action: pageAction,
    detail: c.detail ?? '',
    actor: typeof c.metadata?.actor === 'string' ? c.metadata.actor : 'system',
  };
}

/* --------------------------- Dexie-backed store -------------------------- */
/* Page-facing API stays synchronous (in-memory cache); every mutation is   */
/* written through to Dexie (accounts + auditLog tables) on a serialized    */
/* promise chain. First run migrates any legacy localStorage state, or      */
/* seeds the demo data, into Dexie exactly once (appSettings marker).       */

const STORE_KEY = 'account-pool:state:v1';
const SEEDED_KEY = 'pool:ui-state:v1';

let stateCache: PoolState | null = null;
let stateDirty = false;
let hydrationStarted = false;
let writeChain: Promise<unknown> = Promise.resolve();

function enqueueWrite(fn: () => Promise<void>): void {
  writeChain = writeChain.then(fn).catch(() => undefined);
}

/** Resolves when every queued Dexie write has landed (e.g. before redirect). */
export function flushPoolState(): Promise<void> {
  return writeChain.then(() => undefined);
}

async function persistState(state: PoolState): Promise<void> {
  if (state.accounts.length > 0) {
    await db.accounts.bulkPut(state.accounts.map(accountToCanonical));
  }
  if (state.audit.length > 0) {
    await db.auditLog.bulkPut(state.audit.map(auditToCanonical));
  }
}

function notifyStateChanged(): void {
  try {
    window.dispatchEvent(new CustomEvent('pool:navigate'));
  } catch { /* non-browser */ }
}

async function hydrateState(): Promise<void> {
  try {
    await seedDatabase();
    const marker = await db.appSettings.get(SEEDED_KEY);
    if (!marker) {
      let initial: PoolState | null = null;
      try {
        const raw = localStorage.getItem(STORE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw) as PoolState;
          if (Array.isArray(parsed.accounts) && Array.isArray(parsed.audit)) initial = parsed;
        }
      } catch { /* no legacy state */ }
      initial ??= seedState();
      if (!stateDirty || !stateCache) stateCache = initial;
      await persistState(stateCache);
      await db.appSettings.put({
        key: SEEDED_KEY,
        value: { version: 1 },
        updatedAt: new Date().toISOString(),
      });
    } else if (!stateDirty) {
      const [accounts, auditRows] = await Promise.all([
        db.accounts.toArray(),
        db.auditLog.toArray(),
      ]);
      const audit = auditRows
        .map(auditFromCanonical)
        .filter((e): e is AuditEntry => e !== null)
        .sort((a, b) => (a.at < b.at ? 1 : -1));
      stateCache = { accounts: accounts.map(accountFromCanonical), audit };
    }
    notifyStateChanged();
  } catch { /* Dexie unavailable — the in-memory cache keeps the app usable */ }
}

function hoursFromNow(h: number): string {
  return new Date(Date.now() + h * 3600_000).toISOString();
}
function hoursAgo(h: number): string {
  return new Date(Date.now() - h * 3600_000).toISOString();
}

function seedState(): PoolState {
  const accounts: PoolAccount[] = [
    { id: 'acc-google-1', platformId: 'google', label: 'Acme Workspace — Admin', handle: 'admin@acme-corp.com', status: 'connected', method: 'oauth', purposeTags: ['workspace', 'admin'], profile: { displayName: 'Acme Corp Workspace', email: 'admin@acme-corp.com' }, tokenExpiresAt: hoursFromNow(24 * 26), lastCheckedAt: hoursAgo(1), createdAt: hoursAgo(24 * 40), archived: false },
    { id: 'acc-google-2', platformId: 'google', label: 'Marketing mailbox', handle: 'marketing@acme-corp.com', status: 'connected', method: 'oauth', purposeTags: ['marketing'], profile: { displayName: 'Acme Marketing', email: 'marketing@acme-corp.com' }, tokenExpiresAt: hoursFromNow(24 * 12), lastCheckedAt: hoursAgo(3), createdAt: hoursAgo(24 * 22), archived: false },
    { id: 'acc-facebook-1', platformId: 'facebook', label: 'Acme Store — Page', handle: '@acmestore', status: 'connected', method: 'oauth', purposeTags: ['page', 'support'], profile: { displayName: 'Acme Store', followers: 48200 }, tokenExpiresAt: hoursFromNow(24 * 44), lastCheckedAt: hoursAgo(2), createdAt: hoursAgo(24 * 35), archived: false },
    { id: 'acc-facebook-2', platformId: 'facebook', label: 'Ads Manager', handle: 'act_1029384756', status: 'expired', method: 'oauth', purposeTags: ['ads'], profile: { displayName: 'Acme Ads' }, tokenExpiresAt: hoursAgo(30), lastCheckedAt: hoursAgo(6), createdAt: hoursAgo(24 * 30), archived: false },
    { id: 'acc-instagram-1', platformId: 'instagram', label: 'Store profile', handle: '@acme.store', status: 'connected', method: 'oauth', purposeTags: ['content', 'shop'], profile: { displayName: 'Acme Store', followers: 126500 }, tokenExpiresAt: hoursFromNow(24 * 51), lastCheckedAt: hoursAgo(1), createdAt: hoursAgo(24 * 28), archived: false },
    { id: 'acc-instagram-2', platformId: 'instagram', label: 'Outlet profile', handle: '@acme.outlet', status: 'error', method: 'oauth', purposeTags: ['content'], profile: { displayName: 'Acme Outlet', followers: 18900 }, tokenExpiresAt: hoursFromNow(24 * 9), lastCheckedAt: hoursAgo(5), lastError: 'Token revoked by the account owner', createdAt: hoursAgo(24 * 19), archived: false },
    { id: 'acc-tiktok-1', platformId: 'tiktok', label: 'Store TikTok', handle: '@acmestore', status: 'pending', method: 'oauth', purposeTags: ['content', 'video'], profile: { displayName: 'Acme Store' }, tokenExpiresAt: null, lastCheckedAt: hoursAgo(9), createdAt: hoursAgo(10), archived: false },
    { id: 'acc-x-1', platformId: 'x', label: 'Brand account', handle: '@AcmeCorp', status: 'connected', method: 'oauth', purposeTags: ['brand', 'support'], profile: { displayName: 'Acme Corp', followers: 34200 }, tokenExpiresAt: hoursFromNow(2), lastCheckedAt: hoursAgo(1), createdAt: hoursAgo(24 * 33), archived: false },
    { id: 'acc-telegram-1', platformId: 'telegram', label: 'Support bot', handle: '@AcmeSupportBot', status: 'connected', method: 'bot_token', purposeTags: ['support', 'bot'], profile: { displayName: 'Acme Support' }, tokenExpiresAt: null, lastCheckedAt: hoursAgo(1), createdAt: hoursAgo(24 * 26), archived: false },
    { id: 'acc-telegram-2', platformId: 'telegram', label: 'Ops alerts channel', handle: '@acme_alerts', status: 'manual', method: 'manual', purposeTags: ['alerts'], profile: { displayName: 'Acme Ops Alerts' }, tokenExpiresAt: null, lastCheckedAt: null, createdAt: hoursAgo(24 * 12), archived: false },
  ];
  const audit: AuditEntry[] = [
    { id: uid(), accountId: 'acc-tiktok-1', platformId: 'tiktok', at: hoursAgo(9), action: 'connect_started', detail: 'OAuth flow started; waiting for authorisation to complete.', actor: 'you' },
    { id: uid(), accountId: 'acc-instagram-2', platformId: 'instagram', at: hoursAgo(5), action: 'error', detail: 'Status check failed: token revoked by the account owner.', actor: 'system' },
    { id: uid(), accountId: 'acc-facebook-2', platformId: 'facebook', at: hoursAgo(6), action: 'token_expired', detail: 'Access token expired; reconnect required.', actor: 'system' },
    { id: uid(), accountId: 'acc-google-1', platformId: 'google', at: hoursAgo(1), action: 'status_check', detail: 'Health check passed — token valid, scopes intact.', actor: 'system' },
    { id: uid(), accountId: 'acc-telegram-1', platformId: 'telegram', at: hoursAgo(26), action: 'connected', detail: 'Bot token validated via getMe (@AcmeSupportBot).', actor: 'you' },
    { id: uid(), accountId: 'acc-x-1', platformId: 'x', at: hoursAgo(2), action: 'token_refreshed', detail: 'OAuth token refreshed automatically.', actor: 'system' },
  ];
  return { accounts, audit };
}

export function loadState(): PoolState {
  if (!stateCache) {
    stateCache = seedState();
    if (!hydrationStarted) {
      hydrationStarted = true;
      void hydrateState();
    }
  }
  return stateCache;
}

export function saveState(state: PoolState): void {
  noteDirtyAccounts(stateCache, state);
  stateCache = state;
  stateDirty = true;
  const snapshot = state;
  enqueueWrite(() => persistState(snapshot));
}

/* ----------------- dirty tracking for backend sync ------------------ */
/* src/core/sync.ts reconciles Dexie with the self-hosted backend. It   */
/* needs to know which accounts the user touched locally since the      */
/* last successful sync. Page edits all flow through saveState(), so    */
/* the diff between the previous cache and the new state identifies     */
/* them exactly (the page shape carries no updatedAt of its own, so a   */
/* serialized comparison is reliable here). The dirty map               */
/* (accountId -> ISO time of the latest unsynced edit) is persisted     */
/* in the Dexie appSettings table under `sync:dirty:v1` — it survives   */
/* reloads, so offline edits are still pushed on the next launch.       */

const DIRTY_KEY = 'sync:dirty:v1';
let dirtyCache: Record<string, string> | null = null;
let dirtyHydration: Promise<void> | null = null;

function noteDirtyAccounts(prev: PoolState | null, next: PoolState): void {
  const prevById = new Map((prev?.accounts ?? []).map((a) => [a.id, JSON.stringify(a)]));
  const touched: string[] = [];
  const nextIds = new Set<string>();
  for (const account of next.accounts) {
    nextIds.add(account.id);
    const before = prevById.get(account.id);
    if (before === undefined || before !== JSON.stringify(account)) touched.push(account.id);
  }
  for (const id of prevById.keys()) {
    if (!nextIds.has(id)) touched.push(id); // removed locally
  }
  if (touched.length === 0) return;
  const now = new Date().toISOString();
  dirtyCache = { ...(dirtyCache ?? {}) };
  for (const id of touched) dirtyCache[id] = now;
  const snapshot = { ...dirtyCache };
  enqueueWrite(async () => {
    await db.appSettings.put({ key: DIRTY_KEY, value: snapshot, updatedAt: now });
  });
}

async function hydrateDirty(): Promise<void> {
  if (dirtyCache !== null) return;
  if (!dirtyHydration) {
    dirtyHydration = (async () => {
      try {
        const row = await db.appSettings.get(DIRTY_KEY);
        const fromDb =
          row?.value && typeof row.value === 'object'
            ? (row.value as Record<string, string>)
            : {};
        // Edits recorded in memory while hydration was in flight win.
        dirtyCache = { ...fromDb, ...(dirtyCache ?? {}) };
      } catch {
        dirtyCache = dirtyCache ?? {};
      }
    })();
  }
  await dirtyHydration;
}

/** Account ids with local edits not yet pushed to the backend, mapped
 *  to the ISO time of the latest edit (used for conflict resolution). */
export async function getDirtyAccountIds(): Promise<Record<string, string>> {
  await hydrateDirty();
  return { ...(dirtyCache ?? {}) };
}

/** Drop ids from the dirty map once the sync engine has pushed them
 *  (or a conflict resolution discarded the local edit). */
export async function clearDirtyAccountIds(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await hydrateDirty();
  dirtyCache = { ...(dirtyCache ?? {}) };
  for (const id of ids) delete dirtyCache[id];
  const snapshot = { ...dirtyCache };
  enqueueWrite(async () => {
    await db.appSettings.put({
      key: DIRTY_KEY,
      value: snapshot,
      updatedAt: new Date().toISOString(),
    });
  });
  await flushPoolState();
}

/**
 * Adopt a reconciled state produced by the backend sync engine
 * (src/core/sync.ts). The canonical rows are written to Dexie EXACTLY
 * as given — crucially without re-stamping updatedAt the way the
 * page-edit persist path does — and the in-memory page cache is rebuilt
 * from them, so pages re-render with the server-reconciled data via
 * the usual `pool:navigate` notification. Non-page audit rows already
 * in Dexie (vault.* entries) are untouched: bulkPut only upserts the
 * rows it is given.
 */
export async function adoptSyncedState(
  canonicalAccounts: CanonicalAccount[],
  canonicalAudit: CanonicalAuditEntry[],
  removeAccountIds: string[] = [],
): Promise<void> {
  enqueueWrite(async () => {
    if (removeAccountIds.length > 0) await db.accounts.bulkDelete(removeAccountIds);
    if (canonicalAccounts.length > 0) await db.accounts.bulkPut(canonicalAccounts);
    if (canonicalAudit.length > 0) await db.auditLog.bulkPut(canonicalAudit);
    const pageAudit = canonicalAudit
      .map(auditFromCanonical)
      .filter((e): e is AuditEntry => e !== null)
      .sort((a, b) => (a.at < b.at ? 1 : -1));
    stateCache = { accounts: canonicalAccounts.map(accountFromCanonical), audit: pageAudit };
    stateDirty = false;
    hydrationStarted = true;
    notifyStateChanged();
  });
  await flushPoolState();
}

export function makeAudit(partial: Omit<AuditEntry, 'id' | 'at'> & { at?: string }): AuditEntry {
  return { id: uid(), at: partial.at ?? new Date().toISOString(), ...partial };
}

/* --------------------- developer-credentials metadata -------------------- */
/* Only NON-secret metadata lives here (configured flag + masked hints).     */
/* It persists in the Dexie appSettings table (one row per platform, key     */
/* `devmeta:<pagePlatformId>`); the page-facing API stays synchronous via    */
/* an in-memory cache hydrated on first use. The secrets themselves are      */
/* stored exclusively through the vault credential store.                    */

export interface DevMeta {
  configured: boolean;
  masked: Record<string, string>;
  updatedAt: string;
}

const DEVMETA_PREFIX = 'devmeta:';
let devMetaCache: Partial<Record<PlatformId, DevMeta>> | null = null;
let devMetaHydrationStarted = false;

async function hydrateDevMeta(): Promise<void> {
  try {
    const rows = await db.appSettings.where('key').startsWith(DEVMETA_PREFIX).toArray();
    const fromDb: Partial<Record<PlatformId, DevMeta>> = {};
    for (const row of rows) {
      const id = row.key.slice(DEVMETA_PREFIX.length) as PlatformId;
      fromDb[id] = row.value as DevMeta;
    }
    // In-memory saves that raced hydration win.
    devMetaCache = { ...fromDb, ...(devMetaCache ?? {}) };
  } catch { /* Dexie unavailable — cache-only */ }
}

export function loadDevMeta(): Partial<Record<PlatformId, DevMeta>> {
  if (!devMetaCache) {
    devMetaCache = {};
    if (!devMetaHydrationStarted) {
      devMetaHydrationStarted = true;
      void hydrateDevMeta();
    }
  }
  return devMetaCache;
}

export function saveDevMeta(meta: Partial<Record<PlatformId, DevMeta>>): void {
  devMetaCache = meta;
  const snapshot = meta;
  enqueueWrite(async () => {
    const keep = new Set(Object.keys(snapshot));
    const rows = await db.appSettings.where('key').startsWith(DEVMETA_PREFIX).toArray();
    for (const row of rows) {
      if (!keep.has(row.key.slice(DEVMETA_PREFIX.length))) {
        await db.appSettings.delete(row.key);
      }
    }
    for (const [id, m] of Object.entries(snapshot)) {
      if (m) {
        await db.appSettings.put({
          key: `${DEVMETA_PREFIX}${id}`,
          value: m,
          updatedAt: new Date().toISOString(),
        });
      }
    }
  });
}

/* ------------------------------- vault bridge ---------------------------- */

export interface VaultLike {
  unlock(password: string): Promise<boolean>;
  isUnlocked(): boolean;
  set(key: string, value: string): Promise<void>;
  get(key: string): Promise<string | null>;
  has(key: string): Promise<boolean>;
  remove(key: string): Promise<void>;
  lock(): void;
}

/**
 * Real vault bridge: the VaultLike key-value surface, implemented on top
 * of Unit 1's vault (src/security/vault.ts) + the credential store
 * (src/security/credentialStore.ts).
 *
 * Keys look like `platform:<pagePlatformId>:<pageFieldKey>` (see
 * vaultKey()). Each key addresses ONE field of that platform's credential
 * record: set/get/remove load the platform's values (decrypt → modify →
 * encrypt → persist ciphertext in Dexie), translating page field keys
 * (appId / appSecret / clientKey) to the canonical adapter keys
 * (clientId / clientSecret) on the way in.
 */
function parseVaultKey(key: string): { platformId: CanonicalPlatformId; field: string } {
  const parts = key.split(':');
  const pageId = parts[1] as PlatformId | undefined;
  const rawField = parts.slice(2).join(':');
  return {
    platformId: (pageId && PAGE_TO_CANONICAL_PLATFORM[pageId]) || 'google-workspace',
    field: canonicalFieldKey(rawField),
  };
}

class RealVaultBridge implements VaultLike {
  async unlock(password: string): Promise<boolean> {
    if (!password) return false;
    // First use on this device sets the vault password; afterwards the
    // real vault verifies it against its encrypted verifier.
    if (vaultModule.isVaultInitialized()) return vaultModule.unlock(password);
    await vaultModule.initializeVault(password);
    return true;
  }
  isUnlocked(): boolean {
    return vaultModule.isUnlocked();
  }
  async set(key: string, value: string): Promise<void> {
    const { platformId, field } = parseVaultKey(key);
    const existing = (await loadPlatformCredentials(platformId)) ?? {};
    existing[field] = value;
    await savePlatformCredentials(platformId, existing);
  }
  async get(key: string): Promise<string | null> {
    const { platformId, field } = parseVaultKey(key);
    const values = await loadPlatformCredentials(platformId);
    return values?.[field] ?? null;
  }
  async has(key: string): Promise<boolean> {
    const { platformId, field } = parseVaultKey(key);
    return (await storedFieldNames(platformId)).includes(field);
  }
  async remove(key: string): Promise<void> {
    const { platformId, field } = parseVaultKey(key);
    const existing = (await loadPlatformCredentials(platformId)) ?? {};
    if (!(field in existing)) return;
    delete existing[field];
    if (Object.keys(existing).length === 0) {
      await clearPlatformCredentials(platformId);
    } else {
      await savePlatformCredentials(platformId, existing);
    }
  }
  lock(): void {
    vaultModule.lock();
  }
}

const realVaultBridge = new RealVaultBridge();

/** The one and only vault bridge — Unit 1's real vault + credential store. */
export function getVault(): Promise<VaultLike> {
  return Promise.resolve(realVaultBridge);
}

export function vaultKey(platformId: PlatformId, fieldKey: string): string {
  return `platform:${platformId}:${fieldKey}`;
}

/* ------------------------------ navigation ------------------------------ */

export function navigate(page: string, param?: string): void {
  const hash = param ? `#/${page}/${param}` : `#/${page}`;
  try {
    window.location.hash = hash;
    window.dispatchEvent(new CustomEvent('pool:navigate', { detail: { page, param } }));
  } catch { /* non-browser */ }
}

export function routeParam(index: number): string | null {
  try {
    const parts = window.location.hash.replace(/^#\//, '').split('/');
    return parts[index] ?? null;
  } catch { return null; }
}
