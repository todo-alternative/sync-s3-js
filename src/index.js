import { S3Client } from './s3.js';
import { normalizeStorage } from './config.js';
import { DeviceSync } from './device-sync.js';

export { SyncEngine } from './engine.js';
export { AutoSync } from './auto.js';
export { S3Client, S3Error, signRequest, sha256Hex } from './s3.js';
export { MemoryObjectStore } from './memory-store.js';
export { generateSecret, isSecret, deriveKeys, seal, open, SealError } from './crypto.js';
export { normalizeStorage, encodeSetup, decodeSetup, encodeRecoveryKit, decodeRecoveryKit } from './config.js';
export { DeviceSync, MembershipError } from './device-sync.js';

// Sync for a replica and a storage configuration (see config.js), as a
// device among others that can be added and removed (see device-sync.js).
// The device must then be set up: setUp(), join() or replaceSecret().
// options: { fetch, objects, compactAfter, retryFor, retryAtLeast, now } for tests and tuning,
// and extractableKeys for a device that keeps its keys in a file (see keys.js).
export function createDeviceSync({ replica, storage, ...options }) {
  const s = normalizeStorage(storage);
  const prefix = s.prefix ? `${s.prefix}/` : '';
  const { fetch, objects, ...rest } = options;
  return new DeviceSync({
    replica,
    connect: objects ? () => objects : (credentials) => new S3Client({ ...s, ...credentials, ...(fetch ? { fetch } : {}) }),
    credentials: { accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey },
    storage: s,
    prefix,
    where: `${s.endpoint}/${s.bucket}/${prefix}`,
    ...rest,
  });
}
