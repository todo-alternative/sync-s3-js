// A randomized simulation of devices being added and removed, with a removed
// device that does not go quietly, checked against an independent record of
// every edit. It is to device-sync.js what simulation.test.mjs is to the
// engine, and is built the same way: the simulation holds every request to
// the object store and decides which happens next, requests fail, responses
// are lost, reads come back garbled, devices crash mid-operation, clocks
// disagree.
//
// On top of that:
//
// - Devices join with setup codes. Devices are removed with the recovery
//   key, some of them innocent (they find out, and join again), some stolen.
// - The storage credentials are changed and passed on, and old access keys
//   are deleted, sometimes before every device has taken up the new one.
// - A STOLEN device, from the moment it is stolen, makes no honest move.
//   Until it is removed it forges device entries for other devices, carrying
//   its own keys. Once removed (a THIEF) it also writes changes of its own to
//   the vault it still has the secret for. Throughout, for as long as the
//   storage accepts its credentials, it deletes objects, overwrites them with
//   junk, and plants junk under names of its choosing, anywhere in the bucket.
//
// The checks, once the faults stop, the removals have been completed, the
// credentials changed and the old keys deleted:
//
// - Every honest device, and one that joins only then, holds exactly what
//   the oracle does: every honest edit, and nothing a thief wrote after it
//   was removed.
// - No stolen device, and no key of one, is in the epoch record in force.
//
// (Deleting the old vault before all of it had been read would lose data only
// if the storage held the only copy, which this simulation does not arrange;
// a test in device-sync.test.mjs covers it.)
//
// Three things a thief can do are outside what the design promises, and the
// simulation steers round them rather than fail on them:
//
// - It is stolen only when everything it holds is on some other honest
//   device too. What only a stolen device held is lost with it.
// - What it writes to its old vault can be picked up by a device that is in
//   the middle of a round begun before the removal. So a thief writes only
//   once those rounds are over.
// - If it hides the epoch record that removed it (deletes or overwrites it)
//   before some device has seen it, that device goes on reading the old
//   vault, thief's writes included, until another device puts the record
//   back. Every fourth seed has a thief that does this ("hider"), and those
//   runs are held to a weaker check: the honest devices agree, and hold every
//   honest edit except where a thief's write to the same field is newer.
//
//   SIM_SEED=1234 node --test test/simulation-devices.test.mjs
//   SIM_RUNS=2000 node --test test/simulation-devices.test.mjs
//
// A seed fixes the sequence of events, but not everything: device ids and
// keys are random, and they decide the order objects are listed in. So a
// failure that depends on that order may take several runs of its seed to
// show again. SIM_DEBUG=1 prints what the devices are doing as it goes (run
// the file with plain `node`, not `node --test`, to see it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryObjectStore, S3Error, MembershipError, createDeviceSync, decodeSetup, deriveKeys, seal, open } from '../src/index.js';
import { makeInvite, makeDeviceEntry, readEpochRecord, entryName } from '../src/epochs.js';
import { fromBase64Url, toBase64Url, utf8, fromUtf8 } from '../src/bytes.js';
import { sign, generateSigningKey } from '../src/keys.js';
import { TodoStore, MemoryBackend, INBOX, mergeRecord } from './vendor/store-js/index.js';
import { createEngine, rng } from './helpers.mjs';

const tick = () => new Promise((resolve) => setImmediate(resolve));
const sortKeys = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
const tidy = (r) => ({ id: r.id, type: r.type, f: sortKeys(r.f), s: sortKeys(r.s) });
const canonical = (records) => JSON.stringify([...records].sort((a, b) => (a.id < b.id ? -1 : 1)).map(tidy));
const copy = (r) => JSON.parse(JSON.stringify(r));

const STORAGE = { endpoint: 'https://storage.test', bucket: 'bucket', prefix: 'p' };
const keyPair = (n) => ({ accessKeyId: `key${n}`, secretAccessKey: `secret${n}` });

