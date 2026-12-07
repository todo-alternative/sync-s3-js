// A small in-memory stand-in for an S3-compatible server, for tests and for
// trying sync locally. It implements what the sync client uses: put, get and
// delete of objects, and ListObjectsV2, with path-style addressing and CORS.
//
//   node tools/fake-s3.mjs [port]     buckets are created on first use
//
// As a module: const s3 = await startFakeS3({ ... }); ... await s3.close();
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Options:
//   port         0 picks a free one
//   pageSize     maximum keys per listing page (to exercise paging)
//   credentials  { accessKeyId, secretAccessKey }, or a list of them: if
//                given, with `sign` (signRequest from src/s3.js), request
//                signatures are checked
// Returns { url, port, buckets: Map<bucket, Map<key, Buffer>>, requests: [],
// accepted, close() }. `accepted` is the list of credentials in force, which
// a test may change (push a new access key, remove an old one).
export async function startFakeS3({ port = 0, pageSize = 1000, credentials = null, sign = null } = {}) {
  const buckets = new Map();
  const modified = new Map(); // 'bucket/key' -> when it was last put
  const requests = [];
  const accepted = credentials ? [credentials].flat() : [];

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, PUT, DELETE, HEAD',
      'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || '*',
      'Access-Control-Max-Age': '600',
    };
    const send = (status, content = '', type = 'application/xml') => {
      res.writeHead(status, { ...cors, 'Content-Type': type });
      res.end(content);
    };
    const fail = (status, code, message) => send(status, `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${xml(message)}</Message></Error>`);

    if (req.method === 'OPTIONS') return send(204);
    const url = new URL(req.url, `http://${req.headers.host}`);
    const [bucket, ...rest] = url.pathname.slice(1).split('/').map(decodeURIComponent);
    const key = rest.join('/');
    requests.push({ method: req.method, bucket, key, query: url.search });

    if (credentials && sign) {
      const auth = /Credential=([^/]+)\/\d{8}\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]+)/.exec(req.headers.authorization ?? '');
      const known = auth && accepted.find((c) => c.accessKeyId === auth[1]);
      if (!known) return fail(403, 'InvalidAccessKeyId', 'Unknown access key');
      const payloadHash = req.headers['x-amz-content-sha256'];
      if (payloadHash !== createHash('sha256').update(body).digest('hex')) return fail(400, 'XAmzContentSHA256Mismatch', 'Body does not match its hash');
      const { signature } = await sign({
        method: req.method,
        url: url.href,
        headers: Object.fromEntries(auth[3].split(';').map((h) => [h, req.headers[h]])),
        payloadHash,
        accessKeyId: known.accessKeyId,
        secretAccessKey: known.secretAccessKey,
        region: auth[2],
        amzDate: req.headers['x-amz-date'],
      });
      if (signature !== auth[4]) return fail(403, 'SignatureDoesNotMatch', 'The request signature does not match');
    }

    if (!bucket) return fail(400, 'InvalidRequest', 'No bucket');
    if (!buckets.has(bucket)) buckets.set(bucket, new Map());
    const objects = buckets.get(bucket);

    if (!key) {
      if (req.method !== 'GET' || url.searchParams.get('list-type') !== '2') return fail(501, 'NotImplemented', 'Only ListObjectsV2 is supported on a bucket');
      const prefix = url.searchParams.get('prefix') ?? '';
      const delimiter = url.searchParams.get('delimiter') ?? '';
      const after = url.searchParams.get('continuation-token') ?? url.searchParams.get('start-after') ?? '';
      const limit = Math.min(Number(url.searchParams.get('max-keys')) || 1000, pageSize);
      const items = []; // [name, isPrefix], in order, without repeats
      for (const k of [...objects.keys()].sort()) {
        if (!k.startsWith(prefix)) continue;
        const cut = delimiter ? k.indexOf(delimiter, prefix.length) : -1;
        const name = cut >= 0 ? k.slice(0, cut + delimiter.length) : k;
        // A folder counts as after the marker only once all of it is.
        if (name <= after || (cut >= 0 && after.startsWith(name))) continue;
        if (items.at(-1)?.[0] !== name) items.push([name, cut >= 0]);
      }
      const page = items.slice(0, limit);
      const truncated = items.length > page.length;
      return send(200, `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${xml(bucket)}</Name><Prefix>${xml(prefix)}</Prefix>`
        + `<KeyCount>${page.length}</KeyCount><MaxKeys>${limit}</MaxKeys><IsTruncated>${truncated}</IsTruncated>`
        + (truncated ? `<NextContinuationToken>${xml(page.at(-1)[0])}</NextContinuationToken>` : '')
        + page.filter(([, isPrefix]) => !isPrefix).map(([k]) => `<Contents><Key>${xml(k)}</Key><LastModified>${new Date(modified.get(`${bucket}/${k}`) ?? 0).toISOString()}</LastModified><Size>${objects.get(k).length}</Size></Contents>`).join('')
        + page.filter(([, isPrefix]) => isPrefix).map(([p]) => `<CommonPrefixes><Prefix>${xml(p)}</Prefix></CommonPrefixes>`).join('')
        + '</ListBucketResult>');
    }

    if (req.method === 'PUT') {
      objects.set(key, body);
      modified.set(`${bucket}/${key}`, Date.now());
      return send(200);
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (!objects.has(key)) return fail(404, 'NoSuchKey', 'The specified key does not exist.');
      return send(200, req.method === 'GET' ? objects.get(key) : '', 'application/octet-stream');
    }
    if (req.method === 'DELETE') {
      objects.delete(key);
      return send(204);
    }
    return fail(405, 'MethodNotAllowed', 'Not supported');
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const actual = server.address().port;
  return {
    url: `http://localhost:${actual}`,
    port: actual,
    buckets,
    requests,
    accepted,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const s3 = await startFakeS3({ port: Number(process.argv[2] || 9000) });
  console.log(`Fake S3 at ${s3.url} (any bucket name and any credentials; data is lost when this stops)`);
}
