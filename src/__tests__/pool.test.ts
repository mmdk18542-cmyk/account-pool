/**
 * Account Pool — Unit 4 Vitest suite.
 *
 * Covers, against the REAL units where they exist:
 *  - Unit 1 platform registry: all 6 platforms with real auth facts
 *    (auth methods, developer consoles, required credential fields, scopes).
 *  - Unit 1 vault: PBKDF2 + AES-256-GCM encrypt/decrypt round-trip,
 *    wrong-password unlock failure, locked vault refusing to decrypt.
 *  - Unit 2 adapters: auth-URL builders carry the platform's real
 *    authorize host + client_id + state (+ PKCE S256 for Google and X),
 *    Telegram getMe URL shape with a mocked fetch (never live calls).
 *  - Unit 2 oauthCallback helpers: param parsing, state verification,
 *    completeConnection happy path + state_mismatch + oauth_denied.
 *  - Unit 1 audit: append behavior + secret-key sanitization, with the
 *    Dexie db module mocked by an in-memory fake (no IndexedDB in node).
 */

import { describe, it, expect, beforeAll, vi } from 'vitest';

// ---------------------------------------------------------------------------
// In-memory localStorage (node test env has none; the vault uses it only
// for the non-secret salt + encrypted verifier).
// ---------------------------------------------------------------------------

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.has(k) ? this.map.get(k)! : null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, String(v));
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
  clear(): void {
    this.map.clear();
  }
}

beforeAll(() => {
  if (typeof (globalThis as { localStorage?: unknown }).localStorage === 'undefined') {
    Object.defineProperty(globalThis, 'localStorage', {
      value: new MemoryStorage(),
      configurable: true,
    });
  }
});

// ---------------------------------------------------------------------------
// In-memory fake for Unit 1's Dexie db (used by src/core/audit.ts).
// ---------------------------------------------------------------------------

vi.mock('../db/schema', () => {
  interface Row {
    id: string;
    at: number;
    accountId?: string;
    [k: string]: unknown;
  }
  const auditRows: Row[] = [];
  const chain = (rows: Row[]) => ({
    reverse: () => chain([...rows].reverse()),
    limit: (n: number) => chain(rows.slice(0, n)),
    toArray: async () => rows,
  });
  return {
    db: {
      auditLog: {
        add: async (row: Row) => {
          auditRows.push(row);
          return row.id;
        },
        orderBy: (_key: string) => chain([...auditRows].sort((a, b) => a.at - b.at)),
        where: (_key: string) => ({
          equals: (value: string) => ({
            toArray: async () => auditRows.filter((r) => r.accountId === value),
          }),
        }),
        __rows: auditRows,
      },
    },
    seedDatabase: async () => undefined,
    getPlatformSettings: async () => undefined,
    setPlatformSettings: async () => undefined,
    setPlatformConfigured: async () => undefined,
    archiveAccount: async () => undefined,
    restoreAccount: async () => undefined,
    platformSettingsKey: (id: string) => `platform:${id}:settings`,
  };
});

import {
  PLATFORM_LIST,
  PLATFORM_IDS,
  PLATFORM_REGISTRY,
  getPlatform,
  isPlatformId,
} from '../core/platformRegistry';
import type { PlatformId } from '../types/pool';
import {
  isVaultInitialized,
  isUnlocked,
  initializeVault,
  unlock,
  lock,
  encryptSecret,
  decryptSecret,
} from '../security/vault';
import { googleWorkspaceAdapter, buildGoogleAuthUrl } from '../adapters/googleWorkspace';
import { facebookAdapter } from '../adapters/facebook';
import { instagramAdapter } from '../adapters/instagram';
import { tiktokAdapter } from '../adapters/tiktok';
import { xAdapter, buildXAuthUrl } from '../adapters/x';
import { telegramAdapter, validateBotToken } from '../adapters/telegram';
import { getAdapter, platformAdapters } from '../adapters/index';
import {
  generatePkcePair,
  computeCodeChallenge,
  generateState,
  AdapterException,
} from '../adapters/types';
import {
  parseCallbackParams,
  verifyState,
  completeConnection,
} from '../adapters/oauthCallback';
import type { PlatformAdapter, PlatformCredentials } from '../adapters/types';
import { appendAudit, listAudit, listAuditForAccount } from '../core/audit';

// ---------------------------------------------------------------------------
// Platform registry (Unit 1)
// ---------------------------------------------------------------------------

