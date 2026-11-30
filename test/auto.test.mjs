import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { AutoSync, MemoryObjectStore } from '../src/index.js';
import { INBOX } from './vendor/store-js/index.js';
import { baseConfig, makeDevice } from './helpers.mjs';

async function until(check, what) {
  for (let i = 0; i < 400; i++) {
    if (await check()) return;
    await sleep(5);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const titles = (device) => device.store.tasksIn(INBOX).open.map((t) => t.title).sort();

test('changes travel between devices without anyone asking', async () => {
  const objects = new MemoryObjectStore();
  const config = baseConfig();
  const a = await makeDevice({ objects, config });
  const b = await makeDevice({ objects, config });
  const statuses = [];
  const autos = [a, b].map((d, i) => new AutoSync({
    engine: d.engine, replica: d.store.replica, interval: 20, debounce: 5, onStatus: (s) => i === 0 && statuses.push(s.state),
  }));
  try {
    for (const auto of autos) auto.start();
    a.store.addTask({ title: 'From a' });
    b.store.addTask({ title: 'From b' });
    await until(() => titles(a).length === 2 && titles(b).length === 2, 'both devices to have both tasks');
    assert.ok(statuses.includes('syncing') && statuses.includes('idle'));
    assert.ok(autos[0].status.lastSyncedAt > 0);

    // An imported backup is sent on too.
    const other = await makeDevice({ objects: new MemoryObjectStore(), config: baseConfig() });
    other.store.addTask({ title: 'Imported' });
    a.store.importData(other.store.exportData());
    await until(() => titles(b).includes('Imported'), 'the import to reach b');
  } finally {
    for (const auto of autos) auto.stop();
  }
});

test('failures are reported and retried', async () => {
  const objects = new MemoryObjectStore();
  const a = await makeDevice({ objects, config: baseConfig() });
  const realList = objects.list.bind(objects);
  objects.list = async () => { throw new TypeError('offline'); };
  const auto = new AutoSync({ engine: a.engine, replica: a.store.replica, interval: 20, debounce: 5 });
  try {
    auto.start();
    await until(() => auto.status.state === 'error', 'the error to be reported');
    assert.equal(auto.status.error.message, 'offline');
    assert.equal(auto.status.lastSyncedAt, null);
    objects.list = realList;
    a.store.addTask({ title: 'Made while offline' });
    await auto.trigger();
    assert.equal(auto.status.state, 'idle');
    assert.equal(auto.status.error, null);
    assert.equal(objects.objects.size, 1);
  } finally {
    auto.stop();
  }
});

test('only one round runs at a time, and stop() stops', async () => {
  const objects = new MemoryObjectStore();
  const a = await makeDevice({ objects, config: baseConfig() });
  let running = 0;
  let most = 0;
  let rounds = 0;
  const engine = {
    async sync() {
      rounds++;
      most = Math.max(most, ++running);
      await sleep(10);
      running--;
      return { pulled: 0, pushed: 0, compacted: false, warnings: [] };
    },
  };
  const held = [];
  const auto = new AutoSync({ engine, replica: a.store.replica, interval: 10_000, debounce: 1, lock: async (fn) => { held.push(1); return fn(); } });
  auto.start();
  await Promise.all([auto.trigger(), auto.trigger(), auto.trigger()]);
  await until(() => rounds >= 2, 'the follow-up round');
  assert.equal(most, 1);
  assert.equal(held.length, rounds);
  auto.stop();
  const before = rounds;
  a.store.addTask({ title: 'After stop' });
  await sleep(40);
  assert.equal(rounds, before);
});
