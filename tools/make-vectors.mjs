// Test vectors for ports of this library to other languages (the Android and
// iOS apps). Each file in vectors/ is a set of inputs and the outputs this
// code gives for them; a port is correct when it reproduces them all. The
// rules they exercise are written out in the overview repository's
// docs/formats.md. store-js has the vectors for records and the task model.
//
//   node tools/make-vectors.mjs           write vectors/*.json
//   node tools/make-vectors.mjs --check   exit 1 if they differ from the code
//
// test/vectors.test.mjs runs the check.
//
// The output must not depend on when it runs, so random bytes come from a
// seeded source in place of the real one, and times are fixed. Where a vector
// names random bytes (a nonce), they are the ones this code drew.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.TZ = 'UTC';

// Seeded random bytes (xorshift32), or exactly `forced` if set.
let seed = 1;
let forced = null;
const realCrypto = globalThis.crypto;
Object.defineProperty(globalThis, 'crypto', {
  configurable: true,
  value: {
    subtle: realCrypto.subtle,
    getRandomValues(array) {
      if (forced) {
        if (forced.length !== array.length) throw new Error('forced random bytes of the wrong length');
        array.set(forced);
        forced = null;
        return array;
      }
      for (let i = 0; i < array.length; i++) {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        seed >>>= 0;
        array[i] = seed & 0xff;
      }
      return array;
    },
  },
});

const { utf8, fromUtf8, hex, toBase64Url, fromBase64Url } = await import('../src/bytes.js');
const { isSecret, deriveKeys, seal, open, SealError } = await import('../src/crypto.js');
const { normalizeConfig, encodeSetupCode, decodeSetupCode } = await import('../src/config.js');
const { S3Client } = await import('../src/s3.js');
const { MemoryObjectStore } = await import('../src/memory-store.js');
const { createSync } = await import('../src/index.js');
const { TodoStore } = await import('../test/vendor/store-js/todo.js');
const { MemoryBackend } = await import('../test/vendor/store-js/backends/memory.js');

const root = fileURLToPath(new URL('..', import.meta.url));
export const dir = join(root, 'vectors');

const fromHex = (h) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const message = (fn) => {
  try {
    fn();
    return null;
  } catch (err) {
    return err.message;
  }
};

// Fixed secrets: bytes 0..31, and bytes 255..224.
const SECRET_A = toBase64Url(Uint8Array.from({ length: 32 }, (_, i) => i));
const SECRET_B = toBase64Url(Uint8Array.from({ length: 32 }, (_, i) => 255 - i));

// HKDF output as bytes, for checking a port's derivation on its own. (The
// library's own key is not extractable; this repeats its parameters.)
async function objectKeyHex(secret) {
  const base = await crypto.subtle.importKey('raw', fromBase64Url(secret), 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: utf8('todo-alternative/v1'), info: utf8('object-encryption') }, base, 256);
  return hex(bits);
}

async function sealWith(key, name, plaintext, nonceHex) {
  forced = fromHex(nonceHex);
  return seal(key, name, plaintext);
}

// ------------------------------------------------------------ encryption

