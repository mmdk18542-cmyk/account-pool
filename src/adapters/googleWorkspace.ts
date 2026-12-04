/**
 * adapters/googleWorkspace.ts — Google Workspace via Google OAuth 2.0.
 *
 * REAL FLOW, but it only works with a live Google Cloud project:
 *   - Create an OAuth 2.0 Client ID in Google Cloud Console
 *     (APIs & Services → Credentials), add your redirect URI there, and store
 *     clientId/clientSecret in the vault. Without them every call returns
 *     'credentials_not_configured' — nothing is faked.
 *   - Scopes below request identity only (openid/email/profile) plus the
 *     Admin SDK read-only directory scope, which lets a Workspace *admin*
 *     list domain users via admin.googleapis.com — NOTE: the Admin SDK
 *     Directory API additionally requires either an admin user token or a
 *     service account with domain-wide delegation configured in the
 *     Workspace Admin Console; a plain user token cannot enumerate users.
 *     This adapter connects the account identity; directory listing belongs
 *     to a later unit using these tokens.
 *   - PKCE (S256) is supported: pass a challenge from generatePkcePair()
 *     via buildAuthUrl's extra param pattern — see buildGoogleAuthUrl.
 */

import {
  PlatformAdapter,
  PlatformCredentials,
  TokenResult,
  ProfileResult,
  StatusResult,
  ok,
  err,
  makeError,
  credentialsNotConfigured,
  requireClientId,
  postForm,
  getJson,
  bestEffort,
  str,
  expiresAtFrom,
  scopesFrom,
} from './types';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const USERINFO_URL = 'https://www.googleapis.com/oauth2/v3/userinfo';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';

export const GOOGLE_WORKSPACE_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/admin.directory.user.readonly',
];

export const googleWorkspaceAdapter: PlatformAdapter = {
  platformId: 'google-workspace',
  supportedMethods: ['oauth2', 'oauth2-pkce'],

  buildAuthUrl(creds, state, redirectUri) {
    return buildGoogleAuthUrl(creds, state, redirectUri);
  },

  async exchangeCode(creds, code, redirectUri, opts) {
    if (!creds.clientId) return err(credentialsNotConfigured('google-workspace', 'clientId'));
    if (!creds.clientSecret) {
      return err(credentialsNotConfigured('google-workspace', 'clientSecret'));
    }
    const params: Record<string, string> = {
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
    };
    if (opts?.codeVerifier) params['code_verifier'] = opts.codeVerifier;
    const res = await postForm(TOKEN_URL, params);
    if (!res.ok) return res;
    const accessToken = str(res.value['access_token']);
    if (!accessToken) {
      return err(makeError('invalid_response', 'Google token response had no access_token'));
    }
    const token: TokenResult = {
      accessToken,
      refreshToken: str(res.value['refresh_token']),
      expiresAt: expiresAtFrom(res.value),
      scopes: scopesFrom(res.value) ?? GOOGLE_WORKSPACE_SCOPES,
      tokenType: str(res.value['token_type']),
      raw: res.value,
    };
    return ok(token);
  },

  async fetchAccountProfile(accessToken) {
    const res = await getJson(USERINFO_URL, { Authorization: `Bearer ${accessToken}` });
    if (!res.ok) {
      return res.error.status === 401
        ? err(makeError('invalid_token', 'Google rejected the access token'))
        : res;
    }
    const sub = str(res.value['sub']);
    if (!sub) return err(makeError('invalid_response', 'Google userinfo had no sub'));
    const profile: ProfileResult = {
      externalId: sub,
      username: str(res.value['email']),
      displayName: str(res.value['name']),
      avatarUrl: str(res.value['picture']),
      email: str(res.value['email']),
      raw: res.value,
    };
    return ok(profile);
  },

  async checkStatus(account, accessToken) {
    const checkedAt = Date.now();
    if (!accessToken) {
      // Tokens live in the vault, not on the account — without one we can
      // only echo the stored status, honestly marked as unverified.
      return ok<StatusResult>({
        status: account.status,
        checkedAt,
        detail: 'Not verified — no access token supplied from the vault',
      });
    }
    const res = await this.fetchAccountProfile(accessToken);
    if (res.ok) return ok<StatusResult>({ status: 'connected', checkedAt });
    const status = res.error.code === 'invalid_token' ? 'expired' : 'error';
    return ok<StatusResult>({ status, checkedAt, detail: res.error.message });
  },

  async disconnect(_account, accessToken) {
    if (accessToken) {
      await bestEffort(() => postForm(REVOKE_URL, { token: accessToken }));
    }
  },
};

/**
 * Google-specific builder with PKCE support. Pass `codeChallenge` (from
 * generatePkcePair()) to enable S256 PKCE; keep the verifier and hand it to
 * exchangeCode via opts.codeVerifier.
 */
export function buildGoogleAuthUrl(
  creds: PlatformCredentials,
  state: string,
  redirectUri: string,
  codeChallenge?: string,
): string {
  const clientId = requireClientId('google-workspace', creds);
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GOOGLE_WORKSPACE_SCOPES.join(' '),
    access_type: 'offline', // ask for a refresh token
    prompt: 'consent', // ensures refresh_token is issued
    state,
  });
  // Hosted-domain hint: restrict the picker to one Workspace domain if set
  // (credential field 'hd' in the platform's credential values).
  if (creds['hd']) q.set('hd', creds['hd']);
  if (codeChallenge) {
    q.set('code_challenge', codeChallenge);
    q.set('code_challenge_method', 'S256');
  }
  return `${AUTH_URL}?${q.toString()}`;
}
