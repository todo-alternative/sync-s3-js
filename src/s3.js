// A minimal client for S3-compatible object storage: put, get, delete and
// list, with AWS Signature Version 4. It uses fetch and Web Crypto, so it runs
// unchanged in browsers and Node.
//
// From a web page, the bucket must allow cross-origin requests (CORS) from
// the page's origin, for GET, PUT and DELETE with any request headers.

import { utf8, hex } from './bytes.js';

export class S3Error extends Error {
  constructor(status, code, message) {
    super(message || code || `HTTP ${status}`);
    this.name = 'S3Error';
    this.status = status;
    this.code = code;
  }
}

// Percent-encode as Signature V4 requires: everything but A-Z a-z 0-9 - . _ ~
export const uriEncode = (text) => encodeURIComponent(text).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);

const encodePath = (path) => path.split('/').map(uriEncode).join('/');
const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export async function sha256Hex(bytes) {
  return hex(await crypto.subtle.digest('SHA-256', bytes));
}

async function hmac(key, text) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, utf8(text)));
}

// Signature Version 4. `headers` are the headers to sign, and must include
// host and x-amz-date. `amzDate` is like '20130524T000000Z'. `url` must
// already be encoded the way it will be sent.
// -> { authorization, signature, signedHeaders }
export async function signRequest({ method, url, headers, payloadHash, accessKeyId, secretAccessKey, region, amzDate, service = 's3' }) {
  const { pathname, searchParams } = new URL(url);
  const canonicalPath = pathname.split('/').map((seg) => uriEncode(decodeURIComponent(seg))).join('/');
  const query = [...searchParams]
    .map(([k, v]) => [uriEncode(k), uriEncode(v)])
    .sort((a, b) => byCodePoint(a[0], b[0]) || byCodePoint(a[1], b[1]))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const sorted = Object.entries(headers)
    .map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, ' ')])
    .sort((a, b) => byCodePoint(a[0], b[0]));
  const signedHeaders = sorted.map(([k]) => k).join(';');
  const canonical = [method, canonicalPath, query, sorted.map(([k, v]) => `${k}:${v}\n`).join(''), signedHeaders, payloadHash].join('\n');

  const date = amzDate.slice(0, 8);
  const scope = `${date}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(utf8(canonical))].join('\n');
  let key = utf8(`AWS4${secretAccessKey}`);
  for (const part of [date, region, service, 'aws4_request']) key = await hmac(key, part);
  const signature = hex(await hmac(key, toSign));
  return {
    signature,
    signedHeaders,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

const unescapeXml = (s) => s.replace(/&(lt|gt|quot|apos|amp|#(\d+)|#x([0-9a-fA-F]+));/g, (m, name, dec, hx) => {
  if (dec) return String.fromCodePoint(Number(dec));
  if (hx) return String.fromCodePoint(parseInt(hx, 16));
  return { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }[name];
});
const xmlAll = (xml, re) => [...xml.matchAll(re)].map((m) => unescapeXml(m[1]));
const numberOrNull = (n) => (Number.isFinite(n) ? n : null);
const xmlOne = (xml, tag) => xmlAll(xml, new RegExp(`<${tag}>([^<]*)</${tag}>`, 'g'))[0];

export class S3Client {
  // endpoint: e.g. 'https://s3.us-east-1.amazonaws.com' or 'http://localhost:9000'
  // addressing: 'path' puts the bucket in the path (endpoint/bucket/key), which
  //   every S3-compatible store accepts; 'virtual' puts it in the host name
  //   (bucket.endpoint/key), which AWS prefers.
  constructor({ endpoint, region = 'us-east-1', bucket, accessKeyId, secretAccessKey, addressing = 'path', fetch = globalThis.fetch, now = Date.now }) {
    const base = new URL(endpoint);
    if (addressing === 'virtual') base.hostname = `${bucket}.${base.hostname}`;
    this.base = base.origin + (addressing === 'virtual' ? '' : `/${uriEncode(bucket)}`);
    this.region = region;
    this.accessKeyId = accessKeyId;
    this.secretAccessKey = secretAccessKey;
    this.fetch = fetch;
    this.now = now;
  }

  async put(key, bytes) {
    await this._request('PUT', key, { body: bytes });
  }

  // The object's bytes, or null if there is no such object.
  async get(key) {
    const res = await this._request('GET', key, { allow404: true });
    return res.status === 404 ? null : new Uint8Array(await res.arrayBuffer());
  }

  // Succeeds whether or not the object existed.
  async delete(key) {
    await this._request('DELETE', key, { allow404: true });
  }

  // Keys starting with `prefix`, in order, after `startAfter` if given. With
  // delimiter '/', keys with a further '/' are not returned; instead each
  // distinct "folder" is returned once in `prefixes`. With `details`, there
  // is also `objects`: for each key, { key, size, lastModified }, in bytes and
  // ms, either of them null if the store did not say.
  async list({ prefix = '', startAfter = '', delimiter = '', details = false } = {}) {
    const keys = [];
    const prefixes = [];
    const objects = [];
    let token = null;
    do {
      const query = { 'list-type': '2', prefix };
      if (delimiter) query.delimiter = delimiter;
      if (token) query['continuation-token'] = token;
      else if (startAfter) query['start-after'] = startAfter;
      const xml = await (await this._request('GET', '', { query })).text();
      for (const [, item] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = xmlOne(item, 'Key');
        if (key === undefined) continue;
        keys.push(key);
        if (details) objects.push({ key, size: numberOrNull(Number(xmlOne(item, 'Size') ?? NaN)), lastModified: numberOrNull(Date.parse(xmlOne(item, 'LastModified') ?? '')) });
      }
      prefixes.push(...xmlAll(xml, /<CommonPrefixes>\s*<Prefix>([^<]*)<\/Prefix>/g));
      token = xmlOne(xml, 'IsTruncated') === 'true' ? xmlOne(xml, 'NextContinuationToken') : null;
    } while (token);
    return details ? { keys, prefixes, objects } : { keys, prefixes };
  }

  async _request(method, key, { query = {}, body = null, allow404 = false } = {}) {
    const search = Object.entries(query).map(([k, v]) => `${uriEncode(k)}=${uriEncode(v)}`).join('&');
    const url = `${this.base}/${encodePath(key)}${search ? `?${search}` : ''}`;
    const payloadHash = await sha256Hex(body ?? new Uint8Array());
    const amzDate = new Date(this.now()).toISOString().replace(/[-:]|\.\d{3}/g, '');
    const headers = { 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
    const { authorization } = await signRequest({
      method,
      url,
      headers: { ...headers, host: new URL(url).host },
      payloadHash,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      region: this.region,
      amzDate,
    });
    const res = await this.fetch.call(globalThis, url, { method, headers: { ...headers, authorization }, body, cache: 'no-store' });
    if (res.ok || (allow404 && res.status === 404)) return res;
    const text = await res.text().catch(() => '');
    throw new S3Error(res.status, xmlOne(text, 'Code'), xmlOne(text, 'Message'));
  }
}
