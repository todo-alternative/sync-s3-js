// A randomized simulation of the whole sync scheme, checked against an
// independent record of every edit.
//
// Several devices (some with two "tabs" sharing storage) make random edits and
// run sync rounds. The rounds are interleaved at every request to the object
// store: the simulation holds each request and decides which one happens
// next. It also makes requests fail, makes uploads and deletions succeed
// without the device hearing back, returns rubbish or half an object for some
// reads, crashes and restarts devices mid-round,
// adds devices part-way through, and gives every device a different and
// occasionally backward-jumping clock. Compaction thresholds are small, so
// devices often compact at the same time as each other and as everything else.
//
// The check: an "oracle" merges every edit as it is made, directly, with no
// sync involved. When the faults stop and everyone has synced, every device's
// stored records, and those of a device that joins only at the end, must equal
// the oracle's exactly. That is both convergence (everyone agrees) and no lost
// updates (what they agree on includes every edit).
//
// Each run is determined by its seed, so a failure can be replayed:
//   SIM_SEED=1234 node --test test/simulation.test.mjs
// More runs, for a soak:
//   SIM_RUNS=5000 node --test test/simulation.test.mjs
//
// Not modelled: an object store that is not read-after-write consistent, two
// installations sharing a device id, and interleaving within local storage
// operations (the in-memory backend completes them at once).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryObjectStore, generateSecret } from '../src/index.js';
import { createEngine } from './helpers.mjs';
import { TodoStore, MemoryBackend, INBOX, mergeRecord } from './vendor/store-js/index.js';
import { rng } from './helpers.mjs';

const tick = () => new Promise((resolve) => setImmediate(resolve));

// Records in a form that does not depend on the order fields were written in.
const sortKeys = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
const canonical = (records) => JSON.stringify(
  [...records].sort((a, b) => (a.id < b.id ? -1 : 1)).map((r) => ({ id: r.id, type: r.type, f: sortKeys(r.f), s: sortKeys(r.s) })),
);

