import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryObjectStore, DeviceSync, MembershipError, deriveKeys } from '../src/index.js';
import { makeEpochRecord, makeInvite, makeDeviceEntry, readEpochRecord, newEpochTail, epochName, entryName } from '../src/epochs.js';
import { generateRecoveryKey, rootId as rootIdOf, sign } from '../src/keys.js';
import { generateSecret, seal, open } from '../src/crypto.js';
import { fromBase64Url, toBase64Url, utf8, fromUtf8 } from '../src/bytes.js';
import { TodoStore, MemoryBackend, INBOX } from './vendor/store-js/index.js';
import { contents, createEngine, settle } from './helpers.mjs';

const PREFIX = 'user/';
const titles = (d) => d.store.tasksIn(INBOX).open.map((t) => t.title).sort();
const because = (reason) => (err) => err instanceof MembershipError && err.reason === reason;
const state = (d) => d.store.replica.getMeta('sync.device');
const under = (objects, prefix) => [...objects.objects.keys()].filter((k) => k.startsWith(prefix));

async function makeDevice({ objects, clock, name, ...options }) {
  const store = await TodoStore.open({ backend: new MemoryBackend(), now: () => clock.t++ });
  const device = new DeviceSync({ replica: store.replica, objects, prefix: PREFIX, where: 'https://storage.test/bucket/user/', now: () => clock.t, ...options });
  return { store, device, name, id: store.replica.deviceId, sync: () => device.sync() };
}

// A set of devices that sync: the first sets up, the rest join it.
async function household(names, options = {}) {
  const objects = options.objects ?? new MemoryObjectStore();
  const clock = { t: Date.UTC(2026, 11, 2, 9) };
  const devices = [];
  let recovery;
  for (const name of names) {
    const d = await makeDevice({ objects, clock, name });
    if (!devices.length) recovery = await d.device.setUp({ name });
    else await d.device.join(await devices[0].device.invite(), { name });
    d.store.addTask({ title: `from ${name}` });
    devices.push(d);
  }
  await settle(devices);
  return { objects, clock, recovery, devices, rootId: await rootIdOf(recovery.publicKey) };
}

const vaultOf = async (d) => `${PREFIX}${(await deriveKeys((await state(d)).epoch.secret)).vaultId}/`;

test('devices set up, join with an invitation, and sync', async () => {
  const { objects, devices: [phone, laptop], rootId, recovery } = await household(['Phone', 'Laptop']);
  assert.equal(contents(phone), contents(laptop));
  assert.deepEqual(titles(laptop), ['from Laptop', 'from Phone']);
  assert.deepEqual(await phone.device.status(), { setUp: true, removed: false, epoch: 1, deviceId: phone.id, name: 'Phone', oldCredentialsWork: false });

  assert.deepEqual(Object.keys(recovery).sort(), ['publicKey', 'signingKey', 'unlock']);
  const stored = JSON.stringify(await state(phone));
  assert.ok(!stored.includes(recovery.signingKey) && !stored.includes(recovery.unlock), 'the recovery key is not kept on the device');

  const seen = await laptop.device.devices();
  assert.deepEqual(seen.map((d) => [d.name, d.listed, d.via, d.self]), [['Phone', true, [], false], ['Laptop', false, [phone.id], true]]);
  assert.deepEqual((await phone.device.devices()).map((d) => d.id), [phone.id, laptop.id]);

  // In the storage: one epoch record, the laptop's entry, and the vault. No names.
  const vault = await vaultOf(phone);
  for (const [key, bytes] of objects.objects) {
    assert.ok(key.startsWith(vault) || key.startsWith(`${PREFIX}${rootId}/`), key);
    const text = Buffer.from(bytes).toString('latin1');
    for (const word of ['Phone', 'Laptop', 'from']) assert.ok(!text.includes(word), `${word} is not visible in ${key}`);
  }
  assert.equal(under(objects, `${PREFIX}${rootId}/epochs/`).length, 1);
  assert.deepEqual(under(objects, `${PREFIX}${rootId}/devices/`).map((k) => k.split('/').pop()), [laptop.id]);
});

test('a round with nothing to do costs one listing more than the engine, and writes nothing', async () => {
  const { objects, devices: [a] } = await household(['A', 'B', 'C']);
  const before = [...objects.objects.keys()];
  objects.requests = 0;
  assert.deepEqual(await a.sync(), { pulled: 0, pushed: 0, compacted: false, warnings: [], epoch: 1 });
  assert.equal(objects.requests, 4, 'the root, the device folders, and one per other device');
  assert.deepEqual([...objects.objects.keys()], before);
});

