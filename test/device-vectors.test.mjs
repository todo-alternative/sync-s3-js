import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { file, problems } from '../tools/make-device-vectors.mjs';

// vectors/devices.json is what the ports are checked against for device
// keys, epoch records, device entries, setup codes and recovery kits. It
// cannot be made again the same (see the tool), so this checks the other
// way: that this code still reads every case in it as the file says.
test('this code reads the device vectors as they say', async () => {
  const vectors = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(await problems(vectors), [], 'A format has changed. If that is meant: node tools/make-device-vectors.mjs, update docs/formats.md, and tell the ports');
  for (const group of ['signatures', 'wraps', 'recoveryWraps', 'epochRecords', 'entries', 'resolutions', 'credentials', 'rounds']) assert.ok(vectors[group].length > 1, group);
});
