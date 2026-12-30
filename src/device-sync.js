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
//   inspect()        how sync is getting on, for showing to the curious
//   leave()          stop syncing on this device
//   replaceSecret()  with the recovery key: start a new epoch for the devices
//                    to keep. This is how a device is removed, and how to get
//                    back in with nothing but the recovery key.
//   changeCredentials()  after the user has made a new access key for the
//                    storage: use it, and pass it on to the other devices
//   setupCode(), recoveryKit()  invite() and the recovery key as text, with
//                    the storage details
//
// New storage credentials are passed on through the storage itself, sealed
// under the current secret, as
//
//   <root id>/storage/<epoch name>/<number, 10 digits>
//
// holding { accessKeyId, secretAccessKey }. A device takes up the highest
// numbered one it has not yet seen, after trying that they work.
//
// Until the user deletes the old access key, a removed device can still
// delete and overwrite what the others write, and they would miss each
// other's changes without knowing. So each device that changed credentials
// keeps trying the old ones, once a round. When the storage refuses them,
// the removed device is finally shut out: the device uploads everything it
// holds again, writes the epoch record and its own entry again, and leaves
// another object in the same place that also says { republish: true }, at
// which every other device does the same.
//
// Everything here must run under the same lock as sync(), where several
// processes share the replica's storage (browser tabs).
//
// What a device keeps (in the replica's storage, STATE_KEY):
//
//   { rootId, recoveryPublicKey, name, keys,       who we are, and whose word counts
//     epoch: { tail, secret, bytes },              the current epoch and its record
//     entry,                                       our device entry, if we joined in this epoch
//     removed,                                     the epoch that left us out, if one has
//     credentials, credentialsFor,                 storage credentials taken up since set-up, and
//                                                  the ones we were set up with, which they replace
//     credentialsSeen,                             the number of the last such object looked at
//     superseded,                                  credentials used before, not yet seen to be refused
//     passedOn }                                   the last such object we wrote or took up, to put back

import { toBase64Url, fromBase64Url, utf8, fromUtf8 } from './bytes.js';
import { generateSecret, isSecret, deriveKeys, seal, open } from './crypto.js';
import { encodeSetup, encodeRecoveryKit } from './config.js';
import { generateDeviceKey, generateRecoveryKey, rootId as rootIdOf, unwrapSecret, unwrapForRecovery, sign, verify, isPublicKey, KeyError } from './keys.js';
import {
  EPOCH_RE, DEVICE_RE, newEpochTail, epochName, entryName, makeEpochRecord, readEpochRecord, epochDeviceInfo, makeInvite, makeDeviceEntry, readDeviceEntry, resolveDevices,
} from './epochs.js';
import { SyncEngine, listed, tally } from './engine.js';

