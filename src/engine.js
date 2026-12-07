// The sync engine: exchanges records between this device's replica and an
// object store shared with the user's other devices.
//
// Layout in the store. Every device writes only under its own name, so no two
// devices ever write the same object:
//
//   <prefix><vault id>/<device id>/<sequence number, 10 digits>
//
// Each object is an encrypted batch of records: { v: 1, records: [...] }.
//
// One round of sync():
//
//   pull     For every other device, list its objects after the last one we
//            have dealt with, fetch each in order, and merge its records.
//            An object that cannot be read is set aside and tried again in
//            later rounds, without holding up the objects after it.
//   push     If the replica's outbox is not empty, upload those records as
//            our next object.
//   compact  Occasionally, upload everything we hold as one object, then
//            delete the objects it makes redundant. See _compact.
//
// Merging records is commutative and idempotent (see store-js), so nothing
// here needs to be exact: sending a record twice, or fetching an object
// twice, is harmless. What must never happen is recording that something was
// sent or merged before it safely was, and the order of steps below is chosen
// so that a crash at any point errs on the side of doing work again.
//
// The engine assumes the store is consistent: once an upload succeeds, later
// listings and reads see it. AWS S3 and the common alternatives are.

import { utf8, fromUtf8 } from './bytes.js';
import { seal, open, SealError } from './crypto.js';

const STATE_KEY = 'sync.state';
const FORMAT = 1;
const SEQ_RE = /^\d{10}$/;
const DEVICE_RE = /^[0-9a-f-]{36}$/;
const seqName = (n) => String(n).padStart(10, '0');
const DAY = 24 * 3600 * 1000;

// Everything under a prefix, as [{ key, size, lastModified }], with nulls
// where the store does not say (see memory-store.js).
export async function listed(objects, prefix) {
  const { keys, objects: details } = await objects.list({ prefix, details: true });
  return details ?? keys.map((key) => ({ key, size: null, lastModified: null }));
}

// A count of objects and their total size, which is null once any object's
// size is not known. tally() starts one; tally(sum, item) adds to it.
export function tally(sum = { objects: 0, bytes: 0 }, item = null) {
  if (item) {
    sum.objects++;
    sum.bytes = sum.bytes === null || item.size === null ? null : sum.bytes + item.size;
  }
  return sum;
}

export class SyncEngine {
  // replica: a store-js Replica.
  // objects: the object store (S3Client, or anything with the same four methods).
  // key, vaultId: from deriveKeys().
  // prefix: where in the bucket to work; '' or a path ending in '/'.
  // target: a string identifying the store and vault, e.g. its address. If it
  //   differs from last time, everything is sent again.
  // compactAfter: compact once this many objects have gone by since the last time.
  // retryFor, retryAtLeast: an object that cannot be read is tried again each
  //   round, and given up on only after this long (ms) and this many tries.
  // unknownEnvelope: what to make of an object whose version byte, which is
  //   outside the encryption and so could have been written by anyone, is not
  //   one we know. 'wait': it is from a newer version of the app. 'junk': it
  //   is unreadable like any other; for when the vault's format is known from
  //   elsewhere (device-sync.js), so that junk cannot stall a device.
  constructor({ replica, objects, key, vaultId, prefix = '', target, compactAfter = 200, retryFor = 3 * DAY, retryAtLeast = 5, unknownEnvelope = 'wait', now = Date.now }) {
    this.replica = replica;
    this.objects = objects;
    this.key = key;
    this.prefix = prefix;
    this.root = `${prefix}${vaultId}/`;
    this.target = target;
    this.compactAfter = compactAfter;
    this.retryFor = retryFor;
    this.retryAtLeast = retryAtLeast;
    this.unknownEnvelope = unknownEnvelope;
    this.now = now;
    this.complete = false;
    this._ran = false;
    this._queue = Promise.resolve();
  }