test('a device that has not been set up, or has a bad setup code, is told so', async () => {
  const { objects, clock, devices: [a] } = await household(['A']);
  const b = await makeDevice({ objects, clock, name: 'B' });
  await assert.rejects(b.sync(), because('not-set-up'));
  await assert.rejects(b.device.invite(), because('not-set-up'));
  const setup = await a.device.invite();
  await assert.rejects(b.device.join({ ...setup, secret: 'short' }), because('setup'));
  await assert.rejects(b.device.join({ ...setup, epoch: 'nope' }), because('setup'));
  await assert.rejects(b.device.join({ ...setup, recoveryPublicKey: 'nope' }), because('setup'));
  await assert.rejects(b.device.join({ ...setup, invite: { ...setup.invite, signingKey: 'nope' } }), because('setup'));
  await assert.rejects(b.device.join({ ...setup, epoch: newEpochTail(1) }), because('setup'), 'no such epoch');
  await assert.rejects(b.device.join({ ...setup, recoveryPublicKey: (await generateRecoveryKey()).publicKey }), because('setup'), 'another recovery key');
  assert.equal((await b.device.status()).setUp, false);
  await b.device.join(setup, { name: 'B' });
  await settle([a, b]);
  assert.equal(contents(a), contents(b));
});

test('removing a device: the rest move to a new vault, and it is shut out', async () => {
  const { objects, recovery, rootId, devices: [phone, laptop, tablet] } = await household(['Phone', 'Laptop', 'Tablet']);
  const oldVault = await vaultOf(phone);
  const oldSecret = (await state(tablet)).epoch.secret;
  laptop.store.addTask({ title: 'laptop, not yet synced' });

  // The tablet is lost. From the phone, with the recovery key:
  const done = await phone.device.replaceSecret({ recovery, keep: [laptop.id] });
  assert.deepEqual(done, { epoch: 2, kept: [phone.id, laptop.id], dropped: [tablet.id], warnings: [] });
  assert.deepEqual(under(objects, oldVault), [], 'the old vault is deleted');
  assert.equal(under(objects, `${PREFIX}${rootId}/epochs/`).length, 1, 'and the old record');
  assert.deepEqual(under(objects, `${PREFIX}${rootId}/devices/`), [], 'and the old entries');
  const newVault = await vaultOf(phone);
  assert.notEqual(newVault, oldVault);

  // The laptop follows without being told, and loses nothing.
  assert.equal((await laptop.sync()).epoch, 2);
  phone.store.addTask({ title: 'after the removal' });
  await settle([phone, laptop]);
  assert.equal(contents(phone), contents(laptop));
  assert.ok(titles(phone).includes('laptop, not yet synced') && titles(laptop).includes('after the removal'));
  assert.equal(await vaultOf(laptop), newVault);
  assert.deepEqual((await laptop.device.devices()).map((d) => [d.name, d.listed]), [['Phone', true], ['Laptop', true]]);

  // The tablet is told, keeps its data, and gets nothing more.
  tablet.store.addTask({ title: 'written by whoever has the tablet' });
  await assert.rejects(tablet.sync(), because('removed'));
  await assert.rejects(tablet.sync(), because('removed'));
  await assert.rejects(tablet.device.invite(), because('removed'));
  assert.equal((await tablet.device.status()).removed, true);
  assert.ok(titles(tablet).includes('from Phone') && !titles(tablet).includes('after the removal'));
  assert.equal((await state(tablet)).epoch.secret, oldSecret, 'it never held the new secret');
  const record = await readEpochRecord({
    rootId, tail: (await state(phone)).epoch.tail, recoveryPublicKey: recovery.publicKey, bytes: objects.objects.get(under(objects, `${PREFIX}${rootId}/epochs/`)[0]),
  });
  assert.deepEqual(Object.keys(record.devices).sort(), [phone.id, laptop.id].sort());
  await settle([phone, laptop]);
  assert.ok(!titles(phone).includes('written by whoever has the tablet'));
});

