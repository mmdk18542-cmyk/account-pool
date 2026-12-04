/**
 * Account Pool server crypto — AES-256-GCM at rest + API token hashing.
 *
 * Server key comes from env ACCOUNT_POOL_KEY (64 hex chars or base64 of 32
 * bytes) or, on first run, a random key file server/data/.key (mode 0600).
 * Credentials are only ever stored as ciphertext in SQLite.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from './db.js';

const KEY_PATH = join(DATA_DIR, '.key');
let cachedKey: Buffer | null = null;

export function getServerKey(): Buffer {
  if (cachedKey) return cachedKey;
  const env = process.env.ACCOUNT_POOL_KEY;
  if (env) {
    const buf = /^[0-9a-fA-F]{64}$/.test(env) ? Buffer.from(env, 'hex') : Buffer.from(env, 'base64');
    if (buf.length !== 32) throw new Error('ACCOUNT_POOL_KEY must be 32 bytes (64 hex chars or base64)');
    cachedKey = buf;
    return cachedKey;
  }
  if (existsSync(KEY_PATH)) {
    cachedKey = Buffer.from(readFileSync(KEY_PATH, 'utf8').trim(), 'hex');
    return cachedKey;
  }
  const key = randomBytes(32);
  writeFileSync(KEY_PATH, key.toString('hex'), { mode: 0o600 });
  chmodSync(KEY_PATH, 0o600);
  cachedKey = key;
  return cachedKey;
}

/** Returns base64(iv | authTag | ciphertext). */
export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', getServerKey(), iv);
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

export function decryptSecret(encoded: string): string {
  const buf = Buffer.from(encoded, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const data = buf.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', getServerKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function generateApiToken(): string {
  return 'ap_' + randomBytes(32).toString('base64url');
}
