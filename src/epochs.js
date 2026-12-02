// The records that say which devices belong and deliver the vault's secret
// to them. See the overview repository's docs/device-revocation.md.
//
// Everything here lives under a name that lasts as long as the recovery key,
// the root id, beside the vaults:
//
//   <root id>/epochs/<number, 10 digits>-<16 hex digits>
//   <root id>/devices/<the same number and hex>/<device id>
//
// An EPOCH RECORD is signed by the recovery key. It lists the devices that
// belong, with their public keys, and holds that epoch's secret wrapped to
// each of them and to the recovery key. Its bytes are:
//
//   'TDE' | signature (64 bytes) | JSON
//
// There is no version byte outside the signature: anything that could be
// changed without the recovery key could be used to stall every device. The
// versions are inside the JSON:
//
//   { v: 1, epoch, format, devices: { <id>: { agree, sign, secret } },
//     recovery, info }
//
// `format` is the format of the vault's objects. `info` is the devices' names
// and dates, sealed under the epoch's secret, so the storage does not see
// them. Two records with the same number can exist (made at once on two
// devices); the hex digits keep them apart, and the greater name wins.
//
// A DEVICE ENTRY is how a device that joined with a setup code since the
// record was made gets into the next one. Holding the secret is not enough
// to be believed, or a device being removed could write an entry for another
// device with its own keys and be handed the next secret. So the device that
// gave out the setup code vouches for the newcomer without having to see it:
// the setup code carries a one-off signing key, with the inviter's signature
// over its public half. The newcomer signs its entry with the one-off key.
// An entry counts only if that chain leads back, through devices that are
// all being kept, to a device in the signed record.
//
// An entry is sealed (crypto.js) under the epoch's secret, and inside is:
//
//   { body: <base64url of JSON>, signature: <by the one-off key> }
//   body: { id, name, addedAt, agree, sign, invitedBy, inviteKey, inviteSignature }
//
// Signatures are over bytes exactly as stored, never over re-encoded JSON.

import { utf8, fromUtf8, hex, concat, toBase64Url, fromBase64Url } from './bytes.js';
import { seal, open, deriveKeys } from './crypto.js';
import { sign, verify, wrapSecret, wrapForRecovery, generateSigningKey } from './keys.js';

const MAGIC = utf8('TDE');
const SIGNATURE_BYTES = 64;
const RECORD_VERSION = 1;
export const VAULT_FORMAT = 1;

export const EPOCH_RE = /^\d{10}-[0-9a-f]{16}$/;
export const DEVICE_RE = /^[0-9a-f-]{36}$/;

export const epochNumber = (tail) => Number(tail.slice(0, 10));
export const newEpochTail = (number) => `${String(number).padStart(10, '0')}-${hex(crypto.getRandomValues(new Uint8Array(8)))}`;
export const epochName = (rootId, tail) => `${rootId}/epochs/${tail}`;
export const entryName = (rootId, tail, deviceId) => `${rootId}/devices/${tail}/${deviceId}`;

const signed = (what, name, bytes) => concat(utf8(`${what}\n${name}\n`), bytes);
const isText = (v) => typeof v === 'string' && v.length > 0;