async function cryptoVectors() {
  const derive = [];
  for (const secret of [SECRET_A, SECRET_B, toBase64Url(new Uint8Array(32))]) {
    derive.push({ secret, objectKey: await objectKeyHex(secret), vaultId: (await deriveKeys(secret)).vaultId });
  }

  const { key, vaultId } = await deriveKeys(SECRET_A);
  const name = `${vaultId}/0f8fad5b-d9cb-469f-a165-70867728950e/0000000001`;
  const sealCases = [
    { name, nonce: '000102030405060708090a0b', plaintext: '{"v":1,"records":[]}' },
    { name, nonce: 'ffffffffffffffffffffffff', plaintext: '' },
    { name: 'x', nonce: 'a1a2a3a4a5a6a7a8a9aaabac', plaintext: 'Ünïcödé ✓ 🙂' },
  ];
  const sealed = [];
  for (const c of sealCases) {
    const bytes = await sealWith(key, c.name, utf8(c.plaintext), c.nonce);
    sealed.push({ secret: SECRET_A, ...c, sealed: hex(bytes) });
  }

  const good = fromHex(sealed[0].sealed);
  const altered = (fn) => {
    const b = Uint8Array.from(good);
    fn(b);
    return hex(b);
  };
  const openCases = [
    { about: 'sound', name, sealed: sealed[0].sealed },
    { about: 'sound, empty plaintext', name, sealed: sealed[1].sealed },
    { about: 'the name of another object', name: name.replace(/1$/, '2'), sealed: sealed[0].sealed },
    { about: 'a byte of the ciphertext changed', name, sealed: altered((b) => { b[20] ^= 1; }) },
    { about: 'a byte of the tag changed', name, sealed: altered((b) => { b[b.length - 1] ^= 0x80; }) },
    { about: 'a byte of the nonce changed', name, sealed: altered((b) => { b[4] ^= 1; }) },
    { about: 'version 2', name, sealed: altered((b) => { b[3] = 2; }) },
    { about: 'version 0', name, sealed: altered((b) => { b[3] = 0; }) },
    { about: 'not starting with TDA', name, sealed: altered((b) => { b[0] = 0x74; }) },
    { about: 'an error page from the storage', name, sealed: hex(utf8('<?xml version="1.0"?><Error><Code>AccessDenied</Code></Error>')) },
    { about: 'only the header', name, sealed: sealed[0].sealed.slice(0, 32) },
    { about: 'header and a short tag', name, sealed: sealed[0].sealed.slice(0, 40) },
    { about: 'empty', name, sealed: '' },
  ];
  const opened = [];
  for (const c of openCases) {
    try {
      opened.push({ secret: SECRET_A, ...c, plaintext: hex(await open(key, c.name, fromHex(c.sealed))) });
    } catch (err) {
      if (!(err instanceof SealError)) throw err;
      opened.push({ secret: SECRET_A, ...c, error: err.reason });
    }
  }
  opened.push(...await (async () => {
    const other = await deriveKeys(SECRET_B);
    try {
      await open(other.key, name, good);
      throw new Error('opened with the wrong secret');
    } catch (err) {
      return [{ about: 'the wrong secret', secret: SECRET_B, name, sealed: sealed[0].sealed, error: err.reason }];
    }
  })());

  const secrets = [SECRET_A, SECRET_B, `${SECRET_A}=`, SECRET_A.slice(0, 42), `${SECRET_A}A`, `${SECRET_A.slice(0, 42)}+`, `${SECRET_A.slice(0, 42)}/`,
    SECRET_A.replace(/_/g, '/'), ` ${SECRET_A}`, toBase64Url(new Uint8Array(31)), toBase64Url(new Uint8Array(33)), '', 'not a secret', null, 42]
    .map((secret) => ({ secret, valid: isSecret(secret) }));

  const base64url = [[], [0], [0, 0], [0, 0, 0], [251, 255, 254], [255], [0x14, 0xfb, 0x9c, 0x03, 0xd9, 0x7e], [...utf8('todo-alternative')]]
    .map((bytes) => ({ bytes: hex(Uint8Array.from(bytes)), text: toBase64Url(Uint8Array.from(bytes)) }));

  return {
    about: 'Encryption (formats.md section 6). `derive`: from each secret, the AES key (hex; HKDF with info "object-encryption") and vault id. `seal`: sealing `plaintext` (UTF-8) as object `name` with the given 12-byte `nonce` gives `sealed` (hex). `open`: opening `sealed` as `name` with `secret` gives `plaintext` (hex), or fails for `error`: "format", "version" or "auth". `secrets`: whether each value is a valid secret. `base64url`: bytes (hex) and their base64url text, both ways.',
    derive,
    seal: sealed,
    open: opened,
    secrets,
    base64url,
  };
}

// ------------------------------------------------------------ configuration and setup codes

