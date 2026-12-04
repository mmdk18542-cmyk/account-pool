import Dexie, { type EntityTable } from 'dexie';
import type {
  AppSettingRow,
  AuditEntry,
  PlatformId,
  PlatformSettings,
  PoolAccount,
  StoredPlatformCredentials,
} from '../types/pool';
import { PLATFORM_LIST } from '../core/platformRegistry';

/**
 * Account Pool local database (IndexedDB via Dexie).
 *
 * Tables:
 *  - accounts:             PoolAccount rows (soft-delete via `archived`)
 *  - platformCredentials:  StoredPlatformCredentials — AES-256-GCM
 *                          ciphertext only, one row per platform
 *  - auditLog:             append-only AuditEntry rows
 *  - appSettings:          key/value rows, incl. one PlatformSettings
 *                          placeholder per platform under
 *                          `platform:<id>:settings`
 *
 * Secrets are never stored in plaintext anywhere in this DB:
 * credentials and account tokens only ever land here encrypted
 * by src/security/vault.ts.
 */
export class AccountPoolDB extends Dexie {
  accounts!: EntityTable<PoolAccount, 'id'>;
  platformCredentials!: EntityTable<StoredPlatformCredentials, 'platformId'>;
  auditLog!: EntityTable<AuditEntry, 'id'>;
  appSettings!: EntityTable<AppSettingRow, 'key'>;

  constructor() {
    super('account-pool');
    this.version(1).stores({
      accounts: 'id, platformId, status, archived, [platformId+status], createdAt',
      platformCredentials: 'platformId',
      auditLog: 'id, at, action, platformId, accountId',
      appSettings: 'key',
    });
  }
}

export const db = new AccountPoolDB();

export const platformSettingsKey = (id: PlatformId): string =>
  `platform:${id}:settings`;

const nowIso = (): string => new Date().toISOString();

/**
 * Idempotent seed: creates one PlatformSettings placeholder per
 * platform (enabled, not configured) plus an app marker. No fake
 * accounts are ever seeded — the pool starts empty.
 */
export async function seedDatabase(): Promise<void> {
  const marker = await db.appSettings.get('app:initialized');
  if (!marker) {
    await db.appSettings.put({
      key: 'app:initialized',
      value: { version: 1, seededAt: nowIso() },
      updatedAt: nowIso(),
    });
  }
  for (const platform of PLATFORM_LIST) {
    const key = platformSettingsKey(platform.id);
    const existing = await db.appSettings.get(key);
    if (!existing) {
      const settings: PlatformSettings = {
        platformId: platform.id,
        enabled: true,
        configured: false,
        preferredMethod: platform.authMethods[0],
      };
      await db.appSettings.put({ key, value: settings, updatedAt: nowIso() });
    }
  }
}

export async function getPlatformSettings(
  id: PlatformId,
): Promise<PlatformSettings | undefined> {
  const row = await db.appSettings.get(platformSettingsKey(id));
  return row?.value as PlatformSettings | undefined;
}

export async function setPlatformSettings(
  settings: PlatformSettings,
): Promise<void> {
  await db.appSettings.put({
    key: platformSettingsKey(settings.platformId),
    value: settings,
    updatedAt: nowIso(),
  });
}

/** Mark a platform configured/unconfigured (called when credentials change). */
export async function setPlatformConfigured(
  id: PlatformId,
  configured: boolean,
): Promise<void> {
  const current = (await getPlatformSettings(id)) ?? {
    platformId: id,
    enabled: true,
    configured: false,
  };
  await setPlatformSettings({ ...current, configured });
}

/** Soft-delete helper — the only "deletion" path for accounts. */
export async function archiveAccount(id: string): Promise<void> {
  await db.accounts.update(id, { archived: true, updatedAt: nowIso() });
}

export async function restoreAccount(id: string): Promise<void> {
  await db.accounts.update(id, { archived: false, updatedAt: nowIso() });
}
