import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryObjectStore, createSync, generateSecret, signRequest, deriveKeys, seal } from '../src/index.js';
import { utf8 } from '../src/bytes.js';
import { INBOX } from './vendor/store-js/index.js';
import { startFakeS3 } from '../tools/fake-s3.mjs';
import { baseConfig, makeDevice, contents, settle, rng } from './helpers.mjs';

const titles = (device, view = INBOX) => device.store.tasksIn(view).open.map((t) => t.title).sort();
const puts = (objects) => [...objects.objects.keys()];

test('two devices exchange changes, and nothing readable is stored', async () => {
  const objects = new MemoryObjectStore();
  const config = baseConfig();
  const phone = await makeDevice({ objects, config });
  const laptop = await makeDevice({ objects, config });

  const milk = phone.store.addTask({ title: 'Buy milk' });
  assert.deepEqual(await phone.sync(), { pulled: 0, pushed: 1, compacted: false, warnings: [] });
  assert.deepEqual(await laptop.sync(), { pulled: 1, pushed: 0, compacted: false, warnings: [] });
  assert.deepEqual(titles(laptop), ['Buy milk']);

  // Both edit the same task, in different ways, before syncing.
  laptop.store.setImportant(milk, true);
  laptop.store.addTask({ title: 'Laptop task' });
  phone.store.updateTask(milk, { note: 'Semi-skimmed' });
  phone.store.addStep(milk, 'Check the fridge');
  await settle([phone, laptop]);
  assert.equal(contents(phone), contents(laptop));
  const task = phone.store.getTask(milk);
  assert.deepEqual([task.important, task.note, task.steps.length], [true, 'Semi-skimmed', 1]);
  assert.deepEqual(titles(phone), ['Buy milk', 'Laptop task']);

  const { vaultId } = await deriveKeys(config.secret);
  for (const [key, bytes] of objects.objects) {
    assert.match(key, new RegExp(`^user/${vaultId}/[0-9a-f-]{36}/\\d{10}$`));
    const text = Buffer.from(bytes).toString('latin1');
    for (const word of ['milk', 'Laptop', 'fridge', 'title', 'records']) assert.ok(!text.includes(word), `${word} is not visible in ${key}`);
  }
});

test('a round with nothing to do costs one listing per device and writes nothing', async () => {
  const objects = new MemoryObjectStore();
  const config = baseConfig();
  const a = await makeDevice({ objects, config });
  const b = await makeDevice({ objects, config });
  const c = await makeDevice({ objects, config });
  for (const d of [a, b, c]) d.store.addTask({ title: `from ${d.id}` });
  await settle([a, b, c]);
  const before = puts(objects);
  objects.requests = 0;
  assert.deepEqual(await a.sync(), { pulled: 0, pushed: 0, compacted: false, warnings: [] });
  assert.equal(objects.requests, 3, 'one listing of devices, one per other device');
  assert.deepEqual(puts(objects), before);
});

test('a device that joins later receives everything, including deletions', async () => {
  const objects = new MemoryObjectStore();
  const config = baseConfig();
  const a = await makeDevice({ objects, config });
  const list = a.store.createList('Trip');
  const keep = a.store.addTask({ title: 'Keep', listId: list, dueDate: '2026-12-24' });
  const gone = a.store.addTask({ title: 'Gone' });
  await a.sync();
  a.store.deleteTask(gone);
  a.store.setCompleted(keep, true);
  await a.sync();

  const b = await makeDevice({ objects, config });
  b.store.addTask({ title: 'Made before joining' });
  await settle([b, a]);
  assert.equal(contents(a), contents(b));
  assert.deepEqual(b.store.lists().map((l) => l.name), ['Trip']);
  assert.equal(b.store.getTask(keep).completed, true);
  assert.equal(b.store.getTask(gone), null);
  assert.deepEqual(titles(a), ['Made before joining']);
});

