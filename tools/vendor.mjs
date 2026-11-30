// The tests exercise the sync engine against the real store-js Replica. To
// keep this repository testable on its own, they use a copy of store-js kept
// in test/vendor/. (The library itself does not import store-js.)
//
//   node tools/vendor.mjs           copy ../store-js/src to test/vendor/store-js
//   node tools/vendor.mjs --check   exit 1 if the copy differs
//
// Set STORE_JS to use a checkout somewhere other than ../store-js.
import { cp, readdir, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
export const source = resolve(process.env.STORE_JS || join(root, '..', 'store-js'), 'src');
export const target = join(root, 'test', 'vendor', 'store-js');

async function files(dir) {
  const out = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) out.push(relative(dir, join(entry.parentPath, entry.name)));
  }
  return out.sort();
}

// Paths that differ between the two trees. null if the source is not there.
export async function differences() {
  if (!existsSync(source)) return null;
  const [a, b] = await Promise.all([files(source), existsSync(target) ? files(target) : []]);
  const diff = [];
  for (const f of new Set([...a, ...b])) {
    if (!a.includes(f) || !b.includes(f)) diff.push(f);
    else if (!(await readFile(join(source, f))).equals(await readFile(join(target, f)))) diff.push(f);
  }
  return diff;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const diff = await differences();
  if (diff === null) {
    console.error(`store-js not found at ${source}`);
    process.exit(1);
  }
  if (process.argv.includes('--check')) {
    if (diff.length) console.error(`test/vendor/store-js is out of date:\n  ${diff.join('\n  ')}\nRun: npm run vendor`);
    process.exit(diff.length ? 1 : 0);
  }
  await rm(target, { recursive: true, force: true });
  await cp(source, target, { recursive: true });
  console.log(`test/vendor/store-js updated (${diff.length} file${diff.length === 1 ? '' : 's'} changed)`);
}