test('what a removed device writes to the old vault afterwards reaches nobody', async () => {
  const { objects, recovery, devices: [phone, laptop, tablet] } = await household(['Phone', 'Laptop', 'Tablet']);
  // Someone with the tablet's storage: its secret, its keys, the bucket.
  const thief = (await state(tablet)).epoch.secret;
  await phone.device.replaceSecret({ recovery, keep: [laptop.id] });
  // The laptop has not synced since. The thief writes to the old vault first,
  // using the engine directly, as a patched app would.
  tablet.store.addTask({ title: 'planted' });
  const engine = await createEngine({
    replica: tablet.store.replica, objects, config: { endpoint: 'https://storage.test', bucket: 'bucket', prefix: 'user', accessKeyId: 'a', secretAccessKey: 's', secret: thief },
  });
  await engine.sync();
  await settle([laptop, phone]);
  assert.ok(!titles(laptop).includes('planted') && !titles(phone).includes('planted'));
  assert.equal(contents(phone), contents(laptop));
});

test('a device added by a device that is not kept cannot be kept', async () => {
  // The phone set sync up and invited the others. The phone is lost.
  const { clock, recovery, devices: [phone, laptop, tablet] } = await household(['Phone', 'Laptop', 'Tablet']);
  await assert.rejects(laptop.device.replaceSecret({ recovery, keep: [tablet.id] }), (err) => because('devices')(err) && /Tablet/.test(err.message));
  assert.equal((await laptop.device.status()).epoch, 1, 'nothing was changed');
  await assert.rejects(laptop.device.replaceSecret({ recovery, keep: ['00000000-0000-4000-8000-000000000000'] }), because('devices'));

  const done = await laptop.device.replaceSecret({ recovery });
  assert.deepEqual([done.kept, done.dropped.sort()], [[laptop.id], [phone.id, tablet.id].sort()]);
  await assert.rejects(phone.sync(), because('removed'));
  await assert.rejects(tablet.sync(), because('removed'));

  // The tablet is added again with a new setup code, and what it wrote while
  // shut out arrives.
  tablet.store.addTask({ title: 'written while shut out' });
  clock.t += 1000;
  await tablet.device.join(await laptop.device.invite(), { name: 'Tablet' });
  await settle([laptop, tablet]);
  assert.equal(contents(laptop), contents(tablet));
  assert.ok(titles(laptop).includes('written while shut out'));
  assert.deepEqual((await laptop.device.devices()).map((d) => [d.name, d.listed, d.via]), [['Laptop', true, []], ['Tablet', false, [laptop.id]]]);
  await assert.rejects(phone.sync(), because('removed'));
});

