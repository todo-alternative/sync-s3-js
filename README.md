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
import { createSync, AutoSync, generateSecret, encodeSetupCode } from '@todo-alternative/sync-s3';

const config = {
  endpoint: 'https://s3.us-east-1.amazonaws.com',
  region: 'us-east-1',
  bucket: 'my-bucket',
  prefix: 'todo',                 // optional folder
  accessKeyId: '…',
  secretAccessKey: '…',
  addressing: 'path',             // or 'virtual': bucket in the host name
  secret: generateSecret(),       // first device only; others get it in the setup code
};

const engine = await createSync({ replica: store.replica, config });   // store: a store-js TodoStore
await engine.sync();              // one round: pull, push, maybe compact

const auto = new AutoSync({ engine, replica: store.replica, onStatus: console.log });
auto.start();                     // sync at start, after changes, and every minute

encodeSetupCode(config);          // one line of text to carry to another device
```

## What is in it

| File | |
| --- | --- |
| `src/engine.js` | `SyncEngine`: the protocol. The comments explain the ordering that makes it crash-safe, and why compaction loses nothing. |
| `src/crypto.js` | The secret, key derivation, and sealing and opening objects. |
| `src/s3.js` | `S3Client`: put, get, delete, list, and Signature Version 4. |
| `src/config.js` | Checking a configuration; setup codes. |
| `src/auto.js` | `AutoSync`: when to run a round, and backing off after failures. |
| `src/memory-store.js` | An in-memory object store for tests; documents the four methods the engine needs. |
| `tools/fake-s3.mjs` | A small stand-in S3 server that checks request signatures. Used by the tests here and by the web app's browser tests. `npm run fake-s3` runs it on port 9000 for trying things by hand. |

The library does not import `store-js`. It is given a Replica and calls a few
of its methods.

## Setting up a bucket

Any S3-compatible storage with read-after-write consistency. The credentials
need to get, put, delete and list objects in the bucket (or the folder).

For the web app, the bucket must also allow cross-origin requests from where
the app is served. On AWS, as the bucket's CORS configuration:

```json
[
  {
    "AllowedOrigins": ["https://where-the-app-is-served.example"],
    "AllowedMethods": ["GET", "PUT", "DELETE"],
    "AllowedHeaders": ["*"]
  }
]
```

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
