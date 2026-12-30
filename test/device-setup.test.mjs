// Setup codes and recovery kits as text, passing on new storage credentials,
// and junk that claims to be from a newer version.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MemoryObjectStore, S3Error, MembershipError, createDeviceSync, decodeSetup, decodeRecoveryKit, generateSecret, deriveKeys,
} from '../src/index.js';
import { utf8, toBase64Url } from '../src/bytes.js';
import { TodoStore, MemoryBackend, INBOX } from './vendor/store-js/index.js';
import { contents, settle } from './helpers.mjs';

const OLD = { accessKeyId: 'old-key', secretAccessKey: 'old-secret' };
const NEW = { accessKeyId: 'new-key', secretAccessKey: 'new-secret' };
const STORAGE = { endpoint: 'https://storage.test', region: 'eu-west-1', bucket: 'bucket', prefix: 'user', addressing: 'virtual', ...OLD };
const titles = (d) => d.store.tasksIn(INBOX).open.map((t) => t.title).sort();
const state = (d) => d.store.replica.getMeta('sync.device');

// One bucket, reached with whichever credentials the provider still accepts.
function provider() {
  const objects = new MemoryObjectStore();
  const accepted = new Set([JSON.stringify(OLD)]);
  const used = [];
  const connect = (credentials) => {
    const as = JSON.stringify(credentials);
    const guard = (fn) => async (...args) => {
      used.push(credentials.accessKeyId);
      if (!accepted.has(as)) throw new S3Error(403, 'InvalidAccessKeyId', 'The access key is not valid');
      return fn(...args);
    };
    return { put: guard(objects.put.bind(objects)), get: guard(objects.get.bind(objects)), delete: guard(objects.delete.bind(objects)), list: guard(objects.list.bind(objects)) };
  };
  return { objects, accepted, used, connect, clock: { t: Date.UTC(2026, 11, 3, 9) } };
}

async function makeDevice(p, name, storage = STORAGE) {
  const store = await TodoStore.open({ backend: new MemoryBackend(), now: () => p.clock.t++ });
  const device = createDeviceSync({ replica: store.replica, storage, connect: p.connect, now: () => p.clock.t });
  return { store, device, name, id: store.replica.deviceId, sync: () => device.sync() };
}

async function household(names) {
  const p = provider();
  const devices = [];
  let kit;
  for (const name of names) {
    const d = await makeDevice(p, name);
    if (!devices.length) kit = await d.device.recoveryKit(await d.device.setUp({ name }));
    else await d.device.join(decodeSetup(await devices[0].device.setupCode()).setup, { name });
    d.store.addTask({ title: `from ${name}` });
    devices.push(d);
  }
  await settle(devices);
  return { ...p, devices, kit };
}

