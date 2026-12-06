// Test vectors for the keys and records that let devices be added and
// removed (src/keys.js, src/epochs.js, src/device-sync.js, and the setup
// codes and recovery kits of src/config.js), for ports of this library. The
// rules are written out in the overview repository's docs/formats.md.
//
//   node tools/make-device-vectors.mjs           write vectors/devices.json, anew
//   node tools/make-device-vectors.mjs --check   exit 1 if this code does not agree with it
//
// Unlike the other vectors, these cannot be made again the same: key pairs
// and signatures are random, and Web Crypto offers no way to fix them. So
// they go one way. Each case is something this code made, with the keys it
// used, and what must be read from it; a port is correct when it reads every
// one as given. Nothing checks what a port writes except this code reading
// it, which the cross-implementation sync test is for.
//
// Make them anew only when a format changes. test/device-vectors.test.mjs
// checks that this code still reads the file as it says.

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { utf8, fromUtf8, hex, concat, toBase64Url, fromBase64Url } from '../src/bytes.js';
import { deriveKeys, seal, open, generateSecret } from '../src/crypto.js';
import { rootId as rootIdOf, sign, verify, wrapSecret, unwrapSecret, wrapForRecovery, unwrapForRecovery, generateRecoveryKey, generateSigningKey, KeyError } from '../src/keys.js';
import { epochName, entryName, makeEpochRecord, readEpochRecord, epochDeviceInfo, makeInvite, makeDeviceEntry, readDeviceEntry, resolveDevices } from '../src/epochs.js';
import { encodeSetup, decodeSetup, encodeRecoveryKit, decodeRecoveryKit } from '../src/config.js';
import { DeviceSync, MembershipError } from '../src/device-sync.js';
import { MemoryObjectStore } from '../src/memory-store.js';
import { TodoStore } from '../test/vendor/store-js/todo.js';
import { MemoryBackend } from '../test/vendor/store-js/backends/memory.js';

const root = fileURLToPath(new URL('..', import.meta.url));
export const file = join(root, 'vectors', 'devices.json');

const ECDH = { name: 'ECDH', namedCurve: 'P-384' };
const ECDSA = { name: 'ECDSA', namedCurve: 'P-384' };
const b64 = (bytes) => toBase64Url(new Uint8Array(bytes));
const PREFIX = 'folder/';
const NOW = Date.UTC(2026, 11, 3, 9);

// A device's keys with the private halves written out, as no device has them.
async function writtenDeviceKey() {
  const agree = await crypto.subtle.generateKey(ECDH, true, ['deriveBits']);
  const signing = await crypto.subtle.generateKey(ECDSA, true, ['sign', 'verify']);
  return {
    agreePrivate: b64(await crypto.subtle.exportKey('pkcs8', agree.privateKey)),
    signPrivate: b64(await crypto.subtle.exportKey('pkcs8', signing.privateKey)),
    agree: b64(await crypto.subtle.exportKey('raw', agree.publicKey)),
    sign: b64(await crypto.subtle.exportKey('raw', signing.publicKey)),
  };
}

// The same, as src/keys.js wants them.
async function usable(d) {
  return {
    agreeKey: await crypto.subtle.importKey('pkcs8', fromBase64Url(d.agreePrivate), ECDH, false, ['deriveBits']),
    signKey: await crypto.subtle.importKey('pkcs8', fromBase64Url(d.signPrivate), ECDSA, false, ['sign']),
    agree: d.agree,
    sign: d.sign,
  };
}

async function hkdf(material, info) {
  const base = await crypto.subtle.importKey('raw', material, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: utf8('todo-alternative/v1'), info }, base, 256));
}

