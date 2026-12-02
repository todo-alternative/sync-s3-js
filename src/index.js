import { S3Client } from './s3.js';
import { deriveKeys } from './crypto.js';
import { normalizeConfig, normalizeStorage } from './config.js';
import { DeviceSync } from './device-sync.js';
import { SyncEngine } from './engine.js';

export { SyncEngine } from './engine.js';
export { AutoSync } from './auto.js';
export { S3Client, S3Error, signRequest, sha256Hex } from './s3.js';
export { MemoryObjectStore } from './memory-store.js';
export { generateSecret, isSecret, deriveKeys, seal, open, SealError } from './crypto.js';
export { normalizeConfig, encodeSetupCode, decodeSetupCode, normalizeStorage, encodeSetup, decodeSetup, encodeRecoveryKit, decodeRecoveryKit } from './config.js';
export { DeviceSync, MembershipError } from './device-sync.js';

// Sync for a replica and a storage configuration (see config.js), as a
// device among others that can be added and removed (see device-sync.js).
// The device must then be set up: setUp(), join() or replaceSecret().
// options: { fetch, objects, compactAfter, retryFor, retryAtLeast, now } for tests and tuning.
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

// The older kind, with one secret for good.
// A sync engine for a replica and a configuration (see config.js).
// options: { fetch, objects, compactAfter, retryFor, retryAtLeast, now } for tests and tuning.
export async function createSync({ replica, config, ...options }) {
  const c = normalizeConfig(config);
  const { key, vaultId } = await deriveKeys(c.secret);
  const prefix = c.prefix ? `${c.prefix}/` : '';
  const objects = options.objects ?? new S3Client({ ...c, ...(options.fetch ? { fetch: options.fetch } : {}) });
  return new SyncEngine({
    replica,
    objects,
    key,
    vaultId,
    prefix,
    target: `${c.endpoint}/${c.bucket}/${prefix}${vaultId}`,
    ...Object.fromEntries(['compactAfter', 'retryFor', 'retryAtLeast', 'now'].filter((k) => options[k] !== undefined).map((k) => [k, options[k]])),
  });
}
