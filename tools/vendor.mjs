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
import { execFileSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
export const source = resolve(process.env.STORE_JS || join(root, '..', 'store-js'), 'src');
export const target = join(root, 'test', 'vendor', 'store-js');

// Why a copy might not match what others will get from the source repository:
// changes there to the copied paths that are not committed, or commits not
// pushed. Copying them is allowed (while working on both at once), but the
// copy then holds what only this machine has.
function unshared(repo, paths) {
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trimEnd();
  const out = [];
  try {
    const dirty = git('status', '--porcelain', '--', ...paths);
    if (dirty) out.push(`uncommitted changes:\n${dirty.replace(/^/gm, '    ')}`);
  } catch {
    return out; // not a git repository
  }
  try {
    const ahead = Number(git('rev-list', '--count', '@{upstream}..HEAD'));
    if (ahead) out.push(`${ahead} commit${ahead === 1 ? '' : 's'} not pushed`);
  } catch {
    // no upstream branch
  }
  return out;
}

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
  for (const w of unshared(dirname(source), ['src'])) console.warn(`warning: store-js has ${w}`);
  await rm(target, { recursive: true, force: true });
  await cp(source, target, { recursive: true });
  console.log(`test/vendor/store-js updated (${diff.length} file${diff.length === 1 ? '' : 's'} changed)`);
}