function setupVectors() {
  const ok = { endpoint: 'https://nyc3.digitaloceanspaces.com', region: 'nyc3', bucket: 'my-tasks', prefix: '', accessKeyId: 'DO00EXAMPLE', secretAccessKey: 'example/secret+key', addressing: 'path', secret: SECRET_A };
  const inputs = [
    ['complete and tidy already', ok],
    ['spaces, a trailing slash, a path, upper case host, default port, folder slashes', { ...ok, endpoint: '  HTTPS://NYC3.DigitalOceanSpaces.com:443/some/path?q=1 ', region: ' nyc3 ', bucket: ' my-tasks ', prefix: ' /me/todo/ ', accessKeyId: ' DO00EXAMPLE ', secretAccessKey: ' example/secret+key ' }],
    ['http with a port, no region, virtual addressing', { ...ok, endpoint: 'http://localhost:9000', region: '', addressing: 'virtual' }],
    ['region missing altogether; unknown addressing; extra fields', { endpoint: ok.endpoint, bucket: 'b-1.x_y', accessKeyId: 'a', secretAccessKey: 's', addressing: 'Virtual', secret: SECRET_A, extra: 'ignored' }],
    ['an http URL with the default port', { ...ok, endpoint: 'http://example.com:80' }],
    ['an IP address', { ...ok, endpoint: 'https://192.168.1.10:9000/' }],
    ['not a URL', { ...ok, endpoint: 'nyc3.digitaloceanspaces.com' }],
    ['not http', { ...ok, endpoint: 'ftp://example.com' }],
    ['no endpoint', { ...ok, endpoint: undefined }],
    ['bucket too short', { ...ok, bucket: 'a' }],
    ['bucket starting with a dot', { ...ok, bucket: '.tasks' }],
    ['bucket with a space', { ...ok, bucket: 'my tasks' }],
    ['bucket 63 characters', { ...ok, bucket: 'b'.repeat(63) }],
    ['bucket 64 characters', { ...ok, bucket: 'b'.repeat(64) }],
    ['folder with a double slash', { ...ok, prefix: 'me//todo' }],
    ['folder with a space', { ...ok, prefix: 'my todo' }],
    ['folder that is only slashes', { ...ok, prefix: '///' }],
    ['no access key', { ...ok, accessKeyId: '  ' }],
    ['no secret key', { ...ok, secretAccessKey: undefined }],
    ['secret damaged', { ...ok, secret: SECRET_A.slice(1) }],
    ['secret with a space (secrets are not trimmed)', { ...ok, secret: ` ${SECRET_A}` }],
    ['nothing', {}],
  ];
  const normalize = inputs.map(([about, input]) => {
    let output = null;
    const error = message(() => { output = normalizeConfig(input); });
    return error ? { about, input, error } : { about, input, output };
  });

  const encode = [ok, { ...ok, prefix: 'me/todo', addressing: 'virtual', region: 'us-east-1' }, inputs[1][1]]
    .map((config) => ({ config, code: encodeSetupCode(config) }));

  const code = encode[1].code;
  const wrapped = `  ${code.slice(0, 30)}\n${code.slice(30, 70)}\r\n  ${code.slice(70)}\t`;
  const reordered = `todo-alternative-sync-1.${toBase64Url(utf8(JSON.stringify({ secret: SECRET_A, bucket: 'my-tasks', endpoint: 'https://Example.com/', accessKeyId: 'a', secretAccessKey: 's' })))}`;
  const codes = [
    ['as made', code],
    ['wrapped and indented when pasted', wrapped],
    ['keys in another order, and needing normalising', reordered],
    ['from a newer version', code.replace('-sync-1.', '-sync-2.')],
    ['from a much newer version', code.replace('-sync-1.', '-sync-12.')],
    ['not a setup code', 'hello'],
    ['empty', ''],
    ['cut short', code.slice(0, 60)],
    ['not base64url', `todo-alternative-sync-1.${code.slice(24, 60)}!!`],
    ['not JSON', `todo-alternative-sync-1.${toBase64Url(utf8('not json'))}`],
    ['JSON, but the secret is missing', `todo-alternative-sync-1.${toBase64Url(utf8(JSON.stringify({ ...ok, secret: undefined })))}`],
  ];
  const decode = codes.map(([about, text]) => {
    let config = null;
    const error = message(() => { config = decodeSetupCode(text); });
    return error ? { about, code: text, error } : { about, code: text, config };
  });
  return {
    about: 'Sync configuration and setup codes (formats.md section 7). `normalize`: the configuration given `input`, or the error message for the user (ports may word messages differently, but must fail for the same inputs). `encode`: the setup code for a configuration. `decode`: the configuration in a setup code, or why not.',
    normalize,
    encode,
    decode,
  };
}

// ------------------------------------------------------------ S3 requests

