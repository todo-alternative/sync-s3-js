import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryObjectStore, generateSecret, signRequest, deriveKeys, seal } from '../src/index.js';
import { utf8 } from '../src/bytes.js';
import { INBOX } from './vendor/store-js/index.js';
import { startFakeS3 } from '../tools/fake-s3.mjs';
import { baseConfig, createEngine, makeDevice, contents, settle, rng } from './helpers.mjs';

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

const DAY = 24 * 3600 * 1000;

test('junk in the storage does not hold anything up, and is given up on only after days', async () => {
  const objects = new MemoryObjectStore();
  const config = baseConfig();
  const { key, vaultId } = await deriveKeys(config.secret);
  const a = await makeDevice({ objects, config });
  const b = await makeDevice({ objects, config, compactAfter: 3 });
  a.store.addTask({ title: 'First' });
  await a.sync();
  const mine = `user/${vaultId}/${a.id}/`;

  // Three kinds of junk in a's stream, then a good object after them.
  await objects.put(`${mine}0000000002`, utf8('not ours at all'));
  const { key: wrongKey } = await deriveKeys(generateSecret());
  await objects.put(`${mine}0000000003`, await seal(wrongKey, `${vaultId}/${a.id}/0000000003`, utf8('{}')));
  await objects.put(`${mine}0000000004`, await seal(key, `${vaultId}/${a.id}/0000000004`, utf8('{"v":1,"records":"nope"}')));
  await objects.put(`${mine}notes.txt`, utf8('stray file'));
  // Move a's own numbering past them, as if it had written them.
  const state = await a.store.replica.getMeta('sync.state');
  state.targets[state.current].seq = 4;
  await a.store.replica.setMeta('sync.state', state);
  a.store.addTask({ title: 'Second' });
  await a.sync();

  assert.deepEqual((await b.sync()).warnings, []);
  assert.deepEqual(titles(b), ['First', 'Second'], 'what follows the junk arrives at once');

  // b keeps trying, quietly, and meanwhile its compactions leave the junk
  // alone: it has not merged those objects, so it may not delete them.
  for (let i = 0; i < 8; i++) {
    b.clock.t += DAY / 4;
    b.store.addTask({ title: `b${i}` });
    assert.deepEqual((await b.sync()).warnings, []);
  }
  const left = puts(objects).filter((k) => k.startsWith(mine)).map((k) => k.slice(mine.length)).sort();
  assert.deepEqual(left, ['0000000002', '0000000003', '0000000004', '0000000005', 'notes.txt'], 'covered only up to the first unread object');

  // After three days of failing, they are given up on, and can be cleaned up.
  b.clock.t += 2 * DAY;
  const gaveUp = await b.sync();
  assert.equal(gaveUp.warnings.length, 3);
  assert.match(gaveUp.warnings[0], /Gave up on an object in the storage that could not be read/);
  assert.deepEqual((await b.sync()).warnings, [], 'and are not mentioned again');
  for (let i = 0; i < 4; i++) {
    b.store.addTask({ title: `later${i}` });
    await b.sync();
  }
  assert.deepEqual(puts(objects).filter((k) => k.startsWith(mine)).map((k) => k.slice(mine.length)), ['notes.txt']);
  await a.sync();
  assert.equal(contents(a), contents(b));
});

test('an object the store briefly returns wrongly is not lost', async () => {
  const objects = new MemoryObjectStore();
  const config = baseConfig();
  const a = await makeDevice({ objects, config });
  const b = await makeDevice({ objects, config, compactAfter: 2 });
  a.store.addTask({ title: 'Garbled at first' });
  await a.sync();
  a.store.addTask({ title: 'Read fine' });
  await a.sync();
  const [firstKey] = puts(objects);

  // The store serves rubbish for a's first object for a while.
  const realGet = objects.get.bind(objects);
  let broken = true;
  objects.get = async (k) => (broken && k === firstKey ? utf8('<html>502 Bad Gateway</html>') : realGet(k));

  assert.deepEqual(await b.sync(), { pulled: 1, pushed: 0, compacted: true, warnings: [] });
  assert.deepEqual(titles(b), ['Read fine']);
  assert.ok(puts(objects).includes(firstKey), 'compaction did not delete the object it could not read');
  b.store.addTask({ title: 'From b meanwhile' });
  await b.sync();
  assert.ok(puts(objects).includes(firstKey));

  broken = false;
  assert.equal((await b.sync()).pulled, 1);
  assert.deepEqual(titles(b), ['From b meanwhile', 'Garbled at first', 'Read fine']);
  await settle([a, b]);
  assert.equal(contents(a), contents(b));
  const c = await makeDevice({ objects, config });
  await c.sync();
  assert.equal(contents(c), contents(a));
});