const STATE_KEY = 'sync.device';
const SEQ_RE = /^\d{10}$/;
const FOLDER_RE = /^[0-9a-f]{32}\/$/; // a root or a vault, as a folder
const credentialsName = (rootId, tail, n) => `${rootId}/storage/${tail}/${String(n).padStart(10, '0')}`;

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
  // objects: the object store (S3Client, or anything with the same four
  //   methods). Or, so that the storage credentials can change:
  // connect, credentials: a function from { accessKeyId, secretAccessKey } to
  //   an object store, and the credentials this device was set up with.
  // storage: the storage configuration (config.js), for setupCode() and
  //   recoveryKit().
  // prefix: where in the bucket to work; '' or a path ending in '/'.
  // where: a string identifying the store and prefix, e.g. its address.
  // extractableKeys: make this device's private keys exportable, for a
  //   device that must write them to a file (see keys.js generateDeviceKey).
  // The rest (compactAfter, retryFor, retryAtLeast) is passed to the engine.
  constructor({ replica, objects, connect = () => objects, credentials = null, storage = null, prefix = '', where = '', now = Date.now, extractableKeys = false, ...engineOptions }) {
    this.replica = replica;
    this.extractableKeys = extractableKeys;
    this.connect = connect;
    this.credentials = credentials;
    this.storage = storage;
    this.prefix = prefix;
    this.where = where;
    this.now = now;
    this.engineOptions = engineOptions;
    this._engines = new Map();
    this._queue = Promise.resolve();
    this._use(credentials);
  }

  // Talk to the storage with these credentials from now on.
  _use(credentials) {
    const as = JSON.stringify(credentials);
    if (as === this._connectedAs) return;
    this._connectedAs = as;
    this.objects = this.connect(credentials);
    this._engines.clear();
  }

  // Credentials taken up since set-up stand in for the ones this device was
  // set up with, and only for those. If we have been given others since (a
  // device locked out of the storage is given new storage details), those
  // are the ones to use.
  //
  // A state from when the keys were on another curve is as good as none:
  // nothing made with those keys is read now, so sync is to be set up afresh.
  async _load() {
    let state = await this.replica.getMeta(STATE_KEY);
    if (state && !isPublicKey(state.recoveryPublicKey)) state = null;
    if (state?.credentials && state.credentialsFor !== JSON.stringify(this.credentials)) Object.assign(state, { credentials: null, superseded: [] });
    this._use(state?.credentials ?? this.credentials);
    return state;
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

  // -> { setUp, removed, epoch, deviceId, name, oldCredentialsWork }
  // oldCredentialsWork: the storage credentials were changed, and the old
  // ones had not been refused when last tried: the user has yet to delete
  // the old access key.
  async status() {
    const state = await this._load();
    return {
      setUp: !!state,
      removed: !!state?.removed,
      epoch: state ? Number(state.epoch.tail.slice(0, 10)) : null,
      deviceId: this.replica.deviceId,
      name: state?.name ?? null,
      oldCredentialsWork: !!state?.superseded?.length,
    };
  }

  // Set sync up for the first time, with this as the only device.
  // -> the recovery key, { signingKey, publicKey, unlock }: show it to the
  // user to keep, and do not store it.
  setUp({ name = '' } = {}) {
    return this._queued(async () => {
      const recovery = await generateRecoveryKey();
      const rootId = await rootIdOf(recovery.publicKey);
      const keys = await generateDeviceKey({ extractable: this.extractableKeys });
      const tail = newEpochTail(1);
      const secret = generateSecret();
      const me = { id: this.replica.deviceId, name, addedAt: this.now(), agree: keys.agree, sign: keys.sign };
      const bytes = await makeEpochRecord({ rootId, tail, recovery, devices: [me], secret });
      this._use(this.credentials);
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
      this._use(this.credentials);
      // The record the code speaks of must be there and genuine. If the
      // secret has been replaced since, it will have been deleted.
      const bytes = await this.objects.get(this.prefix + epochName(rootId, tail));
      const record = bytes && (await readEpochRecord({ rootId, tail, recoveryPublicKey: setup.recoveryPublicKey, bytes }));
      if (!record) throw stale();
      if (!record.understood) throw updateError();
      // A device that belongs already, given a setup code because it was
      // locked out of the storage, keeps its keys and its place. Only the
      // storage details are new.
      const state = await this.replica.getMeta(STATE_KEY);
      if (state?.rootId === rootId && state.keys) {
        const mine = record.devices[this.replica.deviceId];
        let secret = null;
        if (mine && mine.agree === state.keys.agree && mine.sign === state.keys.sign) {
          try {
            secret = await unwrapSecret(state.keys, `${epochName(rootId, tail)}/${this.replica.deviceId}`, mine.secret);
          } catch (err) {
            if (!(err instanceof KeyError)) throw err;
          }
        }
        const joinedThisEpoch = !state.removed && state.epoch.tail === tail && state.entry;
        if (secret !== null || joinedThisEpoch) {
          if (secret !== null) Object.assign(state, { epoch: { tail, secret, bytes: toBase64Url(bytes) }, entry: null, removed: null });
          Object.assign(state, { credentials: null, credentialsSeen: 0, superseded: [], passedOn: null });
          await this.replica.setMeta(STATE_KEY, state);
          return;
        }
      }
      const keys = await generateDeviceKey({ extractable: this.extractableKeys });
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

  // A setup code for one other device: invite(), with the storage details.
  async setupCode() {
    const setup = await this.invite();
    return encodeSetup({ storage: await this._storage(), setup });
  }

  // The recovery kit for the user to keep: the recovery key that setUp()
  // returned, with the storage details.
  async recoveryKit(recovery) {
    return encodeRecoveryKit({ storage: await this._storage(), recovery });
  }

  async _storage() {
    if (!this.storage) throw new TypeError('No storage configuration was given');
    const state = await this._load();
    return { ...this.storage, ...(state?.credentials ?? this.credentials ?? {}) };
  }

  // Use new credentials for the storage, and pass them on to the other
  // devices. For after a device has been removed: the user makes a new
  // access key at the storage provider, gives it here, and deletes the old
  // one once the other devices have synced. Rejects, changing nothing, if
  // the new credentials do not work.
  changeCredentials({ accessKeyId, secretAccessKey }) {
    return this._queued(async () => {
      const state = await this._member();
      const credentials = { accessKeyId: String(accessKeyId ?? '').trim(), secretAccessKey: String(secretAccessKey ?? '').trim() };
      if (!credentials.accessKeyId || !credentials.secretAccessKey) throw new TypeError('Enter the access key and secret key for the storage');
      const { names } = await this._list(state.rootId, this.connect(credentials));
      await this._passOn(state, names, credentials, false);
    });
  }

  _credentialNumbers(names, tail) {
    const base = `storage/${tail}/`;
    return [...names].filter((n) => n.startsWith(base) && SEQ_RE.test(n.slice(base.length))).map((n) => Number(n.slice(base.length)));
  }

  // Write credentials for the other devices, and use them here.
  async _passOn(state, names, credentials, republish) {
    const n = Math.max(state.credentialsSeen ?? 0, ...this._credentialNumbers(names, state.epoch.tail)) + 1;
    const name = credentialsName(state.rootId, state.epoch.tail, n);
    const { key } = await deriveKeys(state.epoch.secret);
    const bytes = await seal(key, name, utf8(JSON.stringify({ ...credentials, ...(republish ? { republish: true } : {}) })));
    // With the credentials in use, which are known to work for writing.
    await this.objects.put(this.prefix + name, bytes);
    const before = state.credentials ?? this.credentials;
    if (before && JSON.stringify(before) !== JSON.stringify(credentials)) state.superseded = [...(state.superseded ?? []), before];
    Object.assign(state, { credentials, credentialsFor: JSON.stringify(this.credentials), credentialsSeen: n, passedOn: { n, bytes: toBase64Url(bytes) } });
    await this.replica.setMeta(STATE_KEY, state);
    this._use(credentials);
  }

  // Take up the newest credentials another device has passed on, if any.
  async _adoptCredentials(state, names) {
    const tail = state.epoch.tail;
    const n = Math.max(0, ...this._credentialNumbers(names, tail));
    if (n <= (state.credentialsSeen ?? 0)) {
      // Put back the one we know of, if a removed device has deleted it
      // before every device took it up.
      const last = state.passedOn;
      if (last && last.n === state.credentialsSeen && !names.has(`storage/${tail}/${String(last.n).padStart(10, '0')}`)) {
        await this.objects.put(this.prefix + credentialsName(state.rootId, tail, last.n), fromBase64Url(last.bytes));
      }
      return;
    }
    const name = credentialsName(state.rootId, tail, n);
    let credentials = null;
    let republish = false;
    const bytes = await this.objects.get(this.prefix + name);
    try {
      const { key } = await deriveKeys(state.epoch.secret);
      const c = JSON.parse(fromUtf8(await open(key, name, bytes ?? new Uint8Array())));
      if (typeof c.accessKeyId === 'string' && c.accessKeyId && typeof c.secretAccessKey === 'string' && c.secretAccessKey) {
        credentials = { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey };
        republish = c.republish === true;
      }
    } catch { /* not from a device that belongs: ignore it */ }
    const changed = credentials && JSON.stringify(credentials) !== this._connectedAs;
    if (changed) {
      // Only if they work: a failure to reach the storage at all ends the
      // round, to try again; a refusal means they are no good.
      try {
        await this._list(state.rootId, this.connect(credentials));
      } catch (err) {
        if (err?.status !== 401 && err?.status !== 403) throw err;
        credentials = null;
      }
    }
    if (credentials) {
      const before = state.credentials ?? this.credentials;
      if (changed && before) state.superseded = [...(state.superseded ?? []), before];
      state.credentials = credentials;
      state.credentialsFor = JSON.stringify(this.credentials);
      state.passedOn = { n, bytes: toBase64Url(bytes) };
      if (republish) {
        // Another device has seen the old credentials refused.
        state.superseded = [];
        await this._reassert(state);
      }
    }
    state.credentialsSeen = n;
    await this.replica.setMeta(STATE_KEY, state);
    this._use(state.credentials ?? this.credentials);
  }

  // Try the credentials we used before. Once the storage refuses them all,
  // whoever else held them is shut out: upload everything again, in case
  // they deleted or overwrote what other devices had not yet read, and tell
  // the other devices to.
  async _checkSuperseded(state, names) {
    if (!state.superseded?.length) return;
    const working = [];
    for (const old of state.superseded) {
      try {
        await this._list(state.rootId, this.connect(old));
        working.push(old);
      } catch (err) {
        if (err?.status !== 401 && err?.status !== 403) throw err;
      }
    }
    if (working.length === state.superseded.length) return;
    state.superseded = working;
    if (working.length) {
      await this.replica.setMeta(STATE_KEY, state);
      return;
    }
    await this._reassert(state);
    await this._passOn(state, names, state.credentials ?? this.credentials, true);
  }

  // Whoever held the old credentials is shut out at last. Make good what
  // they may have deleted or overwritten: queue everything this device holds
  // for upload again, and write the epoch record and our own entry again
  // whether or not they seem to be there. (A deleted one is put back in any
  // round; an overwritten one looks the same in a listing.)
  async _reassert(state) {
    await this.replica.publishAll();
    await this.objects.put(this.prefix + epochName(state.rootId, state.epoch.tail), fromBase64Url(state.epoch.bytes));
    if (state.entry) await this.objects.put(this.prefix + entryName(state.rootId, state.epoch.tail, this.replica.deviceId), fromBase64Url(state.entry));
  }

  // The devices that belong, as far as this one can tell:
  // [{ id, name, addedAt, listed, via, self }]. `listed` devices are in the
  // record the recovery key signed. The others joined since; `via` is who
  // invited them, who invited those, and so on.
  //
  // With the recovery key, { signingKey, publicKey, unlock }, this works on a
  // device that does not belong too, and shows the devices as
  // replaceSecret() would find them: for choosing which to keep.
  devices({ recovery } = {}) {
    return this._queued(async () => {
      const tidy = (list) => list.map(({ agree, sign: _, ...d }) => ({ ...d, self: d.id === this.replica.deviceId }));
      if (recovery) return tidy((await this._withRecovery(recovery)).devices);
      const state = await this._member();
      const record = await this._ownRecord(state);
      const devices = await this._devices(state.rootId, record, state.epoch.secret);
      await this._progress(state, devices);
      return tidy(devices);
    });
  }

  // A receipt signs its full name and the exact encrypted credential update.
  // Only a completed round using the accepted update can issue one.
  async _confirm(state, names) {
    const { rootId, epoch, passedOn } = state;
    const base = `confirm/${epoch.tail}/`;
    const send = async (stage, update) => {
      const path = `${base}${stage}/${this.replica.deviceId}`;
      if (names.has(path)) return;
      const name = `${rootId}/${path}`;
      const signature = await sign(state.keys.signKey, utf8(name + ':' + update));
      await this.objects.put(this.prefix + name, signature);
    };
    if (Number(epoch.tail.slice(0, 10)) > 1) await send('vault', '');
    if (passedOn && passedOn.n === state.credentialsSeen) await send(passedOn.n, passedOn.bytes);
  }

  async _progress(state, devices) {
    const { rootId, epoch, passedOn } = state;
    const rotating = Number(epoch.tail.slice(0, 10)) > 1;
    if (!rotating && !state.credentialsSeen) return;
    const { names } = await this._list(rootId);
    const n = Math.max(state.credentialsSeen ?? 0, ...this._credentialNumbers(names, epoch.tail));
    for (const d of devices) {
      const confirmed = async (stage, update) => {
        const path = `confirm/${epoch.tail}/${stage}/${d.id}`;
        if (!names.has(path)) return false;
        const name = `${rootId}/${path}`;
        const signature = await this.objects.get(this.prefix + name);
        return signature && await verify(d.sign, signature, utf8(name + ':' + update));
      };
      const storage = n && passedOn?.n === n && await confirmed(n, passedOn.bytes);
      d.rotation = storage ? 'storage' : rotating && await confirmed('vault', '') ? 'vault' : 'pending';
    }
  }

  // How sync is getting on, for showing to someone who wants to look under
  // the covers: status(), what the engine has on record (see its inspect()),
  // and where in the store this device works:
  //
  //   { setUp, removed, epoch, deviceId, name, oldCredentialsWork,
  //     where, root, vault,
  //     seq, since, compactAfter, cursors, retry, ignored, outbox, complete,
  //     inventory }
  //
  // It changes nothing, holds no secrets or credentials, and is a
  // description for people, not an interface to build on. On a device that
  // is not set up there is only what status() gives.
  //
  // With `inventory`, the store is listed (nothing is fetched), to say what
  // is there:
  //
  //   { devices, other,     the vault: see the engine's inspect()
  //     membership,         { objects, bytes }: the epoch records, device
  //                         entries and passed-on storage credentials
  //     elsewhere }         [{ folder, objects, bytes }]: other folders beside
  //                         these that look like sync's. An old vault that
  //                         could not be cleared away, or other devices
  //                         altogether that share the bucket and folder.
  inspect({ inventory = false } = {}) {
    return this._queued(async () => {
      const status = await this.status();
      const state = await this._load();
      if (!state) return status;
      const engine = await this._engine(state.epoch.secret);
      const found = await engine.inspect({ inventory });
      const root = `${this.prefix}${state.rootId}/`;
      if (inventory) {
        const membership = tally();
        for (const item of await listed(this.objects, root)) tally(membership, item);
        const elsewhere = [];
        const { prefixes } = await this.objects.list({ prefix: this.prefix, delimiter: '/' });
        for (const folder of prefixes) {
          if (folder === root || folder === found.vault || !FOLDER_RE.test(folder.slice(this.prefix.length))) continue;
          const sum = tally();
          for (const item of await listed(this.objects, folder)) tally(sum, item);
          elsewhere.push({ folder, ...sum });
        }
        Object.assign(found.inventory, { membership, elsewhere });
      }
      return { ...status, where: this.where, root, ...found };
    });
  }

  // Stop syncing on this device: forget everything about the other devices
  // and the secret. The tasks stay. Nothing in the storage is touched, so the
  // device is still listed there until the secret is next replaced.
  leave() {
    return this._queued(async () => {
      await this.replica.setMeta(STATE_KEY, null);
      this._engines.clear();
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
      const { state, rootId, tails, old, oldSecret, devices } = await this._withRecovery(recovery);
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

      const mine = devices.find((d) => d.id === me);
      const sameKeys = state?.rootId === rootId && state.keys && mine && mine.agree === state.keys.agree && mine.sign === state.keys.sign;
      const keys = sameKeys ? state.keys : await generateDeviceKey({ extractable: this.extractableKeys });
      const myName = name ?? state?.name ?? mine?.name ?? '';
      const tail = newEpochTail(old.number + 1);
      const secret = generateSecret();
      const listed = [{ id: me, name: myName, addedAt: (sameKeys && mine.addedAt) || this.now(), agree: keys.agree, sign: keys.sign }, ...kept];
      const bytes = await makeEpochRecord({ rootId, tail, recovery, devices: listed, secret });
      await this._begin({
        rootId, recoveryPublicKey: recovery.publicKey, name: myName, keys, epoch: { tail, secret, bytes: toBase64Url(bytes) }, entry: null, removed: null, credentials: state?.credentials ?? null, credentialsFor: state?.credentialsFor ?? null, superseded: state?.superseded ?? [],
      });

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
          await this._deleteAll(`${this.prefix}${rootId}/storage/${old.tail}/`);
          await this._deleteAll(`${this.prefix}${rootId}/confirm/${old.tail}/`);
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

  // What the recovery key opens: the newest epoch record, its secret, and
  // the devices there are. Works whether or not this device belongs.
  async _withRecovery(recovery) {
    const state = await this._load();
    const wrong = () => new MembershipError('recovery', 'That is not the recovery key for this storage, or it is damaged.');
    let rootId;
    try {
      rootId = await rootIdOf(recovery?.publicKey);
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
    // A device that belongs has its own copy of the record it last took
    // up. If the storage has nothing genuine as new as that, because the
    // record there has been deleted or overwritten, work from the copy:
    // otherwise a device could prevent its own removal.
    if (state?.rootId === rootId && state.epoch?.bytes && !(found && found.record.tail >= state.epoch.tail)) {
      const bytes = fromBase64Url(state.epoch.bytes);
      const record = await readEpochRecord({ rootId, tail: state.epoch.tail, recoveryPublicKey: recovery.publicKey, bytes });
      if (record) found = { record, bytes };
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
    return { state, rootId, tails, old, oldSecret, devices };
  }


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
      await this._adoptCredentials(state, names);
      await this._checkSuperseded(state, names);
    }
    const engine = await this._engine(state.epoch.secret);
    const result = await engine.sync();
    if (!result.warnings.length && engine.complete) {
      await this._confirm(state, names);
    }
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
    state.credentialsSeen = 0;
    state.passedOn = null;
    await this.replica.setMeta(STATE_KEY, state);
  }

  async _member() {
    const state = await this._load();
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
  async _list(rootId, objects = this.objects) {
    const base = `${this.prefix}${rootId}/`;
    const { keys } = await objects.list({ prefix: base });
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
        replica: this.replica, objects: this.objects, key, vaultId, prefix: this.prefix, target: `${this.where}${vaultId}`, now: this.now, unknownEnvelope: 'junk', ...this.engineOptions,
      }));
    }
    return this._engines.get(secret);
  }

  async _deleteAll(prefix) {
    const { keys } = await this.objects.list({ prefix });
    for (const key of keys) await this.objects.delete(key);
  }
}