async function simulate(seed, { steps = 1200 } = {}) {
  const rand = rng(seed);
  const chance = (p) => rand() < p;
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const int = (n) => Math.floor(rand() * n);

  const objects = new MemoryObjectStore();
  const config = { endpoint: 'https://storage.test', bucket: 'bucket', prefix: 'p', accessKeyId: 'a', secretAccessKey: 's', secret: generateSecret() };
  const oracle = new Map();
  const devices = [];
  const stats = { edits: 0, rounds: 0, failed: 0, crashes: 0, compactions: 0, requests: 0, garbled: 0 };
  let calm = false; // true once the faults stop: requests then happen at once
  let wallClock = Date.UTC(2026, 5, 1);

  // ---- the object store as each tab sees it: requests wait to be delivered
  const facade = (tab) => {
    const request = (op, args) => {
      if (calm) return objects[op](...args);
      return new Promise((resolve, reject) => { tab.pending = { op, args, resolve, reject }; });
    };
    return {
      put: (...a) => request('put', a),
      get: (...a) => request('get', a),
      delete: (...a) => request('delete', a),
      list: (...a) => request('list', a),
    };
  };

  async function deliver(tab) {
    const { op, args, resolve, reject } = tab.pending;
    tab.pending = null;
    stats.requests++;
    if (chance(0.03)) return reject(new Error('simulated: request failed'));
    const result = await objects[op](...args);
    if ((op === 'put' || op === 'delete') && chance(0.06)) return reject(new Error('simulated: response lost'));
    // The store returns something other than the object asked for.
    if (op === 'get' && result && chance(0.04)) {
      stats.garbled++;
      return resolve(chance(0.5) ? new TextEncoder().encode('<html>502 Bad Gateway</html>') : result.slice(0, Math.floor(result.length / 2)));
    }
    return resolve(result);
  }

  // ---- devices and tabs
  async function openTab(device) {
    const tab = { device, pending: null, round: null };
    tab.store = await TodoStore.open({ backend: device.backend, now: () => wallClock + device.offset + device.ticks++ });
    tab.engine = await createEngine({ replica: tab.store.replica, config, objects: facade(tab), compactAfter: device.compactAfter });
    // The oracle hears of every edit directly.
    tab.store.subscribe(({ ids, origin }) => {
      if (origin !== 'local') return;
      for (const id of ids) oracle.set(id, mergeRecord(oracle.get(id), tab.store.replica.get(id)));
    });
    return tab;
  }

  async function addDevice() {
    const device = {
      backend: new MemoryBackend(),
      offset: int(6 * 3600_000) - 3 * 3600_000, // clock up to three hours out
      ticks: 0,
      compactAfter: 2 + int(5),
      syncing: false, // stands in for the lock that lets one tab sync at a time
      tabs: [],
    };
    const tabCount = chance(0.3) ? 2 : 1;
    for (let i = 0; i < tabCount; i++) device.tabs.push(await openTab(device));
    devices.push(device);
  }

  const allTabs = () => devices.flatMap((d) => d.tabs);

  // Wait until every running round is stopped at a request (or has finished).
  async function quiesce() {
    do await tick(); while (allTabs().some((t) => t.round && !t.pending));
  }

  function startRound(tab) {
    const { device } = tab;
    if (device.syncing || tab.round) return;
    device.syncing = true;
    const round = {};
    tab.round = round;
    stats.rounds++;
    tab.engine.sync().then(
      (result) => { if (result.compacted) stats.compactions++; },
      (err) => {
        if (!/^simulated:/.test(err.message)) throw err;
        stats.failed++;
      },
    ).then(() => {
      if (tab.round !== round) return; // the device crashed meanwhile
      tab.round = null;
      device.syncing = false;
    }).catch((err) => { stats.error ??= err; });
  }

  // The device dies mid-round. A request in flight may or may not have reached
  // the store. It then starts again from what is in its storage.
  async function crash(device) {
    stats.crashes++;
    for (const tab of device.tabs) {
      if (tab.pending && (tab.pending.op === 'put' || tab.pending.op === 'delete') && chance(0.5)) await objects[tab.pending.op](...tab.pending.args);
      tab.pending = null; // the abandoned round stays frozen at this request for ever
      tab.round = null;
    }
    device.syncing = false;
    const count = device.tabs.length;
    device.tabs = [];
    for (let i = 0; i < count; i++) device.tabs.push(await openTab(device));
  }

  function edit(tab) {
    const { store } = tab;
    stats.edits++;
    const lists = [INBOX, ...store.lists().map((l) => l.id)];
    const tasks = lists.flatMap((id) => [...store.tasksIn(id).open, ...store.tasksIn(id).completed]);
    const roll = rand();
    const n = stats.edits;
    if (roll < 0.3 || !tasks.length) return store.addTask({ title: `task ${n}`, listId: pick(lists), important: chance(0.2), myDay: chance(0.2) });
    const task = pick(tasks);
    if (roll < 0.42) return store.setCompleted(task.id, !task.completed);
    if (roll < 0.54) return store.updateTask(task.id, { title: `renamed ${n}`, note: chance(0.5) ? `note ${n}` : '' });
    if (roll < 0.62) return store.addStep(task.id, `step ${n}`);
    if (roll < 0.68 && task.steps.length) return store.updateStep(pick(task.steps).id, { completed: chance(0.5), title: `step ${n}` });
    if (roll < 0.76) return store.moveTask(task.id, { before: chance(0.5) ? pick(tasks).id : null });
    if (roll < 0.82) return store.updateTask(task.id, { listId: pick(lists), dueDate: chance(0.5) ? '2026-07-04' : null });
    if (roll < 0.88) return store.deleteTask(task.id);
    if (roll < 0.94) return store.createList(`list ${n}`);
    if (lists.length > 1) return chance(0.5) ? store.deleteList(pick(lists.slice(1))) : store.renameList(pick(lists.slice(1)), `list ${n}`);
    return store.setImportant(task.id, !task.important);
  }

  // ---- the run
  await addDevice();
  await addDevice();
  for (let step = 0; step < steps; step++) {
    wallClock += int(2000);
    const waiting = allTabs().filter((t) => t.pending);
    const roll = rand();
    if (roll < 0.55 && waiting.length) await deliver(pick(waiting));
    else if (roll < 0.72) edit(pick(allTabs()));
    else if (roll < 0.965) startRound(pick(allTabs()));
    else if (roll < 0.98) await crash(pick(devices));
    else if (roll < 0.99 && devices.length < 5) await addDevice();
    else pick(devices).offset -= int(3600_000); // a clock is set back
    await quiesce();
    if (stats.error) throw stats.error;
  }

  // ---- faults stop; let everything in flight finish, then sync until quiet
  calm = true;
  for (const tab of allTabs().filter((t) => t.pending)) {
    const { op, args, resolve } = tab.pending;
    tab.pending = null;
    resolve(await objects[op](...args));
  }
  await quiesce();
  if (stats.error) throw stats.error;
  let quiet = false;
  for (let pass = 0; pass < 20 && !quiet; pass++) {
    quiet = true;
    for (const tab of allTabs()) {
      const r = await tab.engine.sync();
      assert.deepEqual(r.warnings, [], 'no warnings');
      if (r.pulled || r.pushed) quiet = false;
    }
  }
  assert.ok(quiet, 'devices settle');

  const late = { backend: new MemoryBackend(), offset: 0, ticks: 0, compactAfter: 1000, tabs: [] };
  late.tabs.push(await openTab(late));
  await late.tabs[0].engine.sync();

  const expected = canonical(oracle.values());
  for (const [i, device] of [...devices, late].entries()) {
    const actual = canonical(await device.tabs[0].store.replica.stored());
    if (actual !== expected) {
      const have = new Map(JSON.parse(actual).map((r) => [r.id, JSON.stringify(r)]));
      const want = new Map(JSON.parse(expected).map((r) => [r.id, JSON.stringify(r)]));
      const wrong = [...want].filter(([id, r]) => have.get(id) !== r).map(([id, r]) => `want ${r}\nhave ${have.get(id)}`);
      assert.fail(`seed ${seed}: device ${i}${device === late ? ' (late joiner)' : ''} differs from the oracle in ${wrong.length} of ${want.size} records, e.g.\n${wrong[0]}`);
    }
  }
  stats.records = oracle.size;
  stats.objects = objects.objects.size;
  stats.devices = devices.length;
  return stats;
}

test('simulation: every edit reaches every device, whatever happens along the way', async () => {
  const seeds = process.env.SIM_SEED
    ? [Number(process.env.SIM_SEED)]
    : Array.from({ length: Number(process.env.SIM_RUNS || 100) }, (_, i) => i + 1);
  const total = { edits: 0, rounds: 0, failed: 0, crashes: 0, compactions: 0, requests: 0, garbled: 0, records: 0 };
  for (const seed of seeds) {
    const stats = await simulate(seed);
    for (const k of Object.keys(total)) total[k] += stats[k];
  }
  console.log(`simulation: ${seeds.length} runs; per run ${Object.entries(total).map(([k, v]) => `${(v / seeds.length).toFixed(1)} ${k}`).join(', ')}`);
  // The run must actually have exercised what it claims to.
  const per = (k) => total[k] / seeds.length;
  if (seeds.length >= 20) {
    assert.ok(per('edits') > 100 && per('rounds') > 80, 'plenty of edits and sync rounds');
    assert.ok(per('failed') > 5 && per('crashes') > 5, 'plenty of failures and crashes');
    assert.ok(per('compactions') > 3, 'plenty of compactions');
    assert.ok(per('garbled') > 3, 'plenty of garbled reads');
  }
});