// The same signature as DER, which some platforms produce by default and
// which is not accepted.
function der(signature) {
  const int = (bytes) => {
    let b = [...bytes];
    while (b.length > 1 && b[0] === 0 && b[1] < 0x80) b.shift();
    if (b[0] >= 0x80) b = [0, ...b];
    return [0x02, b.length, ...b];
  };
  const half = signature.length / 2;
  const body = [...int(signature.subarray(0, half)), ...int(signature.subarray(half))];
  return new Uint8Array([0x30, body.length, ...body]);
}

const flipped = (bytes, at) => {
  const copy = new Uint8Array(bytes);
  copy[at < 0 ? copy.length + at : at] ^= 1;
  return copy;
};

async function build() {
  const recovery = await generateRecoveryKey();
  const rootId = await rootIdOf(recovery.publicKey);
  const other = await generateRecoveryKey(); // someone else's
  const names = ['Laptop', 'Phone', 'Tablet', 'Stranger'];
  const devices = {};
  for (const [i, name] of names.entries()) {
    devices[name] = { id: crypto.randomUUID(), name, addedAt: NOW + i * 60_000, ...(await writtenDeviceKey()) };
  }
  const { Laptop, Phone, Tablet, Stranger } = devices;
  const pub = ({ id, name, addedAt, agree, sign: s }) => ({ id, name, addedAt, agree, sign: s });
  const signKey = async (d) => (await usable(d)).signKey;

  // --- Signatures ---
  const message = utf8('epoch\nan example\n{"some":"bytes"}');
  const signature = await sign(recovery.signingKey, message);
  const signatures = [
    { name: 'good', publicKey: recovery.publicKey, bytes: hex(message), signature: b64(signature), valid: true },
    { name: 'the bytes were changed', publicKey: recovery.publicKey, bytes: hex(flipped(message, 3)), signature: b64(signature), valid: false },
    { name: 'the signature was changed', publicKey: recovery.publicKey, bytes: hex(message), signature: b64(flipped(signature, 40)), valid: false },
    { name: 'another key', publicKey: other.publicKey, bytes: hex(message), signature: b64(signature), valid: false },
    { name: 'a byte short', publicKey: recovery.publicKey, bytes: hex(message), signature: b64(signature.subarray(0, 95)), valid: false },
    { name: 'DER, not r|s', publicKey: recovery.publicKey, bytes: hex(message), signature: b64(der(signature)), valid: false },
    { name: 'not a public key', publicKey: b64(new Uint8Array(97).fill(4)), bytes: hex(message), signature: b64(signature), valid: false },
  ];

  // --- Secrets wrapped to a device, and to the recovery key ---
  const secret1 = generateSecret();
  const context = `${rootId}/epochs/0000000001-00000000000000aa/${Laptop.id}`;
  const wrapped = await wrapSecret(Laptop.agree, context, secret1);
  const wrappedBytes = fromBase64Url(wrapped);
  const oneOff = wrappedBytes.subarray(0, 97);
  const laptopAgree = await crypto.subtle.importKey('pkcs8', fromBase64Url(Laptop.agreePrivate), ECDH, false, ['deriveBits']);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: await crypto.subtle.importKey('raw', oneOff, ECDH, false, []) }, laptopAgree, 384));
  const wraps = [
    {
      name: 'good', device: 'Laptop', context, wrapped, secret: secret1,
      steps: { oneOffPublicKey: hex(oneOff), nonce: hex(wrappedBytes.subarray(97, 109)), shared: hex(shared), wrappingKey: hex(await hkdf(shared, concat(utf8('secret-wrap'), oneOff, fromBase64Url(Laptop.agree)))) },
    },
    { name: 'for another purpose', device: 'Laptop', context: `${context}x`, wrapped, secret: null },
    { name: 'for another device', device: 'Phone', context, wrapped, secret: null },
    { name: 'altered', device: 'Laptop', context, wrapped: b64(flipped(wrappedBytes, -1)), secret: null },
    { name: 'cut short', device: 'Laptop', context, wrapped: b64(wrappedBytes.subarray(0, 124)), secret: null },
  ];
  const recoveryContext = `${rootId}/epochs/0000000001-00000000000000aa/recovery`;
  const forRecovery = await wrapForRecovery(recovery.unlock, recoveryContext, secret1);
  const recoveryWraps = [
    { name: 'good', unlock: recovery.unlock, context: recoveryContext, wrapped: forRecovery, secret: secret1, steps: { wrappingKey: hex(await hkdf(fromBase64Url(recovery.unlock), utf8('recovery-wrap'))) } },
    { name: 'another unlock secret', unlock: other.unlock, context: recoveryContext, wrapped: forRecovery, secret: null },
    { name: 'for another purpose', unlock: recovery.unlock, context: `${recoveryContext}x`, wrapped: forRecovery, secret: null },
    { name: 'altered', unlock: recovery.unlock, context: recoveryContext, wrapped: b64(flipped(fromBase64Url(forRecovery), 20)), secret: null },
  ];

  // --- Epoch records ---
  const tail1 = '0000000001-00000000000000aa';
  const tail2 = '0000000002-00000000000000aa';
  const tail2b = '0000000002-00000000000000ff';
  const tail3 = '0000000003-00000000000000aa';
  const secret2 = generateSecret();
  const secret2b = generateSecret();
  const record1 = await makeEpochRecord({ rootId, tail: tail1, recovery, devices: [pub(Laptop)], secret: secret1 });
  const record2 = await makeEpochRecord({ rootId, tail: tail2, recovery, devices: [pub(Laptop), pub(Phone)], secret: secret2 });
  const record2b = await makeEpochRecord({ rootId, tail: tail2b, recovery, devices: [pub(Laptop)], secret: secret2b });
  // Genuine, but saying things this version does not know.
  const strange = async (tail, change) => {
    const made = await makeEpochRecord({ rootId, tail, recovery, devices: [pub(Laptop)], secret: secret2 });
    const body = utf8(JSON.stringify({ ...JSON.parse(fromUtf8(made.subarray(3 + 96))), ...change }));
    return concat(utf8('TDE'), await sign(recovery.signingKey, concat(utf8(`epoch\n${epochName(rootId, tail)}\n`), body)), body);
  };
  const newerRecord = await strange(tail3, { v: 2 });
  const newerVault = await strange(tail3, { format: 2 });
  const wrongNumber = await strange(tail3, { epoch: 4 });
  const forged = await makeEpochRecord({ rootId, tail: tail3, recovery: other, devices: [pub(Stranger)], secret: secret2 });
  const rec = (name, tail, bytes, expect, more = {}) => ({ name, tail, bytes: b64(bytes), ...more, expect });
  const understood = (devs, secret) => ({ understood: true, format: 1, devices: devs.map((d) => d.id), info: Object.fromEntries(devs.map((d) => [d.id, { name: d.name, addedAt: d.addedAt }])), secret });
  const epochRecords = [
    rec('the first, with one device', tail1, record1, understood([Laptop], secret1), { signedOverPrefix: `epoch\n${epochName(rootId, tail1)}\n` }),
    rec('the second, with two', tail2, record2, understood([Laptop, Phone], secret2)),
    rec('under another name', tail2, record1, null),
    rec('one byte of the body changed', tail1, flipped(record1, -5), null),
    rec('one byte of the signature changed', tail1, flipped(record1, 10), null),
    rec('signed by another recovery key', tail3, forged, null),
    rec('not a record', tail1, utf8('TDE and then some junk that is long enough to hold a signature, but does not'), null),
    rec('too short', tail1, record1.subarray(0, 60), null),
    rec('genuine, from a newer version of the app', tail3, newerRecord, { understood: false }),
    rec('genuine, for a newer vault format', tail3, newerVault, { understood: false }),
    rec('genuine, but its number is not its name\'s', tail3, wrongNumber, { understood: false }),
  ];

  // --- Invitations and device entries, in the first epoch ---
  const inviteBy = async (d, tail = tail1) => makeInvite({ rootId, tail, inviter: { id: d.id, signKey: await signKey(d) } });
  const entryFor = async (d, invite) => makeDeviceEntry({ rootId, tail: tail1, secret: secret1, device: pub(d), invite });
  const phoneInvite = await inviteBy(Laptop);
  const phoneEntry = await entryFor(Phone, phoneInvite);
  const tabletEntry = await entryFor(Tablet, await inviteBy(Phone));
  const strangerEntry = await entryFor(Stranger, await inviteBy(Stranger)); // vouches for itself
  const staleInvite = await entryFor(Stranger, await inviteBy(Laptop, tail2)); // an invitation for another epoch
  const impostor = await entryFor({ ...pub(Laptop), agree: Stranger.agree, sign: Stranger.sign }, await inviteBy(Phone)); // for a device in the record
  // The phone's entry with the stranger's keys put in, signed with a one-off key the stranger made.
  const { key: key1 } = await deriveKeys(secret1);
  const phoneName = entryName(rootId, tail1, Phone.id);
  const phoneBody = JSON.parse(fromUtf8(fromBase64Url(JSON.parse(fromUtf8(await open(key1, phoneName, phoneEntry))).body)));
  const swappedBody = utf8(JSON.stringify({ ...phoneBody, agree: Stranger.agree, sign: Stranger.sign }));
  const swapped = await seal(key1, phoneName, utf8(JSON.stringify({
    body: toBase64Url(swappedBody), signature: b64(await sign((await generateSigningKey()).signingKey, concat(utf8(`entry\n${phoneName}\n`), swappedBody))),
  })));
  const entry = (name, d, bytes, sound) => ({ name, deviceId: d.id, bytes: b64(bytes), sound });
  const entries = [
    entry('the phone, invited by the laptop', Phone, phoneEntry, true),
    entry('the tablet, invited by the phone', Tablet, tabletEntry, true),
    entry('a stranger, vouching for itself', Stranger, strangerEntry, true),
    entry('a stranger, with an invitation the laptop made for another epoch', Stranger, staleInvite, true),
    entry('another device\'s keys under the laptop\'s id', Laptop, impostor, true),
    entry('the phone\'s entry with other keys, not signed by its invitation\'s key', Phone, swapped, false),
    entry('the phone\'s entry under the tablet\'s id', Tablet, phoneEntry, false),
    entry('altered', Phone, flipped(phoneEntry, -3), false),
    entry('junk', Phone, utf8('TDA and junk'), false),
  ];
  const resolved = (d, via) => ({ ...pub(d), listed: via === null, via: (via ?? []).map((v) => v.id) });
  const resolutions = [
    { name: 'no entries', entries: [], expect: [resolved(Laptop, null)] },
    { name: 'a chain of invitations, given out of order', entries: [1, 0], expect: [resolved(Laptop, null), resolved(Phone, [Laptop]), resolved(Tablet, [Phone, Laptop])] },
    { name: 'invited by a device with no entry itself', entries: [1], expect: [resolved(Laptop, null)] },
    { name: 'a device vouching for itself', entries: [0, 2], expect: [resolved(Laptop, null), resolved(Phone, [Laptop])] },
    { name: 'an invitation for another epoch', entries: [3], expect: [resolved(Laptop, null)] },
    { name: 'an entry for a device in the record changes nothing', entries: [0, 4], expect: [resolved(Laptop, null), resolved(Phone, [Laptop])] },
  ];

  // --- New storage credentials, passed on through the storage ---
  const credentialObject = async (n, contents) => {
    const name = `${rootId}/storage/${tail1}/${String(n).padStart(10, '0')}`;
    return { name, bytes: b64(await seal(key1, name, utf8(JSON.stringify(contents)))), secret: secret1, contents };
  };
  const credentials = [
    await credentialObject(1, { accessKeyId: 'new-access-key', secretAccessKey: 'new-secret-key' }),
    await credentialObject(2, { accessKeyId: 'new-access-key', secretAccessKey: 'new-secret-key', republish: true }),
  ];

  // --- Setup codes and recovery kits ---
  const storage = { endpoint: 'https://s3.example.com', region: 'eu-west-2', bucket: 'my-bucket', prefix: 'folder', accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secret/key+example', addressing: 'path' };
  const setup = { recoveryPublicKey: recovery.publicKey, epoch: tail1, secret: secret1, invite: phoneInvite };
  const code = encodeSetup({ storage, setup });
  const kit = encodeRecoveryKit({ storage, recovery });
  const wrapLines = (text) => text.replace(/(.{60})/g, '$1\n  ');
  const packed = (prefix, value) => prefix + toBase64Url(utf8(JSON.stringify(value)));
  const codes = {
    setup: [
      { name: 'good', text: code, storage, setup },
      { name: 'wrapped over lines when pasted', text: ` ${wrapLines(code)}\n`, storage, setup },
      { name: 'the older kind', text: packed('todo-alternative-sync-1.', { ...storage, secret: secret1 }), error: 'This setup code was made by an older version of the app, which this one cannot sync with. Update that device and set sync up again.' },
      { name: 'the kind with keys on P-256', text: code.replace('sync-3.', 'sync-2.'), error: 'This setup code was made by an older version of the app, which this one cannot sync with. Update that device and set sync up again.' },
      { name: 'a newer kind', text: code.replace('sync-3.', 'sync-4.'), error: 'This setup code was made by a newer version of the app. Update this device first.' },
      { name: 'a recovery kit', text: kit, error: 'That is a recovery kit, not a setup code. Use it under "Recover" instead.' },
      { name: 'something else', text: 'hello', error: 'That is not a setup code' },
      { name: 'cut short', text: code.slice(0, -30), error: 'The code is incomplete or damaged' },
      { name: 'no invitation', text: packed('todo-alternative-sync-3.', { storage, recoveryPublicKey: recovery.publicKey, epoch: tail1, secret: secret1 }), error: 'The code is incomplete or damaged' },
      { name: 'a secret of the wrong length', text: packed('todo-alternative-sync-3.', { storage, ...setup, secret: secret1.slice(4) }), error: 'The code is incomplete or damaged' },
      { name: 'no bucket', text: packed('todo-alternative-sync-3.', { storage: { ...storage, bucket: '' }, ...setup }), error: 'Enter the bucket name' },
    ],
    recoveryKit: [
      { name: 'good', text: kit, storage, recovery },
      { name: 'wrapped over lines when pasted', text: wrapLines(kit), storage, recovery },
      { name: 'a setup code', text: code, error: 'That is a setup code, not a recovery kit.' },
      { name: 'the older kind', text: kit.replace('recovery-2.', 'recovery-1.'), error: 'This recovery kit was made by an older version of the app, which this one cannot sync with. Set sync up again and keep the new recovery kit.' },
      { name: 'a newer kind', text: kit.replace('recovery-2.', 'recovery-3.'), error: 'This recovery kit was made by a newer version of the app. Update this device first.' },
      { name: 'something else', text: 'hello', error: 'That is not a recovery kit' },
      { name: 'cut short', text: kit.slice(0, -30), error: 'The code is incomplete or damaged' },
      { name: 'no unlock secret', text: packed('todo-alternative-recovery-2.', { storage, recovery: { signingKey: recovery.signingKey, publicKey: recovery.publicKey } }), error: 'The code is incomplete or damaged' },
    ],
  };

  // --- Rounds: what a device makes of the records it finds ---
  const at = (tail, secret, record, entryBytes = null) => ({ epoch: tail, secret, record: b64(record), entry: entryBytes && b64(entryBytes) });
  const bucket = (objects) => Object.fromEntries(Object.entries(objects).map(([name, bytes]) => [`${PREFIX}${rootId}/${name}`, b64(bytes)]));
  const e = (tail) => `epochs/${tail}`;
  const rounds = [
    { name: 'nothing new', device: 'Laptop', before: at(tail1, secret1, record1), bucket: bucket({ [e(tail1)]: record1 }), after: { epoch: tail1, secret: secret1, removed: false } },
    { name: 'a new epoch that includes the device', device: 'Laptop', before: at(tail1, secret1, record1), bucket: bucket({ [e(tail1)]: record1, [e(tail2)]: record2 }), after: { epoch: tail2, secret: secret2, removed: false } },
    {
      name: 'a device that joined by invitation, included in the new epoch', device: 'Phone', before: at(tail1, secret1, record1, phoneEntry),
      bucket: bucket({ [e(tail2)]: record2 }), after: { epoch: tail2, secret: secret2, removed: false },
    },
    {
      name: 'a new epoch that leaves the device out', device: 'Tablet', before: at(tail1, secret1, record1, tabletEntry),
      bucket: bucket({ [e(tail1)]: record1, [e(tail2)]: record2 }), error: 'removed', after: { epoch: tail1, secret: secret1, removed: true },
    },
    {
      name: 'two records with the same number: the greater name decides', device: 'Laptop', before: at(tail1, secret1, record1),
      bucket: bucket({ [e(tail2)]: record2, [e(tail2b)]: record2b }), after: { epoch: tail2b, secret: secret2b, removed: false },
    },
    {
      name: 'the same, for the device the greater name leaves out', device: 'Phone', before: at(tail1, secret1, record1, phoneEntry),
      bucket: bucket({ [e(tail2)]: record2, [e(tail2b)]: record2b }), error: 'removed', after: { epoch: tail1, secret: secret1, removed: true },
    },
    {
      name: 'a forged record with a higher number is passed over', device: 'Laptop', before: at(tail1, secret1, record1),
      bucket: bucket({ [e(tail1)]: record1, [e(tail2)]: record2, [e(tail3)]: forged }), after: { epoch: tail2, secret: secret2, removed: false },
    },
    {
      name: 'a genuine record from a newer version stops the device', device: 'Laptop', before: at(tail1, secret1, record1),
      bucket: bucket({ [e(tail2)]: record2, [e(tail3)]: newerRecord }), error: 'update', after: { epoch: tail1, secret: secret1, removed: false },
    },
    {
      name: 'an older record is not gone back to, and the current one and the entry are put back', device: 'Phone', before: at(tail2, secret2, record2),
      bucket: bucket({ [e(tail1)]: record1 }), after: { epoch: tail2, secret: secret2, removed: false }, written: bucket({ [e(tail2)]: record2 }),
    },
    {
      name: 'a deleted entry is put back', device: 'Phone', before: at(tail1, secret1, record1, phoneEntry),
      bucket: bucket({ [e(tail1)]: record1 }), after: { epoch: tail1, secret: secret1, removed: false }, written: bucket({ [`devices/${tail1}/${Phone.id}`]: phoneEntry }),
    },
  ];

  return {
    about: [
      'Test vectors for todo-alternative: device keys, the recovery key, epoch records, invitations and device entries, setup codes and recovery kits (docs/formats.md, section 13).',
      'These go one way. Signatures and wrapped secrets are random, so a port cannot reproduce the bytes here; it must read every case as given. They were made once by tools/make-device-vectors.mjs and are not made again unless a format changes.',
      'All keys, secrets, signatures and stored bytes are base64url without padding unless called hex. Private keys are PKCS #8; public keys are the 97-byte uncompressed point. The private keys here were made for these vectors and protect nothing.',
      'signatures: verify `signature` over `bytes` (hex) with `publicKey`; the result is `valid`. Never an error.',
      'wraps: unwrap `wrapped` with the named device\'s agreement key and `context`; the result is `secret`, or a failure where it is null. `steps` gives the values in between.',
      'recoveryWraps: the same with the recovery key\'s `unlock`.',
      'epochRecords: read `bytes` as the record named <rootId>/epochs/<tail> under recovery.publicKey. `expect` null: not a record, to be ignored. understood false: genuine but newer. Otherwise the ids of its devices in order, the names and dates opened from `info` with `secret`, and `secret` is what both each device\'s wrapped copy and the recovery copy unwrap to.',
      'entries: read `bytes` as the entry of `deviceId` in epoch `entryEpoch` with `entrySecret`; `sound` says whether it is a well-formed entry signed by the one-off key it names. Whether it counts is for resolutions.',
      'resolutions: with the first epoch record and the entries at the given indexes (in that order), the devices that belong, in order, each with how it is vouched for.',
      'credentials: `bytes` is a sealed object (section 6) named `name`, under the object key of `secret`; its plaintext is the JSON `contents`.',
      'codes: decode `text`; the result is `storage` and `setup` or `recovery`, or an error with this message. Encoding the result of a good case gives exactly its `text` (without the wrapping).',
      'rounds: a device (its keys under devices) holding `before` (its epoch, that epoch\'s secret and record, and its own entry if it joined by invitation) finds `bucket` (key to bytes; the folder is "folder") and syncs, with no tasks. `after` is the epoch and secret it then holds and whether it knows it has been removed; `error` is the reason the round fails with, if it does; `written` is what it must have put in the bucket.',
    ],
    prefix: PREFIX,
    recovery: { ...recovery, rootId },
    otherRecovery: { publicKey: other.publicKey, unlock: other.unlock },
    devices,
    signatures,
    wraps,
    recoveryWraps,
    epochRecords,
    entryEpoch: tail1,
    entrySecret: secret1,
    entries,
    resolutions,
    credentials,
    codes,
    rounds,
  };
}