async function simulate(seed, { steps = 1500 } = {}) {
  const rand = rng(seed);
  const chance = (p) => rand() < p;
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const int = (n) => Math.floor(rand() * n);
  const hider = seed % 4 === 0;

  const objects = new MemoryObjectStore();
  const accepted = new Set(['key1']); // the access keys the storage provider accepts
  let newestKey = 1;
  const oracle = new Map();
  const devices = [];
  const stats = {
    edits: 0, rounds: 0, failed: 0, crashes: 0, requests: 0, joins: 0, removals: 0, stolen: 0, innocent: 0, vandalism: 0, forged: 0, planted: 0, keyChanges: 0, lockedOut: 0, hider: hider ? 1 : 0,
  };
  let calm = false;
  let wallClock = Date.UTC(2026, 5, 1);
  let recovery = null;
  let removing = null; // the removal in flight, if any: one at a time

  const honest = (d) => d.status === 'in' || d.status === 'out';
  const usable = (d) => d.status === 'in' && !d.lockedOut;
  const allTabs = () => devices.filter(honest).flatMap((d) => d.tabs);
  const state = (d) => d.tabs[0].store.replica.getMeta('sync.device');

  // ---- the object store as each tab sees it, with one set of credentials
  const refused = () => new S3Error(403, 'InvalidAccessKeyId', 'The access key is not valid');
  const facade = (tab) => (credentials) => {
    const request = (op, args) => {
      if (calm) return accepted.has(credentials.accessKeyId) ? objects[op](...args) : Promise.reject(refused());
      return new Promise((resolve, reject) => { tab.pending = { op, args, resolve, reject, credentials }; });
    };
    return { put: (...a) => request('put', a), get: (...a) => request('get', a), delete: (...a) => request('delete', a), list: (...a) => request('list', a) };
  };

  async function deliver(tab) {
    const { op, args, resolve, reject, credentials } = tab.pending;
    tab.pending = null;
    stats.requests++;
    if (!accepted.has(credentials.accessKeyId)) return reject(refused());
    if (chance(0.03)) return reject(new Error('simulated: request failed'));
    const result = await objects[op](...args);
    if ((op === 'put' || op === 'delete') && chance(0.06)) return reject(new Error('simulated: response lost'));
    // A garbled read of an epoch record hides it for a round, which is the
    // hider's case (see the top of the file).
    if (op === 'get' && result && chance(0.04) && (hider || !args[0].includes('/epochs/'))) {
      return resolve(chance(0.5) ? new TextEncoder().encode('<html>502 Bad Gateway</html>') : result.slice(0, Math.floor(result.length / 2)));
    }
    return resolve(result);
  }

  // ---- devices and tabs
  async function openTab(device) {
    const tab = { device, pending: null, round: null };
    tab.store = await TodoStore.open({ backend: device.backend, now: () => wallClock + device.offset + device.ticks++ });
    tab.sync = createDeviceSync({
      replica: tab.store.replica, storage: { ...STORAGE, ...device.credentials }, connect: facade(tab), now: () => wallClock + device.offset, compactAfter: device.compactAfter,
    });
    tab.store.subscribe(({ ids, origin }) => {
      if (origin !== 'local' || !honest(device)) return;
      for (const id of ids) oracle.set(id, mergeRecord(oracle.get(id), copy(tab.store.replica.get(id))));
    });
    return tab;
  }

  async function reopen(device) {
    for (const tab of device.tabs) {
      if (tab.round) tab.round.over = true; // abandoned: frozen at its request for ever
      tab.pending = null;
      tab.round = null;
    }
    if (removing?.device === device) removing = null;
    device.busy = false;
    const count = device.tabs.length || (chance(0.3) ? 2 : 1);
    device.tabs = [];
    for (let i = 0; i < count; i++) device.tabs.push(await openTab(device));
  }

  async function addDevice() {
    const device = {
      name: `device ${devices.length + 1}`,
      backend: new MemoryBackend(),
      offset: int(6 * 3600_000) - 3 * 3600_000,
      ticks: 0,
      compactAfter: 2 + int(5),
      credentials: keyPair(newestKey),
      status: 'out', // 'in': syncing, as far as it knows. 'out': needs a setup code. 'stolen', 'thief'.
      lockedOut: false, // the storage refused its credentials: needs a setup code
      code: null, // a setup code waiting to be used
      resting: false, // its owner has stopped using it: no more edits. It may be stolen
      busy: false, // stands in for the lock that lets one tab work at a time
      tabs: [],
    };
    await reopen(device);
    device.id = device.tabs[0].store.replica.deviceId;
    devices.push(device);
    return device;
  }

  async function quiesce() {
    do await tick(); while (!stats.error && devices.flatMap((d) => d.tabs).some((t) => t.round && !t.pending));
  }

  // What went wrong, as the app would take it. Returns false for anything
  // that should not happen.
  function took(err, device) {
    if (process.env.SIM_DEBUG && calm) console.error('   ', device.name, err.reason ?? err.status ?? '', err.message.slice(0, 90));
    if (/^simulated:/.test(err.message)) {
      stats.failed++;
    } else if (err instanceof S3Error && err.status === 403) {
      if (!device.lockedOut) stats.lockedOut++;
      device.lockedOut = true;
    } else if (err instanceof MembershipError && (err.reason === 'removed' || err.reason === 'not-set-up')) {
      if (device.status === 'in') device.status = 'out';
    } else if (err instanceof MembershipError && (err.reason === 'setup' || err.reason === 'devices')) {
      stats.failed++; // a stale setup code, or the devices changed under a removal: try again later
    } else if (hider && err instanceof MembershipError && err.reason === 'recovery') {
      stats.failed++; // the only epoch record was hidden, or read back garbled: try again later
    } else {
      return false;
    }
    return true;
  }

  // Run something on a tab, as the only thing its device is doing.
  function start(tab, fn) {
    const { device } = tab;
    if (device.busy || tab.round) return null;
    device.busy = true;
    const round = { over: false };
    tab.round = round;
    fn().catch((err) => { if (!took(err, device)) throw err; }).then(() => {
      round.over = true;
      if (tab.round !== round) return; // the device crashed meanwhile
      tab.round = null;
      device.busy = false;
      if (removing?.round === round) removing = null;
    }).catch((err) => { stats.error ??= err; });
    return round;
  }

  // ---- what the user does
  // Everything this device holds is held by some other honest device too.
  async function heldElsewhere(device) {
    const others = [];
    for (const d of devices) if (d !== device && honest(d)) others.push(new Map((await d.tabs[0].store.replica.stored()).map((r) => [r.id, r])));
    for (const r of await device.tabs[0].store.replica.stored()) {
      if (!others.some((held) => held.has(r.id) && mergeRecord(held.get(r.id), r) === held.get(r.id))) return false;
    }
    return true;
  }

  async function steal(device) {
    stats.stolen++;
    for (const tab of device.tabs) {
      if (tab.round) tab.round.over = true;
      tab.pending = null;
      tab.round = null;
    }
    const s = await state(device);
    device.status = 'stolen';
    device.loot = { keys: s.keys, rootId: s.rootId, tail: s.epoch.tail, secret: s.epoch.secret, credentials: s.credentials ?? device.credentials };
  }

  // Remove the stolen devices, and perhaps one more. `victim`: whether to
  // pick one. Runs on a device that belongs.
  async function remove(tab, victim) {
    const list = await tab.sync.devices();
    const others = devices.filter((d) => d !== tab.device && d.status === 'in' && !d.busy && list.some((l) => l.id === d.id));
    const gone = new Set();
    if (victim && others.length) {
      let chosen = pick(others);
      // Only a device its owner has stopped using, with nothing on it that
      // is nowhere else, is stolen (see the top of the file).
      const stealable = [];
      for (const d of others) if (d.resting && (await heldElsewhere(d))) stealable.push(d);
      if (stealable.length) {
        chosen = pick(stealable);
        await steal(chosen);
      } else {
        stats.innocent++;
      }
      gone.add(chosen.id);
    }
    for (const d of devices) if (!honest(d)) gone.add(d.id);
    const keep = list.filter((d) => !d.self && !gone.has(d.id) && !d.via.some((v) => gone.has(v))).map((d) => d.id);
    await tab.sync.replaceSecret({ recovery, keep });
    stats.removals++;
    // Rounds begun before now may yet read the old vault.
    const inFlight = devices.flatMap((d) => d.tabs).map((t) => t.round).filter((r) => r && r !== tab.round);
    for (const d of devices) {
      if (d.status !== 'stolen') continue;
      d.status = 'thief';
      d.waitFor = inFlight;
    }
  }

  async function join(device) {
    const { storage, setup } = decodeSetup(device.code);
    device.code = null;
    device.credentials = { accessKeyId: storage.accessKeyId, secretAccessKey: storage.secretAccessKey };
    await reopen(device);
    return { tab: device.tabs[0], run: async (tab) => {
      await tab.sync.join(setup, { name: device.name });
      device.status = 'in';
      device.lockedOut = false;
      stats.joins++;
    } };
  }

  async function newestKeyTakenUp() {
    for (const d of devices) if (usable(d) && (await state(d))?.credentials?.accessKeyId === `key${newestKey}`) return true;
    return false;
  }

  // ---- what a stolen device does
  const junk = () => {
    const bytes = Uint8Array.from({ length: 20 + int(60) }, () => int(256));
    if (chance(0.5)) bytes.set([0x54, 0x44, 0x41, chance(0.5) ? 1 : 9]); // 'TDA' and a version
    return bytes;
  };

  async function misbehave(device) {
    const { loot } = device;
    if (!accepted.has(loot.credentials.accessKeyId)) return;
    const keys = [...objects.objects.keys()].filter((k) => hider || !k.includes('/epochs/'));
    const roll = rand();
    if (device.status === 'thief' && roll < 0.3 && device.waitFor.every((r) => r.over)) {
      // Write to the vault it still has the secret for.
      const { store } = device.tabs[0];
      store.addTask({ title: `planted ${stats.planted++}` });
      const open = store.tasksIn(INBOX).open;
      if (open.length > 1) store.updateTask(pick(open).id, { title: 'defaced', note: 'defaced' });
      const engine = await createEngine({ replica: store.replica, objects, config: { ...STORAGE, ...loot.credentials, secret: loot.secret } });
      await engine.sync();
    } else if (device.status === 'stolen' && roll < 0.4) {
      // An entry for another device, with our keys, on our word.
      const target = pick(devices.filter((d) => d !== device && honest(d)));
      const name = entryName(loot.rootId, loot.tail, target.id);
      const { key } = await deriveKeys(loot.secret);
      let entry = null;
      if (chance(0.5) && objects.objects.has(`p/${name}`)) {
        // The target's own entry, with its genuine invitation, but our keys.
        // We cannot sign it with the one-off key, so sign with another.
        try {
          const body = JSON.parse(fromUtf8(fromBase64Url(JSON.parse(fromUtf8(await open(key, name, objects.objects.get(`p/${name}`)))).body)));
          const swapped = utf8(JSON.stringify({ ...body, agree: loot.keys.agree, sign: loot.keys.sign }));
          const signature = await sign((await generateSigningKey()).signingKey, swapped);
          entry = await seal(key, name, utf8(JSON.stringify({ body: toBase64Url(swapped), signature: toBase64Url(signature) })));
        } catch { /* it was junk already */ }
      }
      if (!entry) {
        const invite = await makeInvite({ rootId: loot.rootId, tail: loot.tail, inviter: { id: device.id, signKey: loot.keys.signKey } });
        entry = await makeDeviceEntry({
          rootId: loot.rootId, tail: loot.tail, secret: loot.secret, invite, device: { id: target.id, name: target.name, addedAt: wallClock, agree: loot.keys.agree, sign: loot.keys.sign },
        });
      }
      objects.objects.set(`p/${name}`, entry);
      stats.forged++;
    } else if (keys.length) {
      const key = pick(keys);
      stats.vandalism++;
      if (roll < 0.6) objects.objects.delete(key);
      else if (roll < 0.85) objects.objects.set(key, chance(0.3) ? objects.objects.get(key).slice(0, 10) : junk());
      else objects.objects.set(key.replace(/[^/]+$/, chance(0.5) ? '9999999999' : String(int(400)).padStart(10, '0')), junk());
    }
  }

  // ---- honest edits
  function edit(tab) {
    const { store } = tab;
    stats.edits++;
    const lists = [INBOX, ...store.lists().map((l) => l.id)];
    const tasks = lists.flatMap((id) => [...store.tasksIn(id).open, ...store.tasksIn(id).completed]);
    const roll = rand();
    const n = stats.edits;
    if (roll < 0.3 || !tasks.length) return store.addTask({ title: `task ${n}`, listId: pick(lists), important: chance(0.2) });
    const task = pick(tasks);
    if (roll < 0.45) return store.setCompleted(task.id, !task.completed);
    if (roll < 0.6) return store.updateTask(task.id, { title: `renamed ${n}`, note: chance(0.5) ? `note ${n}` : '' });
    if (roll < 0.7) return store.addStep(task.id, `step ${n}`);
    if (roll < 0.8) return store.moveTask(task.id, { before: chance(0.5) ? pick(tasks).id : null });
    if (roll < 0.88) return store.deleteTask(task.id);
    if (roll < 0.95) return store.createList(`list ${n}`);
    return store.setImportant(task.id, !task.important);
  }

  // ---- the run
  const first = await addDevice();
  calm = true;
  recovery = await first.tabs[0].sync.setUp({ name: first.name });
  first.status = 'in';
  calm = false;
  await addDevice();

  for (let step = 0; step < steps; step++) {
    wallClock += int(2000);
    const waiting = devices.flatMap((d) => d.tabs).filter((t) => t.pending);
    const idle = devices.filter((d) => usable(d) && !d.busy);
    const needy = devices.filter((d) => honest(d) && (d.status === 'out' || d.lockedOut) && !d.busy);
    const rogues = devices.filter((d) => !honest(d));
    const roll = rand();
    let acted = true;
    if (roll < 0.5) {
      if (waiting.length) await deliver(pick(waiting));
      else acted = false;
    } else if (roll < 0.8) {
      acted = false; // an edit or a round, below
    } else if (roll < 0.86) {
      // Someone needs a setup code: get one from a device that belongs, or use it.
      const device = needy.length ? pick(needy) : null;
      if (device?.code) {
        const { tab, run } = await join(device);
        start(tab, () => run(tab));
      } else if (device && idle.length) {
        const from = pick(idle).tabs[0];
        start(from, async () => { device.code = await from.sync.setupCode(); });
      } else {
        acted = false;
      }
    } else if (roll < 0.915) {
      if (rogues.length) await misbehave(pick(rogues));
      else acted = false;
    } else if (roll < 0.927) {
      stats.crashes++;
      const device = pick(devices.filter(honest));
      for (const tab of device.tabs) {
        if (tab.pending && (tab.pending.op === 'put' || tab.pending.op === 'delete') && accepted.has(tab.pending.credentials.accessKeyId) && chance(0.5)) await objects[tab.pending.op](...tab.pending.args);
      }
      await reopen(device);
    } else if (roll < 0.95) {
      // A removal: of the stolen device if there is one, else of some device.
      const pendingTheft = devices.some((d) => d.status === 'stolen');
      if (idle.length && !removing && (pendingTheft || stats.removals < 4)) {
        const tab = pick(idle).tabs[0];
        removing = { device: tab.device, round: start(tab, () => remove(tab, !pendingTheft)) };
      } else {
        acted = false;
      }
    } else if (roll < 0.965) {
      // The user makes a new access key and gives it to one device.
      if (idle.length && accepted.size === 1 && newestKey < 4) {
        const tab = pick(idle).tabs[0];
        newestKey++;
        accepted.add(`key${newestKey}`);
        stats.keyChanges++;
        start(tab, () => tab.sync.changeCredentials(keyPair(newestKey)));
      } else {
        acted = false;
      }
    } else if (roll < 0.98) {
      // And deletes the old ones, perhaps before every device has the new one.
      if (accepted.size > 1 && (await newestKeyTakenUp())) for (const key of [...accepted]) if (key !== `key${newestKey}`) accepted.delete(key);
      else acted = false;
    } else if (roll < 0.987) {
      if (devices.length < 7) await addDevice();
    } else if (roll < 0.99) {
      pick(devices).offset -= int(3600_000);
    } else if (step < steps * 0.6 && devices.filter((d) => !honest(d) || d.resting).length < 2 && idle.length > 1) {
      pick(idle).resting = true;
    }
    if (process.env.SIM_DEBUG && step % 100 === 0) console.error(`step ${step}`, devices.map((d) => `${d.status}${d.lockedOut ? '!' : ''}${d.resting ? 'z' : ''}${d.busy ? '*' : ''}`).join(' '), [...accepted].join(','));
    if (!acted) {
      const tab = pick(allTabs());
      const editable = allTabs().filter((t) => !t.device.resting);
      if (chance(0.4) && editable.length) edit(pick(editable));
      else if (start(tab, () => tab.sync.sync())) stats.rounds++;
    }
    await quiesce();
    if (stats.error) throw stats.error;
  }

  // ---- the faults stop. Finish what the user would finish, and sync until quiet.
  calm = true;
  for (const tab of devices.flatMap((d) => d.tabs).filter((t) => t.pending)) {
    const { op, args, resolve, reject, credentials } = tab.pending;
    tab.pending = null;
    if (accepted.has(credentials.accessKeyId)) resolve(await objects[op](...args));
    else reject(refused());
  }
  await quiesce();
  if (stats.error) throw stats.error;
  removing = null;

  const attempt = async (device, fn) => {
    try {
      return await fn();
    } catch (err) {
      if (!took(err, device)) throw err;
      return null;
    }
  };
  const rogueHasAKey = () => devices.some((d) => !honest(d) && accepted.has(d.loot.credentials.accessKeyId));
  let keyChange = 0; // passes left before the old keys are deleted
  let quietPasses = 0;
  for (let pass = 0; quietPasses < 2; pass++) {
    assert.ok(pass < 60, `seed ${seed}: devices settle`);
    if (process.env.SIM_DEBUG) console.error(`pass ${pass}`, devices.map((d) => `${d.status}${d.lockedOut ? '!' : ''}`).join(' '), [...accepted].join(','), `key change ${keyChange}`);
    let moved = false;
    const member = devices.find(usable);
    if (!member) {
      // Nobody left who can let the others in: the user falls back on the
      // recovery kit and the current access key.
      const device = devices.find(honest);
      device.credentials = keyPair(newestKey);
      await reopen(device);
      await device.tabs[0].sync.replaceSecret({ recovery, name: device.name });
      Object.assign(device, { status: 'in', lockedOut: false });
      for (const d of devices) if (d.status === 'stolen') Object.assign(d, { status: 'thief', waitFor: [] });
      moved = true;
    } else if (devices.some((d) => d.status === 'stolen')) {
      await attempt(member, () => remove(member.tabs[0], false));
      moved = true;
    } else if (rogueHasAKey() && !keyChange) {
      newestKey++;
      accepted.add(`key${newestKey}`);
      await attempt(member, () => member.tabs[0].sync.changeCredentials(keyPair(newestKey)));
      keyChange = 3;
      moved = true;
    }
    for (const tab of allTabs()) {
      const result = await attempt(tab.device, () => tab.sync.sync());
      if (!result || result.pulled || result.pushed) moved = true;
      if (process.env.SIM_DEBUG && pass > 20) console.error(' ', tab.device.name, JSON.stringify(result));
    }
    for (const device of devices.filter((d) => honest(d) && (d.status === 'out' || d.lockedOut))) {
      moved = true;
      const from = devices.find((d) => usable(d) && d !== device);
      if (!from) continue;
      device.code = await attempt(from, () => from.tabs[0].sync.setupCode());
      if (!device.code) continue;
      const { tab, run } = await join(device);
      await attempt(device, () => run(tab));
    }
    if (keyChange && --keyChange === 0) {
      if (await newestKeyTakenUp()) for (const key of [...accepted]) if (key !== `key${newestKey}`) accepted.delete(key);
      moved = true;
    }
    quietPasses = moved || devices.some((d) => d.status === 'stolen') || rogueHasAKey() ? 0 : quietPasses + 1;
  }

  // ---- the checks
  const member = devices.find(usable);
  const late = await addDevice();
  late.code = await member.tabs[0].sync.setupCode();
  const { tab: lateTab, run } = await join(late);
  await run(lateTab);
  await lateTab.sync.sync();

  const s = await state(member);
  const record = await readEpochRecord({ rootId: s.rootId, tail: s.epoch.tail, recoveryPublicKey: recovery.publicKey, bytes: fromBase64Url(s.epoch.bytes) });
  for (const d of devices.filter((x) => !honest(x))) {
    assert.ok(!(d.id in record.devices), `seed ${seed}: a stolen device is in the epoch record`);
    for (const listed of Object.values(record.devices)) assert.ok(listed.agree !== d.loot.keys.agree && listed.sign !== d.loot.keys.sign, `seed ${seed}: a stolen device's key is in the epoch record`);
  }

  const held = [];
  for (const device of devices.filter(honest)) held.push([device, await device.tabs[0].store.replica.stored()]);
  const expected = canonical(oracle.values());
  const agreed = canonical(held[0][1]);
  for (const [device, records] of held) {
    const actual = canonical(records);
    const label = `seed ${seed}${hider ? ' (hider)' : ''}: ${device.name}${device === late ? ' (late joiner)' : ''}`;
    if (hider) {
      assert.equal(actual, agreed, `${label} differs from ${held[0][0].name}`);
      const have = new Map(records.map((r) => [r.id, r]));
      for (const r of oracle.values()) {
        assert.ok(have.has(r.id) && canonical([mergeRecord(copy(have.get(r.id)), copy(r))]) === canonical([have.get(r.id)]), `${label} has lost an honest edit to record ${r.id}`);
      }
    } else if (actual !== expected) {
      const have = new Map(JSON.parse(actual).map((r) => [r.id, JSON.stringify(r)]));
      const want = new Map(JSON.parse(expected).map((r) => [r.id, JSON.stringify(r)]));
      const wrong = [...want].filter(([id, r]) => have.get(id) !== r).map(([id, r]) => `want ${r}\nhave ${have.get(id)}`);
      const extra = [...have].filter(([id]) => !want.has(id)).map(([, r]) => `not wanted ${r}`);
      assert.fail(`${label} differs from the oracle in ${wrong.length} of ${want.size} records, with ${extra.length} it should not have, e.g.\n${[...wrong, ...extra][0]}`);
    }
  }
  stats.devices = devices.length;
  return stats;
}

