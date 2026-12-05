// A replica: one device's (or one browser tab's) copy of the record set.
//
// It holds every record in memory, which keeps reads synchronous and simple; a
// personal task list is small. Writes update memory at once and are persisted
// to the backend in the background.
//
// The replica knows nothing about tasks or lists. It only knows records,
// stamps and merging, which is the part that a sync mechanism plugs into:
//
// - Every change made here is also noted in an outbox, kept by the backend.
//   A sync mechanism reads the outbox (`outbox()`), sends those records
//   elsewhere, and then clears what it sent (`acknowledge()`).
// - Records arriving from elsewhere go in through `mergeDurably()`.
// - `stored()` returns everything, for sending a complete copy.
// - `getMeta()` / `setMeta()` give it somewhere to keep its own state.

import { Clock, floorStamp } from './hlc.js';
import { isRecord, mergeRecord, sameValue } from './record.js';
import { newId } from './ids.js';

export const SCHEMA_VERSION = 1;

export class Replica {
  // backend: see backends/memory.js for the contract.
  // channel: optional BroadcastChannel-like object connecting replicas that
  //   share the same backend (browser tabs), so each sees the others' writes.
  static async open({ backend, channel = null, now = Date.now } = {}) {
    if (!backend) throw new TypeError('Replica.open needs a backend');
    const stored = await backend.getMeta('schemaVersion');
    if (stored !== undefined && stored > SCHEMA_VERSION) {
      throw new Error(`Stored data is schema version ${stored}; this code understands up to ${SCHEMA_VERSION}`);
    }
    if (stored === undefined) await backend.setMeta('schemaVersion', SCHEMA_VERSION);

    // Identifies this installation. Not used yet; sync will need it.
    let deviceId = await backend.getMeta('deviceId');
    if (!deviceId) {
      deviceId = newId();
      await backend.setMeta('deviceId', deviceId);
    }

    const replica = new Replica({ backend, channel, now, deviceId });
    for (const r of await backend.loadRecords()) replica._adopt(r);
    return replica;
  }

  constructor({ backend, channel, now, deviceId }) {
    this.backend = backend;
    this.channel = channel;
    this.deviceId = deviceId;
    this.clock = new Clock({ now });
    this.records = new Map();
    this.listeners = new Set();
    this.errorListeners = new Set();
    this._writes = Promise.resolve(); // settles when all writes so far are done; never rejects
    this._lastWrite = this._writes; // the most recent write; rejects if it failed
    if (channel) {
      channel.onmessage = (e) => {
        // Already persisted by the sender, which shares our backend.
        if (Array.isArray(e.data?.records)) this._mergeIn(e.data.records, { persist: false, publish: null, origin: 'peer' });
      };
    }
  }

  get(id) {
    return this.records.get(id);
  }

  all() {
    return this.records.values();
  }

  // Local write. `changes` is a list of { id, type, fields }; all of them get
  // the same stamp, so one user action is one point in time. Fields whose value
  // would not change are skipped. Returns the ids actually changed.
  //
  // A change marked `provisional: true` is stamped instead with this node's
  // floor stamp (time 0), so that any real write to those fields, from any
  // device, wins over it, and it changes only fields that have no stamp yet
  // or a lower one. It is for records that more than one device may create
  // with the same id (the next occurrence of a repeating task): whichever
  // device creates it, an edit made to it since on another device stands.
  commit(changes) {
    const stamp = this.clock.next();
    const floor = floorStamp(this.clock.nodeId);
    const written = [];
    for (const { id, type, fields, provisional = false } of changes) {
      const current = this.records.get(id);
      if (current && current.type !== type) throw new Error(`Record ${id} is a ${current.type}, not a ${type}`);
      let next = null;
      for (const [field, value] of Object.entries(fields)) {
        if (value === undefined) throw new TypeError(`Field ${field} is undefined; use null to clear a field`);
        if (provisional ? current && field in current.s && current.s[field] >= floor
          : current && field in current.s && sameValue(current.f[field], value)) continue;
        next ??= current
          ? { id, type, f: { ...current.f }, s: { ...current.s } }
          : { id, type, f: {}, s: {} };
        next.f[field] = value;
        next.s[field] = provisional ? floor : stamp;
      }
      if (next) {
        this.records.set(id, next);
        written.push(next);
      }
    }
    return this._changed(written, { persist: true, publish: stamp, origin: 'local' });
  }