test('a setup code carries the storage and an invitation to another device', async () => {
  const { devices: [phone], kit, ...p } = await household(['Phone']);
  const code = await phone.device.setupCode();
  assert.match(code, /^todo-alternative-sync-3\.[A-Za-z0-9_-]+$/);
  const { storage, setup } = decodeSetup(`  ${code.slice(0, 50)}\n${code.slice(50)} `);
  assert.deepEqual(storage, { endpoint: 'https://storage.test', region: 'eu-west-1', bucket: 'bucket', prefix: 'user', accessKeyId: 'old-key', secretAccessKey: 'old-secret', addressing: 'virtual' });
  assert.deepEqual(Object.keys(setup), ['recoveryPublicKey', 'epoch', 'secret', 'invite']);
  assert.notEqual(await phone.device.setupCode(), code, 'each code is for one device');

  const laptop = await makeDevice(p, 'Laptop', storage);
  await laptop.device.join(setup, { name: 'Laptop' });
  await settle([phone, laptop]);
  assert.equal(contents(phone), contents(laptop));
  assert.deepEqual((await phone.device.devices()).map((d) => d.name), ['Phone', 'Laptop']);

  assert.throws(() => decodeSetup('hello'), /not a setup code/);
  assert.throws(() => decodeSetup(code.slice(0, -7)), /incomplete or damaged/);
  assert.throws(() => decodeSetup(code.replace('sync-3.', 'sync-4.')), /newer version/);
  assert.throws(() => decodeSetup(kit), /recovery kit, not a setup code/);
  const old = `todo-alternative-sync-1.${toBase64Url(utf8(JSON.stringify({ ...STORAGE, secret: generateSecret() })))}`;
  assert.throws(() => decodeSetup(old), /older version/);
  assert.throws(() => decodeSetup(code.replace('sync-3.', 'sync-2.')), /older version/, 'from when the keys were on P-256');
  assert.throws(() => decodeSetup(kit.replace('recovery-2.', 'recovery-1.')), /recovery kit, not a setup code/);
  const without = (field) => `todo-alternative-sync-3.${toBase64Url(utf8(JSON.stringify({ storage, ...setup, [field]: undefined })))}`;
  for (const field of ['recoveryPublicKey', 'epoch', 'secret', 'invite']) assert.throws(() => decodeSetup(without(field)), /incomplete or damaged/, field);
  assert.throws(() => decodeSetup(`todo-alternative-sync-3.${toBase64Url(utf8(JSON.stringify({ storage: { ...storage, bucket: '' }, ...setup })))}`), /bucket/);
});

test('a recovery kit gets back in on a new device', async () => {
  const { devices: [phone], kit, ...p } = await household(['Phone']);
  assert.match(kit, /^todo-alternative-recovery-2\.[A-Za-z0-9_-]+$/);
  const { storage, recovery } = decodeRecoveryKit(` ${kit}\n`);
  assert.equal(storage.bucket, 'bucket');
  assert.deepEqual(Object.keys(recovery), ['signingKey', 'publicKey', 'unlock']);
  const fresh = await makeDevice(p, 'New', storage);
  await fresh.device.replaceSecret({ recovery, name: 'New' });
  assert.equal(contents(fresh), contents(phone));

  assert.throws(() => decodeRecoveryKit('hello'), /not a recovery kit/);
  const code = await phone.device.setupCode();
  assert.throws(() => decodeRecoveryKit(code), /setup code, not a recovery kit/);
  assert.throws(() => decodeRecoveryKit(kit.replace('recovery-2.', 'recovery-3.')), /newer version/);
  assert.throws(() => decodeRecoveryKit(kit.replace('recovery-2.', 'recovery-1.')), /older version/, 'from when the keys were on P-256');
  assert.throws(() => decodeRecoveryKit(kit.slice(0, -5)), /incomplete or damaged/);
  assert.throws(() => decodeRecoveryKit(`todo-alternative-recovery-2.${toBase64Url(utf8(JSON.stringify({ storage, recovery: { ...recovery, unlock: '' } })))}`), /incomplete or damaged/);
});

test('rotation confirmations require a completed sync and the right device signature', async () => {
  const { objects, accepted, devices: [phone, laptop, tablet], kit } = await household(['Phone', 'Laptop', 'Tablet']);
  const { recovery } = decodeRecoveryKit(kit);
  const progress = async () => Object.fromEntries((await phone.device.devices()).map(d => [d.name, d.rotation]));
  await phone.device.replaceSecret({ recovery, keep: [laptop.id] });
  await phone.sync();
  assert.deepEqual(await progress(), { Phone: 'vault', Laptop: 'pending' });
  await laptop.sync();
  assert.deepEqual(await progress(), { Phone: 'vault', Laptop: 'vault' });

  accepted.add(JSON.stringify(NEW));
  await phone.device.changeCredentials(NEW);
  await phone.sync();
  assert.deepEqual(await progress(), { Phone: 'storage', Laptop: 'vault' });
  const receipt = [...objects.objects.keys()].find(k => k.includes('/confirm/') && k.endsWith('/1/' + phone.id));
  const forged = receipt.replace(phone.id, laptop.id);
  await objects.put(forged, await objects.get(receipt));
  assert.equal((await progress()).Laptop, 'vault');
  await objects.delete(forged);
  await laptop.sync();
  assert.equal((await progress()).Laptop, 'storage');

  const next = { ...NEW, accessKeyId: 'another-key' };
  accepted.add(JSON.stringify(next));
  await phone.device.changeCredentials(next);
  assert.deepEqual(await progress(), { Phone: 'vault', Laptop: 'vault' });
  await phone.sync();
  await laptop.sync();
  assert.deepEqual(await progress(), { Phone: 'storage', Laptop: 'storage' });
});

