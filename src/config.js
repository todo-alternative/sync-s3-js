// What a device needs to know to sync, and the lines of text that carry it
// between devices.
//
// The storage: where it is and the credentials for it.
//
//   { endpoint, region, bucket, prefix, accessKeyId, secretAccessKey, addressing }
//
// A SETUP CODE adds what a new device needs to join the others (see
// device-sync.js): the recovery public key, the current epoch and its
// secret, and an invitation. It is for one device. Whoever holds it can read
// and change the data until the secret is next replaced.
//
// A RECOVERY KIT is the storage and the recovery key. The user keeps it, and
// no device does. Whoever holds it can read and take over everything.
//
// The older kind of configuration, with one secret for good, and its setup
// code (encodeSetupCode) are still here until the apps have moved over.

import { utf8, fromUtf8, toBase64Url, fromBase64Url } from './bytes.js';
import { isSecret } from './crypto.js';

const CODE_PREFIX = 'todo-alternative-sync-1.';
const SETUP_PREFIX = 'todo-alternative-sync-2.';
const KIT_PREFIX = 'todo-alternative-recovery-1.';

const clean = (v) => (typeof v === 'string' ? v.trim() : '');

// Returns a tidied copy. Throws an Error whose message can be shown to the
// user if something is missing or malformed.
export function normalizeStorage(input) {
  const c = input ?? {};
  let endpoint;
  try {
    endpoint = new URL(clean(c.endpoint));
  } catch {
    throw new Error('The storage address must be a web address, like https://s3.example.com');
  }
  if (!['http:', 'https:'].includes(endpoint.protocol)) throw new Error('The storage address must start with https:// or http://');
  const bucket = clean(c.bucket);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,62}$/.test(bucket)) throw new Error('Enter the bucket name');
  const prefix = clean(c.prefix).replace(/^\/+|\/+$/g, '');
  if (!/^[A-Za-z0-9._/-]*$/.test(prefix) || prefix.includes('//')) throw new Error('The folder may contain only letters, digits, and . _ - /');
  const accessKeyId = clean(c.accessKeyId);
  const secretAccessKey = clean(c.secretAccessKey);
  if (!accessKeyId || !secretAccessKey) throw new Error('Enter the access key and secret key for the storage');
  const addressing = c.addressing === 'virtual' ? 'virtual' : 'path';
  return {
    endpoint: endpoint.origin,
    region: clean(c.region) || 'us-east-1',
    bucket,
    prefix,
    accessKeyId,
    secretAccessKey,
    addressing,
  };
}

// The older kind: the storage and one secret.
export function normalizeConfig(input) {
  const storage = normalizeStorage(input);
  if (!isSecret(input.secret)) throw new Error('The encryption secret is missing or damaged');
  return { ...storage, secret: input.secret };
}

const text = (v) => (typeof v === 'string' && v ? v : null);

// Text of the form <prefix><base64url of JSON> -> the JSON's value.
function unpack(code, prefix) {
  try {
    const value = JSON.parse(fromUtf8(fromBase64Url(code.slice(prefix.length))));
    if (!value || typeof value !== 'object') throw new Error();
    return value;
  } catch {
    throw new Error('The code is incomplete or damaged');
  }
}

// setup: what DeviceSync.invite() returned.
export function encodeSetup({ storage, setup }) {
  const { recoveryPublicKey, epoch, secret, invite } = setup;
  const { invitedBy, signingKey, publicKey, signature } = invite;
  return SETUP_PREFIX + toBase64Url(utf8(JSON.stringify({
    storage: normalizeStorage(storage), recoveryPublicKey, epoch, secret, invite: { invitedBy, signingKey, publicKey, signature },
  })));
}

// -> { storage, setup }. Throws an Error with a message for the user if the
// text is not a setup code. Whether the setup is still good is for
// DeviceSync.join() to say.
export function decodeSetup(input) {
  const code = clean(input).replace(/\s+/g, '');
  if (code.startsWith(KIT_PREFIX)) throw new Error('That is a recovery kit, not a setup code. Use it under "Recover" instead.');
  if (code.startsWith(CODE_PREFIX)) throw new Error('This setup code was made by an older version of the app, which this one cannot sync with. Update that device and set sync up again.');
  if (!code.startsWith(SETUP_PREFIX)) {
    throw new Error(/^todo-alternative-sync-\d+\./.test(code)
      ? 'This setup code was made by a newer version of the app. Update this device first.'
      : 'That is not a setup code');
  }
  const c = unpack(code, SETUP_PREFIX);
  const i = c.invite ?? {};
  const setup = {
    recoveryPublicKey: text(c.recoveryPublicKey), epoch: text(c.epoch), secret: text(c.secret),
    invite: { invitedBy: text(i.invitedBy), signingKey: text(i.signingKey), publicKey: text(i.publicKey), signature: text(i.signature) },
  };
  if ([setup.recoveryPublicKey, setup.epoch, ...Object.values(setup.invite)].includes(null) || !isSecret(setup.secret)) throw new Error('The code is incomplete or damaged');
  return { storage: normalizeStorage(c.storage), setup };
}

// recovery: what DeviceSync.setUp() returned, { signingKey, publicKey, unlock }.
export function encodeRecoveryKit({ storage, recovery }) {
  const { signingKey, publicKey, unlock } = recovery;
  return KIT_PREFIX + toBase64Url(utf8(JSON.stringify({ storage: normalizeStorage(storage), recovery: { signingKey, publicKey, unlock } })));
}

// -> { storage, recovery }. Throws an Error with a message for the user.
export function decodeRecoveryKit(input) {
  const code = clean(input).replace(/\s+/g, '');
  if (/^todo-alternative-sync-\d+\./.test(code)) throw new Error('That is a setup code, not a recovery kit.');
  if (!code.startsWith(KIT_PREFIX)) {
    throw new Error(/^todo-alternative-recovery-\d+\./.test(code)
      ? 'This recovery kit was made by a newer version of the app. Update this device first.'
      : 'That is not a recovery kit');
  }
  const c = unpack(code, KIT_PREFIX);
  const r = c.recovery ?? {};
  const recovery = { signingKey: text(r.signingKey), publicKey: text(r.publicKey), unlock: text(r.unlock) };
  if (Object.values(recovery).includes(null)) throw new Error('The code is incomplete or damaged');
  return { storage: normalizeStorage(c.storage), recovery };
}

export function encodeSetupCode(config) {
  return CODE_PREFIX + toBase64Url(utf8(JSON.stringify(normalizeConfig(config))));
}

// Throws an Error with a message for the user if the text is not a setup code.
export function decodeSetupCode(text) {
  const code = clean(text).replace(/\s+/g, '');
  if (!code.startsWith(CODE_PREFIX)) {
    throw new Error(/^todo-alternative-sync-\d+\./.test(code)
      ? 'This setup code was made by a newer version of the app. Update this device first.'
      : 'That is not a setup code');
  }
  let config;
  try {
    config = JSON.parse(fromUtf8(fromBase64Url(code.slice(CODE_PREFIX.length))));
  } catch {
    throw new Error('The setup code is incomplete or damaged');
  }
  return normalizeConfig(config);
}