describe('platform registry completeness', () => {
  it('contains exactly the six platforms, in order', () => {
    expect(PLATFORM_IDS).toEqual([
      'google-workspace',
      'facebook',
      'instagram',
      'tiktok',
      'x',
      'telegram',
    ]);
    expect(PLATFORM_LIST).toHaveLength(6);
    expect(Object.keys(PLATFORM_REGISTRY).sort()).toEqual([...PLATFORM_IDS].sort());
    for (const id of PLATFORM_IDS) {
      expect(PLATFORM_REGISTRY[id].id).toBe(id);
      expect(getPlatform(id).id).toBe(id);
    }
    expect(isPlatformId('x')).toBe(true);
    expect(isPlatformId('myspace')).toBe(false);
  });

  it('every platform carries real auth facts', () => {
    for (const p of PLATFORM_LIST) {
      expect(p.displayName.length).toBeGreaterThan(0);
      expect(p.brandColor).toMatch(/^#[0-9a-fA-F]{6}$/);
      expect(p.authMethods.length).toBeGreaterThan(0);
      expect(p.developerConsoleUrl).toMatch(/^https:\/\//);
      expect(p.docsUrl).toMatch(/^https:\/\//);
      // every platform needs at least one required credential field
      expect(p.credentialFields.some((f) => f.required)).toBe(true);
      for (const f of p.credentialFields) {
        if (f.secret) expect(['clientSecret', 'botToken']).toContain(f.name);
      }
    }
  });

  it('has the correct per-platform auth methods and consoles', () => {
    expect(getPlatform('google-workspace').authMethods).toEqual(['oauth2']);
    expect(getPlatform('google-workspace').developerConsoleUrl).toContain(
      'console.cloud.google.com',
    );
    expect(getPlatform('facebook').developerConsoleUrl).toContain('developers.facebook.com');
    expect(getPlatform('instagram').developerConsoleUrl).toContain('developers.facebook.com');
    expect(getPlatform('tiktok').developerConsoleUrl).toContain('developers.tiktok.com');
    expect(getPlatform('x').authMethods).toEqual(['oauth2-pkce']);
    expect(getPlatform('x').developerConsoleUrl).toContain('developer.x.com');
    expect(getPlatform('telegram').authMethods).toEqual(['bot-token', 'manual']);
    expect(getPlatform('telegram').developerConsoleUrl).toContain('t.me/BotFather');
    expect(getPlatform('telegram').supportsBots).toBe(true);
    expect(getPlatform('telegram').scopes).toEqual([]);
  });

  it('exposes real scope catalogues', () => {
    const googleScopes = getPlatform('google-workspace').scopes.map((s) => s.id);
    expect(googleScopes).toContain('openid');
    expect(googleScopes).toContain(
      'https://www.googleapis.com/auth/admin.directory.user.readonly',
    );
    expect(getPlatform('facebook').scopes.map((s) => s.id)).toContain('pages_show_list');
    expect(getPlatform('tiktok').scopes.map((s) => s.id)).toContain('user.info.basic');
    const xScopes = getPlatform('x').scopes.map((s) => s.id);
    expect(xScopes).toContain('tweet.read');
    expect(xScopes).toContain('users.read');
    expect(xScopes).toContain('offline.access');
    const igScopes = getPlatform('instagram').scopes.map((s) => s.id);
    expect(igScopes).toContain('instagram_basic');
    expect(igScopes).toContain('instagram_business_basic');
  });

  it('marks secrets correctly in credential fields', () => {
    for (const id of ['google-workspace', 'facebook', 'instagram', 'tiktok'] as PlatformId[]) {
      const fields = getPlatform(id).credentialFields;
      expect(fields.find((f) => f.name === 'clientId')?.secret).toBe(false);
      expect(fields.find((f) => f.name === 'clientSecret')?.secret).toBe(true);
      expect(fields.find((f) => f.name === 'redirectUri')?.required).toBe(true);
    }
    const tg = getPlatform('telegram').credentialFields;
    expect(tg.find((f) => f.name === 'botToken')?.secret).toBe(true);
    expect(tg.find((f) => f.name === 'botToken')?.required).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Vault (Unit 1)
// ---------------------------------------------------------------------------

describe('vault encryption', () => {
  const PASSWORD = 'correct horse battery staple';

  it('initializes, encrypts and decrypts a round-trip', async () => {
    expect(isVaultInitialized()).toBe(false);
    await initializeVault(PASSWORD);
    expect(isVaultInitialized()).toBe(true);
    expect(isUnlocked()).toBe(true);

    const secret = '123456789:AAE_bot_token_that_must_never_leak';
    const cipher = await encryptSecret(secret);
    expect(cipher).not.toContain(secret);
    expect(cipher).not.toContain('AAE_bot_token');
    await expect(decryptSecret(cipher)).resolves.toBe(secret);

    // Random IV per encryption: same plaintext encrypts differently.
    const cipher2 = await encryptSecret(secret);
    expect(cipher2).not.toBe(cipher);
    await expect(decryptSecret(cipher2)).resolves.toBe(secret);
  });

  it('refuses to decrypt while locked', async () => {
    const cipher = await encryptSecret('locked-away');
    lock();
    expect(isUnlocked()).toBe(false);
    await expect(decryptSecret(cipher)).rejects.toThrow(/locked/i);
    await expect(encryptSecret('nope')).rejects.toThrow(/locked/i);
  });

  it('rejects a wrong password and accepts the right one', async () => {
    await expect(unlock('definitely-wrong')).resolves.toBe(false);
    expect(isUnlocked()).toBe(false);
    await expect(unlock(PASSWORD)).resolves.toBe(true);
    expect(isUnlocked()).toBe(true);
    await expect(decryptSecret(await encryptSecret('back-in'))).resolves.toBe('back-in');
  });

  it('a tampered ciphertext fails AES-GCM authentication', async () => {
    const cipher = await encryptSecret('integrity matters');
    const bytes = Uint8Array.from(atob(cipher), (c) => c.charCodeAt(0));
    bytes[bytes.length - 1] ^= 0xff;
    let bin = '';
    bytes.forEach((b) => (bin += String.fromCharCode(b)));
    await expect(decryptSecret(btoa(bin))).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Adapter auth URL builders (Unit 2)
// ---------------------------------------------------------------------------

const REDIRECT = 'https://pool.example.com/oauth/callback';
const STATE = 'state-abc-123';

describe('adapter registry', () => {
  it('has an adapter for every platform', () => {
    expect(Object.keys(platformAdapters).sort()).toEqual([...PLATFORM_IDS].sort());
    for (const id of PLATFORM_IDS) expect(getAdapter(id).platformId).toBe(id);
    expect(telegramAdapter.supportedMethods).toEqual(['bot-token', 'manual']);
  });
});

describe('Google Workspace auth URL', () => {
  it('targets the real Google authorize host with client_id + state', () => {
    const url = new URL(
      googleWorkspaceAdapter.buildAuthUrl({ clientId: 'gw-client-1' }, STATE, REDIRECT),
    );
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('client_id')).toBe('gw-client-1');
    expect(url.searchParams.get('state')).toBe(STATE);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(url.searchParams.get('scope')).toContain('openid');
    // no PKCE unless a challenge is supplied
    expect(url.searchParams.get('code_challenge')).toBeNull();
  });

  it('adds PKCE S256 when a challenge is supplied', () => {
    const url = new URL(
      buildGoogleAuthUrl({ clientId: 'gw-client-1' }, STATE, REDIRECT, 'challenge-xyz'),
    );
    expect(url.searchParams.get('code_challenge')).toBe('challenge-xyz');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('throws a typed error when clientId is missing', () => {
    expect(() => googleWorkspaceAdapter.buildAuthUrl({}, STATE, REDIRECT)).toThrow(
      AdapterException,
    );
  });
});

describe('X auth URL (PKCE mandatory)', () => {
  it('targets the real X authorize host with client_id + state + PKCE', () => {
    const url = new URL(buildXAuthUrl({ clientId: 'x-client-1' }, STATE, REDIRECT, 'chal-42'));
    expect(url.origin + url.pathname).toBe('https://twitter.com/i/oauth2/authorize');
    expect(url.searchParams.get('client_id')).toBe('x-client-1');
    expect(url.searchParams.get('state')).toBe(STATE);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('code_challenge')).toBe('chal-42');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('scope')).toContain('offline.access');
  });

  it('the plain adapter builder refuses without PKCE', () => {
    try {
      xAdapter.buildAuthUrl({ clientId: 'x-client-1' }, STATE, REDIRECT);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(AdapterException);
      expect((e as AdapterException).code).toBe('unsupported_method');
    }
  });
});

describe('Meta + TikTok auth URLs', () => {
  it('Facebook dialog URL carries App ID + state', () => {
    const url = new URL(facebookAdapter.buildAuthUrl({ clientId: '1234567890' }, STATE, REDIRECT));
    expect(url.origin + url.pathname).toBe('https://www.facebook.com/v21.0/dialog/oauth');
    expect(url.searchParams.get('client_id')).toBe('1234567890');
    expect(url.searchParams.get('state')).toBe(STATE);
    expect(url.searchParams.get('scope')).toContain('pages_show_list');
  });

  it('Instagram uses the same Meta dialog with its scopes', () => {
    const url = new URL(instagramAdapter.buildAuthUrl({ clientId: '1234567890' }, STATE, REDIRECT));
    expect(url.origin + url.pathname).toBe('https://www.facebook.com/v21.0/dialog/oauth');
    expect(url.searchParams.get('client_id')).toBe('1234567890');
    expect(url.searchParams.get('scope')).toContain('instagram_basic');
  });

  it('TikTok authorize URL uses client_key', () => {
    const url = new URL(tiktokAdapter.buildAuthUrl({ clientId: 'awkey123' }, STATE, REDIRECT));
    expect(url.origin + url.pathname).toBe('https://www.tiktok.com/v2/auth/authorize/');
    expect(url.searchParams.get('client_key')).toBe('awkey123');
    expect(url.searchParams.get('state')).toBe(STATE);
    expect(url.searchParams.get('scope')).toContain('user.info.basic');
  });
});

describe('PKCE helpers', () => {
  it('matches the RFC 7636 S256 test vector', async () => {
    const challenge = await computeCodeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk');
    expect(challenge).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it('generates verifier/challenge pairs and unique states', async () => {
    const pair = await generatePkcePair();
    expect(pair.verifier.length).toBeGreaterThanOrEqual(43);
    await expect(computeCodeChallenge(pair.verifier)).resolves.toBe(pair.challenge);
    expect(generateState()).not.toBe(generateState());
  });
});

// ---------------------------------------------------------------------------
// Telegram getMe (mocked fetch — never a live call)
// ---------------------------------------------------------------------------

describe('Telegram bot token validation', () => {
  it('calls the real getMe URL shape and maps the bot identity', async () => {
    const fetchMock = vi.fn(async (_url: string) => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        ok: true,
        result: { id: 987654321, is_bot: true, first_name: 'Pool Bot', username: 'pool_bot' },
      }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const res = await validateBotToken('987654321:AAH-secret-token-part');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe(
        'https://api.telegram.org/bot987654321:AAH-secret-token-part/getMe',
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.value.externalId).toBe('987654321');
        expect(res.value.username).toBe('pool_bot');
        expect(res.value.isBot).toBe(true);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects a malformed token without any network call', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      const res = await validateBotToken('not-a-token');
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe('invalid_token');
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('has no OAuth dialog — buildAuthUrl is a typed refusal', () => {
    expect(() => telegramAdapter.buildAuthUrl({}, STATE, REDIRECT)).toThrow(AdapterException);
  });
});

// ---------------------------------------------------------------------------
// OAuth callback helpers (Unit 2)
// ---------------------------------------------------------------------------

describe('oauth callback helpers', () => {
  it('parses code/state and provider errors from full URLs and raw queries', () => {
    const p = parseCallbackParams('https://pool.example.com/oauth/callback?code=abc&state=xyz');
    expect(p).toEqual({ code: 'abc', state: 'xyz', error: undefined, errorDescription: undefined });
    const e = parseCallbackParams('?error=access_denied&error_description=User+said+no');
    expect(e.error).toBe('access_denied');
    expect(e.errorDescription).toBe('User said no');
  });

  it('verifyState requires an exact match and a stored state', () => {
    expect(verifyState('s1', 's1')).toBe(true);
    expect(verifyState('s1', 's2')).toBe(false);
    expect(verifyState('s1', null)).toBe(false);
    expect(verifyState(undefined, 's1')).toBe(false);
  });

  const fakeAdapter = (overrides: Partial<PlatformAdapter> = {}): PlatformAdapter => ({
    platformId: 'facebook',
    supportedMethods: ['oauth2'],
    buildAuthUrl: () => 'https://example.com/auth',
    exchangeCode: async () => ({
      ok: true,
      value: { accessToken: 'tok-1', refreshToken: 'ref-1', scopes: ['public_profile'] },
    }),
    fetchAccountProfile: async () => ({
      ok: true,
      value: { externalId: 'fb-42', username: 'brand.page', displayName: 'Brand Page' },
    }),
    checkStatus: async () => ({ ok: true, value: { status: 'connected', checkedAt: Date.now() } }),
    disconnect: async () => undefined,
    ...overrides,
  });

  it('completeConnection exchanges the code and returns a connected draft', async () => {
    const creds: PlatformCredentials = { clientId: 'id', clientSecret: 'secret' };
    const res = await completeConnection(
      fakeAdapter(),
      creds,
      'https://pool.example.com/oauth/callback?code=the-code&state=pending-1',
      'pending-1',
      REDIRECT,
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      // Current Unit 2 contract: { account (Unit 1 PoolAccount), tokens }.
      expect(res.value.account.status).toBe('connected');
      expect(res.value.account.externalId).toBe('fb-42');
      expect(res.value.account.connectionMethod).toBe('oauth2');
      expect(res.value.account.archived).toBe(false);
      expect(res.value.tokens.accessToken).toBe('tok-1');
      expect(res.value.tokens.refreshToken).toBe('ref-1');
    }
  });

  it('completeConnection aborts on state mismatch before any exchange', async () => {
    const exchange = vi.fn(async () => ({ ok: true as const, value: { accessToken: 'x' } }));
    const res = await completeConnection(
      fakeAdapter({ exchangeCode: exchange }),
      { clientId: 'id' },
      'https://pool.example.com/oauth/callback?code=the-code&state=attacker-state',
      'pending-1',
      REDIRECT,
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('state_mismatch');
    expect(exchange).not.toHaveBeenCalled();
  });

  it('completeConnection surfaces provider denial and missing code', async () => {
    const denied = await completeConnection(
      fakeAdapter(),
      { clientId: 'id' },
      'https://pool.example.com/oauth/callback?error=access_denied&state=pending-1',
      'pending-1',
      REDIRECT,
    );
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe('oauth_denied');

    const noCode = await completeConnection(
      fakeAdapter(),
      { clientId: 'id' },
      'https://pool.example.com/oauth/callback?state=pending-1',
      'pending-1',
      REDIRECT,
    );
    expect(noCode.ok).toBe(false);
    if (!noCode.ok) expect(noCode.error.code).toBe('missing_code');
  });
});

// ---------------------------------------------------------------------------
// Audit log (Unit 1, db module mocked in-memory above)
// ---------------------------------------------------------------------------

describe('audit append behavior', () => {
  it('appends entries and lists them newest-first', async () => {
    const a = await appendAudit('account.added', {
      platformId: 'facebook',
      accountId: 'acct-1',
      accountLabel: 'Brand Page',
      detail: 'first',
    });
    expect(a.id).toBeTruthy();
    expect(a.action).toBe('account.added');
    expect(typeof a.at).toBe('number');

    // Small delays so the millisecond timestamps are strictly increasing.
    await new Promise((r) => setTimeout(r, 3));
    await appendAudit('account.connected', { accountId: 'acct-1', accountLabel: 'Brand Page' });
    await new Promise((r) => setTimeout(r, 3));
    await appendAudit('vault.locked', {});

    const all = await listAudit(10);
    expect(all.length).toBeGreaterThanOrEqual(3);
    expect(all[0].action).toBe('vault.locked');
    for (let i = 1; i < all.length; i++) {
      expect(all[i - 1].at).toBeGreaterThanOrEqual(all[i].at);
    }

    const forAccount = await listAuditForAccount('acct-1');
    expect(forAccount.map((e) => e.action)).toEqual(['account.connected', 'account.added']);
  });

  it('redacts secret-looking metadata keys and never stores their values', async () => {
    const entry = await appendAudit('credentials.updated', {
      platformId: 'telegram',
      metadata: {
        botToken: '987654321:AAH-should-not-appear',
        clientSecret: 'shh',
        fieldNames: ['botToken'],
        note: 'rotated',
      },
    });
    expect(entry.metadata?.botToken).toBe('[redacted]');
    expect(entry.metadata?.clientSecret).toBe('[redacted]');
    expect(entry.metadata?.note).toBe('rotated');
    expect(JSON.stringify(entry)).not.toContain('AAH-should-not-appear');
    expect(JSON.stringify(entry)).not.toContain('shh');
  });
});