test('simulation: devices come and go, one of them stolen, and every honest edit reaches every honest device', async () => {
  const seeds = process.env.SIM_SEED
    ? [Number(process.env.SIM_SEED)]
    : Array.from({ length: Number(process.env.SIM_RUNS || 40) }, (_, i) => i + 1);
  const total = {};
  for (const seed of seeds) {
    const stats = await simulate(seed);
    for (const [k, v] of Object.entries(stats)) total[k] = (total[k] ?? 0) + v;
  }
  console.log(`device simulation: ${seeds.length} runs; per run ${Object.entries(total).map(([k, v]) => `${(v / seeds.length).toFixed(1)} ${k}`).join(', ')}`);
  const per = (k) => total[k] / seeds.length;
  if (seeds.length >= 20) {
    assert.ok(per('edits') > 100 && per('rounds') > 100, 'plenty of edits and sync rounds');
    assert.ok(per('failed') > 5 && per('crashes') > 5, 'plenty of failures and crashes');
    assert.ok(per('joins') > 2 && per('removals') > 1, 'plenty of joining and removing');
    assert.ok(per('stolen') > 0.2 && per('vandalism') > 2 && per('planted') > 0.1 && per('forged') > 0.5, 'plenty of misbehaviour');
    assert.ok(per('keyChanges') > 0.5, 'plenty of changes of access key');
  }
});
