/**
 * adapters/tiktok.ts — TikTok via TikTok Login Kit (OAuth 2.0).
 *
 * REAL FLOW, but it only works with a live TikTok developer app:
 *   - Create an app at developers.tiktok.com, add Login Kit, register your
 *     redirect URI, and store the app's client_key as clientId and
 *     client_secret as clientSecret in the vault.
 *   - Scopes beyond user.info.basic need TikTok review/approval.
 */

import {
  PlatformAdapter,
  Result,
  ProfileResult,
  StatusResult,
  ok,
  err,
  makeError,
  credentialsNotConfigured,
  requireClientId,
  postForm,
  postJson,
  str,
  expiresAtFrom,
  scopesFrom,
} from './types';

const AUTH_URL = 'https://www.tiktok.com/v2/auth/authorize/';
const TOKEN_URL = 'https://open.tiktokapis.com/v2/oauth/token/';
const USERINFO_URL = 'https://open.tiktokapis.com/v2/user/info/';
// Revoke endpoint (needs vault credentials, see disconnect()):
//   https://open.tiktokapis.com/v2/oauth/revoke/

export const TIKTOK_SCOPES = ['user.info.basic'];

export const tiktokAdapter: PlatformAdapter = {
  platformId: 'tiktok',
  supportedMethods: ['oauth2'],

  buildAuthUrl(creds, state, redirectUri) {
    // TikTok calls the client id "client_key".
    const clientKey = requireClientId('tiktok', creds);
    const q = new URLSearchParams({
      client_key: clientKey,
      scope: TIKTOK_SCOPES.join(','),
      response_type: 'code',
      redirect_uri: redirectUri,
      state,
    });
    return `${AUTH_URL}?${q.toString()}`;
  },

  async exchangeCode(creds, code, redirectUri) {
    if (!creds.clientId) return err(credentialsNotConfigured('tiktok', 'clientId (TikTok client_key)'));
    if (!creds.clientSecret) {
      return err(credentialsNotConfigured('tiktok', 'clientSecret (TikTok client_secret)'));
    }
    const res = await postForm(TOKEN_URL, {
      client_key: creds.clientId,
      client_secret: creds.clientSecret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
    });
    if (!res.ok) return res;
    const accessToken = str(res.value['access_token']);
    if (!accessToken) {
      return err(makeError('invalid_response', 'TikTok token response had no access_token'));
    }
    return ok({
      accessToken,
      refreshToken: str(res.value['refresh_token']),
      expiresAt: expiresAtFrom(res.value),
      scopes: scopesFrom(res.value) ?? TIKTOK_SCOPES,
      tokenType: str(res.value['token_type']),
      raw: res.value, // includes open_id
    });
  },

  async fetchAccountProfile(accessToken) {
    return fetchTikTokProfile(accessToken);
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
    const res = await fetchTikTokProfile(accessToken);
    if (res.ok) return ok<StatusResult>({ status: 'connected', checkedAt });
    const status = res.error.code === 'invalid_token' ? 'expired' : 'error';
    return ok<StatusResult>({ status, checkedAt, detail: res.error.message });
  },

  async disconnect() {
    // TikTok's revoke endpoint (open.tiktokapis.com/v2/oauth/revoke/) needs
    // client_key + client_secret, which live in the vault — not on the
    // account — so the adapter cannot call it from here. Local disconnect
    // always succeeds; revoke server-side from the vault layer if desired.
  },
};

export async function fetchTikTokProfile(accessToken: string): Promise<Result<ProfileResult>> {
  const fields = 'open_id,union_id,avatar_url,display_name,username';
  const res = await postJson(
    `${USERINFO_URL}?fields=${fields}`,
    {},
    { Authorization: `Bearer ${accessToken}` },
  );
  if (!res.ok) {
    return res.error.status === 401
      ? err(makeError('invalid_token', 'TikTok rejected the access token', { status: 401 }))
      : res;
  }
  const data = res.value['data'] as Record<string, unknown> | undefined;
  const user = (data?.['user'] ?? undefined) as Record<string, unknown> | undefined;
  const openId = user ? str(user['open_id']) : undefined;
  if (!user || !openId) {
    return err(makeError('invalid_response', 'TikTok user/info response had no open_id'));
  }
  return ok({
    externalId: openId,
    username: str(user['username']),
    displayName: str(user['display_name']),
    avatarUrl: str(user['avatar_url']),
    raw: user,
  });
}