test('new storage credentials are passed on to the other devices', async () => {
  const { objects, accepted, used, devices: [phone, laptop, tablet], kit, ...p } = await household(['Phone', 'Laptop', 'Tablet']);
  const { recovery } = decodeRecoveryKit(kit);
  // The tablet is lost and removed. Then the user makes a new access key.
  await phone.device.replaceSecret({ recovery, keep: [laptop.id] });
  await laptop.sync();

  await assert.rejects(phone.device.changeCredentials(NEW), (err) => err instanceof S3Error && err.status === 403, 'the provider does not know them yet');
  await assert.rejects(phone.device.changeCredentials({ accessKeyId: ' ', secretAccessKey: 'x' }), TypeError);
  assert.equal((await state(phone)).credentials ?? null, null);
  accepted.add(JSON.stringify(NEW));
  await phone.device.changeCredentials(NEW);

  used.length = 0;
  phone.store.addTask({ title: 'after the change' });
  await phone.sync();
  assert.deepEqual([...new Set(used)].sort(), ['new-key', 'old-key'], 'the new key, and one try of the old to see whether it is still there');
  assert.equal(used.filter((k) => k === 'old-key').length, 1);
  assert.equal((await phone.device.status()).oldCredentialsWork, true);
  used.length = 0;
  await laptop.sync();
  assert.equal(used.at(-1), 'new-key', 'the laptop took them up in one round');
  assert.ok(titles(laptop).includes('after the change'));
  assert.deepEqual((await state(laptop)).credentials, NEW);
  assert.deepEqual((await state(laptop)).superseded, [OLD]);

  // The old key is deleted at the provider. Those two carry on; a setup
  // code and a recovery kit made now carry the new key.
  // Until then the tablet can still do damage: it deletes what the phone
  // has written and the laptop has not yet read.
  phone.store.addTask({ title: 'deleted by the tablet before the laptop saw it' });
  await phone.sync();
  const newest = [...objects.objects.keys()].filter((k) => k.includes(`/${phone.id}/`)).sort().at(-1);
  objects.objects.delete(newest);
  await settle([phone, laptop]);
  assert.ok(!titles(laptop).includes('deleted by the tablet before the laptop saw it'), 'and nothing can tell');

  // It also overwrites the epoch record with junk, which looks no different
  // in a listing, so that nobody new could join.
  const recordKey = [...objects.objects.keys()].find((k) => k.includes('/epochs/'));
  const record = objects.objects.get(recordKey);
  objects.objects.set(recordKey, utf8('TDE junk'));
  await settle([phone, laptop]);
  assert.deepEqual(objects.objects.get(recordKey), utf8('TDE junk'));

  accepted.delete(JSON.stringify(OLD));
  laptop.store.addTask({ title: 'with the old key gone' });
  // Each device finds the old key refused, and uploads everything again.
  await settle([phone, laptop]);
  assert.equal(contents(phone), contents(laptop));
  assert.ok(titles(laptop).includes('deleted by the tablet before the laptop saw it'), 'the damage is made good');
  assert.deepEqual(objects.objects.get(recordKey), record, 'and the epoch record written again');
  for (const d of [phone, laptop]) {
    assert.deepEqual((await state(d)).superseded, []);
    assert.equal((await d.device.status()).oldCredentialsWork, false);
  }
  used.length = 0;
  await phone.sync();
  assert.deepEqual([...new Set(used)], ['new-key'], 'and stops trying the old one');
  const { storage, setup } = decodeSetup(await laptop.device.setupCode());
  assert.equal(storage.accessKeyId, 'new-key');
  assert.equal(decodeRecoveryKit(await phone.device.recoveryKit(recovery)).storage.secretAccessKey, 'new-secret');
  const another = await makeDevice(p, 'Another', storage);
  await another.device.join(setup, { name: 'Another' });
  await settle([phone, laptop, another]);
  assert.equal(contents(another), contents(phone));

  // The removed tablet is now shut out of the storage too, and what was
  // passed on was sealed under a secret it never had.
  await assert.rejects(tablet.sync(), (err) => err instanceof S3Error && err.status === 403);
  const old = await deriveKeys((await state(tablet)).epoch.secret);
  const { open } = await import('../src/crypto.js');
  const passedOn = [...objects.objects.keys()].filter((k) => k.includes('/storage/'));
  assert.ok(passedOn.length >= 2, 'the new key, and word that the old one is gone');
  for (const key of passedOn) {
    await assert.rejects(open(old.key, key.slice('user/'.length), objects.objects.get(key)));
    assert.ok(!Buffer.from(objects.objects.get(key)).toString('latin1').includes('new-secret'));
  }

  // They survive the next replacement of the secret, and the old object goes.
  await phone.device.replaceSecret({ recovery, keep: [laptop.id, another.id] });
  await settle([phone, laptop, another]);
  assert.deepEqual((await state(laptop)).credentials, NEW);
  assert.deepEqual([...objects.objects.keys()].filter((k) => k.includes('/storage/')), []);
});

