/**
 * Small Web Crypto helpers for the OAuth layer. Web Crypto exists on Workers,
 * Node 20+, Deno, and Bun, so nothing here needs a runtime-specific import.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  try {
    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return undefined;
  }
}

/** A random, URL-safe string with `bytes` bytes of entropy. */
export function randomToken(bytes = 32): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256Base64Url(text: string): Promise<string> {
  return toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text))));
}

/** Compares two strings without returning early on the first difference. */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** RFC 7636 verifier: 43 to 128 characters from the unreserved set. */
const PKCE_VALUE = /^[A-Za-z0-9._~-]{43,128}$/;

export function isPkceValue(value: string | null | undefined): value is string {
  return typeof value === 'string' && PKCE_VALUE.test(value);
}

/** True when `verifier` hashes to `challenge` under S256. */
export async function verifyPkce(verifier: string, challenge: string): Promise<boolean> {
  if (!isPkceValue(verifier)) return false;
  return timingSafeEqual(await sha256Base64Url(verifier), challenge);
}

/** What a sealed value is for. Each purpose gets its own key, so one can't stand in for another. `stored` is for secrets kept in the OAuth store. */
export type SealPurpose = 'access_token' | 'consent' | 'client' | 'stored';

export interface Keyring {
  /** Encrypts and authenticates a JSON value. */
  seal(purpose: SealPurpose, value: unknown): Promise<string>;
  /** Returns the value, or undefined if the text was tampered with, sealed for another purpose, or isn't sealed. */
  open<T>(purpose: SealPurpose, sealed: string): Promise<T | undefined>;
}

const HKDF_SALT = encoder.encode('readonly-mcp-starter/oauth/v1');

/**
 * Keys for sealing values with AES-256-GCM, each derived from one secret with
 * HKDF. Rotating the secret voids every sealed value: access tokens, pending
 * consent pages, dynamically registered clients, and secrets kept in the store.
 */
export function createKeyring(secret: string | Uint8Array): Keyring {
  const raw = typeof secret === 'string' ? encoder.encode(secret) : new Uint8Array(secret);
  if (raw.length < 32) throw new Error('The OAuth secret must be at least 32 bytes');
  const base = crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
  const keys = new Map<SealPurpose, Promise<CryptoKey>>();

  function keyFor(purpose: SealPurpose): Promise<CryptoKey> {
    let key = keys.get(purpose);
    if (!key) {
      key = base.then((baseKey) =>
        crypto.subtle.deriveKey(
          { name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info: encoder.encode(purpose) },
          baseKey,
          { name: 'AES-GCM', length: 256 },
          false,
          ['encrypt', 'decrypt'],
        ),
      );
      keys.set(purpose, key);
    }
    return key;
  }

  return {
    async seal(purpose, value) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = encoder.encode(JSON.stringify(value));
      const ciphertext = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv, additionalData: encoder.encode(purpose) },
          await keyFor(purpose),
          data,
        ),
      );
      const out = new Uint8Array(iv.length + ciphertext.length);
      out.set(iv);
      out.set(ciphertext, iv.length);
      return toBase64Url(out);
    },
    async open<T>(purpose: SealPurpose, sealed: string): Promise<T | undefined> {
      const bytes = fromBase64Url(sealed);
      if (!bytes || bytes.length < 12 + 16) return undefined;
      try {
        const plain = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: encoder.encode(purpose) },
          await keyFor(purpose),
          bytes.subarray(12),
        );
        return JSON.parse(decoder.decode(plain)) as T;
      } catch {
        return undefined;
      }
    },
  };
}
