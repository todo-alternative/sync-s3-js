// Sync for a device that belongs to a set of devices which can change: the
// layer above the engine that follows the vault's secret as it is replaced.
// See the overview repository's docs/device-revocation.md, and epochs.js for
// the records involved.
//
// The engine (engine.js) syncs one vault, under one secret. Here, each round
// first looks for a newer epoch record. If there is one that lists this
// device, the device unwraps the new secret and from then on syncs the new
// vault, uploading everything it holds; it does not read the old vault
// again. If there is one that does not list it, it has been removed, and
// stops.
//
//   setUp()          first device: makes the recovery key and epoch 1
//   invite()         what to put in a setup code for another device
//   join()           another device, with what was in the setup code
//   sync()           one round
//   devices()        the devices that belong, as far as this one can tell
//   replaceSecret()  with the recovery key: start a new epoch for the devices
//                    to keep. This is how a device is removed, and how to get
//                    back in with nothing but the recovery key.
//
// Everything here must run under the same lock as sync(), where several
// processes share the replica's storage (browser tabs).
//
// What a device keeps (in the replica's storage, STATE_KEY):
//
//   { rootId, recoveryPublicKey, name, keys,       who we are, and whose word counts
//     epoch: { tail, secret, bytes },              the current epoch and its record
//     entry,                                       our device entry, if we joined in this epoch
//     removed }                                    the epoch that left us out, if one has

import { toBase64Url, fromBase64Url, utf8 } from './bytes.js';
import { generateSecret, isSecret, deriveKeys } from './crypto.js';
import { generateDeviceKey, generateRecoveryKey, rootId as rootIdOf, unwrapSecret, unwrapForRecovery, sign, verify, KeyError } from './keys.js';
import {
  EPOCH_RE, DEVICE_RE, newEpochTail, epochName, entryName, makeEpochRecord, readEpochRecord, epochDeviceInfo, makeInvite, makeDeviceEntry, readDeviceEntry, resolveDevices,
} from './epochs.js';
import { SyncEngine } from './engine.js';

const STATE_KEY = 'sync.device';

// reason:
//   'not-set-up'  sync has not been set up on this device
//   'removed'     this device has been removed; it needs a new setup code
//   'update'      the other devices use a newer version of the app
//   'setup'       the setup code is no longer good
//   'recovery'    the recovery key is wrong, or nothing in the storage goes with it
//   'devices'     the choice of devices to keep cannot be honoured
export class MembershipError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = 'MembershipError';
    this.reason = reason;
  }
}

const removedError = () => new MembershipError('removed', 'This device has been removed from sync. To use it again, add it with a new setup code from a device that is syncing.');
const updateError = () => new MembershipError('update', 'Your other devices use a newer version of the app. Update this one to keep syncing.');

export class DeviceSync {
  // replica: a store-js Replica.
  // objects: the object store (S3Client, or anything with the same four methods).
  // prefix: where in the bucket to work; '' or a path ending in '/'.
  // where: a string identifying the store and prefix, e.g. its address.
  // The rest (compactAfter, retryFor, retryAtLeast) is passed to the engine.
  constructor({ replica, objects, prefix = '', where = '', now = Date.now, ...engineOptions }) {
    this.replica = replica;
    this.objects = objects;
    this.prefix = prefix;
    this.where = where;
    this.now = now;
    this.engineOptions = engineOptions;
    this._engines = new Map();
    this._queue = Promise.resolve();
  }

  _queued(fn) {
    const run = this._queue.then(fn);
    this._queue = run.catch(() => {});
    return run;
  }

  // One round. Resolves to the engine's result, { pulled, pushed, compacted,
  // warnings }, and `epoch`, the number of the epoch now in use. Rejects with
  // a MembershipError if this device may not sync, or as the engine does if
  // the store could not be reached. Always safe to call again.
  sync() {
    return this._queued(() => this._sync());
  }

  // -> { setUp, removed, epoch, deviceId, name }
  async status() {
    const state = await this.replica.getMeta(STATE_KEY);
    return {
      setUp: !!state, removed: !!state?.removed, epoch: state ? Number(state.epoch.tail.slice(0, 10)) : null, deviceId: this.replica.deviceId, name: state?.name ?? null,
    };
  }