test('credentials that do not work, or are not from a device that belongs, are not taken up', async () => {
  const { objects, accepted, devices: [phone, laptop] } = await household(['Phone', 'Laptop']);
  const s = await state(phone);
  const { seal } = await import('../src/crypto.js');
  const { key } = await deriveKeys(s.epoch.secret);
  const put = async (n, body, sealKey = key) => {
    const name = `${s.rootId}/storage/${s.epoch.tail}/${String(n).padStart(10, '0')}`;
    objects.objects.set(`user/${name}`, await seal(sealKey, name, utf8(body)));
  };
  // From a device that belongs, but the provider refuses them.
  await put(1, JSON.stringify({ accessKeyId: 'bogus', secretAccessKey: 'bogus' }));
  laptop.store.addTask({ title: 'not led astray' });
  await settle([laptop, phone]);
  assert.ok(titles(phone).includes('not led astray'));
  for (const d of [phone, laptop]) assert.equal((await state(d)).credentials ?? null, null);
  // Junk with higher numbers.
  await put(2, 'not json');
  await put(3, JSON.stringify(NEW), (await deriveKeys(generateSecret())).key);
  accepted.add(JSON.stringify(NEW));
  laptop.store.addTask({ title: 'still syncing' });
  await settle([laptop, phone]);
  assert.ok(titles(phone).includes('still syncing'));
  for (const d of [phone, laptop]) assert.equal((await state(d)).credentials ?? null, null);

  // A genuine change made afterwards is still noticed.
  await phone.device.changeCredentials(NEW);
  await laptop.sync();
  assert.deepEqual((await state(laptop)).credentials, NEW);
});

test('junk that claims to be from a newer version does not hold a device up', async () => {
  const { objects, devices: [phone, laptop] } = await household(['Phone', 'Laptop']);
  const { vaultId } = await deriveKeys((await state(phone)).epoch.secret);
  // Anyone with the storage credentials can write this into the phone's folder.
  const junk = `user/${vaultId}/${phone.id}/0000000050`;
  objects.objects.set(junk, Uint8Array.of(0x54, 0x44, 0x41, 9, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20));
  assert.deepEqual((await laptop.sync()).warnings, []);
  // What the phone writes afterwards is past the junk, and still arrives.
  const s = await phone.store.replica.getMeta('sync.state');
  s.targets[s.current].seq = 60;
  await phone.store.replica.setMeta('sync.state', s);
  phone.store.addTask({ title: 'written after the junk' });
  await phone.sync();
  const result = await laptop.sync();
  assert.deepEqual([result.pulled, result.warnings], [1, []]);
  assert.ok(titles(laptop).includes('written after the junk'));
});

