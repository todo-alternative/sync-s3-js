// Runs the client and a sync round trip against a real S3-compatible server.
// Skipped unless told where one is:
//
//   S3_TEST_ENDPOINT=http://localhost:9100 S3_TEST_BUCKET=sync-test \
//   S3_TEST_ACCESS_KEY=... S3_TEST_SECRET_KEY=... [S3_TEST_REGION=us-east-1] \
//   [S3_TEST_ADDRESSING=virtual] [S3_TEST_CREATE_BUCKET=false] npm test
//
// For example against SeaweedFS, which is what CI uses (run from this
// repository; the credentials are the ones in test/seaweedfs-s3.json):
//   docker run --rm -p 127.0.0.1:9100:8333 \
//     -v "$PWD/test/seaweedfs-s3.json:/etc/seaweedfs/s3.json:ro" \
//     chrislusf/seaweedfs server -s3 -s3.config=/etc/seaweedfs/s3.json
//   S3_TEST_ENDPOINT=http://localhost:9100 S3_TEST_ACCESS_KEY=testaccesskey \
//     S3_TEST_SECRET_KEY=testsecretkey npm test
// With path addressing the bucket is created if it does not exist, unless
// S3_TEST_CREATE_BUCKET=false: a hosted service's key limited to one bucket
// cannot create one. Everything written goes under a fresh prefix and is
// deleted afterwards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { S3Client, signRequest, sha256Hex, generateSecret } from '../src/index.js';
import { utf8, fromUtf8 } from '../src/bytes.js';
import { INBOX } from './vendor/store-js/index.js';
import { makeDevice, contents, settle } from './helpers.mjs';

const env = process.env;
const settings = env.S3_TEST_ENDPOINT && {
  endpoint: env.S3_TEST_ENDPOINT,
  bucket: env.S3_TEST_BUCKET || 'sync-test',
  region: env.S3_TEST_REGION || 'us-east-1',
  accessKeyId: env.S3_TEST_ACCESS_KEY,
  secretAccessKey: env.S3_TEST_SECRET_KEY,
  addressing: env.S3_TEST_ADDRESSING || 'path',
};
const createsBucket = settings && settings.addressing === 'path' && env.S3_TEST_CREATE_BUCKET !== 'false';
const prefix = `test-${Date.now().toString(36)}`;

// Also waits for the server to be ready, since it may have only just started.
async function createBucket() {
  const url = `${settings.endpoint}/${settings.bucket}`;
  const payloadHash = await sha256Hex(new Uint8Array());
  let problem;
  for (let attempt = 0; attempt < 30; attempt++) {
    const amzDate = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
    const headers = { 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
    const { authorization } = await signRequest({ ...settings, method: 'PUT', url, payloadHash, amzDate, headers: { ...headers, host: new URL(url).host } });
    try {
      const res = await fetch(url, { method: 'PUT', headers: { ...headers, authorization } });
      if (res.ok || res.status === 409) return;
      problem = `${res.status} ${await res.text()}`;
    } catch (err) {
      problem = err.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Could not create bucket: ${problem}`);
}

test('against a real S3-compatible server', { skip: settings ? false : 'S3_TEST_ENDPOINT is not set' }, async (t) => {
  if (createsBucket) await createBucket();
  const s3 = new S3Client(settings);
  // A server that has only just started can answer before it is able to store
  // anything: a first write may fail, or (seen with SeaweedFS) be accepted and
  // then not read back as written. Wait until it returns what it was just
  // given, using a new object each time in case a failed one stays damaged.
  let problem = null;
  for (let attempt = 0; attempt < 60; attempt++) {
    const key = `${prefix}/ready-${attempt}`;
    try {
      await s3.put(key, utf8(`ready ${key}`));
      const back = await s3.get(key);
      problem = back && fromUtf8(back) === `ready ${key}` ? null : 'what was written did not read back the same';
      if (!problem) break;
    } catch (err) {
      problem = err.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert.equal(problem, null, 'the server became ready');
  t.after(async () => {
    for (const key of (await s3.list({ prefix: `${prefix}/` })).keys) await s3.delete(key);
  });

  await t.test('objects', async () => {
    const odd = `${prefix}/raw/odd name/with $pecial & chars+(1)=~!*'`;
    assert.equal(await s3.get(`${prefix}/raw/missing`), null);
    await s3.put(odd, Uint8Array.of(0, 255, 10, 13));
    await s3.put(`${prefix}/raw/d1/0000000001`, utf8('one'));
    await s3.put(`${prefix}/raw/d1/0000000002`, utf8('two'));
    await s3.put(`${prefix}/raw/d2/0000000001`, utf8('three'));
    assert.deepEqual([...await s3.get(odd)], [0, 255, 10, 13]);
    assert.equal(fromUtf8(await s3.get(`${prefix}/raw/d1/0000000002`)), 'two');
    assert.deepEqual((await s3.list({ prefix: `${prefix}/raw/`, delimiter: '/' })).prefixes, [`${prefix}/raw/d1/`, `${prefix}/raw/d2/`, `${prefix}/raw/odd name/`]);
    assert.deepEqual((await s3.list({ prefix: `${prefix}/raw/d1/`, startAfter: `${prefix}/raw/d1/0000000001` })).keys, [`${prefix}/raw/d1/0000000002`]);
    assert.ok((await s3.list({ prefix: `${prefix}/raw/` })).keys.includes(odd));
    await s3.delete(odd);
    await s3.delete(odd);
    assert.equal(await s3.get(odd), null);
    const wrong = new S3Client({ ...settings, secretAccessKey: 'definitely-wrong' });
    await assert.rejects(wrong.get(`${prefix}/raw/d1/0000000001`), (err) => err.status === 403);
  });

  await t.test('sync, including compaction', async () => {
    const config = { ...settings, prefix: `${prefix}/sync`, secret: generateSecret() };
    const a = await makeDevice({ config, compactAfter: 4 });
    const b = await makeDevice({ config, compactAfter: 1000 });
    for (let i = 0; i < 5; i++) {
      a.store.addTask({ title: `a${i}` });
      b.store.addTask({ title: `b${i}` });
      await a.sync();
      await b.sync();
    }
    await settle([a, b]);
    const late = await makeDevice({ config });
    await late.sync();
    assert.equal(contents(a), contents(b));
    assert.equal(contents(a), contents(late));
    assert.equal(late.store.tasksIn(INBOX).open.length, 10);
    assert.ok((await s3.list({ prefix: `${prefix}/sync/` })).keys.length < 8, 'compaction deleted old objects');
  });
});
