/**
 * adapters/facebook.ts — Facebook via Meta OAuth (Facebook Login).
 *
 * REAL FLOW, but it only works with a live Meta app:
 *   - Create an app at developers.facebook.com, add the Facebook Login
 *     product, register your redirect URI (Valid OAuth Redirect URIs), and
 *     store the App ID / App Secret as clientId/clientSecret in the vault.
 *   - Scopes beyond public_profile/email need Meta App Review before real
 *     users can grant them; in Development mode only app roles can connect.
 */

import {
  PlatformAdapter,
  PoolAccount,
  Result,
  ProfileResult,
  StatusResult,
  ok,
  err,
  makeError,
  credentialsNotConfigured,
  requireClientId,
  getJson,
  bestEffort,
  str,
  expiresAtFrom,
  scopesFrom,
} from './types';

const GRAPH_VERSION = 'v21.0';
const DIALOG_URL = `https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth`;
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;

export const FACEBOOK_SCOPES = ['public_profile', 'email', 'pages_show_list', 'pages_read_engagement'];

export const facebookAdapter: PlatformAdapter = {
  platformId: 'facebook',
  supportedMethods: ['oauth2'],

  buildAuthUrl(creds, state, redirectUri) {
    const clientId = requireClientId('facebook', creds);
    const q = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      state,
      response_type: 'code',
      scope: FACEBOOK_SCOPES.join(','),
    });
    return `${DIALOG_URL}?${q.toString()}`;
  },

  async exchangeCode(creds, code, redirectUri) {
    if (!creds.clientId) return err(credentialsNotConfigured('facebook', 'clientId (Meta App ID)'));
    if (!creds.clientSecret) {
      return err(credentialsNotConfigured('facebook', 'clientSecret (Meta App Secret)'));
    }
    const q = new URLSearchParams({
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      redirect_uri: redirectUri,
      code,
    });
    const res = await getJson(`${GRAPH}/oauth/access_token?${q.toString()}`);
    if (!res.ok) return res;
    const accessToken = str(res.value['access_token']);
    if (!accessToken) {
      return err(makeError('invalid_response', 'Meta token response had no access_token'));
    }
    return ok({
      accessToken,
      expiresAt: expiresAtFrom(res.value),
      scopes: scopesFrom(res.value) ?? FACEBOOK_SCOPES,
      tokenType: str(res.value['token_type']),
      raw: res.value,
    });
  },

  async fetchAccountProfile(accessToken) {
    return fetchMetaProfile(accessToken);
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
    const res = await fetchMetaProfile(accessToken);
    if (res.ok) return ok<StatusResult>({ status: 'connected', checkedAt });
    const status = res.error.code === 'invalid_token' ? 'expired' : 'error';
    return ok<StatusResult>({ status, checkedAt, detail: res.error.message });
  },

  async disconnect(account, accessToken) {
    if (accessToken && account.externalId) {
      // Revoke the app's permissions for this user (best effort).
      await bestEffort(() =>
        fetch(
          `${GRAPH}/${account.externalId}/permissions?access_token=${encodeURIComponent(accessToken)}`,
          { method: 'DELETE' },
        ),
      );
    }
  },
};

/** Shared with the Instagram adapter conceptually: Meta Graph /me lookup. */
export async function fetchMetaProfile(accessToken: string): Promise<Result<ProfileResult>> {
  const q = new URLSearchParams({
    fields: 'id,name,email,picture.type(large)',
    access_token: accessToken,
  });
  const res = await getJson(`${GRAPH}/me?${q.toString()}`);
  if (!res.ok) {
    return res.error.status === 401 || res.error.status === 400
      ? err(makeError('invalid_token', 'Meta rejected the access token', { status: res.error.status }))
      : res;
  }
  const id = str(res.value['id']);
  if (!id) return err(makeError('invalid_response', 'Meta /me response had no id'));
  const picture = res.value['picture'] as { data?: { url?: string } } | undefined;
  return ok({
    externalId: id,
    username: str(res.value['email']) ?? id,
    displayName: str(res.value['name']),
    avatarUrl: picture?.data?.url,
    email: str(res.value['email']),
    raw: res.value,
  });
}

export function poolAccountFromFacebook(p: ProfileResult): Partial<PoolAccount> {
  return {
    platformId: 'facebook',
    externalId: p.externalId,
    handle: p.email ?? p.externalId,
    metadata: {
      displayName: p.displayName,
      avatarUrl: p.avatarUrl,
      email: p.email,
    },
  };
}
