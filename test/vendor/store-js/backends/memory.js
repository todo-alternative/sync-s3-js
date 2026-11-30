// In-memory storage backend, for tests and for runtimes with nowhere to
// persist. It also documents the backend contract:
//
//   loadRecords()                  -> Promise<record[]>
//   putRecords(records, {publish}) -> Promise<void>
//   getMeta(key)                   -> Promise<value | undefined>
//   setMeta(key, value)            -> Promise<void>
//   readOutbox()                   -> Promise<{ entries, records }>
//   clearOutbox(entries)           -> Promise<void>
//   publishAll(token)              -> Promise<void>
//   close()
//
// putRecords must MERGE into what is stored rather than overwrite, because
// several store instances (browser tabs) can share one backend, and each may
// be holding a version of a record that lacks the other's latest write.
//
// The outbox is the set of records waiting to be sent to other devices, as
// id -> token. putRecords with a `publish` token adds its records, in the same
// transaction as storing them. readOutbox returns the entries ({ id, token })
// with the records as stored at that moment. clearOutbox removes the entries
// whose token is unchanged, so a record changed again in the meantime stays.

import { mergeRecord } from '../record.js';

export class MemoryBackend {
  constructor() {
    this.records = new Map();
    this.meta = new Map();
    this.outbox = new Map();
  }

  async loadRecords() {
    return [...this.records.values()];
  }

  async putRecords(records, { publish = null } = {}) {
    for (const r of records) {
      this.records.set(r.id, mergeRecord(this.records.get(r.id), structuredClone(r)));
      if (publish) this.outbox.set(r.id, publish);
    }
  }

  async readOutbox() {
    const entries = [...this.outbox].map(([id, token]) => ({ id, token }));
    return { entries, records: entries.map((e) => this.records.get(e.id)).filter(Boolean) };
  }

  async clearOutbox(entries) {
    for (const { id, token } of entries) if (this.outbox.get(id) === token) this.outbox.delete(id);
  }

  async publishAll(token) {
    for (const id of this.records.keys()) this.outbox.set(id, token);
  }

  async getMeta(key) {
    return this.meta.get(key);
  }

  async setMeta(key, value) {
    this.meta.set(key, value);
  }

  close() {}
}