  // One round. Resolves to { pulled, pushed, compacted, warnings }: the number
  // of records changed here, the number sent, and anything the user should
  // know that did not stop the sync. Rejects if the store could not be reached
  // or refused us; it is always safe to call again.
  sync() {
    const run = this._queue.then(() => this._sync());
    this._queue = run.catch(() => {});
    return run;
  }

  async _sync() {
    const result = { pulled: 0, pushed: 0, compacted: false, warnings: [] };
    const state = await this._loadState();
    const sawEverything = await this._pull(state, result);
    await this._push(state, result);
    // Compaction only deletes what the cursors say we have merged, so it would
    // be safe even after a pull that was cut short. Waiting for a complete one
    // is caution, and avoids writing a full copy that is already behind.
    if (sawEverything && state.since >= this.compactAfter) await this._compact(state, result);
    // Whether this device now holds everything the store did when the round
    // began: nothing was left for later, and nothing is waiting to be retried.
    this.complete = sawEverything && !Object.keys(state.retry).length;
    this._ran = true;
    return result;
  }

  // What the engine has on record, for showing to someone who wants to see
  // how sync is getting on. It changes nothing, here or in the store, and
  // what it returns is a description for people, not an interface to build
  // on: it may change whenever the engine does.
  //
  //   { vault,         the folder in the store that holds the vault
  //     seq,           the number of the last object this device wrote
  //     since, compactAfter,  objects gone by since the last compaction, and
  //                    how many bring on the next
  //     cursors,       for each other device, the last of its objects merged here
  //     retry,         [{ key, since, tries }]: could not be read, being tried again
  //     ignored,       [key]: could not be read, and given up on
  //     outbox,        how many records wait to be sent
  //     complete,      whether, after the last round, this device held all the
  //                    store did; null if this engine has not run a round
  //     inventory }    null unless asked for
  //
  // With `inventory`, the store is listed (and nothing fetched), to say what
  // is in the vault:
  //
  //   { devices: [{ id, objects, bytes, first, last, lastModified }],
  //     other: { objects, bytes } }
  //
  // one for each device's folder, with the numbers of its first and last
  // objects and when the newest was written; and whatever else is there.
  // `bytes` and `lastModified` are null if the store does not tell.
  async inspect({ inventory = false } = {}) {
    const all = await this.replica.getMeta(STATE_KEY);
    const state = all?.targets?.[this.target] ?? {};
    return {
      vault: this.root,
      seq: state.seq ?? 0,
      since: state.since ?? 0,
      compactAfter: this.compactAfter,
      cursors: { ...state.cursors },
      retry: Object.entries(state.retry ?? {}).map(([key, { since, tries }]) => ({ key, since, tries })),
      ignored: Object.keys(state.ignored ?? {}),
      outbox: (await this.replica.outbox()).entries.length,
      complete: this._ran ? this.complete : null,
      inventory: inventory ? await this._inventory() : null,
    };
  }

  async _inventory() {
    const devices = new Map();
    const other = tally();
    for (const item of await listed(this.objects, this.root)) {
      const [device, name, ...more] = item.key.slice(this.root.length).split('/');
      if (!DEVICE_RE.test(device) || !SEQ_RE.test(name ?? '') || more.length) {
        tally(other, item);
        continue;
      }
      if (!devices.has(device)) devices.set(device, { id: device, ...tally(), first: Number(name), last: Number(name), lastModified: null });
      const d = devices.get(device);
      tally(d, item);
      d.last = Number(name); // listings are in order
      if (item.lastModified !== null && item.lastModified > (d.lastModified ?? -Infinity)) d.lastModified = item.lastModified;
    }
    return { devices: [...devices.values()], other };
  }

  // State is kept per target: { seq, cursors, since, retry, ignored }
  //   seq      the last sequence number we have used
  //   cursors  for each other device, the last of its objects we have merged
  //   since    objects seen or written since the last compaction
  //   retry    objects that could not be read, to try again:
  //            key -> { since: when first tried, tries }
  //   ignored  objects beyond the cursors that have been given up on: key -> true
  async _loadState() {
    const all = (await this.replica.getMeta(STATE_KEY)) ?? { current: null, targets: {} };
    this._all = all;
    if (all.current !== this.target) {
      // Somewhere new (or first use): it has none of what this device holds.
      await this.replica.publishAll();
      all.current = this.target;
      all.targets[this.target] ??= { seq: 0, cursors: {}, since: 0, retry: {}, ignored: {} };
      await this._saveState();
    }
    all.targets[this.target].retry ??= {};
    all.targets[this.target].ignored ??= {};
    return all.targets[this.target];
  }

