/**
 * adapters/telegram.ts — Telegram. There is NO OAuth dialog for Telegram
 * accounts in the pool; two methods are supported:
 *
 *   1. 'bot_token' (real API proof): the user creates a bot with @BotFather,
 *      copies its token ("<botId>:<secret>"), and stores it as
 *      creds.botToken (or account.accessToken). The adapter validates it for
 *      real via GET https://api.telegram.org/bot<token>/getMe — an invalid
 *      token returns Telegram's 401 and the account is NOT connected.
 *      Note this connects the *bot* identity (bots act on behalf of the
 *      pool); Telegram does not offer user-account OAuth for third parties.
 *
 *   2. 'manual': register an account entry (e.g. a personal @username) with
 *      no API proof at all. Its status is 'manual' forever — checkStatus
 *      honestly reports 'manual' without calling the API, and no token is
 *      stored. Use makeManualTelegramAccount() to build the draft.
 *
 * buildAuthUrl / exchangeCode are not applicable and report
 * 'unsupported_method' as typed errors — never a fake consent URL.
 */

import {
  PlatformAdapter,
  PlatformCredentials,
  PoolAccount,
  Result,
  ProfileResult,
  StatusResult,
  ok,
  err,
  makeError,
  AdapterException,
  credentialsNotConfigured,
  getJson,
  str,
  makeAccountId,
} from './types';

const API = 'https://api.telegram.org';

export interface TelegramBotInfo {
  externalId: string;
  username?: string;
  displayName?: string;
  isBot: boolean;
}

/** Validate a bot token against the real Telegram Bot API (getMe). */
export async function validateBotToken(botToken: string): Promise<Result<TelegramBotInfo>> {
  if (!botToken || !/^\d+:[\w-]+$/.test(botToken.trim())) {
    return err(
      makeError('invalid_token', 'Telegram bot token is malformed (expected "<botId>:<secret>")'),
    );
  }
  const res = await getJson(`${API}/bot${botToken.trim()}/getMe`);
  if (!res.ok) {
    return res.error.status === 401 || res.error.status === 404
      ? err(makeError('invalid_token', 'Telegram rejected the bot token', { status: res.error.status }))
      : res;
  }
  const result = res.value['result'] as Record<string, unknown> | undefined;
  const id = result?.['id'];
  if (!result || typeof id !== 'number') {
    return err(makeError('invalid_response', 'Telegram getMe response had no bot id'));
  }
  return ok({
    externalId: String(id),
    username: str(result['username']),
    displayName: str(result['first_name']),
    isBot: result['is_bot'] === true,
  });
}

/** Build a manual (no-API-proof) Telegram account draft (real PoolAccount shape). */
export function makeManualTelegramAccount(username: string, label?: string): PoolAccount {
  const clean = username.replace(/^@/, '').trim();
  const now = new Date().toISOString();
  return {
    id: makeAccountId(),
    platformId: 'telegram',
    label: label ?? (clean ? `@${clean}` : 'Telegram (manual)'),
    handle: clean ? `@${clean}` : undefined,
    externalId: clean || undefined,
    tags: [],
    status: 'manual',
    connectionMethod: 'manual',
    connectedAt: now,
    archived: false,
    metadata: {},
    createdAt: now,
    updatedAt: now,
  };
}

export const telegramAdapter: PlatformAdapter = {
  platformId: 'telegram',
  supportedMethods: ['bot-token', 'manual'],

  buildAuthUrl() {
    throw new AdapterException(
      makeError(
        'unsupported_method',
        'Telegram has no OAuth dialog in this pool: connect with a @BotFather bot token ' +
          '(validateBotToken) or register a manual entry (makeManualTelegramAccount).',
      ),
    );
  },

  async exchangeCode(creds) {
    // For Telegram the "code" slot is reused as the bot-token channel by
    // some UIs; the honest path is validateBotToken(). If a bot token is in
    // the credentials, validate it for real and surface the bot identity as
    // the token result's raw payload.
    if (!creds.botToken) {
      return err(
        makeError(
          'unsupported_method',
          'Telegram does not use authorization codes; supply creds.botToken instead.',
        ),
      );
    }
    const v = await validateBotToken(creds.botToken);
    if (!v.ok) return v;
    return ok({
      accessToken: creds.botToken,
      raw: { bot: v.value as unknown as Record<string, unknown> },
    });
  },

  async fetchAccountProfile(accessToken) {
    // For Telegram the stored accessToken IS the bot token.
    const v = await validateBotToken(accessToken);
    if (!v.ok) return v;
    const profile: ProfileResult = {
      externalId: v.value.externalId,
      username: v.value.username,
      displayName: v.value.displayName,
      accountType: 'bot',
      raw: v.value as unknown as Record<string, unknown>,
    };
    return ok(profile);
  },

  async checkStatus(account, accessToken) {
    const checkedAt = Date.now();
    if (account.connectionMethod === 'manual' || account.status === 'manual') {
      // Honest: manual entries have no API proof, so there is nothing to check.
      return ok<StatusResult>({
        status: 'manual',
        checkedAt,
        detail: 'Manual entry — no API proof, status is not verifiable',
      });
    }
    // For bot-token accounts the vault-supplied accessToken IS the bot token.
    if (!accessToken) {
      return ok<StatusResult>({
        status: account.status,
        checkedAt,
        detail: 'Not verified — no bot token supplied from the vault',
      });
    }
    const v = await validateBotToken(accessToken);
    if (v.ok) return ok<StatusResult>({ status: 'connected', checkedAt });
    // AccountStatus has no 'revoked'; a rejected bot token surfaces as error
    // with the reason in detail.
    return ok<StatusResult>({
      status: 'error',
      checkedAt,
      detail:
        v.error.code === 'invalid_token'
          ? 'Bot token rejected by Telegram (revoked or invalid)'
          : v.error.message,
    });
  },

  async disconnect() {
    // Nothing to revoke server-side: a bot token stays valid until the user
    // revokes it with @BotFather. Local removal is the disconnect.
  },
};

export function telegramCredentialsMissing(creds: PlatformCredentials) {
  return creds.botToken ? null : credentialsNotConfigured('telegram', 'botToken (@BotFather token)');
}
