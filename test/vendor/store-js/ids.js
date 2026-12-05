import { sha256 } from './sha256.js';

// Random record ids (UUID v4 format). crypto.randomUUID would do, but browsers
// only provide it on secure origins, and getRandomValues works everywhere.
export function newId() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// An id derived from a string: the first 16 bytes of its SHA-256, in the same
// format (but without the version bits). Two devices deriving an id from the
// same thing get the same id, so the records they create merge into one.
export function derivedId(source) {
  const hex = Array.from(sha256(source).subarray(0, 16), (x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