  // Set sync up for the first time, with this as the only device.
  // -> the recovery key, { signingKey, publicKey, unlock }: show it to the
  // user to keep, and do not store it.
  setUp({ name = '' } = {}) {
    return this._queued(async () => {
      const recovery = await generateRecoveryKey();
      const rootId = await rootIdOf(recovery.publicKey);
      const keys = await generateDeviceKey();
      const tail = newEpochTail(1);
      const secret = generateSecret();
      const me = { id: this.replica.deviceId, name, addedAt: this.now(), agree: keys.agree, sign: keys.sign };
      const bytes = await makeEpochRecord({ rootId, tail, recovery, devices: [me], secret });
      await this._begin({ rootId, recoveryPublicKey: recovery.publicKey, name, keys, epoch: { tail, secret, bytes: toBase64Url(bytes) }, entry: null, removed: null });
      return recovery;
    });
  }

  // What another device needs in order to join, besides where the storage
  // is: { recoveryPublicKey, epoch, secret, invite }. Make a new one for each
  // device. Whoever has it can read and change the data until the secret is
  // next replaced.
  invite() {
    return this._queued(async () => {
      const state = await this._member();
      const invite = await makeInvite({ rootId: state.rootId, tail: state.epoch.tail, inviter: { id: this.replica.deviceId, signKey: state.keys.signKey } });
      return { recoveryPublicKey: state.recoveryPublicKey, epoch: state.epoch.tail, secret: state.epoch.secret, invite };
    });
  }

  // Join with what invite() gave on another device.
  join(setup, { name = '' } = {}) {
    return this._queued(async () => {
      const stale = () => new MembershipError('setup', 'This setup code is no longer good. Get a new one from a device that is syncing.');
      if (!setup || !EPOCH_RE.test(String(setup.epoch)) || !isSecret(setup.secret) || !setup.invite) throw new MembershipError('setup', 'The setup code is incomplete or damaged');
      let rootId;
      try {
        rootId = await rootIdOf(setup.recoveryPublicKey);
      } catch {
        throw new MembershipError('setup', 'The setup code is incomplete or damaged');
      }
      const tail = setup.epoch;
      // The record the code speaks of must be there and genuine. If the
      // secret has been replaced since, it will have been deleted.
      const bytes = await this.objects.get(this.prefix + epochName(rootId, tail));
      const record = bytes && (await readEpochRecord({ rootId, tail, recoveryPublicKey: setup.recoveryPublicKey, bytes }));
      if (!record) throw stale();
      if (!record.understood) throw updateError();
      const keys = await generateDeviceKey();
      const me = { id: this.replica.deviceId, name, addedAt: this.now(), agree: keys.agree, sign: keys.sign };
      let entry;
      try {
        entry = await makeDeviceEntry({ rootId, tail, secret: setup.secret, device: me, invite: setup.invite });
      } catch {
        throw new MembershipError('setup', 'The setup code is incomplete or damaged');
      }
      await this._begin({
        rootId, recoveryPublicKey: setup.recoveryPublicKey, name, keys, epoch: { tail, secret: setup.secret, bytes: toBase64Url(bytes) }, entry: toBase64Url(entry), removed: null,
      });
    });
  }

  // The devices that belong, as far as this one can tell:
  // [{ id, name, addedAt, listed, via, self }]. `listed` devices are in the
  // record the recovery key signed. The others joined since; `via` is who
  // invited them, who invited those, and so on.
  devices() {
    return this._queued(async () => {
      const state = await this._member();
      const record = await this._ownRecord(state);
      return (await this._devices(state.rootId, record, state.epoch.secret)).map(({ agree, sign: _, ...d }) => ({ ...d, self: d.id === this.replica.deviceId }));
    });
  }

