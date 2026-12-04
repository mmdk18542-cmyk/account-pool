/**
 * adapters/types.ts — Unit 2: shared adapter contracts + helpers.
 *
 * Bound to Unit 1's single source of truth, src/types/pool.ts:
 *   - PlatformId, PoolAccount, AccountStatus, ConnectionMethod come from there.
 *   - Credentials are PlatformCredentialValues (Record<string,string>, e.g.
 *     { clientId, clientSecret, redirectUri } or { botToken }) — the same
 *     values the vault encrypts into StoredPlatformCredentials.
 *   - PoolAccount deliberately carries NO tokens: tokens live in the vault.
 *     Adapters therefore receive tokens as explicit parameters
 *     (fetchAccountProfile(accessToken), checkStatus(account, accessToken?),
 *     disconnect(account, accessToken?)) and return fresh tokens from
 *     exchangeCode for the caller to vault.
 *
 * Design rule for the whole unit: adapters NEVER throw raw/uncaught errors
 * and NEVER fake a successful connection. Every failure is a typed
 * AdapterError inside a Result<T>. The one exception is buildAuthUrl, whose
 * contract returns a plain string; there the typed failure is surfaced by
 * throwing AdapterException (a typed, catchable error carrying the same
 * AdapterError codes).
 */

import type {
  PlatformId,
  PoolAccount,
  AccountStatus,
  ConnectionMethod,
  PlatformCredentialValues,
} from '../types/pool';

export type { PlatformId, PoolAccount, AccountStatus, ConnectionMethod };

/** Developer-app credential values for one platform (from the vault). */
export type PlatformCredentials = PlatformCredentialValues;

/** How an adapter can link accounts — Unit 1's ConnectionMethod union. */
export type ConnectMethod = ConnectionMethod;

// ---------------------------------------------------------------------------
// Typed errors + Result
// ---------------------------------------------------------------------------

export type AdapterErrorCode =
  | 'credentials_not_configured'
  | 'unsupported_method'
  | 'invalid_token'
  | 'state_mismatch'
  | 'missing_code'
  | 'oauth_denied'
  | 'network_error'
  | 'http_error'
  | 'invalid_response';

export interface AdapterError {
  code: AdapterErrorCode;
  message: string;
  /** HTTP status when code is 'http_error'. */
  status?: number;
  /** Raw provider error payload (truncated) for debugging. Never a secret. */
  providerError?: string;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: AdapterError };

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const err = <T>(error: AdapterError): Result<T> => ({ ok: false, error });

export function makeError(
  code: AdapterErrorCode,
  message: string,
  extra?: Partial<AdapterError>,
): AdapterError {
  return { code, message, ...extra };
}

/** Typed, catchable exception used only by the synchronous buildAuthUrl. */
export class AdapterException extends Error {
  readonly code: AdapterErrorCode;
  constructor(error: AdapterError) {
    super(error.message);
    this.name = 'AdapterException';
    this.code = error.code;
  }
}

export function credentialsNotConfigured(platform: PlatformId, missing: string): AdapterError {
  return makeError(
    'credentials_not_configured',
    `${platform}: missing ${missing}. A live developer app is required — create one in the ` +
      `platform's developer console and store its credentials in the vault before connecting.`,
  );
}

/** Throws AdapterException('credentials_not_configured') when clientId is absent. */
export function requireClientId(platform: PlatformId, creds: PlatformCredentials): string {
  const id = creds['clientId'];
  if (!id) throw new AdapterException(credentialsNotConfigured(platform, 'clientId'));
  return id;
}

// ---------------------------------------------------------------------------
// Operation result shapes
// ---------------------------------------------------------------------------

export interface TokenResult {
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms. */
  expiresAt?: number;
  scopes?: string[];
  tokenType?: string;
  /** Provider-specific extras (e.g. TikTok open_id). */
  raw?: Record<string, unknown>;
}

export interface ProfileResult {
  externalId: string;
  username?: string;
  displayName?: string;
  avatarUrl?: string;
  email?: string;
  accountType?: string;
  raw?: Record<string, unknown>;
}

export interface StatusResult {
  status: AccountStatus;
  /** Epoch ms of the check. */
  checkedAt: number;
  detail?: string;
}

// ---------------------------------------------------------------------------
// The adapter interface
// ---------------------------------------------------------------------------