test('data already on a device when sync is first set up is uploaded', async () => {
  const objects = new MemoryObjectStore();
  const config = baseConfig();
  const a = await makeDevice({ objects, config });
  a.store.addTask({ title: 'Old one' });
  a.store.addTask({ title: 'Old two' });
  // As if those were written long before sync existed: nothing in the outbox.
  await a.store.replica.acknowledge((await a.store.replica.outbox()).entries);
  assert.equal((await a.sync()).pushed, 2);
  const b = await makeDevice({ objects, config });
  await b.sync();
  assert.deepEqual(titles(b), ['Old one', 'Old two']);
});

test('a failed upload is retried, and never reuses its sequence number', async () => {
  const objects = new MemoryObjectStore();
  const config = baseConfig();
  const a = await makeDevice({ objects, config });
  const b = await makeDevice({ objects, config });
  a.store.addTask({ title: 'One' });

  const realPut = objects.put.bind(objects);
  // The upload reaches the store, but we never hear back.
  objects.put = async (key, bytes) => {
    await realPut(key, bytes);
    throw new TypeError('network dropped');
  };
  await assert.rejects(a.sync(), /network dropped/);
  await b.sync(); // b already has the object a thinks it failed to write
  assert.deepEqual(titles(b), ['One']);

  objects.put = realPut;
  a.store.addTask({ title: 'Two' });
  assert.equal((await a.sync()).pushed, 2, 'the unacknowledged record is sent again, with the new one');
  assert.deepEqual(puts(objects).map((k) => k.slice(-2)), ['01', '02']);
  await b.sync();
  assert.deepEqual(titles(b), ['One', 'Two']);
});

test('if fetched records cannot be stored, they are fetched again next time', async () => {
  const objects = new MemoryObjectStore();
  const config = baseConfig();
  const a = await makeDevice({ objects, config });
  const b = await makeDevice({ objects, config });
  a.store.addTask({ title: 'Important news' });
  await a.sync();

  const realPut = b.backend.putRecords.bind(b.backend);
  b.backend.putRecords = async () => { throw new Error('disk full'); };
  b.store.onError(() => {});
  await assert.rejects(b.sync(), /disk full/);
  b.backend.putRecords = realPut;

  // b restarts, having stored nothing: it must not believe it is up to date.
  const restarted = await makeDevice({ objects, config, backend: b.backend });
  assert.deepEqual(titles(restarted), []);
  await restarted.sync();
  assert.deepEqual(titles(restarted), ['Important news']);
});

test('unreadable objects are skipped with a warning; newer formats wait', async () => {
  const objects = new MemoryObjectStore();
  const config = baseConfig();
  const { key, vaultId } = await deriveKeys(config.secret);
  const a = await makeDevice({ objects, config });
  const b = await makeDevice({ objects, config });
  a.store.addTask({ title: 'First' });
  await a.sync();
  const mine = `user/${vaultId}/${a.id}/`;

  // Junk in a's stream, then a good object after it.
  await objects.put(`${mine}0000000002`, utf8('not ours at all'));
  const { key: wrongKey } = await deriveKeys(generateSecret());
  await objects.put(`${mine}0000000003`, await seal(wrongKey, `${vaultId}/${a.id}/0000000003`, utf8('{}')));
  await objects.put(`${mine}0000000004`, await seal(key, `${vaultId}/${a.id}/0000000004`, utf8('{"v":1,"records":"nope"}')));
  await objects.put(`${mine}notes.txt`, utf8('stray file'));
  // Move a's own numbering past them, as if it had written them.
  const skipTo = async (seq) => {
    const state = await a.store.replica.getMeta('sync.state');
    state.targets[state.current].seq = seq;
    await a.store.replica.setMeta('sync.state', state);
  };
  await skipTo(4);
  a.store.addTask({ title: 'Second' });
  await a.sync();

  const result = await b.sync();
  assert.equal(result.warnings.length, 3);
  assert.match(result.warnings[0], /Skipped an unreadable object/);
  assert.deepEqual(titles(b), ['First', 'Second']);
  assert.deepEqual((await b.sync()).warnings, [], 'they are not looked at again');

  // An object in a format from the future is left alone, with what follows it.
  const future = JSON.stringify({ v: 2, records: [], shiny: true });
  await objects.put(`${mine}0000000006`, await seal(key, `${vaultId}/${a.id}/0000000006`, utf8(future)));
  await skipTo(6);
  a.store.addTask({ title: 'Third' });
  await a.sync();
  const waiting = await b.sync();
  assert.match(waiting.warnings[0], /newer version of the app/);
  assert.deepEqual(titles(b), ['First', 'Second']);
  assert.match((await b.sync()).warnings[0], /newer version/, 'it keeps saying so until updated');
});

