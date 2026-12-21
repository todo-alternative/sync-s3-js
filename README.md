# sync-s3-js

Sync between a user's devices through S3-compatible object storage, for
[todo-alternative](../overview). Everything is encrypted on the device, so
whoever runs the storage holds nothing readable.

Plain JavaScript (ES modules), no dependencies, no build step. It uses `fetch`
and the Web Crypto API, so the same code runs in browsers and in Node.

The design, what the storage can and cannot see, and the open questions are in
the overview repository: [sync and encryption](../overview/docs/sync.md). Read
that first.

```js
import { createDeviceSync, AutoSync, decodeSetup, decodeRecoveryKit } from '@todo-alternative/sync-s3';

const storage = {
  endpoint: 'https://s3.us-east-1.amazonaws.com',
  region: 'us-east-1',
  bucket: 'my-bucket',
  prefix: 'todo',                 // optional folder
  accessKeyId: '…',
  secretAccessKey: '…',
  addressing: 'path',             // or 'virtual': bucket in the host name
};

const device = createDeviceSync({ replica: store.replica, storage });   // store: a store-js TodoStore

// The first device. Show the kit to the user to keep; do not store it.
const recovery = await device.setUp({ name: 'Laptop' });
const kit = await device.recoveryKit(recovery);

await device.sync();              // one round: who belongs, then pull, push, maybe compact
const auto = new AutoSync({ engine: device, replica: store.replica, onStatus: console.log });
auto.start();                     // sync at start, after changes, and every minute

const code = await device.setupCode();          // one line of text, for one other device
// there: const { storage, setup } = decodeSetup(code);
//        await createDeviceSync({ replica, storage }).join(setup, { name: 'Phone' });

await device.devices();                         // [{ id, name, addedAt, listed, via, self }]
await device.inspect({ inventory: true });      // how sync is getting on, for showing to the curious
// Remove a device: keep the others. Needs the recovery kit.
await device.replaceSecret({ recovery: decodeRecoveryKit(kit).recovery, keep: [/* device ids */] });
await device.changeCredentials({ accessKeyId: '…', secretAccessKey: '…' });   // then delete the old key
await device.leave();                           // stop syncing on this device
```

A device's private keys cannot be exported, and are kept as `CryptoKey`
objects (IndexedDB stores them as they are). A program with nowhere to keep
one passes `extractableKeys: true` to `createDeviceSync`, and stores them
itself, as JWK; the command-line client does this.

`inspect()` describes what the device has on record (cursors, the outbox,
objects being retried, how near the next compaction is) and, with
`inventory`, what a listing finds in the storage: objects and bytes for each
device's folder, and anything left over. It changes nothing and returns no
secrets. It is for showing to people; what it returns may change with the
engine, so do not build on it.

Every call on a device must run under the lock that `sync()` runs under,
where browser tabs share the replica's storage. `MembershipError.reason` says
why a device may not sync (`removed`, `update`, `setup`, ...). The design is
in [removing a device](../overview/docs/device-revocation.md).

## What is in it

| File | |
| --- | --- |
| `src/engine.js` | `SyncEngine`: the protocol. The comments explain the ordering that makes it crash-safe, and why compaction loses nothing. |
| `src/crypto.js` | The secret, key derivation, and sealing and opening objects. |
| `src/s3.js` | `S3Client`: put, get, delete, list, and Signature Version 4. |
| `src/config.js` | Checking a storage configuration; setup codes and recovery kits as text. |
| `src/device-sync.js` | `DeviceSync`: devices that are added and removed, around the engine. Set-up, joining, removal and recovery, and passing on new storage credentials. |
| `src/epochs.js` | The signed records of which devices belong, invitations and device entries. |
| `src/keys.js` | Device keys, the recovery key, wrapping a secret to a device, signing. |
| `src/auto.js` | `AutoSync`: when to run a round, and backing off after failures. |
| `src/memory-store.js` | An in-memory object store for tests; documents the four methods the engine needs. |
| `tools/fake-s3.mjs` | A small stand-in S3 server that checks request signatures, against a list of access keys a test can change. Used by the tests here and by the web app's browser tests. `npm run fake-s3` runs it on port 9000 for trying things by hand. |

The library does not import `store-js`. It is given a Replica and calls a few
of its methods.

## Setting up a bucket

Any S3-compatible storage with read-after-write consistency. The credentials
need to get, put, delete and list objects in the bucket (or the folder).

For the web app and the Windows app, the bucket must also allow cross-origin
requests from their origins: `https://app.todo-alternative.com`, where the web app
is served, and `https://app.todoalternative.com`, the name the Windows app
serves its copy of the web app under (it runs in WebView2, which enforces CORS
as a browser does). The Android and iOS apps make their requests natively and
need no CORS rule. On AWS, as the bucket's CORS configuration:

```json
[
  {
    "AllowedOrigins": ["https://app.todo-alternative.com", "https://app.todoalternative.com"],
    "AllowedMethods": ["GET", "PUT", "DELETE"],
    "AllowedHeaders": ["*"],
    "MaxAgeSeconds": 3600
  }
]
```

