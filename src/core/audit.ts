import { db } from '../db/schema';
import type {
  AccountStatus,
  AuditAction,
  AuditEntry,
  PlatformId,
  PoolAccount,
} from '../types/pool';

/**
 * Append-only audit log.
 *
 * Every meaningful pool event goes through here: accounts added,
 * connected, disconnected, status changes, credential updates.
 * Entries are never edited or deleted by app code.
 *
 * HARD RULE: secret values (tokens, client secrets, bot tokens,
 * passwords) must never be logged. `appendAudit` defensively strips
 * any metadata key that looks like a secret before writing.
 */

const SECRET_KEY_PATTERN = /secret|token|password|passwd|credential|api[-_]?key|auth/i;

function sanitizeMetadata(
  metadata?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!metadata) return undefined;
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    clean[key] = SECRET_KEY_PATTERN.test(key) ? '[redacted]' : value;
  }
  return clean;
}

export function newId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `id-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface AppendAuditOptions {
  platformId?: PlatformId;
  accountId?: string;
  accountLabel?: string;
  detail?: string;
  metadata?: Record<string, unknown>;
}

/** Append one entry. Returns the stored entry. */
export async function appendAudit(
  action: AuditAction,
  options: AppendAuditOptions = {},
): Promise<AuditEntry> {
  const entry: AuditEntry = {
    id: newId(),
    at: Date.now(),
    action,
    platformId: options.platformId,
    accountId: options.accountId,
    accountLabel: options.accountLabel,
    detail: options.detail,
    metadata: sanitizeMetadata(options.metadata),
  };
  await db.auditLog.add(entry);
  return entry;
}

/** Convenience wrappers for the common account lifecycle events. */

export function auditAccountAdded(account: PoolAccount): Promise<AuditEntry> {
  return appendAudit('account.added', {
    platformId: account.platformId,
    accountId: account.id,
    accountLabel: account.label,
    detail: `Added via ${account.connectionMethod}`,
  });
}

export function auditAccountConnected(account: PoolAccount): Promise<AuditEntry> {
  return appendAudit('account.connected', {
    platformId: account.platformId,
    accountId: account.id,
    accountLabel: account.label,
    metadata: account.grantedScopes
      ? { grantedScopes: account.grantedScopes }
      : undefined,
  });
}

export function auditAccountDisconnected(account: PoolAccount): Promise<AuditEntry> {
  return appendAudit('account.disconnected', {
    platformId: account.platformId,
    accountId: account.id,
    accountLabel: account.label,
  });
}

export function auditAccountStatusChanged(
  account: PoolAccount,
  from: AccountStatus,
  to: AccountStatus,
): Promise<AuditEntry> {
  return appendAudit('account.status_changed', {
    platformId: account.platformId,
    accountId: account.id,
    accountLabel: account.label,
    detail: `${from} → ${to}`,
    metadata: account.lastError ? { lastError: account.lastError } : undefined,
  });
}

export function auditCredentialsUpdated(platformId: PlatformId): Promise<AuditEntry> {
  // Field names are fine; values are never logged.
  return appendAudit('credentials.updated', { platformId });
}

export function auditCredentialsCleared(platformId: PlatformId): Promise<AuditEntry> {
  return appendAudit('credentials.cleared', { platformId });
}

/** Most recent entries first. */
export async function listAudit(limit = 100): Promise<AuditEntry[]> {
  return db.auditLog.orderBy('at').reverse().limit(limit).toArray();
}

export async function listAuditForAccount(
  accountId: string,
  limit = 100,
): Promise<AuditEntry[]> {
  const rows = await db.auditLog.where('accountId').equals(accountId).toArray();
  return rows.sort((a, b) => b.at - a.at).slice(0, limit);
}
