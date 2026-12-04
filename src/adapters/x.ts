/**
 * adapters/x.ts — X (Twitter) via OAuth 2.0 with PKCE (required by X).
 *
 * REAL FLOW, but it only works with a live X developer app:
 *   - Create a project/app at developer.x.com, enable OAuth 2.0, register
 *     your redirect URI, and store the Client ID as clientId and the Client
 *     Secret as clientSecret in the vault. Confidential clients (web apps)
 *     authenticate the token call with HTTP Basic; public clients omit the
 *     secret and MUST use PKCE.
 *   - PKCE is mandatory: call buildXAuthUrl() (or pass a challenge via the
 *     adapter flow) and keep the verifier for exchangeCode's codeVerifier.
 *   - Reading /2/users/me requires the users.read scope; offline.access is
 *     what makes X issue a refresh token.
 */

import {
  PlatformAdapter,
  PlatformCredentials,
  Result,
  ProfileResult,
  StatusResult,
  ok,
  err,
  makeError,
  AdapterException,
  credentialsNotConfigured,
  getJson,
  postForm,
  bestEffort,
  str,
  expiresAtFrom,
  scopesFrom,
} from './types';

const AUTH_URL = 'https://twitter.com/i/oauth2/authorize';
const TOKEN_URL = 'https://api.twitter.com/2/oauth2/token';
const ME_URL = 'https://api.twitter.com/2/users/me';
const REVOKE_URL = 'https://api.twitter.com/2/oauth2/revoke';

export const X_SCOPES = ['tweet.read', 'users.read', 'offline.access'];

export const xAdapter: PlatformAdapter = {
  platformId: 'x',
  supportedMethods: ['oauth2-pkce'],

  buildAuthUrl(creds, state, redirectUri) {
    // X *requires* a PKCE challenge; the plain interface has no slot for a
    // precomputed challenge, so this synchronous builder cannot produce a
    // valid X consent URL on its own. Direct callers to buildXAuthUrl().
    void creds;
    void state;
    void redirectUri;
    throw new AdapterException(
      makeError(
        'unsupported_method',
        'X requires PKCE: use buildXAuthUrl(creds, state, redirectUri, codeChallenge) ' +
          'with a challenge from generatePkcePair(), and pass the verifier to exchangeCode.',
      ),
    );
  },

  async exchangeCode(creds, code, redirectUri, opts) {
    if (!creds.clientId) return err(credentialsNotConfigured('x', 'clientId (X Client ID)'));
    if (!opts?.codeVerifier) {
      return err(
        makeError('invalid_response', 'X token exchange requires the PKCE code_verifier'),
      );
    }
    const params: Record<string, string> = {
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
      code_verifier: opts.codeVerifier,
    };
    const headers: Record<string, string> = {};
    if (creds.clientSecret) {
      // Confidential client: HTTP Basic with clientId:clientSecret.
      headers['Authorization'] =
        'Basic ' + btoa(`${creds.clientId}:${creds.clientSecret}`);
    } else {
      // Public client: client_id in the body instead.
      params['client_id'] = creds.clientId;
    }
    const res = await postForm(TOKEN_URL, params, headers);
    if (!res.ok) return res;
    const accessToken = str(res.value['access_token']);
    if (!accessToken) {
      return err(makeError('invalid_response', 'X token response had no access_token'));
    }
    return ok({
      accessToken,
      refreshToken: str(res.value['refresh_token']),
      expiresAt: expiresAtFrom(res.value),
      scopes: scopesFrom(res.value) ?? X_SCOPES,
      tokenType: str(res.value['token_type']),
      raw: res.value,
    });
  },

  async fetchAccountProfile(accessToken) {
    return fetchXProfile(accessToken);
  },

  async checkStatus(account, accessToken) {
    const checkedAt = Date.now();
    if (!accessToken) {
      return ok<StatusResult>({
        status: account.status,
        checkedAt,
        detail: 'Not verified — no access token supplied from the vault',
      });
    }
    const res = await fetchXProfile(accessToken);
    if (res.ok) return ok<StatusResult>({ status: 'connected', checkedAt });
    const status = res.error.code === 'invalid_token' ? 'expired' : 'error';
    return ok<StatusResult>({ status, checkedAt, detail: res.error.message });
  },

  async disconnect(_account, accessToken) {
    if (accessToken) {
      await bestEffort(() =>
        postForm(REVOKE_URL, { token: accessToken, token_type_hint: 'access_token' }),
      );
    }
  },
};

/** X-specific builder — PKCE challenge is a required argument. */
export function buildXAuthUrl(
  creds: PlatformCredentials,
  state: string,
  redirectUri: string,
  codeChallenge: string,
): string {
  if (!creds.clientId) {
    throw new AdapterException(credentialsNotConfigured('x', 'clientId (X Client ID)'));
  }
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: creds.clientId,
    redirect_uri: redirectUri,
    scope: X_SCOPES.join(' '),
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });
  return `${AUTH_URL}?${q.toString()}`;
}

export async function fetchXProfile(accessToken: string): Promise<Result<ProfileResult>> {
  const res = await getJson(`${ME_URL}?user.fields=profile_image_url,username,name`, {
    Authorization: `Bearer ${accessToken}`,
  });
  if (!res.ok) {
    return res.error.status === 401
      ? err(makeError('invalid_token', 'X rejected the access token', { status: 401 }))
      : res;
  }
  const data = res.value['data'] as Record<string, unknown> | undefined;
  const id = data ? str(data['id']) : undefined;
  if (!data || !id) return err(makeError('invalid_response', 'X /users/me response had no id'));
  return ok({
    externalId: id,
    username: str(data['username']),
    displayName: str(data['name']),
    avatarUrl: str(data['profile_image_url']),
    raw: data,
  });
}