export interface PlatformAdapter {
  readonly platformId: PlatformId;
  /** Connection methods this adapter implements. */
  readonly supportedMethods: ConnectMethod[];
  /**
   * Build the provider consent URL. Synchronous per contract, so missing
   * credentials throw AdapterException with code 'credentials_not_configured'
   * (or 'unsupported_method' where a platform has no OAuth dialog).
   */
  buildAuthUrl(creds: PlatformCredentials, state: string, redirectUri: string): string;
  /** Exchange an authorization code for tokens. Never throws. */
  exchangeCode(
    creds: PlatformCredentials,
    code: string,
    redirectUri: string,
    opts?: { codeVerifier?: string },
  ): Promise<Result<TokenResult>>;
  /** Fetch the connected account's own profile. Never throws. */
  fetchAccountProfile(accessToken: string): Promise<Result<ProfileResult>>;
  /**
   * Liveness/validity check. The access token comes from the vault (it is
   * not stored on PoolAccount); without one the adapter reports the stored
   * status as unverified rather than pretending to have checked.
   */
  checkStatus(account: PoolAccount, accessToken?: string): Promise<Result<StatusResult>>;
  /**
   * Best-effort remote revoke where the platform supports it; always
   * resolves (local disconnect must succeed even if the provider is down).
   */
  disconnect(account: PoolAccount, accessToken?: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Shared HTTP helpers (fetch only, everything wrapped in Result)
// ---------------------------------------------------------------------------

function truncate(s: string, n = 300): string {
  return s.length > n ? s.slice(0, n) + '…' : s;
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const data = (await res.json()) as unknown;
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function httpError(res: Response, body: Record<string, unknown> | null): AdapterError {
  return makeError('http_error', `HTTP ${res.status} ${res.statusText}`, {
    status: res.status,
    providerError: body ? truncate(JSON.stringify(body)) : undefined,
  });
}

export async function postForm(
  url: string,
  params: Record<string, string>,
  headers: Record<string, string> = {},
): Promise<Result<Record<string, unknown>>> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(params).toString(),
    });
    const body = await readJson(res);
    if (!res.ok) return err(httpError(res, body));
    if (!body) return err(makeError('invalid_response', `Non-JSON response from ${url}`));
    return ok(body);
  } catch (e) {
    return err(makeError('network_error', `Request to ${url} failed: ${String(e)}`));
  }
}

export async function postJson(
  url: string,
  payload: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<Result<Record<string, unknown>>> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(payload),
    });
    const body = await readJson(res);
    if (!res.ok) return err(httpError(res, body));
    if (!body) return err(makeError('invalid_response', `Non-JSON response from ${url}`));
    return ok(body);
  } catch (e) {
    return err(makeError('network_error', `Request to ${url} failed: ${String(e)}`));
  }
}

export async function getJson(
  url: string,
  headers: Record<string, string> = {},
): Promise<Result<Record<string, unknown>>> {
  try {
    const res = await fetch(url, { headers });
    const body = await readJson(res);
    if (!res.ok) return err(httpError(res, body));
    if (!body) return err(makeError('invalid_response', `Non-JSON response from ${url}`));
    return ok(body);
  } catch (e) {
    return err(makeError('network_error', `Request to ${url} failed: ${String(e)}`));
  }
}

/** Fire-and-forget provider call used by disconnect(); never rejects. */
export async function bestEffort(call: () => Promise<unknown>): Promise<void> {
  try {
    await call();
  } catch {
    /* local disconnect always wins */
  }
}

export function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

export function expiresAtFrom(body: Record<string, unknown>): number | undefined {
  const s = body['expires_in'];
  return typeof s === 'number' && s > 0 ? Date.now() + s * 1000 : undefined;
}

export function scopesFrom(body: Record<string, unknown>): string[] | undefined {
  const s = body['scope'];
  if (typeof s === 'string' && s.trim()) return s.split(/[ ,]+/).filter(Boolean);
  const arr = body['scope_ids'];
  if (Array.isArray(arr)) return arr.map(String);
  return undefined;
}

// ---------------------------------------------------------------------------
// PKCE helpers (used by Google Workspace and X; available to any adapter)
// ---------------------------------------------------------------------------

function base64UrlEncode(bytes: Uint8Array): string {
  let bin = '';
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function generateCodeVerifier(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function computeCodeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

export interface PkcePair {
  verifier: string;
  challenge: string;
}

export async function generatePkcePair(): Promise<PkcePair> {
  const verifier = generateCodeVerifier();
  return { verifier, challenge: await computeCodeChallenge(verifier) };
}

/** Random state token for OAuth CSRF protection. */
export function generateState(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export function makeAccountId(): string {
  return typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `acct-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
}