test('devices with a different secret share a bucket without seeing each other', async () => {
  const objects = new MemoryObjectStore();
  const mine = await makeDevice({ objects, config: baseConfig() });
  const theirs = await makeDevice({ objects, config: baseConfig() });
  mine.store.addTask({ title: 'Mine' });
  theirs.store.addTask({ title: 'Theirs' });
  await settle([mine, theirs]);
  assert.deepEqual(titles(mine), ['Mine']);
  assert.deepEqual(titles(theirs), ['Theirs']);
});

test('pointing a device at different storage sends everything there', async () => {
  const first = new MemoryObjectStore();
  const second = new MemoryObjectStore();
  const config = baseConfig();
  const a = await makeDevice({ objects: first, config });
  a.store.addTask({ title: 'Travels with me' });
  await a.sync();

  const moved = { ...config, bucket: 'new-bucket' };
  const engine = await createSync({ replica: a.store.replica, config: moved, objects: second });
  a.store.addTask({ title: 'Added after the move' });
  assert.equal((await engine.sync()).pushed, 2);
  const b = await makeDevice({ objects: second, config: moved });
  await b.sync();
  assert.deepEqual(titles(b), ['Added after the move', 'Travels with me']);

  // And back: the first storage gets what it missed, without reusing numbers.
  assert.equal((await a.sync()).pushed, 2);
  assert.deepEqual(puts(first).map((k) => k.slice(-2)), ['01', '02']);
});

test('compaction replaces the history with one object, and nobody loses anything', async () => {
  const objects = new MemoryObjectStore();
  const config = baseConfig();
  const a = await makeDevice({ objects, config, compactAfter: 6 });
  const b = await makeDevice({ objects, config, compactAfter: 1000 });
  const lagging = await makeDevice({ objects, config, compactAfter: 1000 });

  a.store.addTask({ title: 'Early' });
  await settle([a, b, lagging]); // lagging has seen only this
  let compacted = false;
  for (let i = 0; i < 6 && !compacted; i++) {
    a.store.addTask({ title: `a${i}` });
    b.store.addTask({ title: `b${i}` });
    b.store.setCompleted(b.store.addTask({ title: `done${i}` }), true);
    await b.sync();
    compacted = (await a.sync()).compacted;
  }
  assert.ok(compacted);
  assert.equal(objects.objects.size, 1, 'only the compaction object is left');
  assert.ok(puts(objects)[0].includes(a.id));

  // b carries on, and the lagging device catches up from the compaction object.
  b.store.addTask({ title: 'After' });
  await settle([b, a, lagging]);
  assert.equal(contents(a), contents(b));
  assert.equal(contents(a), contents(lagging));

  const fresh = await makeDevice({ objects, config });
  await fresh.sync();
  assert.equal(contents(fresh), contents(a));
  assert.ok(titles(fresh).includes('Early') && titles(fresh).includes('After'));
});

test('an object deleted by a compaction while we were reading is not an error', async () => {
  const objects = new MemoryObjectStore();
  const config = baseConfig();
  const a = await makeDevice({ objects, config, compactAfter: 2 });
  const b = await makeDevice({ objects, config, compactAfter: 1000 });
  const reader = await makeDevice({ objects, config, compactAfter: 1000 });
  b.store.addTask({ title: 'From b' });
  await b.sync();

  // The reader lists b's object, but a compacts (deleting it) before the fetch.
  const realGet = objects.get.bind(objects);
  let interfered = false;
  objects.get = async (key) => {
    if (!interfered) {
      interfered = true;
      objects.get = realGet;
      a.store.addTask({ title: 'From a' });
      assert.equal((await a.sync()).compacted, true);
      a.store.addTask({ title: 'More from a' });
      await a.sync();
      assert.equal(await realGet(key), null, 'the object the reader is about to fetch is gone');
    }
    return realGet(key);
  };
  await reader.sync();
  await settle([reader, a, b]);
  assert.deepEqual(titles(reader), ['From a', 'From b', 'More from a']);
  assert.equal(contents(reader), contents(a));
});

