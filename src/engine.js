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

export class SyncEngine {
  // replica: a store-js Replica.
  // objects: the object store (S3Client, or anything with the same four methods).
  // key, vaultId: from deriveKeys().
  // prefix: where in the bucket to work; '' or a path ending in '/'.
  // target: a string identifying the store and vault, e.g. its address. If it
  //   differs from last time, everything is sent again.
  // compactAfter: compact once this many objects have gone by since the last time.
  constructor({ replica, objects, key, vaultId, prefix = '', target, compactAfter = 200 }) {
    this.replica = replica;
    this.objects = objects;
    this.key = key;
    this.prefix = prefix;
    this.root = `${prefix}${vaultId}/`;
    this.target = target;
    this.compactAfter = compactAfter;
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
    return result;
  }

  // State is kept per target: { seq, cursors, since }
  //   seq      the last sequence number we have used
  //   cursors  for each other device, the last of its objects we have dealt with
  //   since    objects seen or written since the last compaction
  async _loadState() {
    const all = (await this.replica.getMeta(STATE_KEY)) ?? { current: null, targets: {} };
    this._all = all;
    if (all.current !== this.target) {
      // Somewhere new (or first use): it has none of what this device holds.
      await this.replica.publishAll();
      all.current = this.target;
      all.targets[this.target] ??= { seq: 0, cursors: {}, since: 0 };
      await this._saveState();
    }
    return all.targets[this.target];
  }

  _saveState() {
    return this.replica.setMeta(STATE_KEY, this._all);
  }

  // Returns false if some object could not be dealt with yet, in which case
  // we do not know that we hold everything the store does.
  async _pull(state, result) {
    let sawEverything = true;
    const { prefixes } = await this.objects.list({ prefix: this.root, delimiter: '/' });
    for (const devicePrefix of prefixes) {
      const device = devicePrefix.slice(this.root.length, -1);
      if (device === this.replica.deviceId || !DEVICE_RE.test(device)) continue;
      const from = state.cursors[device] ?? 0;
      const { keys } = await this.objects.list({ prefix: devicePrefix, startAfter: devicePrefix + seqName(from) });
      for (const key of keys) {
        const name = key.slice(devicePrefix.length);
        if (!SEQ_RE.test(name) || Number(name) <= from) continue;
        const outcome = await this._fetch(key, result);
        if (outcome === 'wait') {
          sawEverything = false;
          break;
        }
        // Only now, with the records safely stored, move past the object.
        state.cursors[device] = Number(name);
        state.since = outcome === 'compaction' ? 0 : state.since + 1;
      }
      await this._saveState();
    }
    return sawEverything;
  }

  // Fetch and merge one object. Returns 'merged', 'compaction' (merged, and it
  // was a compaction), 'skipped' (unreadable for good: move past it) or
  // 'wait' (leave it and what follows for a later round).
  async _fetch(key, result) {
    const bytes = await this.objects.get(key);
    // Listed but gone: a compaction elsewhere has just deleted it. Its
    // contents are in that device's compaction object, which we will reach.
    // On a consistent store it would be safe to move past it; stopping here
    // instead also protects against a store that lists an object before it
    // can be read.
    if (!bytes) return 'wait';
    let payload;
    try {
      payload = JSON.parse(fromUtf8(await open(this.key, key.slice(this.prefix.length), bytes)));
      if (payload?.v !== FORMAT) throw new SealError('version', 'Newer batch format');
      if (!Array.isArray(payload.records)) throw new SealError('format', 'Malformed batch');
    } catch (err) {
      if (err instanceof SealError && err.reason === 'version') {
        result.warnings.push('Another device is using a newer version of the app. Update this one to receive its changes.');
        return 'wait';
      }
      // Not written with our secret, or damaged. It will never become
      // readable, so do not let it block what follows.
      result.warnings.push(`Skipped an unreadable object in the storage (${key}).`);
      return 'skipped';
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
  // delete those objects.
  //
  // Why that is safe: a device that had not yet fetched a deleted object will
  // find ours instead, since ours is new and so is beyond that device's cursor
  // for us. If a later compaction deletes ours, it does so only after writing
  // a replacement that includes it, and so on. Readers need no special
  // handling: a compaction object is merged like any other.
  async _compact(state, result) {
    const me = this.replica.deviceId;
    const covers = { ...state.cursors };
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
