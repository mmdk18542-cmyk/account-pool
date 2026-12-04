/**
 * Vault — local encryption for platform credentials and account tokens.
 *
 * Design:
 *  - Key derived from the user's vault password with PBKDF2-SHA256
 *    (210,000 iterations) + a random 16-byte salt.
 *  - Secrets are encrypted with AES-256-GCM (random 12-byte IV per
 *    secret). Ciphertext format: base64( iv || ciphertext ).
 *  - The derived key lives ONLY in memory while unlocked. Locking
 *    drops the reference; nothing can be decrypted afterwards.
 *  - The salt and a password verifier (an encrypted known plaintext)
 *    are kept in localStorage — neither is a secret: the salt is not
 *    sensitive, and the verifier is itself AES-GCM ciphertext.
 *  - Plaintext secrets are NEVER written to localStorage or IndexedDB.
 *    Callers encrypt first (encryptSecret) and store only ciphertext,
 *    e.g. in the Dexie platformCredentials table.
 */

const SALT_KEY = 'account-pool:vault:salt';
const VERIFIER_KEY = 'account-pool:vault:verifier';
const VERIFIER_PLAINTEXT = 'account-pool-vault-v1';
const PBKDF2_ITERATIONS = 210_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;

let derivedKey: CryptoKey | null = null;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function getOrCreateSalt(): Uint8Array {
  const stored = localStorage.getItem(SALT_KEY);
  if (stored) return fromBase64(stored);
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  localStorage.setItem(SALT_KEY, toBase64(salt));
  return salt;
}

async function deriveKey(
  password: string,
  salt: Uint8Array,
): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as BufferSource,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function encryptWith(key: CryptoKey, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      encoder.encode(plaintext),
    ),
  );
  const packed = new Uint8Array(iv.length + cipher.length);
  packed.set(iv, 0);
  packed.set(cipher, iv.length);
  return toBase64(packed);
}

async function decryptWith(key: CryptoKey, payload: string): Promise<string> {
  const packed = fromBase64(payload);
  const iv = packed.slice(0, IV_BYTES);
  const cipher = packed.slice(IV_BYTES);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    cipher as BufferSource,
  );
  return decoder.decode(plain);
}

/** True once a vault password has been set on this device. */
export function isVaultInitialized(): boolean {
  return localStorage.getItem(VERIFIER_KEY) !== null;
}

/** True while the derived key is held in memory. */
export function isUnlocked(): boolean {
  return derivedKey !== null;
}

/**
 * First-run setup: derive the key from `password`, store the salt and
 * an encrypted verifier, and leave the vault unlocked.
 */
export async function initializeVault(password: string): Promise<void> {
  if (isVaultInitialized()) {
    throw new Error('Vault is already initialized on this device.');
  }
  if (!password) throw new Error('Vault password must not be empty.');
  const salt = getOrCreateSalt();
  derivedKey = await deriveKey(password, salt);
  const verifier = await encryptWith(derivedKey, VERIFIER_PLAINTEXT);
  localStorage.setItem(VERIFIER_KEY, verifier);
}

/**
 * Unlock with the vault password. Returns true on success, false when
 * the password is wrong (or the vault was never initialized).
 */
export async function unlock(password: string): Promise<boolean> {
  const verifier = localStorage.getItem(VERIFIER_KEY);
  if (!verifier || !password) return false;
  try {
    const key = await deriveKey(password, getOrCreateSalt());
    const plain = await decryptWith(key, verifier);
    if (plain !== VERIFIER_PLAINTEXT) return false;
    derivedKey = key;
    return true;
  } catch {
    return false;
  }
}

/** Lock the vault: drop the in-memory key. Stored ciphertext is untouched. */
export function lock(): void {
  derivedKey = null;
}

function requireKey(): CryptoKey {
  if (!derivedKey) {
    throw new Error('Vault is locked. Unlock it before encrypting or decrypting secrets.');
  }
  return derivedKey;
}

/** Encrypt a secret for storage. Vault must be unlocked. */
export async function encryptSecret(plaintext: string): Promise<string> {
  return encryptWith(requireKey(), plaintext);
}

/** Decrypt a secret produced by encryptSecret. Vault must be unlocked. */
export async function decryptSecret(payload: string): Promise<string> {
  return decryptWith(requireKey(), payload);
}
