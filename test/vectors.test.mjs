import { test } from 'node:test';
import assert from 'node:assert/strict';
import { differences } from '../tools/make-vectors.mjs';

// The vectors in vectors/ are what other implementations (the native apps)
// are checked against, so they must say what this code actually does.
test('the test vectors match the code', async () => {
  assert.deepEqual(await differences(), [], 'Regenerate with: node tools/make-vectors.mjs (and tell the ports: their tests use these files)');
});