test('a removed device cannot get the next secret by writing an entry for another device', async () => {
  const { objects, clock, recovery, rootId, devices: [phone, laptop, tablet] } = await household(['Phone', 'Laptop', 'Tablet']);
  // A new phone is added after the tablet was stolen but before it is removed.
  const newPhone = await makeDevice({ objects, clock, name: 'New phone' });
  await newPhone.device.join(await phone.device.invite(), { name: 'New phone' });
  await settle([phone, laptop, newPhone]);

  // The thief overwrites the new phone's entry with one carrying the
  // tablet's keys, vouched for by the tablet (the only word it can give).
  const stolen = await state(tablet);
  const tail = stolen.epoch.tail;
  const forged = await makeDeviceEntry({
    rootId, tail, secret: stolen.epoch.secret,
    device: { id: newPhone.id, name: 'New phone', addedAt: clock.t, agree: stolen.keys.agree, sign: stolen.keys.sign },
    invite: await makeInvite({ rootId, tail, inviter: { id: tablet.id, signKey: stolen.keys.signKey } }),
  });
  const entryKey = PREFIX + entryName(rootId, tail, newPhone.id);
  const genuine = objects.objects.get(entryKey);
  objects.objects.set(entryKey, forged);
  assert.deepEqual((await laptop.device.devices()).find((d) => d.id === newPhone.id).via, [tablet.id, phone.id], 'the entry now rests on the tablet');

  // Removing the tablet: the forged entry cannot be kept.
  await assert.rejects(laptop.device.replaceSecret({ recovery, keep: [phone.id, newPhone.id] }), because('devices'));

  // Nor can one that keeps the genuine invitation but swaps the keys: only
  // the one-off key in the setup code could sign that, and the thief never
  // saw it.
  const { key } = await deriveKeys(stolen.epoch.secret);
  const name = entryName(rootId, tail, newPhone.id);
  const body = JSON.parse(fromUtf8(fromBase64Url(JSON.parse(fromUtf8(await open(key, name, genuine))).body)));
  const swapped = utf8(JSON.stringify({ ...body, agree: stolen.keys.agree, sign: stolen.keys.sign }));
  const guess = await sign((await generateRecoveryKey()).signingKey, swapped);
  objects.objects.set(entryKey, await seal(key, name, utf8(JSON.stringify({ body: toBase64Url(swapped), signature: toBase64Url(guess) }))));
  assert.equal((await laptop.device.devices()).find((d) => d.id === newPhone.id), undefined, 'not an entry at all');
  await assert.rejects(laptop.device.replaceSecret({ recovery, keep: [phone.id, newPhone.id] }), because('devices'));

  // A device cannot tell that its entry has been overwritten, so until it is
  // added again the new phone would be left out. If the entry is deleted
  // instead, the new phone puts it back:
  objects.objects.delete(entryKey);
  await newPhone.sync();
  assert.deepEqual(objects.objects.get(entryKey), genuine);
  assert.deepEqual((await laptop.device.devices()).find((d) => d.id === newPhone.id).via, [phone.id]);
  const done = await laptop.device.replaceSecret({ recovery, keep: [phone.id, newPhone.id] });
  assert.deepEqual(done.dropped, [tablet.id]);
  await settle([phone, laptop, newPhone]);
  assert.equal(contents(phone), contents(newPhone));

  // An entry vouched for by nobody who belongs is not listed at all.
  const stranger = await makeDevice({ objects, clock, name: 'Stranger' });
  const now = await state(laptop);
  const outsider = await makeDeviceEntry({
    rootId, tail: now.epoch.tail, secret: now.epoch.secret,
    device: { id: stranger.id, name: 'Laptop', addedAt: clock.t, agree: stolen.keys.agree, sign: stolen.keys.sign },
    invite: await makeInvite({ rootId, tail: now.epoch.tail, inviter: { id: tablet.id, signKey: stolen.keys.signKey } }),
  });
  objects.objects.set(PREFIX + entryName(rootId, now.epoch.tail, stranger.id), outsider);
  assert.deepEqual((await laptop.device.devices()).map((d) => d.name).sort(), ['Laptop', 'New phone', 'Phone']);
  // Nor one that names a device that belongs as its inviter, without that
  // device's signature.
  const invite = await makeInvite({ rootId, tail: now.epoch.tail, inviter: { id: tablet.id, signKey: stolen.keys.signKey } });
  const claimed = await makeDeviceEntry({
    rootId, tail: now.epoch.tail, secret: now.epoch.secret,
    device: { id: stranger.id, name: 'Laptop', addedAt: clock.t, agree: stolen.keys.agree, sign: stolen.keys.sign },
    invite: { ...invite, invitedBy: phone.id },
  });
  objects.objects.set(PREFIX + entryName(rootId, now.epoch.tail, stranger.id), claimed);
  assert.deepEqual((await laptop.device.devices()).map((d) => d.name).sort(), ['Laptop', 'New phone', 'Phone']);
});

test('getting back in with only the recovery key', async () => {
  const { objects, clock, recovery, devices: [phone, laptop] } = await household(['Phone', 'Laptop']);
  phone.store.addTask({ title: 'last thing synced' });
  await settle([phone, laptop]);
  const everything = contents(phone);

  // Both are gone. A new device has the storage details and the recovery key.
  const fresh = await makeDevice({ objects, clock, name: 'New laptop' });
  const done = await fresh.device.replaceSecret({ recovery, name: 'New laptop' });
  assert.deepEqual([done.epoch, done.kept, done.dropped.sort(), done.warnings], [2, [fresh.id], [phone.id, laptop.id].sort(), []]);
  assert.equal(contents(fresh), everything);
  assert.deepEqual((await fresh.device.devices()).map((d) => [d.name, d.listed, d.self]), [['New laptop', true, true]]);

  // Before that, it could see what devices there were, to choose from.
  const looker = await makeDevice({ objects, clock, name: 'Looker' });
  await assert.rejects(looker.device.devices(), because('not-set-up'));
  assert.deepEqual((await looker.device.devices({ recovery })).map((d) => [d.name, d.self]), [['New laptop', false]]);
  await assert.rejects(looker.device.devices({ recovery: { ...recovery, unlock: 'nope' } }), because('recovery'));
  assert.equal((await looker.device.status()).setUp, false, 'looking changes nothing');

  // It carries on as any device, and can invite others.
  const another = await makeDevice({ objects, clock, name: 'New phone' });
  await another.device.join(await fresh.device.invite(), { name: 'New phone' });
  await settle([fresh, another]);
  assert.equal(contents(another), everything);
  await assert.rejects(phone.sync(), because('removed'));

  // The wrong recovery key gets nowhere, and changes nothing.
  const other = await generateRecoveryKey();
  const stranger = await makeDevice({ objects, clock, name: 'Stranger' });
  await assert.rejects(stranger.device.replaceSecret({ recovery: other }), because('recovery'));
  await assert.rejects(stranger.device.replaceSecret({ recovery: { ...recovery, unlock: other.unlock } }), because('recovery'));
  await assert.rejects(stranger.device.replaceSecret({ recovery: { ...recovery, signingKey: other.signingKey } }), because('recovery'));
  await assert.rejects(stranger.device.replaceSecret({ recovery: { ...recovery, signingKey: 'nope' } }), because('recovery'));
  assert.equal((await fresh.sync()).epoch, 2);
  assert.equal(contents(stranger), '[]');
});

