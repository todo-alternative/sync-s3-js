import { TodoStore, MemoryBackend } from './vendor/store-js/index.js';
import { createSync, generateSecret } from '../src/index.js';

export const baseConfig = (secret = generateSecret()) => ({
  endpoint: 'https://storage.test', bucket: 'bucket', prefix: 'user', accessKeyId: 'ak', secretAccessKey: 'sk', secret,
});

// A device: a task store plus a sync engine pointed at the shared object store.
// All devices in a test share one simulated wall clock unless given their own.
export async function makeDevice({ objects, config, clock = { t: Date.UTC(2026, 10, 29, 9) }, backend = new MemoryBackend(), ...options }) {
  const store = await TodoStore.open({ backend, now: () => clock.t++ });
  const engine = await createSync({ replica: store.replica, config, objects, now: () => clock.t, ...options });
  return { store, engine, backend, clock, id: store.replica.deviceId, sync: () => engine.sync() };
}

// Everything a device holds, in a form that can be compared between devices.
export const contents = (device) => JSON.stringify([...device.store.replica.all()].sort((a, b) => (a.id < b.id ? -1 : 1)));

// Sync every device repeatedly until a full pass moves nothing.
export async function settle(devices) {
  for (let pass = 0; pass < 10; pass++) {
    let moved = 0;
    for (const d of devices) {
      const r = await d.sync();
      moved += r.pulled + r.pushed;
    }
    if (!moved) return;
  }
  throw new Error('devices did not settle');
}

// Small deterministic generator, so failures are reproducible.
export function rng(seed) {
  let s = seed;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
