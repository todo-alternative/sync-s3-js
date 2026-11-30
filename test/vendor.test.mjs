import { test } from 'node:test';
import assert from 'node:assert/strict';
import { differences } from '../tools/vendor.mjs';

test('test/vendor/store-js matches the store-js repository', async (t) => {
  const diff = await differences();
  if (diff === null) return t.skip('store-js is not checked out next to this repository');
  assert.deepEqual(diff, [], 'run: npm run vendor');
});
