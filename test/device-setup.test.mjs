// Setup codes and recovery kits as text, passing on new storage credentials,
// and junk that claims to be from a newer version.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MemoryObjectStore, S3Error, MembershipError, createDeviceSync, decodeSetup, decodeRecoveryKit, encodeSetupCode, generateSecret, deriveKeys,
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
  assert.match(code, /^todo-alternative-sync-2\.[A-Za-z0-9_-]+$/);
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
  assert.throws(() => decodeSetup(code.replace('sync-2.', 'sync-3.')), /newer version/);
  assert.throws(() => decodeSetup(kit), /recovery kit, not a setup code/);
  const old = encodeSetupCode({ ...STORAGE, secret: generateSecret() });
  assert.throws(() => decodeSetup(old), /older version/);
  const without = (field) => `todo-alternative-sync-2.${toBase64Url(utf8(JSON.stringify({ storage, ...setup, [field]: undefined })))}`;
  for (const field of ['recoveryPublicKey', 'epoch', 'secret', 'invite']) assert.throws(() => decodeSetup(without(field)), /incomplete or damaged/, field);
  assert.throws(() => decodeSetup(`todo-alternative-sync-2.${toBase64Url(utf8(JSON.stringify({ storage: { ...storage, bucket: '' }, ...setup })))}`), /bucket/);
});

test('a recovery kit gets back in on a new device', async () => {
  const { devices: [phone], kit, ...p } = await household(['Phone']);
  assert.match(kit, /^todo-alternative-recovery-1\.[A-Za-z0-9_-]+$/);
  const { storage, recovery } = decodeRecoveryKit(` ${kit}\n`);
  assert.equal(storage.bucket, 'bucket');
  assert.deepEqual(Object.keys(recovery), ['signingKey', 'publicKey', 'unlock']);
  const fresh = await makeDevice(p, 'New', storage);
  await fresh.device.replaceSecret({ recovery, name: 'New' });
  assert.equal(contents(fresh), contents(phone));

  assert.throws(() => decodeRecoveryKit('hello'), /not a recovery kit/);
  const code = await phone.device.setupCode();
  assert.throws(() => decodeRecoveryKit(code), /setup code, not a recovery kit/);
  assert.throws(() => decodeRecoveryKit(kit.replace('recovery-1.', 'recovery-2.')), /newer version/);
  assert.throws(() => decodeRecoveryKit(kit.slice(0, -5)), /incomplete or damaged/);
  assert.throws(() => decodeRecoveryKit(`todo-alternative-recovery-1.${toBase64Url(utf8(JSON.stringify({ storage, recovery: { ...recovery, unlock: '' } })))}`), /incomplete or damaged/);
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
  assert.deepEqual([...new Set(used)], ['new-key']);
  used.length = 0;
  await laptop.sync();
  assert.equal(used.at(-1), 'new-key', 'the laptop took them up in one round');
  assert.ok(titles(laptop).includes('after the change'));
  assert.deepEqual((await state(laptop)).credentials, NEW);

  // The old key is deleted at the provider. Those two carry on; a setup
  // code and a recovery kit made now carry the new key.
  accepted.delete(JSON.stringify(OLD));
  laptop.store.addTask({ title: 'with the old key gone' });
  await settle([phone, laptop]);
  assert.equal(contents(phone), contents(laptop));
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
  assert.equal(passedOn.length, 1);
  await assert.rejects(open(old.key, passedOn[0].slice('user/'.length), objects.objects.get(passedOn[0])));
  assert.ok(!Buffer.from(objects.objects.get(passedOn[0])).toString('latin1').includes('new-secret'));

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
