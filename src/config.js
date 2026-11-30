// What a device needs to know to sync: where the storage is, the credentials
// for it, and the secret the data is encrypted with.
//
//   { endpoint, region, bucket, prefix, accessKeyId, secretAccessKey,
//     addressing, secret }
//
// A setup code is all of that as one line of text, for carrying to another
// device. Anyone holding it can read and change the data.

import { utf8, fromUtf8, toBase64Url, fromBase64Url } from './bytes.js';
import { isSecret } from './crypto.js';

const CODE_PREFIX = 'todo-alternative-sync-1.';

const clean = (v) => (typeof v === 'string' ? v.trim() : '');

// Returns a tidied copy. Throws an Error whose message can be shown to the
// user if something is missing or malformed.
export function normalizeConfig(input) {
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
  if (!isSecret(c.secret)) throw new Error('The encryption secret is missing or damaged');
  return {
    endpoint: endpoint.origin,
    region: clean(c.region) || 'us-east-1',
    bucket,
    prefix,
    accessKeyId,
    secretAccessKey,
    addressing,
    secret: c.secret,
  };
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
