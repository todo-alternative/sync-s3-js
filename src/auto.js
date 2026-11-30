// Runs the sync engine at sensible moments: at start, shortly after anything
// changes here, and every so often to pick up changes from elsewhere. Backs
// off when the store cannot be reached.

const MAX_RETRY = 10 * 60_000;
const FIRST_RETRY = 15_000;

export class AutoSync {
  // interval: how often to check for changes from other devices (ms).
  // debounce: how long to wait after a local change, to batch a burst of them.
  // lock: runs a function while holding a lock shared by everything using the
  //   same replica storage (browser tabs), so that only one syncs at a time.
  // onStatus(status): called whenever status changes. status is
  //   { state: 'idle' | 'syncing' | 'error', lastSyncedAt, error, warnings }
  constructor({ engine, replica, interval = 60_000, debounce = 2_000, lock = (fn) => fn(), onStatus = () => {}, now = Date.now }) {
    this.engine = engine;
    this.replica = replica;
    this.interval = interval;
    this.debounce = debounce;
    this.lock = lock;
    this.onStatus = onStatus;
    this.now = now;
    this.status = { state: 'idle', lastSyncedAt: null, error: null, warnings: [] };
    this._timer = null;
    this._dueAt = Infinity;
    this._running = null;
    this._again = false;
    this._failures = 0;
    this._stopped = true;
  }

  start() {
    this._stopped = false;
    this._unsubscribe = this.replica.subscribe(({ origin }) => {
      // Changes made here, and imports. Not what another tab did (it will
      // sync that itself), nor what our own sync has just merged.
      if (origin === 'local' || (origin === 'remote' && !this._merging)) this._schedule(this.debounce);
    });
    this._schedule(0);
  }

  stop() {
    this._stopped = true;
    this._unsubscribe?.();
    clearTimeout(this._timer);
    this._dueAt = Infinity;
  }

  // Sync now (or as soon as the round in progress finishes). Resolves when
  // that round is done, whether or not it succeeded; see `status`.
  trigger() {
    if (this._running) {
      this._again = true;
      return this._running;
    }
    return this._run();
  }

  _schedule(delay) {
    if (this._stopped) return;
    const dueAt = this.now() + delay;
    if (dueAt >= this._dueAt) return;
    clearTimeout(this._timer);
    this._dueAt = dueAt;
    this._timer = setTimeout(() => {
      this._dueAt = Infinity;
      this.trigger();
    }, delay);
  }

  _run() {
    clearTimeout(this._timer);
    this._dueAt = Infinity;
    this._again = false;
    this._setStatus({ state: 'syncing' });
    this._running = this.lock(async () => {
      this._merging = true;
      try {
        return await this.engine.sync();
      } finally {
        this._merging = false;
      }
    }).then(
      (result) => {
        this._failures = 0;
        this._setStatus({ state: 'idle', lastSyncedAt: this.now(), error: null, warnings: result.warnings });
      },
      (error) => {
        this._failures++;
        this._setStatus({ state: 'error', error });
      },
    ).then(() => {
      this._running = null;
      if (this._again) this._schedule(0);
      else this._schedule(this._failures ? Math.min(FIRST_RETRY * 2 ** (this._failures - 1), MAX_RETRY) : this.interval);
    });
    return this._running;
  }

  _setStatus(change) {
    this.status = { ...this.status, ...change };
    this.onStatus(this.status);
  }
}
