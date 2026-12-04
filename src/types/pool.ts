/**
 * Account Pool — shared contracts.
 *
 * These types are the single source of truth for every unit:
 * adapters (unit 2), UI pages (unit 3) and the app shell (unit 4)
 * must import from here and never redefine entity shapes.
 */

/** The six platforms the pool can link. */
export type PlatformId =
  | 'google-workspace'
  | 'facebook'
  | 'instagram'
  | 'tiktok'
  | 'x'
  | 'telegram';

/** How a platform authenticates accounts / developer apps. */
export type AuthMethod = 'oauth2' | 'oauth2-pkce' | 'bot-token' | 'manual';

/** Same union, used from the account's point of view. */
export type ConnectionMethod = AuthMethod;

export type AccountStatus =
  | 'connected'
  | 'expired'
  | 'error'
  | 'pending'
  | 'manual';

/** One developer-app credential field a platform needs (e.g. clientId). */
export interface CredentialFieldSpec {
  /** Key used in PlatformCredentialValues, e.g. 'clientId', 'botToken'. */
  name: string;
  /** Human label shown in the credentials form, e.g. 'Client ID (App ID)'. */
  label: string;
  /** True when the value is a secret and must only ever be stored encrypted. */
  secret: boolean;
  required: boolean;
  /** Non-secret example / hint for the input placeholder. */
  placeholder?: string;
  helpText?: string;
}

/** One OAuth scope a platform exposes (configurable per developer app). */
export interface PlatformScope {
  /** The exact scope string sent to the platform, e.g. 'tweet.read'. */
  id: string;
  /** Short human label, e.g. 'Read tweets'. */
  label: string;
  description?: string;
  /** Pre-selected when a user starts a connect flow. */
  recommended?: boolean;
  /** Read-only vs write, for UI grouping. */
  access?: 'read' | 'write' | 'read-write';
}

/** Static, code-defined description of a platform (see platformRegistry). */
export interface PlatformInfo {
  id: PlatformId;
  displayName: string;
  /** One-line description for cards / pickers. */
  tagline: string;
  /** Brand hex color, e.g. '#1877F2'. */
  brandColor: string;
  /** lucide-react icon component name the UI maps to, e.g. 'Facebook'. */
  iconName: string;
  authMethods: AuthMethod[];
  /** Where the user creates / manages the developer app for this platform. */
  developerConsoleUrl: string;
  developerConsoleLabel: string;
  /** Official API/docs landing page. */
  docsUrl: string;
  /** Credential fields the developer app for this platform requires. */
  credentialFields: CredentialFieldSpec[];
  /** Selectable OAuth scopes (empty for token/manual platforms). */
  scopes: PlatformScope[];
  /** Free-form guidance shown in the connect / credentials UI. */
  notes: string[];
  /** True when individual user accounts (not just bots/apps) can be linked. */
  supportsUserAccounts: boolean;
  /** True when a long-lived bot identity can be linked. */
  supportsBots: boolean;
}

/** A single linked account inside the pool. */
export interface PoolAccount {
  id: string;
  platformId: PlatformId;
  /** User-given name for this account in the pool, e.g. 'Main brand page'. */
  label: string;
  /** Username / handle / email as shown on the platform, e.g. '@brand'. */
  handle?: string;
  /** The platform's own id for the account (page id, user id, chat id…). */
  externalId?: string;
  /** What this account is used for, e.g. 'Marketing', 'Support'. */
  purpose?: string;
  tags: string[];
  status: AccountStatus;
  connectionMethod: ConnectionMethod;
  /** ISO timestamp of when the link was established. */
  connectedAt?: string;
  /** ISO timestamp of the last health/validity check. */
  lastCheckedAt?: string;
  /** Last connection error message (never a secret). */
  lastError?: string;
  /** Granted OAuth scopes, when known. */
  grantedScopes?: string[];
  /** Soft-delete flag — archived rows are hidden, never hard-deleted. */
  archived: boolean;
  /** Platform-specific extras (page category, workspace domain, bot name…). */
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/**
 * Plaintext developer-app credential values for one platform,
 * e.g. { clientId, clientSecret, redirectUri } or { botToken }.
 * NEVER persisted in plaintext — see StoredPlatformCredentials.
 */
export type PlatformCredentialValues = Record<string, string>;

/**
 * What actually lands in IndexedDB: the credential values above,
 * JSON-encoded and AES-256-GCM encrypted with the vault key
 * (see src/security/vault.ts). `ciphertext` is base64(iv || ciphertext).
 */
export interface StoredPlatformCredentials {
  /** Primary key — one credentials record per platform. */
  platformId: PlatformId;
  ciphertext: string;
  /** Names of the fields present (non-secret metadata, for UI display). */
  fieldNames: string[];
  updatedAt: string;
}

export type AuditAction =
  | 'account.added'
  | 'account.updated'
  | 'account.connected'
  | 'account.disconnected'
  | 'account.status_changed'
  | 'account.archived'
  | 'account.restored'
  | 'credentials.updated'
  | 'credentials.cleared'
  | 'vault.initialized'
  | 'vault.unlocked'
  | 'vault.locked';

/**
 * Append-only audit entry. `detail` / `metadata` must NEVER contain
 * secret values (tokens, secrets, passwords) — audit.ts sanitizes keys.
 */
export interface AuditEntry {
  id: string;
  /** Epoch milliseconds. */
  at: number;
  action: AuditAction;
  platformId?: PlatformId;
  accountId?: string;
  /** Snapshot of the account label at the time of the event. */
  accountLabel?: string;
  detail?: string;
  metadata?: Record<string, unknown>;
}

/** Per-platform app-level settings placeholder (seeded, see db/schema). */
export interface PlatformSettings {
  platformId: PlatformId;
  /** Pool-level toggle for showing/using this platform. */
  enabled: boolean;
  /** True once developer credentials have been stored for the platform. */
  configured: boolean;
  /** Preferred connection method when the platform supports several. */
  preferredMethod?: AuthMethod;
}

/** Generic key/value row of the appSettings table. */
export interface AppSettingRow {
  key: string;
  value: unknown;
  updatedAt: string;
}
