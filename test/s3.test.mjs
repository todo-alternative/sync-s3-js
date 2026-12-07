import { test } from 'node:test';
import assert from 'node:assert/strict';
import { S3Client, S3Error, signRequest, sha256Hex } from '../src/s3.js';
import { utf8, fromUtf8 } from '../src/bytes.js';
import { startFakeS3 } from '../tools/fake-s3.mjs';

// The worked examples from the AWS documentation ("Signature Calculations for
// the Authorization Header: Transferring Payload in a Single Chunk").
const aws = {
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  region: 'us-east-1',
  amzDate: '20130524T000000Z',
};
const host = 'examplebucket.s3.amazonaws.com';
const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

test('signature: the AWS documentation examples', async () => {
  assert.equal(await sha256Hex(new Uint8Array()), EMPTY);

  const get = await signRequest({
    ...aws, method: 'GET', url: `https://${host}/test.txt`, payloadHash: EMPTY,
    headers: { host, range: 'bytes=0-9', 'x-amz-content-sha256': EMPTY, 'x-amz-date': aws.amzDate },
  });
  assert.equal(get.signature, 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
  assert.equal(get.signedHeaders, 'host;range;x-amz-content-sha256;x-amz-date');
  assert.equal(get.authorization, `AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=${get.signedHeaders}, Signature=${get.signature}`);

  const body = await sha256Hex(utf8('Welcome to Amazon S3.'));
  assert.equal(body, '44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072');
  const put = await signRequest({
    ...aws, method: 'PUT', url: `https://${host}/test%24file.text`, payloadHash: body,
    headers: { host, date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-content-sha256': body, 'x-amz-date': aws.amzDate, 'x-amz-storage-class': 'REDUCED_REDUNDANCY' },
  });
  assert.equal(put.signature, '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd');

  const common = { ...aws, method: 'GET', payloadHash: EMPTY, headers: { host, 'x-amz-content-sha256': EMPTY, 'x-amz-date': aws.amzDate } };
  assert.equal((await signRequest({ ...common, url: `https://${host}/?lifecycle` })).signature, 'fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543');
  assert.equal((await signRequest({ ...common, url: `https://${host}/?max-keys=2&prefix=J` })).signature, '34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7');
});

const credentials = { accessKeyId: 'test-key', secretAccessKey: 'test-secret' };

async function withServer(options, fn) {
  const server = await startFakeS3({ credentials, sign: signRequest, ...options });
  try {
    await fn(server, new S3Client({ endpoint: server.url, bucket: 'my-bucket', ...credentials }));
  } finally {
    await server.close();
  }
}

test('client: put, get, delete', () => withServer({}, async (server, s3) => {
  assert.equal(await s3.get('missing'), null);
  await s3.put('a/b/one', utf8('first'));
  await s3.put('a/b/one', utf8('replaced'));
  await s3.put('odd name/with $pecial & chars+(1)', Uint8Array.of(0, 255, 10, 13));
  assert.equal(fromUtf8(await s3.get('a/b/one')), 'replaced');
  assert.deepEqual([...await s3.get('odd name/with $pecial & chars+(1)')], [0, 255, 10, 13]);
  assert.ok(server.buckets.get('my-bucket').has('odd name/with $pecial & chars+(1)'));
  await s3.delete('a/b/one');
  await s3.delete('a/b/one');
  assert.equal(await s3.get('a/b/one'), null);
}));

test('client: listing, across pages', () => withServer({ pageSize: 3 }, async (server, s3) => {
  const names = ['v/d1/0000000001', 'v/d1/0000000002', 'v/d1/0000000010', 'v/d2/0000000001', 'v/top', 'w/other', 'v/a&b/<x>'];
  for (const n of names) await s3.put(n, utf8(n));
  for (let i = 0; i < 8; i++) await s3.put(`many/${i}`, utf8('x'));

  assert.deepEqual((await s3.list({ prefix: 'v/' })).keys, names.filter((n) => n.startsWith('v/')).sort());
  assert.deepEqual(await s3.list({ prefix: 'v/', delimiter: '/' }), { keys: ['v/top'], prefixes: ['v/a&b/', 'v/d1/', 'v/d2/'] });
  assert.deepEqual((await s3.list({ prefix: 'v/d1/', startAfter: 'v/d1/0000000001' })).keys, ['v/d1/0000000002', 'v/d1/0000000010']);
  assert.deepEqual((await s3.list({ prefix: 'v/d1/', startAfter: 'v/d1/0000000010' })).keys, []);
  assert.equal((await s3.list({ prefix: 'many/' })).keys.length, 8);
  assert.deepEqual(await s3.list({ prefix: 'nothing/' }), { keys: [], prefixes: [] });
  const before = Date.now() - 5000;
  const detailed = await s3.list({ prefix: 'v/d', details: true });
  assert.deepEqual(detailed.keys, ['v/d1/0000000001', 'v/d1/0000000002', 'v/d1/0000000010', 'v/d2/0000000001']);
  assert.deepEqual(detailed.objects.map((o) => [o.key, o.size]), detailed.keys.map((k) => [k, k.length]));
  assert.ok(detailed.objects.every((o) => o.lastModified > before && o.lastModified <= Date.now() + 5000));
  assert.deepEqual((await s3.list({ prefix: 'v/', delimiter: '/', details: true })).objects.map((o) => o.key), ['v/top']);
  assert.ok(server.requests.filter((r) => r.query.includes('continuation-token')).length >= 3, 'paging was exercised');
}));

test('client: errors from the server are reported', () => withServer({}, async (server) => {
  const wrong = new S3Client({ endpoint: server.url, bucket: 'my-bucket', accessKeyId: 'test-key', secretAccessKey: 'not-it' });
  await assert.rejects(wrong.put('k', utf8('x')), (err) => err instanceof S3Error && err.status === 403 && err.code === 'SignatureDoesNotMatch');
  await assert.rejects(wrong.list(), (err) => err instanceof S3Error && err.status === 403);
  const nobody = new S3Client({ endpoint: 'http://localhost:1', bucket: 'b', ...credentials });
  await assert.rejects(nobody.get('k'), TypeError);
}));

test('client: virtual-hosted addressing puts the bucket in the host name', async () => {
  const seen = [];
  const fetch = async (url, init) => {
    seen.push([init.method, url]);
    return new Response('', { status: 200 });
  };
  const s3 = new S3Client({ endpoint: 'https://s3.eu-west-1.amazonaws.com', region: 'eu-west-1', bucket: 'tasks', addressing: 'virtual', ...credentials, fetch });
  await s3.put('p/k', utf8('x'));
  assert.deepEqual(seen, [['PUT', 'https://tasks.s3.eu-west-1.amazonaws.com/p/k']]);
});
