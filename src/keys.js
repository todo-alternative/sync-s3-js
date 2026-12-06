// The keys that let a vault's secret be replaced, so that a device can be
// removed. See the overview repository's docs/device-revocation.md.
//
// - Each device has two key pairs, whose private halves stay on the device
//   and cannot be read out, and whose public halves are published. One (ECDH
//   P-384) is for agreeing keys: a secret is delivered to a device by
//   wrapping it to the public half. The other (ECDSA P-384) is for signing:
//   a device vouches with it for the devices it invites.
// - The recovery key, which the user keeps off every device, is the only
//   authority over which devices belong. It has two parts: a signing key
//   (ECDSA P-384), whose public half every device pins, and an unlock secret
//   (32 random bytes), to which each secret is also wrapped so that the
//   recovery key alone can get back in.
//
// A secret wrapped to a device is:
//
//   one-off public key (97 bytes) | nonce (12 bytes) | ciphertext and tag (48 bytes)
//
// and wrapped to the unlock secret, the same without the public key. Each is
// bound to a `context`, text saying what the secret is for (which epoch,
// which device), so that it cannot be passed off as another.
//
// Keys and wrapped secrets are text (base64url) outside this file. Public
// keys are the 97-byte uncompressed point. Signatures are ECDSA with
// SHA-384, 96 bytes.
//
// The curve was P-256 until December 2026 (the overview repository's
// docs/decisions.md, decision 26). Nothing made then is read now.
//
// Uses only the Web Crypto API.

import { utf8, hex, concat, toBase64Url, fromBase64Url } from './bytes.js';

const CURVE = 'P-384';
const ECDH = { name: 'ECDH', namedCurve: CURVE };
const ECDSA = { name: 'ECDSA', namedCurve: CURVE };
const SIGN = { name: 'ECDSA', hash: 'SHA-384' };
const SALT = utf8('todo-alternative/v1');
const SECRET_BYTES = 32;
export const PUBLIC_BYTES = 97;
const NONCE_BYTES = 12;
export const SIGNATURE_BYTES = 96;
const SHARED_BITS = 384;

export class KeyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'KeyError';
  }
}

function bytesOf(text, length, what) {
  let bytes;
  try {
    bytes = fromBase64Url(text);
  } catch {
    throw new KeyError(`${what} is damaged`);
  }
  if (length !== null && bytes.length !== length) throw new KeyError(`${what} is damaged`);
  return bytes;
}

// Whether this text has the size of a public key. Not whether it is a point
// on the curve: for telling keys of this kind from those of an earlier one.
export function isPublicKey(text) {
  try {
    return typeof text === 'string' && fromBase64Url(text).length === PUBLIC_BYTES;
  } catch {
    return false;
  }
}

async function publicKey(text, algorithm, usages) {
  try {
    return await crypto.subtle.importKey('raw', bytesOf(text, PUBLIC_BYTES, 'A public key'), algorithm, false, usages);
  } catch (err) {
    if (err instanceof KeyError) throw err;
    throw new KeyError('A public key is damaged');
  }
}

async function wrappingKey(material, info) {
  const base = await crypto.subtle.importKey('raw', material, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: SALT, info }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function encrypt(key, context, secret) {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: utf8(context) }, key, bytesOf(secret, SECRET_BYTES, 'The secret'));
  return concat(nonce, new Uint8Array(sealed));
}

async function decrypt(key, context, bytes) {
  try {
    const secret = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, NONCE_BYTES), additionalData: utf8(context) }, key, bytes.subarray(NONCE_BYTES));
    return toBase64Url(new Uint8Array(secret));
  } catch {
    throw new KeyError('Could not unwrap the secret: it was not made for this key, or was altered');
  }
}

// --- Device keys ---

const publicText = async (key) => toBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', key)));

// -> { agreeKey, signKey: CryptoKey, agree, sign: text }
// agreeKey and signKey are the private halves and cannot be exported. Keep
// the CryptoKeys themselves (IndexedDB stores one as it is). agree and sign
// are the public halves.
//
// extractable: only for a device with nowhere to keep a CryptoKey as it is
// (the command-line client, which keeps its state in a file). Its private
// halves can then be exported, as JWK, to be stored and imported again.
export async function generateDeviceKey({ extractable = false } = {}) {
  const agree = await crypto.subtle.generateKey(ECDH, extractable, ['deriveBits']);
  const sign = await crypto.subtle.generateKey(ECDSA, extractable, ['sign']);
  return { agreeKey: agree.privateKey, signKey: sign.privateKey, agree: await publicText(agree.publicKey), sign: await publicText(sign.publicKey) };
}

