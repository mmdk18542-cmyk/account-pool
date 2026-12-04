/**
 * adapters/instagram.ts — Instagram via the SAME Meta app as Facebook.
 *
 * REAL FLOW with the same prerequisite as Facebook: a live Meta app
 * (developers.facebook.com) whose App ID / App Secret are stored as
 * clientId/clientSecret in the vault. The OAuth dialog and code exchange are
 * Meta's; the profile is read from the Instagram Graph host
 * (graph.instagram.com/me) with fields username,account_type.
 *
 * NOTE: the connected Instagram account must be a Business/Creator account
 * linked to the Meta app; personal accounts cannot use the Instagram Graph
 * API. Scopes instagram_basic / instagram_content_publish etc. require Meta
 * App Review for non-role users.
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
  getJson,
  bestEffort,
  str,
  expiresAtFrom,
} from './types';

const GRAPH_VERSION = 'v21.0';
const DIALOG_URL = `https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth`;
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
const IG_GRAPH = 'https://graph.instagram.com';

export const INSTAGRAM_SCOPES = ['instagram_basic', 'pages_show_list'];

export const instagramAdapter: PlatformAdapter = {
  platformId: 'instagram',
  supportedMethods: ['oauth2'],

  buildAuthUrl(creds, state, redirectUri) {
    const clientId = requireClientId('instagram', creds);
    const q = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      state,
      response_type: 'code',
      scope: INSTAGRAM_SCOPES.join(','),
    });
    return `${DIALOG_URL}?${q.toString()}`;
  },

  async exchangeCode(creds, code, redirectUri) {
    if (!creds.clientId) return err(credentialsNotConfigured('instagram', 'clientId (Meta App ID)'));
    if (!creds.clientSecret) {
      return err(credentialsNotConfigured('instagram', 'clientSecret (Meta App Secret)'));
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
      scopes: INSTAGRAM_SCOPES,
      tokenType: str(res.value['token_type']),
      raw: res.value,
    });
  },

  async fetchAccountProfile(accessToken) {
    return fetchInstagramProfile(accessToken);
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
    const res = await fetchInstagramProfile(accessToken);
    if (res.ok) return ok<StatusResult>({ status: 'connected', checkedAt });
    const status = res.error.code === 'invalid_token' ? 'expired' : 'error';
    return ok<StatusResult>({ status, checkedAt, detail: res.error.message });
  },

  async disconnect(account, accessToken) {
    if (accessToken && account.externalId) {
      await bestEffort(() =>
        fetch(
          `${GRAPH}/${account.externalId}/permissions?access_token=${encodeURIComponent(accessToken)}`,
          { method: 'DELETE' },
        ),
      );
    }
  },
};

export async function fetchInstagramProfile(accessToken: string): Promise<Result<ProfileResult>> {
  const q = new URLSearchParams({
    fields: 'id,username,account_type,profile_picture_url',
    access_token: accessToken,
  });
  const res = await getJson(`${IG_GRAPH}/me?${q.toString()}`);
  if (!res.ok) {
    return res.error.status === 401 || res.error.status === 400
      ? err(makeError('invalid_token', 'Instagram Graph rejected the access token', { status: res.error.status }))
      : res;
  }
  const id = str(res.value['id']);
  if (!id) return err(makeError('invalid_response', 'Instagram /me response had no id'));
  const profile: ProfileResult = {
    externalId: id,
    username: str(res.value['username']),
    displayName: str(res.value['username']),
    avatarUrl: str(res.value['profile_picture_url']),
    accountType: str(res.value['account_type']),
    raw: res.value,
  };
  return ok(profile);
}