function parse(bytes) {
  try {
    const value = JSON.parse(fromUtf8(bytes));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

// --- Epoch records ---

// recovery: { signingKey, unlock }. devices: [{ id, name, addedAt, agree, sign }].
export async function makeEpochRecord({ rootId, tail, recovery, devices, secret, format = VAULT_FORMAT }) {
  const name = epochName(rootId, tail);
  const { key } = await deriveKeys(secret);
  const listed = {};
  const info = {};
  for (const d of devices) {
    listed[d.id] = { agree: d.agree, sign: d.sign, secret: await wrapSecret(d.agree, `${name}/${d.id}`, secret) };
    info[d.id] = { name: d.name, addedAt: d.addedAt };
  }
  const body = utf8(JSON.stringify({
    v: RECORD_VERSION,
    epoch: epochNumber(tail),
    format,
    devices: listed,
    recovery: await wrapForRecovery(recovery.unlock, `${name}/recovery`, secret),
    info: toBase64Url(await seal(key, `${name}/info`, utf8(JSON.stringify(info)))),
  }));
  return concat(MAGIC, await sign(recovery.signingKey, signed('epoch', name, body)), body);
}

// -> null if these bytes are not a record signed by this recovery key for
// this name: junk, to be ignored. Otherwise
//   { tail, number, understood, format, devices: { id: { agree, sign, secret } }, recovery, info }
// `understood` is false for a record that is genuine but from a newer version
// of the app; only tail and number are then to be relied on.
export async function readEpochRecord({ rootId, tail, recoveryPublicKey, bytes }) {
  if (!EPOCH_RE.test(tail) || bytes.length < MAGIC.length + SIGNATURE_BYTES || MAGIC.some((b, i) => bytes[i] !== b)) return null;
  const signature = bytes.slice(MAGIC.length, MAGIC.length + SIGNATURE_BYTES);
  const body = bytes.subarray(MAGIC.length + SIGNATURE_BYTES);
  if (!(await verify(recoveryPublicKey, signature, signed('epoch', epochName(rootId, tail), body)))) return null;
  const record = { tail, number: epochNumber(tail), understood: false };
  const json = parse(body);
  if (!json || json.v !== RECORD_VERSION || json.epoch !== record.number || json.format !== VAULT_FORMAT) return record;
  const { devices, recovery, info } = json;
  if (!devices || typeof devices !== 'object' || !isText(recovery) || !isText(info)) return record;
  for (const [id, d] of Object.entries(devices)) {
    if (!DEVICE_RE.test(id) || !d || !isText(d.agree) || !isText(d.sign) || !isText(d.secret)) return record;
  }
  return { ...record, understood: true, format: json.format, devices, recovery, info };
}

// The names and dates of the devices in a record: { id: { name, addedAt } }.
// Empty if they cannot be read; they are for showing to the user only.
export async function epochDeviceInfo({ rootId, record, secret }) {
  try {
    const { key } = await deriveKeys(secret);
    return parse(await open(key, `${epochName(rootId, record.tail)}/info`, fromBase64Url(record.info))) ?? {};
  } catch {
    return {};
  }
}

// --- Invitations and device entries ---

// What a device puts in a setup code to vouch for whoever uses it.
// inviter: { id, signKey }. -> { invitedBy, signingKey, publicKey, signature }
export async function makeInvite({ rootId, tail, inviter }) {
  const oneOff = await generateSigningKey();
  const signature = await sign(inviter.signKey, signed('invite', epochName(rootId, tail), fromBase64Url(oneOff.publicKey)));
  return { invitedBy: inviter.id, signingKey: oneOff.signingKey, publicKey: oneOff.publicKey, signature: toBase64Url(signature) };
}

// device: { id, name, addedAt, agree, sign }. invite: from makeInvite().
export async function makeDeviceEntry({ rootId, tail, secret, device, invite }) {
  const name = entryName(rootId, tail, device.id);
  const body = utf8(JSON.stringify({
    id: device.id, name: device.name, addedAt: device.addedAt, agree: device.agree, sign: device.sign,
    invitedBy: invite.invitedBy, inviteKey: invite.publicKey, inviteSignature: invite.signature,
  }));
  const signature = await sign(invite.signingKey, signed('entry', name, body));
  const { key } = await deriveKeys(secret);
  return seal(key, name, utf8(JSON.stringify({ body: toBase64Url(body), signature: toBase64Url(signature) })));
}

// -> the entry's body, or null if it is not a sound entry for this device id
// signed by the one-off key it names. Whether that key was vouched for by a
// device that belongs is for resolveDevices() to say.
export async function readDeviceEntry({ rootId, tail, deviceId, secret, bytes }) {
  try {
    const name = entryName(rootId, tail, deviceId);
    const { key } = await deriveKeys(secret);
    const outer = parse(await open(key, name, bytes));
    const bodyBytes = fromBase64Url(outer.body);
    const body = parse(bodyBytes);
    if (!body || body.id !== deviceId || !DEVICE_RE.test(String(body.invitedBy))) return null;
    for (const field of ['agree', 'sign', 'inviteKey', 'inviteSignature']) if (!isText(body[field])) return null;
    if (!(await verify(body.inviteKey, fromBase64Url(outer.signature), signed('entry', name, bodyBytes)))) return null;
    return body;
  } catch {
    return null;
  }
}

async function vouched(inviter, name, entry) {
  try {
    return await verify(inviter.sign, fromBase64Url(entry.inviteSignature), signed('invite', name, fromBase64Url(entry.inviteKey)));
  } catch {
    return false;
  }
}

// Which devices there are, and on whose word.
// record: an understood epoch record. info: from epochDeviceInfo().
// entries: bodies from readDeviceEntry().
// -> [{ id, name, addedAt, agree, sign, listed, via }], where `listed` means
// the device is in the signed record, and `via` is the chain of devices that
// vouched for it otherwise: who invited it, who invited them, and so on back
// to a listed device. Entries with no such chain are left out.
export async function resolveDevices({ rootId, record, info, entries }) {
  const name = epochName(rootId, record.tail);
  const known = new Map();
  for (const [id, d] of Object.entries(record.devices)) {
    known.set(id, { id, name: String(info[id]?.name ?? ''), addedAt: info[id]?.addedAt ?? null, agree: d.agree, sign: d.sign, listed: true, via: [] });
  }
  let waiting = entries.filter((e) => !known.has(e.id));
  for (let progress = true; progress && waiting.length;) {
    progress = false;
    const still = [];
    for (const e of waiting) {
      const inviter = known.get(e.invitedBy);
      if (!inviter) {
        still.push(e);
      } else if (!known.has(e.id) && (await vouched(inviter, name, e))) {
        known.set(e.id, { id: e.id, name: String(e.name ?? ''), addedAt: e.addedAt ?? null, agree: e.agree, sign: e.sign, listed: false, via: [inviter.id, ...inviter.via] });
        progress = true;
      }
    }
    waiting = still;
  }
  return [...known.values()];
}
