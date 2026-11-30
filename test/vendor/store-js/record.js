// Records and how they merge.
//
// Everything the store holds is a record:
//
//   { id, type, f: { field: value, ... }, s: { field: stamp, ... } }
//
// `f` holds the current value of each field and `s` the stamp of the write
// that set it. Merging two versions of a record takes, for each field, the
// value with the higher stamp ("last writer wins", per field). That merge is
// commutative, associative and idempotent, so replicas that have seen the same
// writes hold the same data no matter what order the writes arrived in.
//
// Records are never removed. Deleting sets a `deleted` field, which merges
// like any other field.
//
// Records are treated as immutable: a merge that changes anything returns a
// new object.

import { isStamp } from './hlc.js';

export function isRecord(r) {
  if (!r || typeof r !== 'object') return false;
  if (typeof r.id !== 'string' || !r.id || typeof r.type !== 'string' || !r.type) return false;
  if (!r.f || typeof r.f !== 'object' || !r.s || typeof r.s !== 'object') return false;
  for (const k of Object.keys(r.s)) if (!isStamp(r.s[k])) return false;
  return true;
}

// Returns `local` itself when `remote` adds nothing, so callers can detect
// "no change" by identity.
export function mergeRecord(local, remote) {
  if (!local) return remote;
  if (local.id !== remote.id) throw new Error(`Cannot merge ${remote.id} into ${local.id}`);
  let merged = null;
  for (const field of Object.keys(remote.s)) {
    const theirs = remote.s[field];
    const ours = local.s[field];
    if (ours === undefined || theirs > ours) {
      merged ??= { id: local.id, type: local.type, f: { ...local.f }, s: { ...local.s } };
      merged.f[field] = remote.f[field];
      merged.s[field] = theirs;
    }
  }
  return merged ?? local;
}

export function sameValue(a, b) {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}