test('a device that is not set up says so, whatever is asked of it', async () => {
  const p = provider();
  const d = await makeDevice(p, 'D');
  for (const call of [() => d.sync(), () => d.device.setupCode(), () => d.device.devices(), () => d.device.changeCredentials(NEW)]) {
    await assert.rejects(call(), (err) => err instanceof MembershipError && err.reason === 'not-set-up');
  }
});

test('a device locked out of the storage gets back in with a setup code, keeping its place', async () => {
  const { accepted, devices: [phone, laptop, tablet], kit, ...p } = await household(['Phone', 'Laptop', 'Tablet']);
  const { recovery } = decodeRecoveryKit(kit);
  // Everyone is listed in a record signed by the recovery key.
  await phone.device.replaceSecret({ recovery, keep: [laptop.id, tablet.id] });
  await settle([phone, laptop, tablet]);
  // The key is changed, and the old one deleted before the tablet synced.
  accepted.add(JSON.stringify(NEW));
  await phone.device.changeCredentials(NEW);
  await laptop.sync();
  accepted.delete(JSON.stringify(OLD));
  tablet.store.addTask({ title: 'written while locked out' });
  await assert.rejects(tablet.sync(), (err) => err instanceof S3Error && err.status === 403);

  const before = await state(tablet);
  const { storage, setup } = decodeSetup(await phone.device.setupCode());
  const again = { ...tablet, device: createDeviceSync({ replica: tablet.store.replica, storage, connect: p.connect, now: () => p.clock.t }) };
  again.sync = () => again.device.sync();
  await again.device.join(setup, { name: 'Tablet' });
  const after = await state(tablet);
  assert.equal(after.keys.agree, before.keys.agree, 'the same keys');
  assert.equal(after.entry, null, 'and no new entry: it is still in the signed record');
  await settle([phone, laptop, again]);
  assert.equal(contents(again), contents(phone));
  assert.ok(titles(phone).includes('written while locked out'));
  assert.deepEqual((await phone.device.devices()).map((d) => [d.name, d.listed]), [['Phone', true], ['Laptop', true], ['Tablet', true]]);
});

test('passed-on credentials deleted from the storage are put back', async () => {
  const { objects, accepted, devices: [phone, laptop, tablet] } = await household(['Phone', 'Laptop', 'Tablet']);
  accepted.add(JSON.stringify(NEW));
  await phone.device.changeCredentials(NEW);
  await laptop.sync();
  const key = [...objects.objects.keys()].find((k) => k.includes('/storage/'));
  objects.objects.delete(key);
  await laptop.sync();
  assert.ok(objects.objects.has(key));
  await tablet.sync();
  assert.deepEqual((await state(tablet)).credentials, NEW);
});

test('a device set up when the keys were on P-256 is as if never set up', async () => {
  const p = provider();
  const phone = await makeDevice(p, 'Phone');
  const p256 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const recoveryPublicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', p256.publicKey)));
  await phone.store.replica.setMeta('sync.device', { rootId: '0'.repeat(32), recoveryPublicKey, name: 'Phone', epoch: { tail: '0000000001-00000000000000aa', secret: generateSecret(), bytes: '' } });

  assert.equal((await phone.device.status()).setUp, false);
  await assert.rejects(phone.sync(), (err) => err instanceof MembershipError && err.reason === 'not-set-up');
  // Setting up afresh replaces what was there.
  await phone.device.setUp({ name: 'Phone' });
  assert.equal((await phone.device.status()).setUp, true);
  await phone.sync();
});
