// IndexedDB storage backend, for browsers. See memory.js for the contract.

import { mergeRecord } from '../record.js';

const RECORDS = 'records';
const META = 'meta';
const OUTBOX = 'outbox'; // record id -> token

const request = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

const done = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = () => reject(tx.error);
  tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
});

export class IndexedDBBackend {
  static async open(name = 'todo-alternative') {
    // Version 2 added the outbox.
    const req = indexedDB.open(name, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(RECORDS)) db.createObjectStore(RECORDS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
      if (!db.objectStoreNames.contains(OUTBOX)) db.createObjectStore(OUTBOX);
    };
    const db = await request(req);
    // Let a newer version of the app (in another tab) upgrade the database.
    db.onversionchange = () => db.close();
    return new IndexedDBBackend(db);
  }

  constructor(db) {
    this.db = db;
  }

  loadRecords() {
    return request(this.db.transaction(RECORDS).objectStore(RECORDS).getAll());
  }

  putRecords(records, { publish = null } = {}) {
    const tx = this.db.transaction([RECORDS, OUTBOX], 'readwrite');
    const store = tx.objectStore(RECORDS);
    const outbox = tx.objectStore(OUTBOX);
    for (const r of records) {
      const get = store.get(r.id);
      get.onsuccess = () => store.put(mergeRecord(get.result, r));
      if (publish) outbox.put(publish, r.id);
    }
    return done(tx);
  }

  async readOutbox() {
    const tx = this.db.transaction([RECORDS, OUTBOX]);
    const outbox = tx.objectStore(OUTBOX);
    const [ids, tokens] = await Promise.all([request(outbox.getAllKeys()), request(outbox.getAll())]);
    const records = await Promise.all(ids.map((id) => request(tx.objectStore(RECORDS).get(id))));
    return { entries: ids.map((id, i) => ({ id, token: tokens[i] })), records: records.filter(Boolean) };
  }

  clearOutbox(entries) {
    const tx = this.db.transaction(OUTBOX, 'readwrite');
    const outbox = tx.objectStore(OUTBOX);
    for (const { id, token } of entries) {
      const get = outbox.get(id);
      get.onsuccess = () => { if (get.result === token) outbox.delete(id); };
    }
    return done(tx);
  }

  publishAll(token) {
    const tx = this.db.transaction([RECORDS, OUTBOX], 'readwrite');
    const outbox = tx.objectStore(OUTBOX);
    const keys = tx.objectStore(RECORDS).getAllKeys();
    keys.onsuccess = () => { for (const id of keys.result) outbox.put(token, id); };
    return done(tx);
  }

  getMeta(key) {
    return request(this.db.transaction(META).objectStore(META).get(key));
  }

  setMeta(key, value) {
    const tx = this.db.transaction(META, 'readwrite');
    tx.objectStore(META).put(value, key);
    return done(tx);
  }

  close() {
    this.db.close();
  }
}
