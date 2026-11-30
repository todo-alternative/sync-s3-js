// Fractional ordering keys.
//
// Items are sorted by a string key. To place an item between two neighbours we
// generate a key that sorts between theirs, so a reorder writes one field of
// one record, and two devices reordering different items never conflict.
//
// A key is the digits of a fraction in (0, 1) in base 62, with no trailing
// zero digit. The digits are in ASCII order, so string comparison matches
// numeric comparison.

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const KEY_RE = /^[0-9A-Za-z]*[1-9A-Za-z]$/;

export function isOrderKey(s) {
  return typeof s === 'string' && KEY_RE.test(s);
}

const LAST = DIGITS.length - 1;
const digit = (ch) => DIGITS.indexOf(ch);

// a: lower bound digits ('' means 0). b: upper bound digits (null means 1).
function midpoint(a, b) {
  if (b !== null) {
    let n = 0;
    while ((a[n] || '0') === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const da = a ? digit(a[0]) : 0;
  const db = b !== null ? digit(b[0]) : DIGITS.length;
  if (db - da > 1) return DIGITS[Math.round((da + db) / 2)];
  if (b !== null && b.length > 1) return b[0];
  return DIGITS[da] + midpoint(a.slice(1), null);
}

// Adding at either end of a list is by far the most common case, and halving
// the remaining gap each time would grow the key by a character every six
// inserts. Stepping by one digit instead gives 61 inserts per character.
function keyAfter(a) {
  for (let i = 0; i < a.length; i++) {
    const d = digit(a[i]);
    if (d < LAST) return a.slice(0, i) + DIGITS[d + 1];
  }
  return a + '1';
}

function keyBefore(b) {
  for (let i = 0; i < b.length; i++) {
    const d = digit(b[i]);
    if (d > 1) return b.slice(0, i) + DIGITS[d - 1];
    if (d === 1 && i < b.length - 1) return b.slice(0, i + 1);
  }
  // b is zeros followed by a single 1.
  return b.slice(0, -1) + '0' + DIGITS[LAST];
}

// A key that sorts after `before` and ahead of `after`. Either may be null,
// meaning "no neighbour on that side".
export function keyBetween(before, after) {
  if (before != null && !isOrderKey(before)) throw new TypeError(`Bad order key: ${before}`);
  if (after != null && !isOrderKey(after)) throw new TypeError(`Bad order key: ${after}`);
  if (before == null && after == null) return DIGITS[DIGITS.length >> 1];
  if (after == null) return keyAfter(before);
  if (before == null) return keyBefore(after);
  if (before >= after) throw new RangeError(`Keys out of order: ${before} >= ${after}`);
  return midpoint(before, after);
}

// Sort comparator for things with an `order` key. Two devices can generate the
// same key independently, so ties are broken by id to keep the order stable
// and identical everywhere.
export function compareOrder(a, b) {
  if (a.order < b.order) return -1;
  if (a.order > b.order) return 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