  // Start a new epoch: a new secret, given to this device and those in
  // `keep` (device ids), and to no other. Needs the recovery key,
  // { signingKey, publicKey, unlock }, which is not stored.
  //
  // This device need not belong already, so the same call gets back in after
  // every device has been lost: it reads what is in the storage with the
  // recovery key, then starts the new epoch with itself in it.
  //
  // A device that joined on the word of a device not being kept cannot be
  // kept either, and is refused: nothing but that device's word says whose
  // keys its entry holds. It must be added again with a new setup code.
  //
  // -> { epoch, kept, dropped, warnings }: the new epoch's number, and the
  // ids of the devices kept (this one included) and left out.
  replaceSecret({ recovery, keep = [], name } = {}) {
    return this._queued(async () => {
      const me = this.replica.deviceId;
      const wrong = () => new MembershipError('recovery', 'That is not the recovery key for this storage, or it is damaged.');
      let rootId;
      try {
        rootId = await rootIdOf(recovery.publicKey);
        const probe = utf8('recovery key check');
        if (!(await verify(recovery.publicKey, await sign(recovery.signingKey, probe), probe))) throw wrong();
      } catch {
        throw wrong();
      }

      // The newest epoch there is, and its secret, by way of the recovery key.
      const { tails } = await this._list(rootId);
      let found = null;
      for (const tail of tails.reverse()) {
        found = await this._fetchRecord(rootId, recovery.publicKey, tail);
        if (found) break;
      }
      if (!found) throw new MembershipError('recovery', 'Nothing in this storage goes with that recovery key.');
      if (!found.record.understood) throw updateError();
      const old = found.record;
      let oldSecret;
      try {
        oldSecret = await unwrapForRecovery(recovery.unlock, `${epochName(rootId, old.tail)}/recovery`, old.recovery);
      } catch {
        throw wrong();
      }

      const devices = await this._devices(rootId, old, oldSecret);
      const wanted = new Set(keep);
      wanted.delete(me);
      const kept = [];
      for (const id of wanted) {
        const device = devices.find((d) => d.id === id);
        if (!device) throw new MembershipError('devices', `There is no device ${id} to keep.`);
        const lost = device.via.find((v) => v !== me && !wanted.has(v));
        if (lost) {
          throw new MembershipError('devices', `The device "${device.name}" was added by a device that is not being kept, so it cannot be kept either. Add it again afterwards with a new setup code.`);
        }
        kept.push(device);
      }

      // Bring in everything the old vault holds, before anyone stops reading it.
      const oldEngine = await this._engine(oldSecret);
      let complete = false;
      for (let round = 0; round < 3 && !complete; round++) {
        await oldEngine.sync();
        complete = oldEngine.complete;
      }

      const state = await this.replica.getMeta(STATE_KEY);
      const mine = devices.find((d) => d.id === me);
      const sameKeys = state?.rootId === rootId && state.keys && mine && mine.agree === state.keys.agree && mine.sign === state.keys.sign;
      const keys = sameKeys ? state.keys : await generateDeviceKey();
      const myName = name ?? state?.name ?? mine?.name ?? '';
      const tail = newEpochTail(old.number + 1);
      const secret = generateSecret();
      const listed = [{ id: me, name: myName, addedAt: (sameKeys && mine.addedAt) || this.now(), agree: keys.agree, sign: keys.sign }, ...kept];
      const bytes = await makeEpochRecord({ rootId, tail, recovery, devices: listed, secret });
      await this._begin({ rootId, recoveryPublicKey: recovery.publicKey, name: myName, keys, epoch: { tail, secret, bytes: toBase64Url(bytes) }, entry: null, removed: null });

      // Into the new vault with everything; then the old one can go.
      const result = await (await this._engine(secret)).sync();
      const warnings = [...result.warnings];
      if (!complete) {
        warnings.push('Some of what was in the storage could not be read yet, so the old copy has been left there.');
      } else {
        try {
          const { vaultId } = await deriveKeys(oldSecret);
          await this._deleteAll(`${this.prefix}${vaultId}/`);
          await this._deleteAll(`${this.prefix}${rootId}/devices/${old.tail}/`);
          for (const t of tails) if (t < tail) await this.objects.delete(this.prefix + epochName(rootId, t));
        } catch {
          warnings.push('The old copy in the storage could not be deleted.');
        }
      }
      const keptIds = listed.map((d) => d.id);
      return { epoch: old.number + 1, kept: keptIds, dropped: devices.map((d) => d.id).filter((id) => !keptIds.includes(id)), warnings };
    });
  }

  // --- Internals ---

  async _sync() {
    const state = await this._member();
    const { tails, names } = await this._list(state.rootId);
    let adopted = false;
    // Newest first: the first genuine record decides.
    for (const tail of tails.reverse()) {
      if (tail <= state.epoch.tail) break;
      const found = await this._fetchRecord(state.rootId, state.recoveryPublicKey, tail);
      if (!found) continue;
      if (!found.record.understood) throw updateError();
      await this._adopt(state, found);
      adopted = true;
      break;
    }
    if (!adopted) {
      // Put back what a removed device may have deleted to hide it: the
      // record of this epoch, and our own entry in it.
      if (!names.has(`epochs/${state.epoch.tail}`)) await this.objects.put(this.prefix + epochName(state.rootId, state.epoch.tail), fromBase64Url(state.epoch.bytes));
      if (state.entry && !names.has(`devices/${state.epoch.tail}/${this.replica.deviceId}`)) {
        await this.objects.put(this.prefix + entryName(state.rootId, state.epoch.tail, this.replica.deviceId), fromBase64Url(state.entry));
      }
    }
    const result = await (await this._engine(state.epoch.secret)).sync();
    return { ...result, epoch: Number(state.epoch.tail.slice(0, 10)) };
  }

