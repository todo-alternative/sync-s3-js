import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateDeviceKey, wrapSecret, unwrapSecret, generateRecoveryKey, rootId, sign, verify, wrapForRecovery, unwrapForRecovery, KeyError,
} from '../src/keys.js';
import { generateSecret, deriveKeys } from '../src/crypto.js';
import { utf8, toBase64Url, fromBase64Url } from '../src/bytes.js';

// A copy with one bit changed at `index` (from the end if negative).
function flip(text, index) {
  const bytes = fromBase64Url(text);
  bytes[index < 0 ? bytes.length + index : index] ^= 1;
  return toBase64Url(bytes);
}

test('device keys are not exportable, unless asked for (the command-line client)', async () => {
  const device = await generateDeviceKey();
  assert.equal(device.agreeKey.extractable, false);
  assert.equal(device.signKey.extractable, false);
  await assert.rejects(crypto.subtle.exportKey('jwk', device.agreeKey));

  // Written out as JWK and imported again, the keys still work.
  const kept = await generateDeviceKey({ extractable: true });
  const ECDH = { name: 'ECDH', namedCurve: 'P-256' };
  const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' };
  const again = {
    ...kept,
    agreeKey: await crypto.subtle.importKey('jwk', await crypto.subtle.exportKey('jwk', kept.agreeKey), ECDH, true, ['deriveBits']),
    signKey: await crypto.subtle.importKey('jwk', await crypto.subtle.exportKey('jwk', kept.signKey), ECDSA, true, ['sign']),
  };
  const secret = generateSecret();
  assert.equal(await unwrapSecret(again, 'root/0000000002/device-a', await wrapSecret(kept.agree, 'root/0000000002/device-a', secret)), secret);
  const bytes = utf8('an invitation');
  assert.equal(await verify(kept.sign, await sign(again.signKey, bytes), bytes), true);
});

test('a secret wrapped to a device is read only by that device, in that context', async () => {
  const device = await generateDeviceKey();
  const secret = generateSecret();
  assert.equal(fromBase64Url(device.agree).length, 65);
  const wrapped = await wrapSecret(device.agree, 'root/0000000002/device-a', secret);
  assert.equal(fromBase64Url(wrapped).length, 65 + 12 + 32 + 16);
  assert.equal(await unwrapSecret(device, 'root/0000000002/device-a', wrapped), secret);
  // What comes out is usable as a vault secret.
  assert.match((await deriveKeys(await unwrapSecret(device, 'root/0000000002/device-a', wrapped))).vaultId, /^[0-9a-f]{32}$/);

  const other = await generateDeviceKey();
  await assert.rejects(unwrapSecret(other, 'root/0000000002/device-a', wrapped), KeyError, 'another device');
  await assert.rejects(unwrapSecret(device, 'root/0000000003/device-a', wrapped), KeyError, 'another context');
  await assert.rejects(unwrapSecret(device, 'root/0000000002/device-a', flip(wrapped, -1)), KeyError, 'altered tag');
  await assert.rejects(unwrapSecret(device, 'root/0000000002/device-a', flip(wrapped, 70)), KeyError, 'altered nonce');
  await assert.rejects(unwrapSecret(device, 'root/0000000002/device-a', flip(wrapped, 5)), KeyError, 'altered one-off key');
  await assert.rejects(unwrapSecret(device, 'root/0000000002/device-a', wrapped.slice(0, -4)), KeyError, 'cut short');
  await assert.rejects(unwrapSecret(device, 'root/0000000002/device-a', 'not base64!'), KeyError);
});

test('wrapping the same secret twice gives different bytes', async () => {
  const device = await generateDeviceKey();
  const secret = generateSecret();
  assert.notEqual(await wrapSecret(device.agree, 'c', secret), await wrapSecret(device.agree, 'c', secret));
});

test('a device private key cannot be read out', async () => {
  const device = await generateDeviceKey();
  for (const key of [device.agreeKey, device.signKey]) {
    assert.equal(key.extractable, false);
    await assert.rejects(crypto.subtle.exportKey('pkcs8', key));
  }
});

test('wrapping refuses what is not a public key or not a secret', async () => {
  const device = await generateDeviceKey();
  const secret = generateSecret();
  await assert.rejects(wrapSecret('AAAA', 'c', secret), KeyError);
  await assert.rejects(wrapSecret(toBase64Url(new Uint8Array(65)), 'c', secret), KeyError, 'not a point on the curve');
  await assert.rejects(wrapSecret(device.agree, 'c', 'short'), KeyError);
  await assert.rejects(wrapSecret(null, 'c', secret), KeyError);
});

test('the recovery key signs, and its public half verifies', async () => {
  const recovery = await generateRecoveryKey();
  const record = utf8('{"epoch":2}');
  const signature = await sign(recovery.signingKey, record);
  assert.equal(signature.length, 64);
  assert.equal(await verify(recovery.publicKey, signature, record), true);
  assert.equal(await verify(recovery.publicKey, signature, utf8('{"epoch":3}')), false, 'other content');
  const altered = Uint8Array.from(signature);
  altered[10] ^= 1;
  assert.equal(await verify(recovery.publicKey, altered, record), false, 'altered signature');
  assert.equal(await verify(recovery.publicKey, signature.subarray(0, 63), record), false, 'cut short');
  const someoneElse = await generateRecoveryKey();
  assert.equal(await verify(someoneElse.publicKey, signature, record), false, 'another recovery key');
  assert.equal(await verify('nonsense', signature, record), false, 'not a public key');
  assert.equal(await verify(recovery.publicKey, 'nonsense', record), false, 'not a signature');
  await assert.rejects(sign('nonsense', record), KeyError);
  await assert.rejects(sign(recovery.unlock, record), KeyError, 'the unlock secret is not the signing key');
});

test('a device signs with a key that stays on it', async () => {
  const device = await generateDeviceKey();
  const signature = await sign(device.signKey, utf8('an invitation'));
  assert.equal(await verify(device.sign, signature, utf8('an invitation')), true);
  assert.equal(await verify(device.sign, signature, utf8('another')), false);
  assert.equal(await verify((await generateDeviceKey()).sign, signature, utf8('an invitation')), false);
  assert.notEqual(device.sign, device.agree);
});

test('the root id names a recovery key', async () => {
  const a = await generateRecoveryKey();
  const b = await generateRecoveryKey();
  assert.match(await rootId(a.publicKey), /^[0-9a-f]{32}$/);
  assert.equal(await rootId(a.publicKey), await rootId(a.publicKey));
  assert.notEqual(await rootId(a.publicKey), await rootId(b.publicKey));
  await assert.rejects(rootId('abc'), KeyError);
});

test('a secret wrapped to the recovery key is read only with its unlock secret', async () => {
  const recovery = await generateRecoveryKey();
  const secret = generateSecret();
  const wrapped = await wrapForRecovery(recovery.unlock, 'root/0000000002', secret);
  assert.equal(fromBase64Url(wrapped).length, 12 + 32 + 16);
  assert.equal(await unwrapForRecovery(recovery.unlock, 'root/0000000002', wrapped), secret);
  await assert.rejects(unwrapForRecovery((await generateRecoveryKey()).unlock, 'root/0000000002', wrapped), KeyError);
  await assert.rejects(unwrapForRecovery(recovery.unlock, 'root/0000000003', wrapped), KeyError);
  await assert.rejects(unwrapForRecovery(recovery.unlock, 'root/0000000002', flip(wrapped, 20)), KeyError);
  await assert.rejects(wrapForRecovery('short', 'c', secret), KeyError);
});
