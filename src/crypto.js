// Encryption of what is stored remotely.
//
// Everything hangs off one secret: 32 random bytes, generated on the first
// device and carried to the others by the user. The storage provider never
// sees it. From it we derive:
//
// - the encryption key (AES-256-GCM), and
// - a vault id: a public name for "data encrypted under this secret", used in
//   object paths. It reveals nothing about the secret.
//
// A sealed object is:
//
//   'TDA' | version (1 byte) | nonce (12 bytes) | ciphertext and tag
//
// AES-GCM authenticates as well as encrypts, so an object that was not made
// with the secret, or was altered, is rejected rather than read. Each object's
// name is authenticated along with its content, so the store cannot pass one
// object off as another either.
//
// Uses only the Web Crypto API, which browsers and Node both provide.

import { utf8, hex, concat, toBase64Url, fromBase64Url } from './bytes.js';

const MAGIC = utf8('TDA');
const VERSION = 1;
const NONCE_BYTES = 12;
const HEADER_BYTES = MAGIC.length + 1 + NONCE_BYTES;
const SECRET_BYTES = 32;
const SALT = utf8('todo-alternative/v1');

// reason: 'format' (not one of ours), 'version' (made by a newer version of
// this code), or 'auth' (wrong secret, or the object was altered).
export class SealError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = 'SealError';
    this.reason = reason;
  }
}

// A new secret, as text (base64url).
export function generateSecret() {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)));
}

export function isSecret(text) {
  try {
    return fromBase64Url(text).length === SECRET_BYTES;
  } catch {
    return false;
  }
}

// -> { key: CryptoKey, vaultId: string }
export async function deriveKeys(secret) {
  if (!isSecret(secret)) throw new TypeError('Not a valid sync secret');
  const base = await crypto.subtle.importKey('raw', fromBase64Url(secret), 'HKDF', false, ['deriveKey', 'deriveBits']);
  const params = (info) => ({ name: 'HKDF', hash: 'SHA-256', salt: SALT, info: utf8(info) });
  const key = await crypto.subtle.deriveKey(params('object-encryption'), base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const vaultId = hex(await crypto.subtle.deriveBits(params('vault-id'), base, 128));
  return { key, vaultId };
}

// Encrypt `plaintext` (bytes) as the object called `name`.
export async function seal(key, name, plaintext) {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: utf8(name) }, key, plaintext);
  return concat(MAGIC, Uint8Array.of(VERSION), nonce, new Uint8Array(sealed));
}

// Decrypt the object called `name`. Throws SealError.
export async function open(key, name, bytes) {
  if (bytes.length < HEADER_BYTES || MAGIC.some((b, i) => bytes[i] !== b)) throw new SealError('format', 'Not a todo-alternative object');
  if (bytes[MAGIC.length] !== VERSION) throw new SealError('version', `Object format ${bytes[MAGIC.length]} is newer than this app understands`);
  const nonce = bytes.subarray(MAGIC.length + 1, HEADER_BYTES);
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: utf8(name) }, key, bytes.subarray(HEADER_BYTES)));
  } catch {
    throw new SealError('auth', 'Could not decrypt: wrong secret, or the object was altered');
  }
}