// The key both sides derive: from the shared value, bound to both public keys.
async function sharedKey(privateKey, theirPublic, oneOffPublic, devicePublic) {
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: theirPublic }, privateKey, SHARED_BITS);
  return wrappingKey(shared, concat(utf8('secret-wrap'), oneOffPublic, devicePublic));
}

// Wrap `secret` so that only the device with this public key can read it.
export async function wrapSecret(devicePublicKey, context, secret) {
  const device = await publicKey(devicePublicKey, ECDH, []);
  const oneOff = await crypto.subtle.generateKey(ECDH, false, ['deriveBits']);
  const oneOffPublic = fromBase64Url(await publicText(oneOff.publicKey));
  const key = await sharedKey(oneOff.privateKey, device, oneOffPublic, fromBase64Url(devicePublicKey));
  return toBase64Url(concat(oneOffPublic, await encrypt(key, context, secret)));
}

// `device`: what generateDeviceKey() returned. Throws KeyError.
export async function unwrapSecret(device, context, wrapped) {
  const bytes = bytesOf(wrapped, PUBLIC_BYTES + NONCE_BYTES + SECRET_BYTES + 16, 'The wrapped secret');
  const oneOffPublic = bytes.subarray(0, PUBLIC_BYTES);
  const key = await sharedKey(device.agreeKey, await publicKey(toBase64Url(oneOffPublic), ECDH, []), oneOffPublic, fromBase64Url(device.agree));
  return decrypt(key, context, bytes.subarray(PUBLIC_BYTES));
}

// --- Signing ---

// A signing key pair whose private half can be written down or handed on:
// the recovery key's, and the one-off key in a setup code.
// -> { signingKey (PKCS #8), publicKey }, both text.
export async function generateSigningKey() {
  const pair = await crypto.subtle.generateKey(ECDSA, true, ['sign', 'verify']);
  return { signingKey: toBase64Url(new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))), publicKey: await publicText(pair.publicKey) };
}

// signingKey: a device's signKey, or a signing key as text.
// -> signature, 96 bytes. Throws KeyError if the signing key is not one.
export async function sign(signingKey, bytes) {
  let key = signingKey;
  if (typeof signingKey === 'string') {
    try {
      key = await crypto.subtle.importKey('pkcs8', bytesOf(signingKey, null, 'The signing key'), ECDSA, false, ['sign']);
    } catch {
      throw new KeyError('The signing key is damaged');
    }
  }
  return new Uint8Array(await crypto.subtle.sign(SIGN, key, bytes));
}

// -> whether `signature` was made over exactly `bytes` by the key whose
// public half this is. False, not an error, for anything malformed.
export async function verify(publicKeyText, signature, bytes) {
  if (!(signature instanceof Uint8Array) || signature.length !== SIGNATURE_BYTES) return false;
  try {
    return await crypto.subtle.verify(SIGN, await publicKey(publicKeyText, ECDSA, ['verify']), signature, bytes);
  } catch {
    return false;
  }
}

// --- The recovery key ---

// -> { signingKey, publicKey, unlock }, all text. signingKey (PKCS #8) and
// unlock are for the user to keep and for no device to store; publicKey is
// for every device.
export async function generateRecoveryKey() {
  return { ...(await generateSigningKey()), unlock: toBase64Url(crypto.getRandomValues(new Uint8Array(SECRET_BYTES))) };
}

// The public name for everything under one recovery key, used in object
// paths: 32 hex digits. A device given a root id can check the public key
// that claims to go with it.
export async function rootId(recoveryPublicKey) {
  const digest = await crypto.subtle.digest('SHA-256', bytesOf(recoveryPublicKey, PUBLIC_BYTES, 'The recovery public key'));
  return hex(digest).slice(0, 32);
}

// Wrap `secret` to the recovery key's unlock secret.
export async function wrapForRecovery(unlock, context, secret) {
  const key = await wrappingKey(bytesOf(unlock, SECRET_BYTES, 'The recovery key'), utf8('recovery-wrap'));
  return toBase64Url(await encrypt(key, context, secret));
}

export async function unwrapForRecovery(unlock, context, wrapped) {
  const key = await wrappingKey(bytesOf(unlock, SECRET_BYTES, 'The recovery key'), utf8('recovery-wrap'));
  return decrypt(key, context, bytesOf(wrapped, NONCE_BYTES + SECRET_BYTES + 16, 'The wrapped secret'));
}
