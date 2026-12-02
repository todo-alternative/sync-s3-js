import { S3Client } from './s3.js';
import { deriveKeys } from './crypto.js';
import { normalizeConfig } from './config.js';
import { SyncEngine } from './engine.js';

export { SyncEngine } from './engine.js';
export { AutoSync } from './auto.js';
export { S3Client, S3Error, signRequest, sha256Hex } from './s3.js';
export { MemoryObjectStore } from './memory-store.js';
export { generateSecret, isSecret, deriveKeys, seal, open, SealError } from './crypto.js';
export { normalizeConfig, encodeSetupCode, decodeSetupCode } from './config.js';
export { DeviceSync, MembershipError } from './device-sync.js';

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