test('many devices, random edits, random sync order: everyone converges', async () => {
  for (const seed of [1, 2, 3]) {
    const rand = rng(seed);
    const pick = (list) => list[Math.floor(rand() * list.length)];
    const objects = new MemoryObjectStore();
    const config = baseConfig();
    const devices = [];
    for (let i = 0; i < 4; i++) devices.push(await makeDevice({ objects, config, compactAfter: 5 + i * 3, clock: { t: Date.UTC(2026, 0, 1) + i * 977 } }));

    for (let step = 0; step < 400; step++) {
      const d = pick(devices);
      const { store } = d;
      const all = [...store.tasksIn(INBOX).open, ...store.tasksIn(INBOX).completed];
      const roll = rand();
      if (roll < 0.25) await d.sync();
      else if (roll < 0.5 || !all.length) store.addTask({ title: `task ${seed}-${step}`, important: rand() < 0.3 });
      else if (roll < 0.6) store.setCompleted(pick(all).id, rand() < 0.7);
      else if (roll < 0.7) store.updateTask(pick(all).id, { title: `renamed ${step}`, note: `note ${step}` });
      else if (roll < 0.8) store.addStep(pick(all).id, `step ${step}`);
      else if (roll < 0.9) store.moveTask(pick(all).id, { before: rand() < 0.5 ? pick(all).id : null });
      else store.deleteTask(pick(all).id);
    }
    await settle(devices);
    const late = await makeDevice({ objects, config });
    await late.sync();
    for (const d of [...devices.slice(1), late]) assert.equal(contents(d), contents(devices[0]), `seed ${seed}`);
    assert.ok(devices[0].store.replica.records.size > 50);
    assert.ok(objects.objects.size < 60, `compaction keeps the store small (${objects.objects.size} objects)`);
  }
});

test('end to end over HTTP, with signed requests', async () => {
  const credentials = { accessKeyId: 'ak', secretAccessKey: 'sk' };
  const server = await startFakeS3({ credentials, sign: signRequest, pageSize: 2 });
  try {
    const config = { ...baseConfig(), endpoint: server.url, ...credentials };
    const a = await makeDevice({ config, compactAfter: 4 });
    const b = await makeDevice({ config, compactAfter: 1000 });
    for (let i = 0; i < 6; i++) {
      a.store.addTask({ title: `a${i}` });
      b.store.addTask({ title: `b${i}` });
      await a.sync();
      await b.sync();
    }
    await settle([a, b]);
    assert.equal(contents(a), contents(b));
    assert.equal(titles(a).length, 12);
    assert.ok(server.requests.some((r) => r.method === 'DELETE'), 'compaction ran');
    assert.ok([...server.buckets.get('bucket').keys()].every((k) => k.startsWith('user/')));

    const wrong = await makeDevice({ config: { ...config, secretAccessKey: 'bad' } });
    await assert.rejects(wrong.sync(), (err) => err.status === 403);
  } finally {
    await server.close();
  }
});

test('compaction includes what another tab on the same device wrote', async () => {
  const objects = new MemoryObjectStore();
  const config = baseConfig();
  // Two tabs: two stores over one storage backend, not (yet) hearing from each other.
  const tab1 = await makeDevice({ objects, config, compactAfter: 2 });
  const tab2 = await makeDevice({ objects, config, compactAfter: 1000, backend: tab1.backend });
  assert.equal(tab1.id, tab2.id);
  tab2.store.addTask({ title: 'From the other tab' });
  await tab2.sync();
  tab1.store.addTask({ title: 'From this tab' });
  assert.equal((await tab1.sync()).compacted, true);
  assert.equal(objects.objects.size, 1);
  const other = await makeDevice({ objects, config });
  await other.sync();
  assert.deepEqual(titles(other), ['From the other tab', 'From this tab']);
});
