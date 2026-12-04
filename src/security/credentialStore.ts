/**
 * credentialStore.ts — the vault key-value bridge for platform credentials.
 *
 * This is the proper credential store the pages' vault bridge
 * (src/pages/pool-shared.ts) and the Connect wizard build on:
 *
 *  - save:  the platform's credential values (a plain
 *           Record<string,string>, e.g. { clientId, clientSecret }) are
 *           JSON-encoded and encrypted with the vault key via
 *           vault.encryptSecret(); ONLY the ciphertext is persisted,
 *           in the Dexie `platformCredentials` table
 *           (StoredPlatformCredentials, one row per platform).
 *  - read:  the ciphertext row is loaded and decrypted with
 *           vault.decryptSecret(), then JSON-parsed back into values.
 *  - Plaintext secret values are NEVER written to IndexedDB or
 *    localStorage. Non-secret metadata that may live outside the
 *    ciphertext: the field NAMES present, and masked hints (last 4)
 *    computed by callers.
 *
 * The vault must be unlocked for save/read of values; existence checks
 * (hasPlatformCredentials / storedFieldNames) work while locked because
 * they never touch plaintext.
 */

import { db, setPlatformConfigured } from '../db/schema';
import { decryptSecret, encryptSecret } from './vault';
import type {
  PlatformCredentialValues,
  PlatformId,
  StoredPlatformCredentials,
} from '../types/pool';

const nowIso = (): string => new Date().toISOString();

/**
 * Encrypt and persist a platform's credential values. Replaces any
 * previously stored record for the platform. Also flips the platform's
 * `configured` flag in appSettings. Throws when the vault is locked.
 */
export async function savePlatformCredentials(
  platformId: PlatformId,
  values: PlatformCredentialValues,
): Promise<void> {
  const ciphertext = await encryptSecret(JSON.stringify(values));
  const row: StoredPlatformCredentials = {
    platformId,
    ciphertext,
    fieldNames: Object.keys(values),
    updatedAt: nowIso(),
  };
  await db.platformCredentials.put(row);
  await setPlatformConfigured(platformId, true);
}

/**
 * Load and decrypt a platform's credential values. Returns null when
 * nothing is stored. Throws when the vault is locked (decryptSecret)
 * or the stored payload is corrupt.
 */
export async function loadPlatformCredentials(
  platformId: PlatformId,
): Promise<PlatformCredentialValues | null> {
  const row = await db.platformCredentials.get(platformId);
  if (!row) return null;
  const plain = await decryptSecret(row.ciphertext);
  const parsed = JSON.parse(plain) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Stored credentials for ${platformId} are corrupt.`);
  }
  const values: PlatformCredentialValues = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === 'string') values[k] = v;
  }
  return values;
}

/** Delete a platform's stored credentials (ciphertext row only). */
export async function clearPlatformCredentials(platformId: PlatformId): Promise<void> {
  await db.platformCredentials.delete(platformId);
  await setPlatformConfigured(platformId, false);
}

/** True when a ciphertext record exists — works while the vault is locked. */
export async function hasPlatformCredentials(platformId: PlatformId): Promise<boolean> {
  const count = await db.platformCredentials.where('platformId').equals(platformId).count();
  return count > 0;
}

/** Names of the stored credential fields (non-secret metadata). */
export async function storedFieldNames(platformId: PlatformId): Promise<string[]> {
  const row = await db.platformCredentials.get(platformId);
  return row?.fieldNames ?? [];
}