test('an unread object that another device compacts away arrives by that route', async () => {
  const objects = new MemoryObjectStore();
  const config = baseConfig();
  const a = await makeDevice({ objects, config });
  const b = await makeDevice({ objects, config });
  const compactor = await makeDevice({ objects, config, compactAfter: 2 });
  a.store.addTask({ title: 'Hard to read' });
  await a.sync();
  const [key] = puts(objects);

  const realGet = objects.get.bind(objects);
  let brokenForB = true;
  objects.get = async (k) => (brokenForB && k === key ? utf8('garbage') : realGet(k));
  await b.sync();
  assert.deepEqual(titles(b), []);

  // Another device, which reads it fine, compacts: the object is deleted.
  brokenForB = false;
  a.store.addTask({ title: 'Another' });
  await a.sync();
  assert.equal((await compactor.sync()).compacted, true);
  assert.ok(!puts(objects).includes(key));
  assert.deepEqual((await b.sync()).warnings, []);
  assert.deepEqual(titles(b), ['Another', 'Hard to read']);
  const state = await b.store.replica.getMeta('sync.state');
  assert.deepEqual(state.targets[state.current].retry, {}, 'nothing left to retry');
});

test('objects in a newer format wait for the app to be updated', async () => {
  const objects = new MemoryObjectStore();
  const config = baseConfig();
  const { key, vaultId } = await deriveKeys(config.secret);
  const a = await makeDevice({ objects, config });
  const b = await makeDevice({ objects, config });
  a.store.addTask({ title: 'First' });
  await a.sync();
  const mine = `user/${vaultId}/${a.id}/`;
  await objects.put(`${mine}0000000002`, await seal(key, `${vaultId}/${a.id}/0000000002`, utf8(JSON.stringify({ v: 2, records: [], shiny: true }))));
  const state = await a.store.replica.getMeta('sync.state');
  state.targets[state.current].seq = 2;
  await a.store.replica.setMeta('sync.state', state);
  a.store.addTask({ title: 'After the new format' });
  await a.sync();

  const waiting = await b.sync();
  assert.match(waiting.warnings[0], /newer version of the app/);
  assert.deepEqual(titles(b), ['First'], 'nothing after it is read either, since it may depend on it');
  b.clock.t += 30 * DAY;
  assert.match((await b.sync()).warnings[0], /newer version/, 'it keeps saying so, however long, until updated');
  assert.deepEqual(titles(b), ['First']);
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
  const engine = await createEngine({ replica: a.store.replica, config: moved, objects: second });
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

test('junk with a high number in a device\'s folder does not hide what that device writes next', async () => {
  const objects = new MemoryObjectStore();
  const config = baseConfig();
  const clock = { t: Date.UTC(2026, 11, 4, 9) };
  const a = await makeDevice({ objects, config, clock });
  const b = await makeDevice({ objects, config, clock });
  a.store.addTask({ title: 'Before the junk' });
  await settle([a, b]);
  // Anyone with the storage credentials can write this.
  const { vaultId } = await deriveKeys(config.secret);
  const junk = `user/${vaultId}/${a.id}/9999999999`;
  objects.objects.set(junk, utf8('not one of ours'));
  await b.sync();
  a.store.addTask({ title: 'After the junk' });
  await a.sync();
  assert.equal((await b.sync()).pulled, 1);
  assert.deepEqual(titles(b), ['After the junk', 'Before the junk']);

  // It is given up on in the end, once, and stays given up on.
  const state = async () => Object.values((await b.store.replica.getMeta('sync.state')).targets)[0];
  assert.deepEqual(Object.keys((await state()).retry), [junk]);
  let warnings = 0;
  for (let day = 0; day < 8; day++) {
    clock.t += 24 * 3600 * 1000;
    warnings += (await b.sync()).warnings.length;
  }
  assert.equal(warnings, 1);
  assert.deepEqual([(await state()).retry, (await state()).ignored], [{}, { [junk]: true }]);
  a.store.addTask({ title: 'Later still' });
  await settle([a, b]);
  assert.equal(contents(a), contents(b));
  // And forgotten once it is gone.
  objects.objects.delete(junk);
  await b.sync();
  assert.deepEqual((await state()).ignored, {});
});