test('a hidden or forged epoch record does not hold devices back', async () => {
  const { objects, recovery, rootId, devices: [phone, laptop, tablet] } = await household(['Phone', 'Laptop', 'Tablet']);
  const oldRecordKey = under(objects, `${PREFIX}${rootId}/epochs/`)[0];
  const oldRecord = objects.objects.get(oldRecordKey);
  await phone.device.replaceSecret({ recovery, keep: [laptop.id] });
  const recordKey = under(objects, `${PREFIX}${rootId}/epochs/`)[0];

  // The removed device deletes the new record and puts the old one back.
  objects.objects.delete(recordKey);
  objects.objects.set(oldRecordKey, oldRecord);
  assert.equal((await laptop.sync()).epoch, 1, 'the laptop cannot know yet');
  assert.equal((await phone.sync()).epoch, 2, 'the phone is not taken back');
  assert.ok(objects.objects.has(recordKey), 'and puts the record back');
  assert.equal((await laptop.sync()).epoch, 2);

  // Junk and forgeries with higher numbers are ignored.
  const forger = await generateRecoveryKey();
  const secret = generateSecret();
  const me = await state(tablet);
  const tail = newEpochTail(9);
  const devices = [{ id: tablet.id, name: 'Tablet', addedAt: 0, agree: me.keys.agree, sign: me.keys.sign }];
  objects.objects.set(PREFIX + epochName(rootId, tail), await makeEpochRecord({ rootId, tail, recovery: forger, devices, secret }));
  objects.objects.set(PREFIX + epochName(rootId, newEpochTail(8)), utf8('TDE and then nothing of any use'));
  objects.objects.set(`${PREFIX}${rootId}/epochs/whatever`, utf8('junk'));
  // A genuine record moved to another name is not genuine there.
  objects.objects.set(PREFIX + epochName(rootId, newEpochTail(7)), objects.objects.get(recordKey));
  for (const d of [phone, laptop]) assert.equal((await d.sync()).epoch, 2);
  await assert.rejects(tablet.sync(), because('removed'));
  phone.store.addTask({ title: 'still syncing' });
  await settle([phone, laptop]);
  assert.equal(contents(phone), contents(laptop));
});

test('two records made at once for the same epoch: the greater name wins', async () => {
  const { objects, recovery, rootId, devices: [phone, laptop] } = await household(['Phone', 'Laptop']);
  await phone.device.replaceSecret({ recovery, keep: [laptop.id] });
  await laptop.sync();
  const current = (await state(phone)).epoch.tail;
  // A second record for epoch 2, as if made on the laptop at the same moment.
  const tail = `${current.slice(0, 11)}${'f'.repeat(16)}`;
  assert.ok(tail > current);
  const listed = [];
  for (const d of [phone, laptop]) {
    const s = await state(d);
    listed.push({ id: d.id, name: d.name, addedAt: 0, agree: s.keys.agree, sign: s.keys.sign });
  }
  objects.objects.set(PREFIX + epochName(rootId, tail), await makeEpochRecord({ rootId, tail, recovery, devices: listed, secret: generateSecret() }));
  phone.store.addTask({ title: 'written in the vault that lost' });
  await phone.sync();
  await settle([laptop, phone]);
  assert.equal((await state(phone)).epoch.tail, tail);
  assert.equal(await vaultOf(phone), await vaultOf(laptop));
  assert.equal(contents(phone), contents(laptop));
  assert.ok(titles(laptop).includes('written in the vault that lost'));
});

