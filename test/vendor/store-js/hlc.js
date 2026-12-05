// Hybrid logical clock.
//
// Every field write is tagged with a stamp. When two replicas disagree about a
// field, the higher stamp wins, so stamps must be totally ordered, unique, and
// roughly track wall-clock time (so "later" means what the user expects).
//
// A stamp is a fixed-width string, so plain string comparison orders them:
//
//   mmmmmmmmm-ccc-nnnnnnnn
//   |         |   node id: unique per clock instance, breaks ties
//   |         counter (base 36): orders writes within one millisecond
//   milliseconds since the epoch (base 36)

const MS_WIDTH = 9; // 36^9 ms is about the year 5188
const COUNTER_WIDTH = 3;
const COUNTER_MAX = 36 ** COUNTER_WIDTH - 1;
export const NODE_WIDTH = 8;

const STAMP_RE = new RegExp(`^[0-9a-z]{${MS_WIDTH}}-[0-9a-z]{${COUNTER_WIDTH}}-[0-9a-z]{${NODE_WIDTH}}$`);

const pad = (n, width) => n.toString(36).padStart(width, '0');

export function formatStamp(ms, counter, nodeId) {
  return `${pad(ms, MS_WIDTH)}-${pad(counter, COUNTER_WIDTH)}-${nodeId}`;
}

// The lowest stamp a node can issue: time 0, counter 0. Used for writes that
// any real write, from any device, should win over (see Replica.commit).
export function floorStamp(nodeId) {
  return formatStamp(0, 0, nodeId);
}

export function isStamp(s) {
  return typeof s === 'string' && STAMP_RE.test(s);
}

export function parseStamp(stamp) {
  if (!isStamp(stamp)) throw new TypeError(`Not a stamp: ${stamp}`);
  return {
    ms: parseInt(stamp.slice(0, MS_WIDTH), 36),
    counter: parseInt(stamp.slice(MS_WIDTH + 1, MS_WIDTH + 1 + COUNTER_WIDTH), 36),
    nodeId: stamp.slice(MS_WIDTH + COUNTER_WIDTH + 2),
  };
}

export function randomNodeId() {
  const bytes = crypto.getRandomValues(new Uint8Array(NODE_WIDTH));
  let s = '';
  for (const b of bytes) s += (b % 36).toString(36);
  return s;
}

export class Clock {
  constructor({ nodeId = randomNodeId(), now = Date.now } = {}) {
    if (!new RegExp(`^[0-9a-z]{${NODE_WIDTH}}$`).test(nodeId)) throw new TypeError(`Bad node id: ${nodeId}`);
    this.nodeId = nodeId;
    this.now = now;
    this.ms = 0;
    this.counter = 0;
  }

  // A new stamp, greater than every stamp this clock has issued or observed.
  next() {
    const t = this.now();
    if (t > this.ms) {
      this.ms = t;
      this.counter = 0;
    } else if (this.counter < COUNTER_MAX) {
      this.counter++;
    } else {
      this.ms++;
      this.counter = 0;
    }
    return formatStamp(this.ms, this.counter, this.nodeId);
  }

  // Note a stamp from another replica, so that our later writes sort after it
  // even if our wall clock is behind theirs.
  observe(stamp) {
    const { ms, counter } = parseStamp(stamp);
    if (ms > this.ms || (ms === this.ms && counter > this.counter)) {
      this.ms = ms;
      this.counter = counter;
    }
  }
}