  // Records from elsewhere, such as an imported backup. Returns the ids of
  // records that changed as a result.
  //
  // publish: whether the changes should go on to other devices. True for an
  // import (other devices have not seen it). A sync mechanism passes false for
  // what it has just fetched, which other devices get from the same place.
  merge(records, { publish = true } = {}) {
    for (const r of records) if (!isRecord(r)) throw new TypeError('merge: not a valid record');
    return this._mergeIn(records, { persist: true, publish: publish ? this.clock.next() : null, origin: 'remote' });
  }

  // As merge(), but resolves only once the result is safely stored, and
  // rejects if storing it failed. Invalid records are skipped, not fatal:
  // this is for input from outside. A sync mechanism must use this, and only
  // then record that it has dealt with what it fetched.
  async mergeDurably(records, { publish = false } = {}) {
    const before = this._lastWrite;
    const ids = this._mergeIn(records, { persist: true, publish: publish ? this.clock.next() : null, origin: 'remote' });
    if (this._lastWrite !== before) await this._lastWrite;
    return ids;
  }

  // What is waiting to be sent to other devices:
  //   { entries: [{ id, token }], records: [...] }
  // Pass `entries` to acknowledge() once the records are safely elsewhere.
  async outbox() {
    await this._writes;
    return this.backend.readOutbox();
  }

  // Clears outbox entries, except any whose record has changed again since
  // the outbox was read.
  acknowledge(entries) {
    return this.backend.clearOutbox(entries);
  }

  // Puts every record in the outbox: for a sync mechanism starting to send to
  // somewhere that has none of this device's data.
  async publishAll() {
    await this._writes;
    return this.backend.publishAll(this.clock.next());
  }

  // Every record as held in storage. This can be ahead of all(): another tab
  // sharing the storage may have written something we have not heard about
  // yet. A sync mechanism uploading "everything" must use this.
  async stored() {
    await this._writes;
    return this.backend.loadRecords();
  }

  getMeta(key) {
    return this.backend.getMeta(key);
  }

  setMeta(key, value) {
    return this.backend.setMeta(key, value);
  }

  // fn({ ids: Set<string>, origin: 'local' | 'remote' | 'peer' })
  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // Called with the error if a background write to the backend fails.
  onError(fn) {
    this.errorListeners.add(fn);
    return () => this.errorListeners.delete(fn);
  }

  // Resolves once every write made so far has reached the backend.
  flushed() {
    return this._writes;
  }

  async close() {
    await this._writes;
    if (this.channel) {
      this.channel.onmessage = null;
      this.channel.close?.();
    }
    this.backend.close();
  }

  _adopt(record) {
    this.records.set(record.id, record);
    for (const stamp of Object.values(record.s)) this.clock.observe(stamp);
  }

  _mergeIn(records, { persist, publish, origin }) {
    const changed = [];
    for (const incoming of records) {
      if (!isRecord(incoming)) continue;
      const current = this.records.get(incoming.id);
      if (current && current.type !== incoming.type) continue;
      const merged = mergeRecord(current, incoming);
      if (merged !== current) {
        this._adopt(merged);
        changed.push(merged);
      }
    }
    return this._changed(changed, { persist, publish, origin });
  }

  // publish: an outbox token if the change should be sent to other devices.
  _changed(records, { persist, publish, origin }) {
    const ids = new Set(records.map((r) => r.id));
    if (!records.length) return ids;
    if (persist) {
      this._lastWrite = this._writes.then(() => this.backend.putRecords(records, { publish }));
      this._writes = this._lastWrite.catch((err) => { for (const fn of this.errorListeners) fn(err); });
      this.channel?.postMessage({ records });
    }
    for (const fn of [...this.listeners]) fn({ ids, origin });
    return ids;
  }
}
