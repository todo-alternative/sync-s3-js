import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateSecret, isSecret, deriveKeys, seal, open, SealError } from '../src/crypto.js';
import { normalizeConfig, encodeSetupCode, decodeSetupCode } from '../src/config.js';
import { utf8, fromUtf8, toBase64Url, fromBase64Url } from '../src/bytes.js';

const reason = (r) => (err) => err instanceof SealError && err.reason === r;

test('a sealed object opens only with the same secret, name and content', async () => {
  const secret = generateSecret();
  const { key, vaultId } = await deriveKeys(secret);
  const sealed = await seal(key, 'vault/device/0000000001', utf8('Buy milk'));
  assert.equal(fromUtf8(await open(key, 'vault/device/0000000001', sealed)), 'Buy milk');
  assert.ok(!Buffer.from(sealed).includes('Buy milk'));
  assert.equal(sealed.length, 4 + 12 + 8 + 16);

  const again = await deriveKeys(secret);
  assert.equal(again.vaultId, vaultId);
  assert.equal(fromUtf8(await open(again.key, 'vault/device/0000000001', sealed)), 'Buy milk');

  const other = await deriveKeys(generateSecret());
  assert.notEqual(other.vaultId, vaultId);
  await assert.rejects(open(other.key, 'vault/device/0000000001', sealed), reason('auth'));
  await assert.rejects(open(key, 'vault/device/0000000002', sealed), reason('auth'), 'an object cannot be passed off under another name');
  const tampered = Uint8Array.from(sealed);
  tampered[tampered.length - 1] ^= 1;
  await assert.rejects(open(key, 'vault/device/0000000001', tampered), reason('auth'));
  const newer = Uint8Array.from(sealed);
  newer[3] = 2;
  await assert.rejects(open(key, 'vault/device/0000000001', newer), reason('version'));
  await assert.rejects(open(key, 'x', utf8('<html>some error page</html>')), reason('format'));
  await assert.rejects(open(key, 'x', new Uint8Array()), reason('format'));
});

test('sealing the same thing twice gives different bytes', async () => {
  const { key } = await deriveKeys(generateSecret());
  const a = await seal(key, 'n', utf8('same'));
  const b = await seal(key, 'n', utf8('same'));
  assert.notDeepEqual(a, b);
});

test('secrets', async () => {
  const secret = generateSecret();
  assert.ok(isSecret(secret));
  assert.equal(fromBase64Url(secret).length, 32);
  assert.notEqual(secret, generateSecret());
  for (const bad of ['', 'short', `${secret}A`, 'not base64!', null, 42]) assert.ok(!isSecret(bad), String(bad));
  await assert.rejects(deriveKeys('nope'), TypeError);
  assert.equal(toBase64Url(Uint8Array.of(251, 255, 254)), '-__-');
});

test('configuration is tidied and checked', () => {
  const secret = generateSecret();
  const config = normalizeConfig({
    endpoint: ' https://s3.example.com/ ', bucket: 'tasks', prefix: '/me/todo/', accessKeyId: ' AK ', secretAccessKey: 'SK', secret,
  });
  assert.deepEqual(config, {
    endpoint: 'https://s3.example.com', region: 'us-east-1', bucket: 'tasks', prefix: 'me/todo', accessKeyId: 'AK', secretAccessKey: 'SK', addressing: 'path', secret,
  });
  const ok = { endpoint: 'http://localhost:9000', bucket: 'b-1', accessKeyId: 'a', secretAccessKey: 's', secret };
  assert.equal(normalizeConfig(ok).prefix, '');
  assert.throws(() => normalizeConfig({ ...ok, endpoint: 's3.example.com' }), /web address/);
  assert.throws(() => normalizeConfig({ ...ok, endpoint: 'ftp://x' }), /https/);
  assert.throws(() => normalizeConfig({ ...ok, bucket: '' }), /bucket/);
  assert.throws(() => normalizeConfig({ ...ok, prefix: 'a b' }), /folder/);
  assert.throws(() => normalizeConfig({ ...ok, secretAccessKey: ' ' }), /access key/);
  assert.throws(() => normalizeConfig({ ...ok, secret: 'abc' }), /secret/);
  assert.throws(() => normalizeConfig(null), /web address/);
});

test('a setup code carries the configuration to another device', () => {
  const config = normalizeConfig({
    endpoint: 'https://s3.example.com', region: 'eu-west-1', bucket: 'tasks', prefix: 'me', accessKeyId: 'AK', secretAccessKey: 'S/K+=', addressing: 'virtual', secret: generateSecret(),
  });
  const code = encodeSetupCode(config);
  assert.match(code, /^todo-alternative-sync-1\.[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeSetupCode(code), config);
  assert.deepEqual(decodeSetupCode(`  ${code.slice(0, 40)}\n${code.slice(40)}  `), config, 'survives being wrapped by an email client');
  assert.throws(() => decodeSetupCode('hello'), /not a setup code/);
  assert.throws(() => decodeSetupCode(code.slice(0, -9)), /incomplete or damaged|secret|web address/);
  assert.throws(() => decodeSetupCode(code.replace('sync-1.', 'sync-2.')), /newer version/);
});