  // A newer record: take up its secret if it is for us, or stand down.
  async _adopt(state, { record, bytes }) {
    const mine = record.devices[this.replica.deviceId];
    let secret = null;
    if (mine && mine.agree === state.keys.agree && mine.sign === state.keys.sign) {
      try {
        secret = await unwrapSecret(state.keys, `${epochName(state.rootId, record.tail)}/${this.replica.deviceId}`, mine.secret);
      } catch (err) {
        if (!(err instanceof KeyError)) throw err;
      }
    }
    if (secret === null) {
      state.removed = record.tail;
      await this.replica.setMeta(STATE_KEY, state);
      throw removedError();
    }
    state.epoch = { tail: record.tail, secret, bytes: toBase64Url(bytes) };
    state.entry = null;
    await this.replica.setMeta(STATE_KEY, state);
  }

  async _member() {
    const state = await this.replica.getMeta(STATE_KEY);
    if (!state) throw new MembershipError('not-set-up', 'Sync is not set up on this device.');
    if (state.removed) throw removedError();
    return state;
  }

  // Save a new state, then put its record and entry in the store. In that
  // order: if the upload fails, the next round finds them missing and puts
  // them back, whereas a record uploaded but not remembered could name keys
  // this device no longer has.
  async _begin(state) {
    await this.replica.setMeta(STATE_KEY, state);
    await this.objects.put(this.prefix + epochName(state.rootId, state.epoch.tail), fromBase64Url(state.epoch.bytes));
    if (state.entry) await this.objects.put(this.prefix + entryName(state.rootId, state.epoch.tail, this.replica.deviceId), fromBase64Url(state.entry));
  }

  async _ownRecord(state) {
    return readEpochRecord({ rootId: state.rootId, tail: state.epoch.tail, recoveryPublicKey: state.recoveryPublicKey, bytes: fromBase64Url(state.epoch.bytes) });
  }

  // What is stored under a root: the epoch names (sorted, oldest first), and
  // every name there, relative to the root.
  async _list(rootId) {
    const base = `${this.prefix}${rootId}/`;
    const { keys } = await this.objects.list({ prefix: base });
    const names = new Set(keys.map((k) => k.slice(base.length)));
    const tails = [...names].filter((n) => n.startsWith('epochs/') && EPOCH_RE.test(n.slice(7))).map((n) => n.slice(7)).sort();
    return { tails, names };
  }

  // -> { record, bytes }, or null if there is no genuine record of that name.
  async _fetchRecord(rootId, recoveryPublicKey, tail) {
    const bytes = await this.objects.get(this.prefix + epochName(rootId, tail));
    const record = bytes && (await readEpochRecord({ rootId, tail, recoveryPublicKey, bytes }));
    return record ? { record, bytes } : null;
  }

  async _devices(rootId, record, secret) {
    const info = await epochDeviceInfo({ rootId, record, secret });
    const base = `${this.prefix}${rootId}/devices/${record.tail}/`;
    const { keys } = await this.objects.list({ prefix: base });
    const entries = [];
    for (const key of keys) {
      const deviceId = key.slice(base.length);
      if (!DEVICE_RE.test(deviceId)) continue;
      const bytes = await this.objects.get(key);
      const entry = bytes && (await readDeviceEntry({ rootId, tail: record.tail, deviceId, secret, bytes }));
      if (entry) entries.push(entry);
    }
    return resolveDevices({ rootId, record, info, entries });
  }

  async _engine(secret) {
    if (!this._engines.has(secret)) {
      const { key, vaultId } = await deriveKeys(secret);
      this._engines.set(secret, new SyncEngine({
        replica: this.replica, objects: this.objects, key, vaultId, prefix: this.prefix, target: `${this.where}${vaultId}`, now: this.now, ...this.engineOptions,
      }));
    }
    return this._engines.get(secret);
  }

  async _deleteAll(prefix) {
    const { keys } = await this.objects.list({ prefix });
    for (const key of keys) await this.objects.delete(key);
  }
}