`MaxAgeSeconds` is how long a browser may reuse a preflight answer; Chromium
caps it at two hours. A self-hosted web app is served from its own address,
which goes in `AllowedOrigins` instead of the first.

## Tests

```sh
npm test    # Node's built-in test runner; nothing to install
```

`test/simulation.test.mjs` is the one to know about: it runs many devices
making random edits, with sync rounds interleaved at every storage request,
failures, crashes and concurrent compaction, and checks every device against
an independent record of every edit. It runs 100 seeded scenarios by default.
Run more, or replay one that failed:

```sh
SIM_RUNS=5000 node --test test/simulation.test.mjs
SIM_SEED=1234 node --test test/simulation.test.mjs
```

Run a soak after any change to `src/engine.js` or to the outbox in `store-js`.

The engine tests run against the real `store-js`, using a copy in
`test/vendor/store-js`. After changing `store-js`, run `npm run vendor` here;
a test fails if the copy is out of date.

One test runs against a real S3-compatible server, and is skipped unless told
where one is. CI runs it against [SeaweedFS](https://github.com/seaweedfs/seaweedfs);
to do the same locally, from this repository:

```sh
docker run --rm -p 127.0.0.1:9100:8333 \
  -v "$PWD/test/seaweedfs-s3.json:/etc/seaweedfs/s3.json:ro" \
  chrislusf/seaweedfs server -s3 -s3.config=/etc/seaweedfs/s3.json

S3_TEST_ENDPOINT=http://localhost:9100 S3_TEST_ACCESS_KEY=testaccesskey \
  S3_TEST_SECRET_KEY=testsecretkey npm test
```

The variables it reads are listed at the top of `test/real-s3.test.mjs`, so it
can be pointed at any other server or service the same way.

CI also runs it against a hosted service, DigitalOcean Spaces, in a
DigitalOcean account used for nothing else, so that a leaked key reaches only
test data. It enters the storage as the web site's setup help tells people to:
path addressing, and the region left at its default. To set it up, in that
account:

1. Create a bucket for this alone. Optionally, give it a lifecycle rule that
   deletes objects after a day or two: each run deletes what it wrote, but a
   run that is cancelled midway leaves its `test-…` prefix behind.
2. Create an access key with **Limited access**: that bucket only, with
   **Read/Write/Delete**. It cannot create buckets, so the job sets
   `S3_TEST_CREATE_BUCKET=false`.
3. In this repository's settings, add the variables `SPACES_ENDPOINT` (such as
   `https://sfo3.digitaloceanspaces.com`, without the bucket's name in front)
   and `SPACES_BUCKET`, and the secrets `SPACES_ACCESS_KEY` and
   `SPACES_SECRET_KEY`.

Without them the job passes, with a warning that it was left out.

## Test vectors for other implementations

The native apps have their own ports of this code, and must encrypt, name,
read and compact objects exactly as this code does, or devices will not
understand each other. `vectors/` holds inputs and the outputs this code gives
for them, generated by `tools/make-vectors.mjs` (`npm run vectors`); each
port's tests must reproduce them. Each file starts with an `about` saying how
to use it:

| File | |
| --- | --- |
| `crypto.json` | Key and vault id derivation, sealing with given nonces, opening (and the ways it fails), secrets, base64url. |
| `storage.json` | Normalising a storage configuration: what is tidied, and what is refused. |
| `s3-requests.json` | The exact HTTP requests, signatures included, for each storage operation, and how responses are read. |
| `bucket.json` | A bucket as real devices left it (including a compaction, an object from a newer version, a damaged object and things to ignore), and the records and sync state a new device must end up with. |
| `compaction.json` | A new device compacting: which objects remain, and what its compaction object holds. |
| `devices.json` | Device keys and the recovery key: signatures, wrapped secrets, epoch records, device entries and which devices they admit, setup codes and recovery kits, and what a device makes of the records it finds. |

`store-js` has the vectors for records, stamps, ordering and the task model.
The rules behind both sets are written out in the overview repository's
[formats](../overview/docs/formats.md).

`devices.json` is different from the rest: signatures and key pairs are
random, so it cannot be generated the same twice. It was made once by
`tools/make-device-vectors.mjs`, holds the keys it used, and says what must
be read from each case; `test/device-vectors.test.mjs` checks that this code
still reads it so. Make it anew only when one of those formats changes.

`test/vectors.test.mjs` fails if the other files no longer match the code. If a
change is meant to alter them, regenerate them, and treat it as a change to
the shared format: the ports must follow.

## License

Copyright (c) 2026 Bozeman Pass, Inc. The source is available to read, review
and test, and to host for yourself or within your own organization, but it is
not open source: it may not be offered to others as a service, redistributed,
or used to make another product. The terms are in [LICENSE.txt](LICENSE.txt),
the same one as the [web app](../web-app)'s:
change them together. The reasons are in
[decision 33](../overview/docs/decisions.md).
