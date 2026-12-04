/**
 * adapters/oauthCallback.ts — OAuth redirect/callback helpers.
 *
 * Flow the UI (Unit 3/4) is expected to run:
 *   1. Before redirecting the user to adapter.buildAuthUrl(...), generate a
 *      state with generateState() and PERSIST it (sessionStorage is fine)
 *      as the pending state for that platform.
 *   2. The provider returns the user to your redirect URI with
 *      ?code=...&state=... (or ?error=... on denial).
 *   3. Call completeConnection() with the full callback URL and the stored
 *      pending state. It verifies state (CSRF), exchanges the code, fetches
 *      the profile, and returns { account, tokens }: the account is a real
 *      PoolAccount draft (src/types/pool.ts shape — it carries NO secrets),
 *      and the tokens are returned separately so the caller can store them
 *      in the vault (Unit 1) instead of on the account row.
 */

import type { PoolAccount } from '../types/pool';
import {
  PlatformAdapter,
  PlatformCredentials,
  Result,
  TokenResult,
  ok,
  err,
  makeError,
  makeAccountId,
} from './types';

export interface CallbackParams {
  code?: string;
  state?: string;
  /** Provider-side error, e.g. 'access_denied'. */
  error?: string;
  errorDescription?: string;
}

/** Parse ?code & ?state (and provider errors) out of a callback URL or raw query string. */
export function parseCallbackParams(urlOrQuery: string): CallbackParams {
  let query = urlOrQuery;
  try {
    query = new URL(urlOrQuery).search;
  } catch {
    /* treat input as a raw query string */
  }
  const q = new URLSearchParams(query.startsWith('?') ? query.slice(1) : query);
  return {
    code: q.get('code') ?? undefined,
    state: q.get('state') ?? undefined,
    error: q.get('error') ?? undefined,
    errorDescription: q.get('error_description') ?? q.get('error_reason') ?? undefined,
  };
}

/**
 * CSRF check: the state returned by the provider must match the pending
 * state stored before the redirect. A missing stored state is a failure,
 * not a pass.
 */
export function verifyState(received: string | undefined, storedPending: string | null | undefined): boolean {
  if (!received || !storedPending) return false;
  return received === storedPending;
}

export interface CompletedConnection {
  /** PoolAccount draft (no secrets on it) ready for the db layer. */
  account: PoolAccount;
  /** Fresh tokens — store these in the vault, never on the account row. */
  tokens: TokenResult;
}

/**
 * Complete a connection from a provider callback.
 * Typed errors: 'oauth_denied', 'state_mismatch', 'missing_code', or
 * whatever exchangeCode/fetchAccountProfile returned (including
 * 'credentials_not_configured').
 */
export async function completeConnection(
  adapter: PlatformAdapter,
  creds: PlatformCredentials,
  callbackUrl: string,
  storedPendingState: string | null | undefined,
  redirectUri: string,
  opts?: { codeVerifier?: string; label?: string },
): Promise<Result<CompletedConnection>> {
  const params = parseCallbackParams(callbackUrl);

  if (params.error) {
    return err(
      makeError(
        'oauth_denied',
        `Provider returned an error: ${params.error}${params.errorDescription ? ` — ${params.errorDescription}` : ''}`,
      ),
    );
  }
  if (!verifyState(params.state, storedPendingState)) {
    return err(
      makeError(
        'state_mismatch',
        'OAuth state does not match the stored pending state — possible CSRF; connection aborted.',
      ),
    );
  }
  if (!params.code) {
    return err(makeError('missing_code', 'Callback URL contained no authorization code.'));
  }

  const tokenRes = await adapter.exchangeCode(creds, params.code, redirectUri, {
    codeVerifier: opts?.codeVerifier,
  });
  if (!tokenRes.ok) return tokenRes;

  const profileRes = await adapter.fetchAccountProfile(tokenRes.value.accessToken);
  if (!profileRes.ok) return profileRes;

  const p = profileRes.value;
  const now = new Date().toISOString();
  const account: PoolAccount = {
    id: makeAccountId(),
    platformId: adapter.platformId,
    label: opts?.label ?? p.displayName ?? p.username ?? adapter.platformId,
    handle: p.username ?? p.email,
    externalId: p.externalId,
    tags: [],
    status: 'connected',
    connectionMethod: adapter.platformId === 'x' ? 'oauth2-pkce' : 'oauth2',
    connectedAt: now,
    lastCheckedAt: now,
    grantedScopes: tokenRes.value.scopes,
    archived: false,
    metadata: {
      displayName: p.displayName,
      avatarUrl: p.avatarUrl,
      email: p.email,
      accountType: p.accountType,
    },
    createdAt: now,
    updatedAt: now,
  };
  return ok({ account, tokens: tokenRes.value });
}