// --- Checking: does this code read the vectors as they say? ---

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function messageOf(fn) {
  try {
    await fn();
    return null;
  } catch (err) {
    return err.message;
  }
}

// -> a list of the cases this code disagrees with; empty if none.
export async function problems(v) {
  const wrong = [];
  const check = (group, name, ok) => { if (!ok) wrong.push(`${group}: ${name}`); };
  const { recovery, devices } = v;
  const rootId = await rootIdOf(recovery.publicKey);
  check('recovery', 'root id', rootId === recovery.rootId);

  for (const s of v.signatures) {
    check('signatures', s.name, (await verify(s.publicKey, fromBase64Url(s.signature), Uint8Array.from(Buffer.from(s.bytes, 'hex')))) === s.valid);
  }
  const unwrapped = async (fn) => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof KeyError) return null;
      throw err;
    }
  };
  for (const w of v.wraps) {
    const device = await usable(devices[w.device]);
    check('wraps', w.name, (await unwrapped(() => unwrapSecret(device, w.context, w.wrapped))) === w.secret);
  }
  for (const w of v.recoveryWraps) check('recoveryWraps', w.name, (await unwrapped(() => unwrapForRecovery(w.unlock, w.context, w.wrapped))) === w.secret);

  let first = null;
  for (const r of v.epochRecords) {
    const record = await readEpochRecord({ rootId, tail: r.tail, recoveryPublicKey: recovery.publicKey, bytes: fromBase64Url(r.bytes) });
    if (r.expect === null || !r.expect.understood) {
      check('epochRecords', r.name, r.expect === null ? record === null : record?.understood === false && record.tail === r.tail);
      continue;
    }
    first ??= record;
    let ok = !!record?.understood && record.format === r.expect.format && same(Object.keys(record.devices), r.expect.devices);
    if (ok) {
      const name = epochName(rootId, r.tail);
      ok = same(await epochDeviceInfo({ rootId, record, secret: r.expect.secret }), r.expect.info)
        && (await unwrapForRecovery(recovery.unlock, `${name}/recovery`, record.recovery)) === r.expect.secret;
      for (const d of Object.values(devices)) {
        if (record.devices[d.id]) ok &&= (await unwrapSecret(await usable(d), `${name}/${d.id}`, record.devices[d.id].secret)) === r.expect.secret;
      }
    }
    check('epochRecords', r.name, ok);
  }

  const bodies = [];
  for (const e of v.entries) {
    const body = await readDeviceEntry({ rootId, tail: v.entryEpoch, deviceId: e.deviceId, secret: v.entrySecret, bytes: fromBase64Url(e.bytes) });
    bodies.push(body);
    check('entries', e.name, (body !== null) === e.sound);
  }
  const info = await epochDeviceInfo({ rootId, record: first, secret: v.entrySecret });
  for (const r of v.resolutions) {
    const got = await resolveDevices({ rootId, record: first, info, entries: r.entries.map((i) => bodies[i]) });
    check('resolutions', r.name, same(got, r.expect));
  }

  for (const c of v.credentials) {
    const { key } = await deriveKeys(c.secret);
    check('credentials', c.name, same(JSON.parse(fromUtf8(await open(key, c.name, fromBase64Url(c.bytes)))), c.contents));
  }

  for (const c of v.codes.setup) {
    if (c.error) check('codes.setup', c.name, (await messageOf(() => decodeSetup(c.text))) === c.error);
    else check('codes.setup', c.name, same(decodeSetup(c.text), { storage: c.storage, setup: c.setup }) && encodeSetup(decodeSetup(c.text)) === c.text.replace(/\s+/g, ''));
  }
  for (const c of v.codes.recoveryKit) {
    if (c.error) check('codes.recoveryKit', c.name, (await messageOf(() => decodeRecoveryKit(c.text))) === c.error);
    else check('codes.recoveryKit', c.name, same(decodeRecoveryKit(c.text), { storage: c.storage, recovery: c.recovery }) && encodeRecoveryKit(decodeRecoveryKit(c.text)) === c.text.replace(/\s+/g, ''));
  }

  for (const r of v.rounds) {
    const d = devices[r.device];
    const backend = new MemoryBackend();
    await backend.setMeta('deviceId', d.id);
    const store = await TodoStore.open({ backend, now: () => NOW });
    await store.replica.setMeta('sync.device', {
      rootId, recoveryPublicKey: recovery.publicKey, name: d.name, keys: await usable(d),
      epoch: { tail: r.before.epoch, secret: r.before.secret, bytes: r.before.record }, entry: r.before.entry, removed: null,
    });
    const objects = new MemoryObjectStore();
    for (const [key, bytes] of Object.entries(r.bucket)) objects.objects.set(key, fromBase64Url(bytes));
    const sync = new DeviceSync({ replica: store.replica, objects, prefix: v.prefix, where: 'vectors', now: () => NOW });
    let error = null;
    try {
      await sync.sync();
    } catch (err) {
      if (!(err instanceof MembershipError)) throw err;
      error = err.reason;
    }
    const state = await store.replica.getMeta('sync.device');
    const after = { epoch: state.epoch.tail, secret: state.epoch.secret, removed: !!state.removed };
    const written = Object.entries(r.written ?? {}).every(([key, bytes]) => objects.objects.has(key) && b64(objects.objects.get(key)) === bytes);
    check('rounds', r.name, error === (r.error ?? null) && same(after, r.after) && written);
  }
  return wrong;
}

export const serialize = (value) => `${JSON.stringify(value, null, 2)}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  const vectors = check ? JSON.parse(await readFile(file, 'utf8')) : await build();
  const wrong = await problems(vectors);
  if (wrong.length) {
    console.error(`This code does not agree with ${check ? 'vectors/devices.json' : 'the vectors it has just made'}:\n  ${wrong.join('\n  ')}`);
    process.exit(1);
  }
  if (!check) await writeFile(file, serialize(vectors));
}
