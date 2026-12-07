// An object store held in memory, for tests. It also shows the interface the
// sync engine needs, which S3Client provides for real:
//
//   put(key, bytes)                         -> Promise<void>
//   get(key)                                -> Promise<Uint8Array | null>
//   delete(key)                             -> Promise<void>
//   list({ prefix, startAfter, delimiter }) -> Promise<{ keys, prefixes }>
//
// list() may also take `details: true` and then add `objects`, a list of
// { key, size, lastModified } for the keys. Only inspect() asks for that, and
// it makes do without sizes and times from a store that does not give them.
//
// Listings are in key order, and the engine relies on the store being
// consistent: once a put has succeeded, every later get and list sees it.

export class MemoryObjectStore {
  constructor({ now = Date.now } = {}) {
    this.objects = new Map();
    this.modified = new Map();
    this.requests = 0;
    this.now = now;
  }

  async put(key, bytes) {
    this.requests++;
    this.objects.set(key, Uint8Array.from(bytes));
    this.modified.set(key, this.now());
  }

  async get(key) {
    this.requests++;
    return this.objects.get(key) ?? null;
  }

  async delete(key) {
    this.requests++;
    this.objects.delete(key);
  }

  async list({ prefix = '', startAfter = '', delimiter = '', details = false } = {}) {
    this.requests++;
    const keys = [];
    const prefixes = new Set();
    for (const key of [...this.objects.keys()].sort()) {
      if (!key.startsWith(prefix) || key <= startAfter) continue;
      const cut = delimiter ? key.indexOf(delimiter, prefix.length) : -1;
      if (cut >= 0) prefixes.add(key.slice(0, cut + delimiter.length));
      else keys.push(key);
    }
    if (!details) return { keys, prefixes: [...prefixes] };
    return { keys, prefixes: [...prefixes], objects: keys.map((key) => ({ key, size: this.objects.get(key).length, lastModified: this.modified.get(key) ?? null })) };
  }
}