  _saveState() {
    return this.replica.setMeta(STATE_KEY, this._all);
  }

  // Returns false if some object could not be dealt with yet, in which case
  // we do not know that we hold everything the store does.
  async _pull(state, result) {
    let sawEverything = true;
    await this._retry(state, result);
    const { prefixes } = await this.objects.list({ prefix: this.root, delimiter: '/' });
    for (const devicePrefix of prefixes) {
      const device = devicePrefix.slice(this.root.length, -1);
      if (device === this.replica.deviceId || !DEVICE_RE.test(device)) continue;
      const from = state.cursors[device] ?? 0;
      const { keys } = await this.objects.list({ prefix: devicePrefix, startAfter: devicePrefix + seqName(from) });
      for (const key of keys) {
        const name = key.slice(devicePrefix.length);
        if (!SEQ_RE.test(name) || Number(name) <= from) continue;
        // Already being retried, or given up on.
        if (state.retry[key] || state.ignored[key]) continue;
        const outcome = await this._fetch(key, result);
        if (outcome === 'wait' || outcome === 'gone') {
          sawEverything = false;
          break;
        }
        // Unreadable: move on to what follows, which does not depend on it
        // (records merge in any order), and come back to it in later rounds.
        // The cursor does not move to it. If it did, junk with a high
        // number, which anyone with the storage credentials can put in a
        // device's folder, would hide everything that device writes
        // afterwards.
        if (outcome === 'unreadable') {
          state.retry[key] = { since: this.now(), tries: 1 };
          state.since++;
          continue;
        }
        // Only now, with the records safely stored, move past it.
        state.cursors[device] = Number(name);
        state.since = outcome === 'compaction' ? 0 : state.since + 1;
      }
      // Forget what was given up on once it is gone, or behind the cursor.
      for (const key of Object.keys(state.ignored)) {
        if (key.startsWith(devicePrefix) && !(keys.includes(key) && Number(key.slice(devicePrefix.length)) > (state.cursors[device] ?? 0))) delete state.ignored[key];
      }
      await this._saveState();
    }
    for (const key of Object.keys(state.ignored)) if (!prefixes.some((p) => key.startsWith(p))) delete state.ignored[key];
    return sawEverything;
  }

  // Try again the objects that could not be read before.
  //
  // An object that will not decrypt is usually junk: not ours, or damaged for
  // good. But a store can also return the wrong bytes for a sound object for
  // a while (one that has only just started has been seen to), and treating
  // that as junk would lose what the object holds. So nothing is given up on
  // until it has failed repeatedly over a long time.
  async _retry(state, result) {
    for (const [key, entry] of Object.entries(state.retry)) {
      const outcome = await this._fetch(key, result);
      if (outcome === 'unreadable' || outcome === 'wait') {
        entry.tries++;
        if (outcome === 'wait' || entry.tries < this.retryAtLeast || this.now() - entry.since < this.retryFor) continue;
        result.warnings.push(`Gave up on an object in the storage that could not be read (${key}).`);
        // It may be beyond its device's cursor, and so be listed again.
        state.ignored[key] = true;
      }
      // Merged at last; or gone, which means a compaction elsewhere deleted
      // it, and that device only deletes what it had merged into its own
      // compaction object; or given up on.
      delete state.retry[key];
    }
    if (Object.keys(state.retry).length || result.warnings.length) await this._saveState();
  }