test('a record from a newer version of the app stops the device and says why', async () => {
  const { objects, recovery, rootId, devices: [phone, laptop] } = await household(['Phone', 'Laptop']);
  const s = await state(phone);
  const tail = newEpochTail(2);
  const devices = [{ id: phone.id, name: 'Phone', addedAt: 0, agree: s.keys.agree, sign: s.keys.sign }];
  objects.objects.set(PREFIX + epochName(rootId, tail), await makeEpochRecord({ rootId, tail, recovery, devices, secret: generateSecret(), format: 2 }));
  await assert.rejects(phone.sync(), because('update'));
  await assert.rejects(laptop.sync(), because('update'));
  await assert.rejects(laptop.device.replaceSecret({ recovery }), because('update'));
  assert.equal((await phone.device.status()).removed, false);
});

test('the old vault is left alone if it could not all be read', async () => {
  const { objects, recovery, devices: [phone, laptop] } = await household(['Phone', 'Laptop']);
  const vault = await vaultOf(phone);
  // Something in the laptop's folder that will not open.
  objects.objects.set(`${vault}${laptop.id}/0000000099`, utf8('TDA\u0001 not really an object at all'));
  const done = await phone.device.replaceSecret({ recovery, keep: [laptop.id] });
  assert.equal(done.warnings.length, 1);
  assert.match(done.warnings[0], /left there/);
  assert.ok(under(objects, vault).length > 0);
  await settle([phone, laptop]);
  assert.equal(contents(phone), contents(laptop));
});

test('a failed upload of a new record is made good on the next round', async () => {
  const objects = new MemoryObjectStore();
  const clock = { t: Date.UTC(2026, 11, 2, 9) };
  const a = await makeDevice({ objects, clock, name: 'A' });
  const put = objects.put.bind(objects);
  objects.put = async () => { throw new Error('offline'); };
  await assert.rejects(a.device.setUp({ name: 'A' }), /offline/);
  objects.put = put;
  assert.equal(objects.objects.size, 0);
  a.store.addTask({ title: 'made before the record got there' });
  assert.equal((await a.sync()).pushed, 1);
  const b = await makeDevice({ objects, clock, name: 'B' });
  await b.device.join(await a.device.invite(), { name: 'B' });
  await settle([a, b]);
  assert.equal(contents(a), contents(b));
  assert.equal(fromBase64Url((await state(a)).epoch.bytes).length > 0, true);
});

test('a device cannot prevent its own removal by spoiling the epoch record', async () => {
  const { objects, recovery, rootId, devices: [phone, laptop, tablet] } = await household(['Phone', 'Laptop', 'Tablet']);
  const [recordKey] = under(objects, `${PREFIX}${rootId}/epochs/`);
  // Overwritten, which a listing does not show, so nobody puts it back.
  objects.objects.set(recordKey, utf8('TDE and junk'));
  const done = await phone.device.replaceSecret({ recovery, keep: [laptop.id] });
  assert.deepEqual([done.epoch, done.dropped], [2, [tablet.id]]);
  await settle([phone, laptop]);
  assert.equal(contents(phone), contents(laptop));
  await assert.rejects(tablet.sync(), because('removed'));
  // Deleted, likewise.
  objects.objects.delete(under(objects, `${PREFIX}${rootId}/epochs/`)[0]);
  assert.equal((await laptop.device.replaceSecret({ recovery, keep: [phone.id] })).epoch, 3);
  await settle([phone, laptop]);
  assert.equal((await phone.device.status()).epoch, 3);
});

test('a device that leaves forgets the others, and can join again', async () => {
  const { devices: [phone, laptop] } = await household(['Phone', 'Laptop']);
  await laptop.device.leave();
  assert.equal((await laptop.device.status()).setUp, false);
  await assert.rejects(laptop.sync(), because('not-set-up'));
  assert.deepEqual(titles(laptop), ['from Laptop', 'from Phone'], 'its tasks stay');
  laptop.store.addTask({ title: 'made while away' });
  await laptop.device.join(await phone.device.invite(), { name: 'Laptop' });
  await settle([phone, laptop]);
  assert.equal(contents(phone), contents(laptop));
});