async function s3Vectors() {
  const now = Date.UTC(2026, 11, 1, 12, 34, 56);
  const config = { endpoint: 'https://nyc3.digitaloceanspaces.com', region: 'nyc3', bucket: 'my-tasks', accessKeyId: 'DO00EXAMPLE', secretAccessKey: 'example/secret+key' };
  const requests = [];
  // `call` says which client method to call and with what, so that ports can
  // make the same call: { op: 'put', key, body (hex) } | { op: 'get' | 'delete', key }
  // | { op: 'list', prefix, startAfter?, delimiter? }.
  const perform = (c, call) => {
    switch (call.op) {
      case 'put': return c.put(call.key, fromHex(call.body));
      case 'get': return c.get(call.key);
      case 'delete': return c.delete(call.key);
      case 'list': {
        const { op, ...options } = call;
        return c.list(options);
      }
      default: throw new Error(`Unknown op ${call.op}`);
    }
  };
  const run = async (about, clientConfig, call, responses = []) => {
    const sent = [];
    const canned = responses.map((r) => ({ status: r.status, body: r.body ?? '' }));
    const fetch = async (url, init) => {
      sent.push({ method: init.method, url, headers: init.headers, ...(init.body ? { body: hex(init.body) } : {}) });
      const r = responses.shift() ?? { status: 200, body: '' };
      return new Response(r.body, { status: r.status });
    };
    const client = new S3Client({ ...clientConfig, fetch, now: () => now });
    let result;
    try {
      result = await perform(client, call);
    } catch (err) {
      result = { error: err.name, status: err.status, code: err.code };
    }
    if (result instanceof Uint8Array) result = { bytes: hex(result) };
    requests.push({ about, client: clientConfig, call, responses: canned, requests: sent, result: result ?? null });
  };
  const list = (keys, prefixes = [], token = null) => ({
    status: 200,
    body: `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>my-tasks</Name>${keys.map((k) => `<Contents><Key>${k}</Key><Size>1</Size></Contents>`).join('')}${prefixes.map((p) => `<CommonPrefixes><Prefix>${p}</Prefix></CommonPrefixes>`).join('')}<IsTruncated>${token ? 'true' : 'false'}</IsTruncated>${token ? `<NextContinuationToken>${token}</NextContinuationToken>` : ''}</ListBucketResult>`,
  });
  const key = 'me/todo/5e1a4f3c9d2b7a6e8f0c1d2e3f4a5b6c/0f8fad5b-d9cb-469f-a165-70867728950e/0000000001';
  await run('put', config, { op: 'put', key, body: hex(utf8('TDA sealed bytes')) });
  await run('get', config, { op: 'get', key }, [{ status: 200, body: 'TDA' }]);
  await run('get, not there', config, { op: 'get', key }, [{ status: 404, body: '<Error><Code>NoSuchKey</Code></Error>' }]);
  await run('delete', config, { op: 'delete', key }, [{ status: 204, body: null }]);
  await run('delete, not there (success)', config, { op: 'delete', key }, [{ status: 404, body: '' }]);
  await run('list the device folders', config, { op: 'list', prefix: 'me/todo/5e1a4f3c9d2b7a6e8f0c1d2e3f4a5b6c/', delimiter: '/' },
    [list([], ['me/todo/5e1a4f3c9d2b7a6e8f0c1d2e3f4a5b6c/0f8fad5b-d9cb-469f-a165-70867728950e/'])]);
  await run('list one device after its cursor, across two pages', config,
    { op: 'list', prefix: 'v/d/', startAfter: 'v/d/0000000007' },
    [list(['v/d/0000000008'], [], 'token+/=&<x>'.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')), list(['v/d/0000000009'])]);
  await run('an error from the storage', config, { op: 'get', key }, [{ status: 403, body: '<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>' }]);
  await run('virtual-hosted addressing', { ...config, addressing: 'virtual' }, { op: 'get', key: 'a b/ü+%.txt' }, [{ status: 200, body: '' }]);
  await run('path addressing on a local server with a port', { ...config, endpoint: 'http://localhost:9000', region: 'us-east-1' }, { op: 'list', prefix: 'a b/ü+%~' }, [list([])]);

  const aws = {
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1',
    amzDate: '20130524T000000Z',
  };
  return {
    about: 'S3 requests (formats.md section 9). Each case makes one `call` on a client with configuration `client`, with the clock at `now`: `op` is the method (put, get, delete or list); put, get and delete take `key` (put also takes `body`, in hex); list takes `prefix` and, when given, `startAfter` and `delimiter`. The server answers the requests in turn with `responses` (status and body; a 200 with an empty body once they run out). `requests` is every HTTP request the client sent: method, URL, and the headers it set (the HTTP library adds host), with the body in hex. `result` is what the call returned (a listing as keys and prefixes, bytes in hex) or the error. The AWS documentation examples for signing alone are in test/s3.test.mjs, with the credentials in `awsExampleCredentials`.',
    awsExampleCredentials: aws,
    cases: requests,
    now,
  };
}

// ------------------------------------------------------------ a bucket, as devices leave it

async function bucketVectors() {
  // Devices built from the real store and engine, sharing one in-memory
  // object store.
  const objects = new MemoryObjectStore();
  let t = Date.UTC(2026, 11, 1, 9, 0, 0);
  const now = () => t;
  const device = async (config, options = {}) => {
    const store = await TodoStore.open({ backend: new MemoryBackend(), now });
    store.replica.clock.nodeId = options.node;
    const engine = await createSync({ replica: store.replica, config, objects, now, ...options.sync });
    return { store, engine, sync: async () => { t += 1000; return engine.sync(); } };
  };
  const config = { endpoint: 'https://nyc3.digitaloceanspaces.com', region: 'nyc3', bucket: 'my-tasks', prefix: 'me/todo', accessKeyId: 'a', secretAccessKey: 's', secret: SECRET_A };
  const { key, vaultId } = await deriveKeys(SECRET_A);
  const root = `me/todo/${vaultId}/`;

  const a = await device(config, { node: 'deviceaa', sync: { compactAfter: 3 } });
  const b = await device(config, { node: 'devicebb', sync: { compactAfter: 1000 } });

  const groceries = a.store.createList('Groceries');
  const milk = a.store.addTask({ title: 'Milk', listId: groceries });
  a.store.addTask({ title: 'Call the bank', myDay: true });
  await a.sync();
  await b.sync();
  b.store.addStep(milk, 'Oat, not dairy');
  b.store.setImportant(milk, true);
  await b.sync();
  t += 60_000;
  a.store.updateTask(milk, { title: 'Oat milk' });
  await a.sync(); // pulls b's object and pushes: a has now seen 3 objects, so it compacts
  b.store.setCompleted(milk, true);
  const bread = b.store.addTask({ title: 'Bread', listId: groceries });
  b.store.deleteTask(bread);
  await b.sync();

  // Device c: a newer version of the app has written its second object.
  const cId = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
  const putBatch = async (device, seq, payload) => {
    const objectKey = `${root}${device}/${String(seq).padStart(10, '0')}`;
    await objects.put(objectKey, await seal(key, objectKey.slice('me/todo/'.length), utf8(JSON.stringify(payload))));
  };
  const futureTask = { id: 'f0000000-0000-4000-8000-000000000001', type: 'task', f: { listId: 'inbox', title: 'From device c', order: 'V', createdAt: t, deleted: false }, s: {} };
  for (const k of Object.keys(futureTask.f)) futureTask.s[k] = `0mj1x2k9a-000-devicecc`;
  await putBatch(cId, 1, { v: 1, records: [futureTask], futureField: 'ignored by readers' });
  await putBatch(cId, 2, { v: 2, records: [], somethingNew: true });
  await putBatch(cId, 3, { v: 1, records: [{ ...futureTask, id: 'f0000000-0000-4000-8000-000000000002', f: { ...futureTask.f, title: 'After the newer object: not read yet' } }] });
  // Device d: its first object is damaged; the second is fine.
  const dId = '6fa459ea-ee8a-4ca4-894e-db77e160355e';
  await putBatch(dId, 1, { v: 1, records: [] });
  const damaged = await objects.get(`${root}${dId}/0000000001`);
  damaged[damaged.length - 5] ^= 1;
  await objects.put(`${root}${dId}/0000000001`, damaged);
  await putBatch(dId, 2, { v: 1, records: [{ ...futureTask, id: 'f0000000-0000-4000-8000-000000000003', f: { ...futureTask.f, title: 'From device d' } }, { id: 'broken' }] });
  // Things readers ignore.
  await objects.put(`${root}notes/0000000001`, utf8('not a device'));
  await objects.put(`${root}${dId}/readme.txt`, utf8('not an object of ours'));
  await objects.put(`${root}${dId.toUpperCase()}/0000000001`, utf8('not a device id'));
  await objects.put(`me/todo/0000/x`, utf8('another vault, or not one at all'));

  const bucket = [];
  for (const k of [...objects.objects.keys()].sort()) {
    const bytes = objects.objects.get(k);
    let contents = null;
    try {
      contents = JSON.parse(fromUtf8(await open(key, k.slice('me/todo/'.length), bytes)));
    } catch {
      // not ours, or damaged
    }
    bucket.push({ key: k, bytes: hex(bytes), contents });
  }

  // A new device joins: one round of sync.
  const reader = await device(config, { node: 'readerrr', sync: { compactAfter: 1000 } });
  const readerId = reader.store.replica.deviceId;
  const result = await reader.sync();
  const pull = {
    deviceId: readerId,
    now: t,
    result,
    state: structuredClone(await reader.store.replica.getMeta('sync.state')),
    records: [...reader.store.replica.all()].sort(byId),
  };

  // The same device, a day later, with compaction due: it retries the damaged
  // object (and fails again), stops again at device c's newer object, and so
  // does not compact, since it has not seen everything.
  t += 24 * 3600 * 1000;
  const again = { now: t + 1000, result: await reader.sync(), state: structuredClone(await reader.store.replica.getMeta('sync.state')) };

  return {
    about: 'A bucket as real devices left it, and what a new device makes of it (formats.md section 8). `config` is the sync configuration. `bucket` is every object in it: `key`, the bytes in hex, and for those that open, the batch inside (for reading only). `pull`: a device with no data and device id `deviceId` runs one round of sync at time `now` (ms): `result` (pulled = records changed here, pushed = records sent; warnings may be worded differently), `state` (the sync state it saves, formats.md 8.3; `current` and `targets` keys are the target string) and `records` (all its records afterwards, sorted by id) must match. `again`: the same device runs another round at `now`, a day later.',
    config,
    vaultId,
    bucket,
    pull,
    again,
  };
}

// ------------------------------------------------------------ compaction

async function compactionVectors() {
  const objects = new MemoryObjectStore();
  let t = Date.UTC(2026, 11, 2, 9, 0, 0);
  const now = () => t;
  const config = { endpoint: 'http://localhost:9000', bucket: 'tasks', accessKeyId: 'a', secretAccessKey: 's', secret: SECRET_B };
  const { key } = await deriveKeys(SECRET_B);
  const device = async (node, compactAfter) => {
    const store = await TodoStore.open({ backend: new MemoryBackend(), now });
    store.replica.clock.nodeId = node;
    const engine = await createSync({ replica: store.replica, config, objects, now, compactAfter });
    return { store, engine, sync: async () => { t += 1000; return engine.sync(); } };
  };
  const a = await device('deviceaa', 1000);
  const b = await device('devicebb', 1000);
  const list = a.store.createList('Work');
  await a.sync();
  a.store.addTask({ title: 'Report', listId: list });
  await a.sync();
  b.store.addTask({ title: 'Dentist' });
  await b.sync();
  await a.sync();
  b.store.renameList(list, 'Office');
  await b.sync();

  const before = [];
  for (const k of [...objects.objects.keys()].sort()) before.push({ key: k, bytes: hex(objects.objects.get(k)) });

  // A new device whose compaction threshold is 2: having read 4 objects, it
  // compacts in its first round.
  const c = await device('devicecc', 2);
  const result = await c.sync();
  const after = [];
  for (const k of [...objects.objects.keys()].sort()) {
    const payload = JSON.parse(fromUtf8(await open(key, k, objects.objects.get(k))));
    after.push({ key: k, contents: k.includes(c.store.replica.deviceId) ? { ...payload, records: payload.records.sort(byId) } : null });
  }
  return {
    about: 'Compaction (formats.md section 8.5). Starting from `before` (key and bytes in hex), a new device with id `deviceId` and a compaction threshold of 2 runs one round at time `now`. Afterwards the bucket holds exactly the keys in `after`; for the compaction object it wrote, the batch inside is given (records sorted by id: a port may write them in any order). The random nonce differs, so compare what is inside, not the bytes.',
    config,
    before,
    deviceId: c.store.replica.deviceId,
    now: t,
    result,
    after,
    state: structuredClone(await c.store.replica.getMeta('sync.state')),
  };
}

export async function makeVectors() {
  seed = 1;
  forced = null;
  return {
    'crypto.json': await cryptoVectors(),
    'setup-codes.json': setupVectors(),
    's3-requests.json': await s3Vectors(),
    'bucket.json': await bucketVectors(),
    'compaction.json': await compactionVectors(),
  };
}

export const serialize = (value) => `${JSON.stringify(value, null, 2)}\n`;

export async function differences() {
  const diff = [];
  for (const [name, value] of Object.entries(await makeVectors())) {
    const current = await readFile(join(dir, name), 'utf8').catch(() => null);
    if (current !== serialize(value)) diff.push(name);
  }
  return diff;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    const diff = await differences();
    if (diff.length) {
      console.error(`Out of date: ${diff.join(', ')}. Run node tools/make-vectors.mjs`);
      process.exit(1);
    }
  } else {
    await mkdir(dir, { recursive: true });
    for (const [name, value] of Object.entries(await makeVectors())) await writeFile(join(dir, name), serialize(value));
  }
}