  // Fetch and merge one object. Returns:
  //   'merged'      its records are safely stored here
  //   'compaction'  likewise, and it was a compaction object
  //   'gone'        it is listed but no longer there
  //   'unreadable'  it would not decrypt, or what it held made no sense
  //   'wait'        it is from a newer version of the app: leave it, and what
  //                 follows it, until this device is updated
  async _fetch(key, result) {
    const bytes = await this.objects.get(key);
    // Gone: a compaction elsewhere has just deleted it. Its contents are in
    // that device's compaction object, which we will reach. On a consistent
    // store it would be safe to move past it; the caller stops instead, which
    // also protects against a store that lists an object before it can be read.
    if (!bytes) return 'gone';
    let payload;
    try {
      payload = JSON.parse(fromUtf8(await open(this.key, key.slice(this.prefix.length), bytes)));
      // Inside the encryption, so written by a device that belongs.
      if (payload?.v !== FORMAT) throw Object.assign(new SealError('version', 'Newer batch format'), { inside: true });
      if (!Array.isArray(payload.records)) throw new SealError('format', 'Malformed batch');
    } catch (err) {
      if (err instanceof SealError && err.reason === 'version' && (err.inside || this.unknownEnvelope === 'wait')) {
        result.warnings.push('Another device is using a newer version of the app. Update this one to receive its changes.');
        return 'wait';
      }
      return 'unreadable';
    }
    result.pulled += (await this.replica.mergeDurably(payload.records, { publish: false })).size;
    return payload.covers ? 'compaction' : 'merged';
  }

  async _push(state, result) {
    const { entries, records } = await this.replica.outbox();
    if (!entries.length) return;
    await this._write(state, { v: FORMAT, records });
    await this.replica.acknowledge(entries);
    state.since++;
    await this._saveState();
    result.pushed = records.length;
  }

  // Upload `payload` as our next object.
  async _write(state, payload) {
    // Claim the sequence number before uploading. If we crash mid-upload we
    // cannot tell whether the object exists, and other devices may already
    // have fetched it, so the number must never be used for different content.
    // An unused number is harmless; readers do not expect them to be dense.
    const seq = ++state.seq;
    await this._saveState();
    const key = `${this.root}${this.replica.deviceId}/${seqName(seq)}`;
    await this.objects.put(key, await seal(this.key, key.slice(this.prefix.length), utf8(JSON.stringify(payload))));
    return seq;
  }

  // Without this the store would grow for ever, and a new device would have
  // to fetch every batch ever written.
  //
  // We upload everything we hold as one object, marked with `covers`: for
  // each device, the sequence number up to which its objects are now
  // redundant, because we had merged them all before writing ours. Then we
  // delete those objects. (Not quite all behind the cursor: see `retry`.)
  //
  // Why that is safe: a device that had not yet fetched a deleted object will
  // find ours instead, since ours is new and so is beyond that device's cursor
  // for us. If a later compaction deletes ours, it does so only after writing
  // a replacement that includes it, and so on. Readers need no special
  // handling: a compaction object is merged like any other.
  async _compact(state, result) {
    const me = this.replica.deviceId;
    const covers = { ...state.cursors };
    // An object we are still trying to read is behind its device's cursor but
    // has not been merged, so it must not be covered (and so deleted).
    for (const key of Object.keys(state.retry)) {
      const [device, name] = key.slice(this.root.length).split('/');
      if (device in covers) covers[device] = Math.min(covers[device], Number(name) - 1);
    }
    // From storage, not memory: another tab may have written (and uploaded, in
    // an object we are about to delete) something this one has not heard of.
    const seq = await this._write(state, { v: FORMAT, records: await this.replica.stored(), covers });
    covers[me] = seq - 1;
    for (const [device, upTo] of Object.entries(covers)) {
      const devicePrefix = `${this.root}${device}/`;
      const { keys } = await this.objects.list({ prefix: devicePrefix });
      for (const key of keys) {
        const name = key.slice(devicePrefix.length);
        if (SEQ_RE.test(name) && Number(name) <= upTo) await this.objects.delete(key);
      }
    }
    state.since = 0;
    await this._saveState();
    result.compacted = true;
  }
}