test('inspect: what a device has on record and what is in the storage, changing nothing', async () => {
  const { objects, devices: [phone, laptop], rootId, recovery } = await household(['Phone', 'Laptop']);
  const vault = await vaultOf(phone);
  laptop.store.addTask({ title: 'not yet sent' });

  const fresh = await makeDevice({ objects, clock: { t: 0 }, name: 'New' });
  assert.deepEqual(await fresh.device.inspect({ inventory: true }), await fresh.device.status(), 'a device that is not set up has nothing more to show');

  const before = { requests: objects.requests, keys: [...objects.objects.keys()].join(), state: JSON.stringify([await state(laptop), await laptop.store.replica.getMeta('sync.state')]) };
  const local = await laptop.device.inspect();
  assert.equal(objects.requests, before.requests, 'without the inventory, the storage is not asked anything');
  assert.deepEqual({ ...local, cursors: null }, {
    ...(await laptop.device.status()),
    where: 'https://storage.test/bucket/user/', root: `${PREFIX}${rootId}/`, vault,
    seq: 1, since: local.since, compactAfter: 200, cursors: null, retry: [], ignored: [], outbox: 1, complete: true, inventory: null,
  });
  assert.deepEqual(local.cursors, { [phone.id]: 1 });

  // Junk the laptop cannot read, an old vault left behind, and something that is not sync's at all.
  objects.objects.set(`${vault}${phone.id}/0000000007`, utf8('junk'));
  objects.objects.set(`${vault}stray`, utf8('12345'));
  objects.objects.set(`${PREFIX}${'ab'.repeat(16)}/${phone.id}/0000000001`, utf8('old vault'));
  objects.objects.set(`${PREFIX}photos/cat.jpg`, utf8('not ours'));
  await laptop.sync();
  const size = (prefix) => under(objects, prefix).reduce((n, k) => n + objects.objects.get(k).length, 0);
  const requests = objects.requests;
  const keys = [...objects.objects.keys()].join();
  const { inventory, retry, cursors, outbox } = await laptop.device.inspect({ inventory: true });
  assert.equal(keys, [...objects.objects.keys()].join(), 'nothing is written or deleted');
  assert.equal(objects.requests, requests + 4, 'four listings: the vault, the root, the folder, and the old vault');
  assert.equal(outbox, 0);
  assert.deepEqual(cursors, { [phone.id]: 1 }, 'the cursor has not moved to the junk');
  assert.deepEqual(retry.map((r) => [r.key, r.tries]), [[`${vault}${phone.id}/0000000007`, 1]]);
  assert.deepEqual(inventory.devices.map((d) => [d.id, d.objects, d.first, d.last, d.bytes]).sort(), [
    [phone.id, 2, 1, 7, size(`${vault}${phone.id}/`)],
    [laptop.id, 2, 1, 2, size(`${vault}${laptop.id}/`)],
  ].sort());
  assert.ok(inventory.devices.every((d) => typeof d.lastModified === 'number'));
  assert.deepEqual(inventory.other, { objects: 1, bytes: 5 });
  assert.deepEqual(inventory.membership, { objects: 2, bytes: size(`${PREFIX}${rootId}/`) });
  assert.deepEqual(inventory.elsewhere, [{ folder: `${PREFIX}${'ab'.repeat(16)}/`, objects: 1, bytes: 9 }]);

  // Nothing in it gives the vault away.
  const shown = JSON.stringify(await laptop.device.inspect({ inventory: true }));
  const kept = await state(laptop);
  for (const secret of [kept.epoch.secret, recovery.unlock, recovery.signingKey]) assert.ok(!shown.includes(secret));

  // A store that lists names only: counts, and sizes unknown.
  const plain = { list: async (o) => (({ keys, prefixes }) => ({ keys, prefixes }))(await objects.list({ ...o, details: false })) };
  const bare = new DeviceSync({ replica: laptop.store.replica, objects: plain, prefix: PREFIX, where: 'https://storage.test/bucket/user/' });
  const unsized = (await bare.inspect({ inventory: true })).inventory;
  assert.deepEqual(unsized.membership, { objects: 2, bytes: null });
  assert.deepEqual(unsized.devices.map((d) => [d.objects, d.bytes, d.lastModified]), [[2, null, null], [2, null, null]]);
  assert.equal((await bare.inspect()).complete, null, 'no round has run on this one');
});
