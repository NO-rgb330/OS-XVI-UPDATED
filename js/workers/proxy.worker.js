/* ============================================================
   OS-XVI BROWSER — proxy.worker.js
   Transport, HTTP, rewriting and cache engine for the embedded browser.

   Everything here runs off the main thread. Binary payloads cross the
   thread boundary only as Transferable ArrayBuffers; documents and
   subresources are handed to the UI as Blob URLs.

   Transports
   ----------
   wisp   WISP v1/v2 over a single multiplexed WebSocket. Raw TCP streams,
          so it carries plain HTTP directly and WebSocket upgrades for
          any scheme. TLS is not part of WISP itself.
   bare   Bare v3 HTTP relay. TLS, DNS and connection pooling happen on
          the relay, which is what makes HTTPS work without shipping a
          WASM TLS stack to every client.
   direct Same-origin reads (the OS itself, blob: and data: URLs).

   The relay is configurable at runtime; see setConfig().
   ============================================================ */
'use strict';

const VERSION = 1;

const MAX_REDIRECTS = 10;
const MAX_DOC_BYTES = 48 * 1024 * 1024;
const MAX_ASSET_BYTES = 32 * 1024 * 1024;
const MEMORY_BUDGET = 64 * 1024 * 1024;
const IDB_BUDGET = 192 * 1024 * 1024;
const ASSET_CONCURRENCY = 8;
const ASSET_DEADLINE = 5000;
const IDLE_TIMEOUT = 45000;
const CONNECT_TIMEOUT = 20000;
const WS_CHUNK = 65536;

const CRLF = 13;
const LF = 10;

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

const ORIGIN = self.location.origin;

let config = {
  relay: '',
  wispUrl: '',
  bareUrl: '',
  transport: 'auto',
  blockWebRTC: true,
  proxyMedia: false,
  userAgent: DEFAULT_UA,
  refererPolicy: 'origin'
};

let bootstrapped = false;
let bootstrapSource = '';
const tabs = new Map();

/* ============================================================
   Small helpers
   ============================================================ */

const te = new TextEncoder();
const td = new TextDecoder();
const tdLatin1 = new TextDecoder('windows-1252');

function ascii(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 4096) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + 4096));
  }
  return out;
}

function concat(parts, total) {
  if (parts.length === 1) return parts[0];
  let len = total;
  if (len == null) { len = 0; for (const p of parts) len += p.length; }
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

function isTypedArray(v) {
  return v instanceof Uint8Array || v instanceof ArrayBuffer ||
    (ArrayBuffer.isView(v) && !(v instanceof DataView));
}

function toBytes(v) {
  if (v == null) return new Uint8Array(0);
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (typeof v === 'string') return te.encode(v);
  return new Uint8Array(0);
}

function b64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function unb64(str) {
  const s = atob(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function now() { return Date.now(); }

function log(level, message) {
  self.postMessage({ t: 'log', level, message: String(message) });
}

function emit(msg, transfer) {
  self.postMessage(msg, transfer || []);
}

/* ============================================================
   Growable byte queue
   ============================================================ */

class ByteQueue {
  constructor() {
    this.buf = new Uint8Array(1 << 16);
    this.start = 0;
    this.end = 0;
  }
  get length() { return this.end - this.start; }
  clear() { this.start = this.end = 0; }

  push(chunk) {
    const len = chunk.byteLength;
    if (!len) return;
    if (this.end + len > this.buf.length) {
      const live = this.end - this.start;
      if (live + len > this.buf.length) {
        let cap = this.buf.length;
        while (cap < live + len) cap <<= 1;
        const next = new Uint8Array(cap);
        next.set(this.buf.subarray(this.start, this.end), 0);
        this.buf = next;
      } else {
        this.buf.copyWithin(0, this.start, this.end);
      }
      this.start = 0;
      this.end = live;
    }
    this.buf.set(chunk, this.end);
    this.end += len;
  }

  /** Index of a short byte marker relative to the live window, or -1. */
  indexOf(marker) {
    const m = marker.length;
    const n = this.length;
    if (m === 0 || n < m) return -1;
    const b = this.buf;
    const first = marker[0];
    const last = this.start + n - m;
    outer:
    for (let i = this.start; i <= last; i++) {
      if (b[i] !== first) continue;
      for (let j = 1; j < m; j++) {
        if (b[i + j] !== marker[j]) continue outer;
      }
      return i - this.start;
    }
    return -1;
  }

  take(n) {
    const count = Math.min(n, this.length);
    const out = this.buf.slice(this.start, this.start + count);
    this.start += count;
    if (this.start === this.end) this.start = this.end = 0;
    return out;
  }

  takeAll() { return this.take(this.length); }
}

const MARK_HEAD = [13, 10, 13, 10];
const MARK_LINE = [13, 10];

/* ============================================================
   Stream reader with async wait points
   ============================================================ */

class StreamReader {
  constructor(stream) {
    this.q = new ByteQueue();
    this.closed = false;
    this.failure = null;
    this.closeReason = 0;
    this.waiters = [];
    this.bytesIn = 0;
    stream.onmessage = (data) => {
      this.bytesIn += data.byteLength;
      this.q.push(data);
      this._wake();
    };
    stream.onclose = (reason) => {
      this.closed = true;
      this.closeReason = reason || 0;
      this._wake();
    };
  }

  _wake() {
    const list = this.waiters;
    this.waiters = [];
    for (const fn of list) fn();
  }

  _wait() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('Network timeout'));
      }, IDLE_TIMEOUT);
      this.waiters.push(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
    });
  }

  async _need(fn) {
    for (;;) {
      const value = fn();
      if (value !== undefined) return value;
      if (this.failure) throw this.failure;
      if (this.closed) {
        if (this.q.length) return fn(true);
        if (this.closeReason === 0x03) throw new Error('Connection refused by the destination');
        throw new Error('Connection closed before the response completed');
      }
      await this._wait();
    }
  }

  async head() {
    return this._need(() => {
      const idx = this.q.indexOf(MARK_HEAD);
      if (idx < 0) return undefined;
      const raw = this.q.take(idx);
      this.q.take(4);
      return raw;
    });
  }

  async line() {
    return this._need(() => {
      const idx = this.q.indexOf(MARK_LINE);
      if (idx < 0) return undefined;
      const raw = this.q.take(idx);
      this.q.take(2);
      return ascii(raw);
    });
  }

  async exact(n) {
    if (n === 0) return new Uint8Array(0);
    return this._need((atEof) => {
      if (this.q.length >= n) return this.q.take(n);
      if (atEof) return this.q.take(this.q.length);
      return undefined;
    });
  }

  async untilClose(onProgress) {
    const parts = [];
    for (;;) {
      if (this.q.length) {
        const chunk = this.q.take(this.q.length);
        parts.push(chunk);
        onProgress?.(chunk.byteLength);
      }
      if (this.closed) break;
      await this._wait();
    }
    return concat(parts);
  }
}

/* ============================================================
   MIME sniffing
   ============================================================ */

const MIME_BY_EXT = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  xhtml: 'application/xhtml+xml; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  wav: 'audio/wav',
  opus: 'audio/ogg',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  ogv: 'video/ogg',
  mov: 'video/quicktime',
  pdf: 'application/pdf',
  zip: 'application/zip',
  wasm: 'application/wasm',
  webmanifest: 'application/manifest+json',
  manifest: 'text/cache-manifest'
};

function extOf(url) {
  try {
    const p = new URL(url).pathname;
    const i = p.lastIndexOf('.');
    if (i < 0) return '';
    return p.slice(i + 1).toLowerCase();
  } catch { return ''; }
}

function sniffMime(url, headerType, bytes) {
  let type = (headerType || '').split(';')[0].trim().toLowerCase();
  if (type && type !== 'application/octet-stream' && type !== 'binary/octet-stream') {
    if (/^text\//.test(type) || type === 'application/javascript' || type === 'application/json') {
      const charset = /charset=([^;]+)/i.exec(headerType || '');
      return charset ? `${type}; charset=${charset[1].trim().replace(/["']/g, '')}` : `${type}; charset=utf-8`;
    }
    return type;
  }
  const b = bytes;
  if (b && b.length >= 4) {
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
        b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
    if (b[0] === 0x77 && b[1] === 0x4f && b[2] === 0x46 && b[3] === 0x32) return 'font/woff2';
    if (b[0] === 0x77 && b[1] === 0x4f && b[2] === 0x46 && b[3] === 0x46) return 'font/woff';
    if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return 'application/pdf';
    if (b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) return 'application/zip';
    if (b[0] === 0x00 && b[1] === 0x61 && b[2] === 0x73 && b[3] === 0x6d) return 'application/wasm';
  }
  const ext = extOf(url);
  if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];

  const head = b && b.length ? ascii(b.subarray(0, Math.min(512, b.length))).trim().toLowerCase() : '';
  if (head.startsWith('<!doctype html') || head.startsWith('<html')) return 'text/html; charset=utf-8';
  if (head.startsWith('<?xml')) return 'application/xml; charset=utf-8';
  if (head.startsWith('{') || head.startsWith('[')) return 'application/json; charset=utf-8';
  if (head.startsWith('<svg')) return 'image/svg+xml';
  if (/^(@import|@charset|@font-face|[.#*:a-z[\]-]+\s*\{)/.test(head)) return 'text/css; charset=utf-8';
  return 'application/octet-stream';
}

/* ============================================================
   Content decoding
   ============================================================ */

async function decompress(bytes, encoding) {
  const enc = String(encoding || '').trim().toLowerCase();
  if (!enc || enc === 'identity' || bytes.length === 0) return bytes;

  const formats = [];
  if (enc === 'gzip' || enc === 'x-gzip') formats.push('gzip');
  else if (enc === 'deflate' || enc === 'x-deflate') formats.push('deflate', 'deflate-raw');
  else if (enc === 'br') formats.push('br');
  else if (enc === 'zstd') formats.push('zstd');

  if (!formats.length) return bytes;

  for (const fmt of formats) {
    let stream;
    try {
      stream = new DecompressionStream(fmt);
    } catch {
      continue;
    }
    try {
      const decoded = await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer();
      return new Uint8Array(decoded);
    } catch {
      // try the next candidate (deflate vs deflate-raw)
    }
  }
  throw new Error(`The server used ${enc} encoding, which this runtime cannot decode`);
}

function decodeText(bytes, contentType) {
  let charset = 'utf-8';
  const m = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType || '');
  if (m) charset = m[1].trim().toLowerCase();
  else {
    const head = ascii(bytes.subarray(0, 2048));
    const meta = /<meta[^>]+charset\s*=\s*["']?([a-z0-9_-]+)/i.exec(head);
    if (meta) charset = meta[1].toLowerCase();
  }
  if (charset === 'utf8') charset = 'utf-8';
  if (charset === 'latin1' || charset === 'iso-8859-1') charset = 'windows-1252';
  try {
    return new TextDecoder(charset, { fatal: false }).decode(bytes);
  } catch {
    return td.decode(bytes);
  }
}

/* ============================================================
   WISP client (v1 / v2)
   ============================================================ */

const WISP = { CONNECT: 0x01, DATA: 0x02, CONTINUE: 0x03, CLOSE: 0x04, INFO: 0x05 };
const STREAM_TCP = 0x01;

function wispPacket(type, streamId, payload) {
  const body = payload || new Uint8Array(0);
  const out = new Uint8Array(5 + body.length);
  out[0] = type;
  new DataView(out.buffer).setUint32(1, streamId, true);
  out.set(body, 5);
  return out;
}

class WispStream {
  constructor(conn, id, host, port) {
    this.conn = conn;
    this.id = id;
    this.host = host;
    this.port = port;
    this.open = true;
    this.credit = conn.maxBuffer;
    this.queued = [];
    this.onmessage = null;
    this.onclose = null;
    this.sent = 0;
  }

  send(data) {
    if (!this.open) throw new Error('Stream is closed');
    const bytes = toBytes(data);
    for (let off = 0; off < bytes.length; off += WS_CHUNK) {
      this._chunk(bytes.subarray(off, Math.min(bytes.length, off + WS_CHUNK)));
    }
  }

  _chunk(chunk) {
    if (this.credit > 0) {
      this.conn._send(WISP.DATA, this.id, chunk);
      this.credit--;
      this.sent += chunk.byteLength;
    } else {
      this.queued.push(chunk);
    }
  }

  _continue(n) {
    this.credit = n;
    while (this.credit > 0 && this.queued.length) {
      const chunk = this.queued.shift();
      this.conn._send(WISP.DATA, this.id, chunk);
      this.credit--;
      this.sent += chunk.byteLength;
    }
  }

  _data(bytes) {
    try { this.onmessage?.(bytes); } catch (err) { console.error('[proxy] stream handler', err); }
  }

  _closed(reason) {
    if (!this.open) return;
    this.open = false;
    this.conn.streams.delete(this.id);
    try { this.onclose?.(reason); } catch (err) { console.error('[proxy] stream close', err); }
  }

  close(reason = 0x02) {
    if (!this.open) return;
    try { this.conn._send(WISP.CLOSE, this.id, new Uint8Array([reason])); } catch { /* socket gone */ }
    this._closed(reason);
  }
}

class WispClient {
  constructor(url) {
    this.url = url.endsWith('/') ? url : url + '/';
    this.ws = null;
    this.version = 2;
    this.ready = false;
    this.opening = null;
    this.streams = new Map();
    this.nextId = 1;
    this.maxBuffer = 16;
    this.closed = false;
    this.retries = 0;
  }

  open() {
    if (this.ready) return Promise.resolve(this);
    if (this.opening) return this.opening;
    this.opening = new Promise((resolve, reject) => {
      let attempt = 0;
      const tryVersion = (version) => {
        attempt++;
        let ws;
        try {
          ws = version === 2 ? new WebSocket(this.url, 'wisp-v2') : new WebSocket(this.url);
        } catch (err) {
          reject(err);
          return;
        }
        ws.binaryType = 'arraybuffer';
        let settled = false;
        let opened = false;

        const fail = (err) => {
          if (settled) return;
          settled = true;
          try { ws.close(); } catch { /* ignore */ }
          if (version === 2 && attempt < 3) { tryVersion(1); return; }
          this.closed = true;
          reject(err || new Error('WISP relay unreachable'));
        };

        const timer = setTimeout(() => fail(new Error('WISP handshake timed out')), CONNECT_TIMEOUT);

        ws.onopen = () => { opened = true; };
        ws.onerror = () => { if (!settled) fail(new Error('WISP relay refused the connection')); };
        ws.onclose = () => {
          if (!settled) { fail(new Error('WISP relay closed the connection')); return; }
          this._teardown(new Error('WISP relay disconnected'));
        };
        ws.onmessage = (event) => {
          try { this._receive(event.data); } catch (err) { console.error('[proxy] wisp packet', err); }
          if (!settled && this.ready) {
            settled = true;
            clearTimeout(timer);
            this.version = version;
            this.opening = null;
            resolve(this);
          }
        };

        this.ws = ws;
        this.version = version;
      };
      tryVersion(2);
    });
    return this.opening;
  }

  _teardown(err) {
    this.ready = false;
    for (const stream of [...this.streams.values()]) stream._closed(0x03);
    this.streams.clear();
    if (!this.closed) {
      this.closed = true;
      log('warn', err?.message || 'WISP connection lost');
    }
  }

  _receive(data) {
    const bytes = data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (bytes.length < 5) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const type = bytes[0];
    const id = view.getUint32(1, true);
    const payload = bytes.subarray(5);

    if (id === 0) {
      if (type === WISP.CONTINUE && payload.length >= 4) {
        this.maxBuffer = view.getUint32(5, true);
        this.ready = true;
      } else if (type === WISP.INFO) {
        this._sendInfo();
      }
      return;
    }

    const stream = this.streams.get(id);
    if (!stream) return;
    if (type === WISP.DATA) stream._data(payload);
    else if (type === WISP.CONTINUE && payload.length >= 4) {
      stream._continue(new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(0, true));
    } else if (type === WISP.CLOSE) {
      stream._closed(payload[0] ?? 0x01);
    }
  }

  _sendInfo() {
    const exts = new Uint8Array([0x01, 0, 0, 0, 0, 0x04, 0, 0, 0, 0]);
    const payload = new Uint8Array(2 + exts.length);
    payload[0] = 2;
    payload[1] = 0;
    payload.set(exts, 2);
    this._send(WISP.INFO, 0, payload);
  }

  _send(type, id, payload) {
    if (!this.ws || this.ws.readyState !== 1) throw new Error('WISP socket is not open');
    this.ws.send(wispPacket(type, id, payload));
  }

  createStream(host, port) {
    const id = this.nextId++;
    const hostBytes = te.encode(host);
    const payload = new Uint8Array(3 + hostBytes.length);
    payload[0] = STREAM_TCP;
    new DataView(payload.buffer).setUint16(1, port, true);
    payload.set(hostBytes, 3);
    const stream = new WispStream(this, id, host, port);
    this.streams.set(id, stream);
    this._send(WISP.CONNECT, id, payload);
    return stream;
  }

  close() {
    this.closed = true;
    try { this.ws?.close(); } catch { /* ignore */ }
    this._teardown(null);
  }
}

/* ============================================================
   HTTP/1.1 request serialization
   ============================================================ */

function buildRequestHead(url, method, headers, bodyLength) {
  const u = new URL(url);
  const lines = [`${method} ${u.pathname || '/'}${u.search} HTTP/1.1`];
  lines.push(`Host: ${u.host}`);
  for (const [key, value] of Object.entries(headers || {})) {
    if (value == null) continue;
    const lower = key.toLowerCase();
    if (lower === 'host' || lower === 'content-length' || lower === 'connection') continue;
    if (Array.isArray(value)) {
      for (const v of value) lines.push(`${key}: ${v}`);
    } else {
      lines.push(`${key}: ${value}`);
    }
  }
  if (bodyLength != null) lines.push(`Content-Length: ${bodyLength}`);
  lines.push('Connection: keep-alive');
  return te.encode(lines.join('\r\n') + '\r\n\r\n');
}

function parseResponseHead(bytes) {
  const text = ascii(bytes);
  const lines = text.split('\r\n');
  const match = /^HTTP\/(\d(?:\.\d)?)\s+(\d{3})\s*(.*)$/.exec(lines[0] || '');
  if (!match) throw new Error('The relay returned a malformed HTTP response');
  const headers = new Map();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (!key) continue;
    if (headers.has(key)) headers.set(key, `${headers.get(key)}, ${value}`);
    else headers.set(key, value);
  }
  return {
    version: match[1],
    status: Number(match[2]),
    statusText: match[3] || '',
    headers
  };
}

async function readChunked(reader, onProgress) {
  const parts = [];
  let total = 0;
  for (;;) {
    const line = await reader.line();
    const semi = line.indexOf(';');
    const size = parseInt(semi < 0 ? line : line.slice(0, semi), 16);
    if (!Number.isFinite(size) || size < 0) throw new Error('Malformed chunked response');
    if (size === 0) {
      for (;;) {
        const trailer = await reader.line();
        if (!trailer) break;
      }
      break;
    }
    if (total + size > MAX_DOC_BYTES) throw new Error('Response body is too large');
    const chunk = await reader.exact(size);
    parts.push(chunk);
    total += chunk.byteLength;
    onProgress?.(chunk.byteLength);
    await reader.line();
  }
  return concat(parts, total);
}

/* ============================================================
   Connection pool for WISP HTTP streams
   ============================================================ */

const wispPools = new Map();
const WISP_MAX_CONNECTIONS = 6;

function connectionKey(host, port) { return `${host}:${port}`; }

function wispPoolFor(host, port) {
  const key = connectionKey(host, port);
  let pool = wispPools.get(key);
  if (!pool) {
    pool = { key, host, port, idle: [], active: new Set(), waiters: [] };
    wispPools.set(key, pool);
  }
  return pool;
}

class WispConnection {
  constructor(client, pool) {
    this.client = client;
    this.pool = pool;
    this.host = pool.host;
    this.port = pool.port;
    this.stream = null;
    this.reader = null;
    this.dead = false;
  }

  _open() {
    this.stream = this.client.createStream(this.host, this.port);
    this.reader = new StreamReader(this.stream);
  }

  async request(url, method, headers, body) {
    if (this.dead) throw new Error('Connection is closed');
    try {
      if (!this.stream || !this.stream.open) this._open();
      const payload = toBytes(body);
      const head = buildRequestHead(url, method, headers, payload.length || null);
      this.stream.send(concat([head, payload]));

      const rawHead = await this.reader.head();
      let parsed = parseResponseHead(rawHead);
      while (parsed.status >= 100 && parsed.status < 200 && parsed.status !== 101) {
        const nextHead = await this.reader.head();
        parsed = parseResponseHead(nextHead);
      }

      const { status, headers: resHeaders } = parsed;
      const transfer = (resHeaders.get('transfer-encoding') || '').toLowerCase();
      const lengthHeader = resHeaders.get('content-length');
      let bodyBytes;
      let lengthDelimited = true;

      if (method === 'HEAD' || status === 204 || status === 304) {
        bodyBytes = new Uint8Array(0);
      } else if (transfer.includes('chunked')) {
        bodyBytes = await readChunked(this.reader);
      } else if (lengthHeader != null && Number.isFinite(Number(lengthHeader))) {
        const length = Number(lengthHeader);
        if (length > MAX_DOC_BYTES) throw new Error('Response body is too large');
        bodyBytes = await this.reader.exact(length);
      } else {
        lengthDelimited = false;
        bodyBytes = await this.reader.untilClose();
      }

      const connection = (resHeaders.get('connection') || '').toLowerCase();
      const keepAlive = lengthDelimited && !connection.includes('close') &&
        (parsed.version === '1.1' || connection.includes('keep-alive'));

      if (!keepAlive) this.close();
      return {
        status,
        statusText: parsed.statusText,
        headers: resHeaders,
        body: bodyBytes,
        keepAlive
      };
    } catch (err) {
      this.close();
      throw err;
    } finally {
      releaseWispConnection(this);
    }
  }

  close() {
    if (this.dead) return;
    this.dead = true;
    try { this.stream?.close(); } catch { /* ignore */ }
    this.stream = null;
    this.reader = null;
  }
}

function acquireWispConnection(client, host, port) {
  const pool = wispPoolFor(host, port);
  const idle = pool.idle.pop();
  if (idle) {
    pool.active.add(idle);
    return Promise.resolve(idle);
  }
  if (pool.active.size < WISP_MAX_CONNECTIONS) {
    const conn = new WispConnection(client, pool);
    pool.active.add(conn);
    return Promise.resolve(conn);
  }
  return new Promise((resolve, reject) => pool.waiters.push({ resolve, reject }));
}

function releaseWispConnection(conn) {
  const pool = conn.pool;
  pool.active.delete(conn);
  if (conn.dead) {
    const waiter = pool.waiters.shift();
    if (waiter) {
      const fresh = new WispConnection(conn.client, pool);
      pool.active.add(fresh);
      waiter.resolve(fresh);
    } else if (pool.active.size === 0 && pool.idle.length === 0) {
      wispPools.delete(pool.key);
    }
    return;
  }
  const waiter = pool.waiters.shift();
  if (waiter) {
    pool.active.add(conn);
    waiter.resolve(conn);
    return;
  }
  pool.idle.push(conn);
}

function resetWispPools() {
  for (const pool of wispPools.values()) {
    for (const conn of [...pool.active, ...pool.idle]) {
      conn.dead = true;
      try { conn.stream?.close(); } catch { /* ignore */ }
      conn.stream = null;
      conn.reader = null;
    }
    pool.idle.length = 0;
    pool.active.clear();
    for (const waiter of pool.waiters.splice(0)) {
      waiter.reject(new Error('WISP connection pool reset'));
    }
  }
  wispPools.clear();
}

/* ============================================================
   Transport: WISP
   ============================================================ */

let wispClient = null;
let wispOpening = null;

async function ensureWisp() {
  if (!config.wispUrl) throw new Error('No WISP relay is configured');
  if (wispClient && wispClient.ready) return wispClient;
  if (wispOpening) return wispOpening;
  if (wispClient) {
    resetWispPools();
    wispClient.close();
  }
  wispClient = new WispClient(config.wispUrl);
  wispOpening = wispClient.open().then(() => {
    wispOpening = null;
    return wispClient;
  }).catch((err) => {
    wispOpening = null;
    throw err;
  });
  return wispOpening;
}

async function wispRequest(url, init) {
  const client = await ensureWisp();
  const u = new URL(url);
  const port = Number(u.port) || 80;
  if (u.protocol !== 'http:') throw new Error('WISP raw streams only carry plain HTTP');

  const method = String(init.method || 'GET').toUpperCase();
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    const conn = await acquireWispConnection(client, u.hostname, port);
    try {
      const res = await conn.request(url, method, init.headers || {}, init.body);
      const encoding = res.headers.get('content-encoding');
      const body = await decompress(res.body, encoding);
      if (encoding) res.headers.delete('content-encoding');
      res.headers.delete('content-length');
      return { ...res, body, decompressed: true, transport: 'wisp' };
    } catch (err) {
      lastError = err;
      // A pooled keep-alive stream can be closed by the origin between
      // requests; GET/HEAD are safe to retry once on a fresh stream.
      if (attempt === 1 || (method !== 'GET' && method !== 'HEAD')) throw err;
    }
  }
  throw lastError;
}

/* ============================================================
   Transport: Bare v3
   ============================================================ */

function bareEndpoint() {
  if (!config.bareUrl) return '';
  const u = new URL(config.bareUrl);
  if (u.pathname === '/' || u.pathname === '') return `${u.origin}/v3/`;
  return u.href.endsWith('/') ? u.href : u.href + '/';
}

async function bareRequest(url, init) {
  if (!config.bareUrl) throw new Error('No HTTP relay is configured');
  const headers = { ...(init.headers || {}) };
  delete headers.host;
  delete headers.connection;
  delete headers['content-length'];
  delete headers['content-encoding'];
  delete headers['transfer-encoding'];

  const body = init.body == null ? undefined : toBytes(init.body);
  const method = String(init.method || 'GET').toUpperCase();
  const response = await fetch(bareEndpoint(), {
    method,
    headers: {
      'x-bare-url': url,
      'x-bare-headers': JSON.stringify(headers),
      'x-bare-pass-status': '304',
      'x-bare-forward-headers': 'accept-encoding, accept-language'
    },
    body: method === 'GET' || method === 'HEAD' ? undefined : (body && body.length ? body : undefined),
    mode: 'cors',
    credentials: 'omit',
    redirect: 'follow',
    signal: init.signal
  });

  if (response.status === 404 && !response.headers.get('x-bare-headers')) {
    throw new Error('The HTTP relay does not expose a Bare v3 endpoint');
  }
  if (!response.ok && !response.headers.get('x-bare-headers')) {
    throw new Error(`Relay returned HTTP ${response.status}`);
  }

  let status = response.status;
  let statusText = response.statusText;
  const outHeaders = new Map();
  const packed = response.headers.get('x-bare-headers');
  if (packed) {
    try {
      const parsed = JSON.parse(packed);
      for (const [key, value] of Object.entries(parsed)) {
        outHeaders.set(key.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value));
      }
      if (response.headers.get('x-bare-status')) status = Number(response.headers.get('x-bare-status'));
      if (response.headers.get('x-bare-status-text')) statusText = response.headers.get('x-bare-status-text');
    } catch { /* fall back to relay headers */ }
  }
  if (!outHeaders.size) {
    response.headers.forEach((value, key) => {
      if (!key.startsWith('x-bare-') && key !== 'content-encoding') outHeaders.set(key, value);
    });
  }

  outHeaders.delete('content-encoding');
  outHeaders.delete('content-length');
  outHeaders.delete('transfer-encoding');
  outHeaders.delete('connection');

  const buffer = await response.arrayBuffer();
  return {
    status,
    statusText,
    headers: outHeaders,
    body: new Uint8Array(buffer),
    keepAlive: false,
    decompressed: true,
    transport: 'bare'
  };
}

/* ============================================================
   Transport: direct (same origin only)
   ============================================================ */

async function directRequest(url, init) {
  const headers = { ...(init.headers || {}) };
  delete headers.host;
  delete headers.connection;
  delete headers['content-length'];
  const response = await fetch(url, {
    method: init.method || 'GET',
    headers,
    body: init.body && init.method !== 'GET' && init.method !== 'HEAD' ? init.body : undefined,
    mode: 'cors',
    credentials: 'include',
    redirect: 'manual',
    signal: init.signal
  });
  const outHeaders = new Map();
  response.headers.forEach((value, key) => {
    if (key !== 'content-encoding' && key !== 'content-length' && key !== 'transfer-encoding') {
      outHeaders.set(key, value);
    }
  });
  const buffer = await response.arrayBuffer();
  return {
    status: response.status,
    statusText: response.statusText,
    headers: outHeaders,
    body: new Uint8Array(buffer),
    keepAlive: false,
    decompressed: true,
    transport: 'direct'
  };
}

/* ============================================================
   Request routing
   ============================================================ */

function isSameOrigin(url) {
  try { return new URL(url).origin === ORIGIN; } catch { return false; }
}

function headersFor(url, extra) {
  const u = new URL(url);
  const origin = `${u.protocol}//${u.host}`;
  const headers = {
    'user-agent': config.userAgent,
    'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.9',
    'accept-encoding': 'gzip, deflate',
    'referer': `${origin}/`,
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'cross-site',
    'sec-fetch-user': '?1',
    'upgrade-insecure-requests': '1'
  };
  for (const [key, value] of Object.entries(extra || {})) {
    if (value != null) headers[key.toLowerCase()] = value;
  }
  return headers;
}

function pickTransport(url) {
  const u = new URL(url);
  if (u.protocol === 'blob:' || u.protocol === 'data:') return 'direct';
  if (isSameOrigin(url)) return 'direct';
  if (config.transport === 'direct') return 'direct';
  if (config.transport === 'wisp') return 'wisp';
  if (config.transport === 'bare') return 'bare';
  if (u.protocol === 'http:') return config.wispUrl ? 'wisp' : 'bare';
  return config.bareUrl ? 'bare' : 'direct';
}

async function requestOnce(url, init) {
  const kind = pickTransport(url);
  if (kind === 'wisp') {
    if (new URL(url).protocol === 'https:') throw new Error('WISP streams cannot carry HTTPS without a TLS relay');
    return wispRequest(url, init);
  }
  if (kind === 'bare') return bareRequest(url, init);
  return directRequest(url, init);
}

/**
 * Fetch with manual redirect handling so the final document URL is known
 * and every hop can pick the right transport.
 */
async function request(url, init = {}) {
  let current = url;
  let method = init.method || 'GET';
  let body = init.body;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await requestOnce(current, { ...init, method, body });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      const next = new URL(res.headers.get('location'), current).href;
      if (method === 'POST' && (res.status === 303 || res.status === 301 || res.status === 302)) {
        method = 'GET';
        body = null;
      }
      current = next;
      continue;
    }
    return { ...res, url: current };
  }
  throw new Error('Too many redirects');
}

/* ============================================================
   Asset cache — bounded memory LRU + IndexedDB
   ============================================================ */

class MemoryLRU {
  constructor(budget) {
    this.map = new Map();
    this.bytes = 0;
    this.budget = budget;
  }
  get(key) {
    const entry = this.map.get(key);
    if (!entry) return null;
    this.map.delete(key);
    this.map.set(key, entry);
    entry.used = now();
    return entry;
  }
  peek(key) { return this.map.get(key) || null; }
  set(key, entry) {
    const existing = this.map.get(key);
    if (existing) {
      this.bytes -= existing.size || 0;
      this.map.delete(key);
      if (existing.blobUrl && existing.blobUrl !== entry.blobUrl &&
          (!existing.refs || existing.refs.size === 0)) {
        try { URL.revokeObjectURL(existing.blobUrl); } catch { /* ignore */ }
      }
    }
    this.map.set(key, entry);
    this.bytes += entry.size || 0;
    this._trim();
  }
  delete(key) {
    const entry = this.map.get(key);
    if (!entry) return null;
    this.map.delete(key);
    this.bytes -= entry.size || 0;
    return entry;
  }
  _trim() {
    if (this.bytes <= this.budget) return;
    for (const [key, entry] of this.map) {
      if (this.bytes <= this.budget) break;
      if (entry.refs && entry.refs.size) continue;
      this.map.delete(key);
      this.bytes -= entry.size || 0;
      try { URL.revokeObjectURL(entry.blobUrl); } catch { /* ignore */ }
    }
  }
  clear() {
    for (const entry of this.map.values()) {
      try { URL.revokeObjectURL(entry.blobUrl); } catch { /* ignore */ }
    }
    this.map.clear();
    this.bytes = 0;
  }
  get size() { return this.map.size; }
}

const assets = new MemoryLRU(MEMORY_BUDGET);
const docRefs = new Map();
const documents = new Map();
const revalidations = new Map();
const stats = { hits: 0, misses: 0, fetched: 0, revalidated: 0, bytes: 0 };

// Servers that send no cache metadata still get a short freshness window;
// past it the asset is revalidated or refetched instead of being served
// stale for the lifetime of the IndexedDB store.
const DEFAULT_FRESHNESS = 30 * 1000;
const MAX_FRESHNESS = 7 * 24 * 60 * 60 * 1000;

const IDB_NAME = 'os16.browser.cache.v1';
const IDB_STORE = 'assets';
let idbPromise = null;

function openCacheDb() {
  if (idbPromise) return idbPromise;
  idbPromise = new Promise((resolve) => {
    let request;
    try {
      request = indexedDB.open(IDB_NAME, 1);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        const store = db.createObjectStore(IDB_STORE, { keyPath: 'url' });
        store.createIndex('ts', 'ts');
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
  return idbPromise;
}

async function idbGet(url) {
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(url);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}

async function idbPut(entry) {
  const db = await openCacheDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(entry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch { resolve(); }
  });
}

async function idbDelete(url) {
  const db = await openCacheDb();
  if (!db) return;
  try {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).delete(url);
  } catch { /* ignore */ }
}

async function idbClear() {
  const db = await openCacheDb();
  if (!db) return;
  try {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).clear();
  } catch { /* ignore */ }
}

async function idbTrim() {
  const db = await openCacheDb();
  if (!db) return;
  try {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    const store = tx.objectStore(IDB_STORE);
    const countReq = store.count();
    countReq.onsuccess = () => {
      const excess = countReq.result - 900;
      if (excess <= 0) return;
      const cursorReq = store.index('ts').openCursor();
      let removed = 0;
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor || removed >= excess) return;
        cursor.delete();
        removed++;
        cursor.continue();
      };
    };
  } catch { /* ignore */ }
}

function cacheKey(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.href;
  } catch { return url; }
}

function cacheableMime(mime) {
  const type = (mime || '').split(';')[0].trim().toLowerCase();
  return /^(image|font|audio|video)\//.test(type) ||
    type === 'text/css' ||
    type === 'text/javascript' ||
    type === 'application/javascript' ||
    type === 'application/json' ||
    type === 'application/wasm';
}

function addDocRef(docId, key) {
  if (!docId) return;
  let set = docRefs.get(docId);
  if (!set) { set = new Set(); docRefs.set(docId, set); }
  set.add(key);
  const entry = assets.peek(key);
  if (entry) entry.refs.add(docId);
}

function releaseDocAssets(docId) {
  const set = docRefs.get(docId);
  docRefs.delete(docId);
  if (!set) return;
  for (const key of set) {
    const entry = assets.peek(key);
    if (!entry) continue;
    entry.refs.delete(docId);
    if (!entry.refs.size && assets.bytes > assets.budget) {
      assets.delete(key);
    }
  }
}

function releaseDocument(docId) {
  const doc = documents.get(docId);
  documents.delete(docId);
  releaseDocAssets(docId);
  if (doc?.blobUrl) {
    // The iframe keeps rendering the already-loaded document; revoking only
    // stops future loads, so a short delay is enough to avoid a flash.
    setTimeout(() => {
      try { URL.revokeObjectURL(doc.blobUrl); } catch { /* ignore */ }
    }, 2000);
  }
}

function blobUrlFor(bytes, mime) {
  const blob = new Blob([bytes], { type: mime || 'application/octet-stream' });
  return URL.createObjectURL(blob);
}

function parseCachePolicy(headers) {
  const cc = (headers.get('cache-control') || '').toLowerCase();
  const etag = headers.get('etag') || '';
  const lastModified = headers.get('last-modified') || '';
  const noStore = /(?:^|,)\s*no-store\b/.test(cc);
  const mustRevalidate = /(?:^|,)\s*(?:no-cache|must-revalidate)\b/.test(cc);

  let lifetime = null;
  const maxAge = /(?:^|,)\s*max-age\s*=\s*(\d+)/.exec(cc);
  if (maxAge) {
    lifetime = Number(maxAge[1]) * 1000;
  } else {
    const expires = headers.get('expires');
    if (expires) {
      const when = Date.parse(expires);
      if (Number.isFinite(when)) lifetime = Math.max(0, when - Date.now());
    }
  }
  if (lifetime == null) lifetime = DEFAULT_FRESHNESS;
  if (mustRevalidate) lifetime = 0;
  lifetime = Math.min(lifetime, MAX_FRESHNESS);

  return { etag, lastModified, noStore, lifetime, expiresAt: Date.now() + lifetime };
}

function isFresh(entry) {
  return !!entry && Number.isFinite(entry.expiresAt) && entry.expiresAt > Date.now();
}

function assetResult(absolute, entry) {
  return {
    url: absolute,
    blobUrl: entry.blobUrl,
    mime: entry.mime,
    size: entry.size,
    key: entry.key
  };
}

/**
 * Resolve a subresource to a Blob URL. Fresh cache entries are reused;
 * stale entries are revalidated with ETag / Last-Modified when the origin
 * supplied validators, otherwise they are refetched.
 */
async function fetchAsset(url, opts = {}) {
  const absolute = new URL(url, opts.base || undefined).href;
  if (absolute.startsWith('data:') || absolute.startsWith('blob:')) {
    return { url: absolute, blobUrl: absolute, mime: '', size: 0, direct: true, key: absolute };
  }
  const key = cacheKey(absolute);
  const docId = opts.docId || null;

  const cached = assets.get(key);
  if (cached && !opts.noCache && isFresh(cached)) {
    stats.hits++;
    if (docId) { cached.refs.add(docId); addDocRef(docId, key); }
    return assetResult(absolute, cached);
  }
  if (cached) {
    return revalidateAsset(absolute, cached, opts);
  }

  if (!opts.noCache && !opts.noStore) {
    const stored = await idbGet(key);
    if (stored && stored.bytes) {
      const mime = stored.mime || 'application/octet-stream';
      const entry = {
        key,
        blobUrl: blobUrlFor(stored.bytes, mime),
        mime,
        size: stored.bytes.byteLength,
        refs: new Set(docId ? [docId] : []),
        created: stored.ts || now(),
        used: now(),
        etag: stored.etag || '',
        lastModified: stored.lastModified || '',
        expiresAt: stored.expiresAt || 0,
        noStore: !!stored.noStore,
        fromIdb: true
      };
      assets.set(key, entry);
      if (isFresh(entry) && !opts.noCache) {
        stats.hits++;
        if (docId) addDocRef(docId, key);
        return assetResult(absolute, entry);
      }
      return revalidateAsset(absolute, entry, opts);
    }
  }

  return fetchAssetNetwork(absolute, key, docId, opts);
}

async function revalidateAsset(absolute, entry, opts) {
  const key = entry.key;
  const docId = opts.docId || null;
  if (!entry.etag && !entry.lastModified) {
    return fetchAssetNetwork(absolute, key, docId, opts);
  }

  const pending = revalidations.get(key);
  if (pending) return pending;

  const task = (async () => {
    try {
      const headers = assetHeaders(absolute, opts.referer, opts.dest);
      if (entry.etag) headers['if-none-match'] = entry.etag;
      if (entry.lastModified) headers['if-modified-since'] = entry.lastModified;
      const res = await request(absolute, { method: 'GET', headers });

      if (res.status === 304) {
        stats.hits++;
        stats.revalidated++;
        const policy = parseCachePolicy(res.headers);
        entry.etag = policy.etag || entry.etag;
        entry.lastModified = policy.lastModified || entry.lastModified;
        entry.expiresAt = policy.expiresAt;
        entry.noStore = entry.noStore || policy.noStore;
        entry.used = now();
        if (docId) { entry.refs.add(docId); addDocRef(docId, key); }
        return assetResult(absolute, entry);
      }
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`HTTP ${res.status} for ${absolute}`);
      }
      return storeAssetResponse(absolute, key, res, docId, opts);
    } finally {
      revalidations.delete(key);
    }
  })();

  revalidations.set(key, task);
  return task;
}

async function fetchAssetNetwork(absolute, key, docId, opts) {
  stats.misses++;
  const res = await request(absolute, {
    method: 'GET',
    headers: assetHeaders(absolute, opts.referer, opts.dest)
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`HTTP ${res.status} for ${absolute}`);
  }
  return storeAssetResponse(absolute, key, res, docId, opts);
}

function storeAssetResponse(absolute, key, res, docId, opts) {
  const mime = sniffMime(absolute, res.headers.get('content-type'), res.body);
  if (res.body.byteLength > MAX_ASSET_BYTES) {
    return { url: absolute, blobUrl: absolute, mime, size: res.body.byteLength, direct: true, key };
  }

  stats.fetched++;
  stats.bytes += res.body.byteLength;

  const policy = parseCachePolicy(res.headers);
  const entry = {
    key,
    blobUrl: blobUrlFor(res.body, mime),
    mime,
    size: res.body.byteLength,
    refs: new Set(docId ? [docId] : []),
    created: now(),
    used: now(),
    etag: policy.etag,
    lastModified: policy.lastModified,
    expiresAt: policy.expiresAt,
    noStore: policy.noStore
  };
  assets.set(key, entry);
  if (docId) addDocRef(docId, key);

  if (!policy.noStore && cacheableMime(mime) &&
      res.body.byteLength < 8 * 1024 * 1024 && !opts.noStore) {
    idbPut({
      url: key,
      mime,
      bytes: res.body.buffer.slice(0),
      ts: now(),
      etag: policy.etag,
      lastModified: policy.lastModified,
      expiresAt: policy.expiresAt,
      noStore: policy.noStore
    })
      .then(idbTrim)
      .catch(() => {});
  }

  return assetResult(absolute, entry);
}

function assetHeaders(url, referer, dest) {
  const u = new URL(url);
  const headers = {
    'user-agent': config.userAgent,
    'accept': '*/*',
    'accept-language': 'en-US,en;q=0.9',
    'accept-encoding': 'gzip, deflate',
    'referer': referer || `${u.protocol}//${u.host}/`,
    'sec-fetch-site': 'cross-site',
    'sec-fetch-mode': 'no-cors',
    'sec-fetch-dest': dest || 'empty'
  };
  if (dest === 'script') headers.accept = '*/*';
  else if (dest === 'style') headers.accept = 'text/css,*/*;q=0.1';
  else if (dest === 'image') headers.accept = 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8';
  else if (dest === 'font') headers.accept = 'font/woff2,font/woff,*/*;q=0.8';
  return headers;
}

function clearCache() {
  assets.clear();
  for (const set of docRefs.values()) set.clear();
  idbClear().catch(() => {});
  stats.hits = 0;
  stats.misses = 0;
  stats.fetched = 0;
  stats.revalidated = 0;
  stats.bytes = 0;
}

/* ============================================================
   URL helpers
   ============================================================ */

const NON_FETCH = /^(?:#|data:|blob:|javascript:|about:|mailto:|tel:|sms:|magnet:|intent:|chrome:|os:)/i;
const TRANSPARENT_GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

function isNonFetchable(value) {
  return !value || NON_FETCH.test(String(value).trim());
}

function resolveUrl(raw, base) {
  const value = String(raw == null ? '' : raw).trim();
  if (!value) return '';
  if (NON_FETCH.test(value)) return value;
  try { return new URL(value, base).href; } catch { return value; }
}

function originOf(url) {
  try { return new URL(url).origin; } catch { return 'null'; }
}

function decodeEntities(text) {
  return String(text)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

/* ============================================================
   HTML tag parser / serializer
   ============================================================ */

const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'noembed', 'noframes', 'plaintext']);

function parseTag(html, start) {
  const len = html.length;
  let i = start + 1;
  const nameStart = i;
  while (i < len && !/[\s/>]/.test(html[i])) i++;
  const name = html.slice(nameStart, i).toLowerCase();
  const attrs = [];
  let selfClosing = false;

  for (;;) {
    while (i < len && /\s/.test(html[i])) i++;
    if (i >= len) break;
    if (html[i] === '>') { i++; break; }
    if (html[i] === '/' && html[i + 1] === '>') { selfClosing = true; i += 2; break; }
    if (html[i] === '/') { i++; continue; }

    const attrStart = i;
    while (i < len && !/[\s=/>]/.test(html[i])) i++;
    const attrName = html.slice(attrStart, i);
    if (!attrName) { i++; continue; }

    let value = null;
    let quote = '';
    let j = i;
    while (j < len && /\s/.test(html[j])) j++;
    if (html[j] === '=') {
      j++;
      while (j < len && /\s/.test(html[j])) j++;
      if (html[j] === '"' || html[j] === "'") {
        quote = html[j];
        const vStart = j + 1;
        const vEnd = html.indexOf(quote, vStart);
        if (vEnd < 0) { value = html.slice(vStart); i = len; }
        else { value = html.slice(vStart, vEnd); i = vEnd + 1; }
      } else {
        const vStart = j;
        while (j < len && !/[\s>]/.test(html[j])) j++;
        value = html.slice(vStart, j);
        i = j;
      }
    } else {
      i = j;
    }
    attrs.push({ name: attrName, lower: attrName.toLowerCase(), value, quote });
  }

  return { name, attrs, selfClosing, end: i };
}

function serializeTag(tag) {
  let out = `<${tag.name}`;
  for (const attr of tag.attrs) {
    if (attr.value == null) { out += ` ${attr.name}`; continue; }
    const quote = attr.quote || '"';
    const escaped = String(attr.value).split(quote).join(quote === '"' ? '&quot;' : '&#39;');
    out += ` ${attr.name}=${quote}${escaped}${quote}`;
  }
  return out + (tag.selfClosing ? ' />' : '>');
}

function getAttr(tag, name) {
  const found = tag.attrs.find((a) => a.lower === name);
  return found ? found.value : null;
}

function hasAttr(tag, name) {
  return tag.attrs.some((a) => a.lower === name);
}

function setAttr(tag, name, value) {
  const found = tag.attrs.find((a) => a.lower === name);
  if (found) { found.value = value; found.quote = found.quote || '"'; return; }
  tag.attrs.push({ name, lower: name.toLowerCase(), value, quote: '"' });
}

function delAttr(tag, name) {
  tag.attrs = tag.attrs.filter((a) => a.lower !== name);
}

/* ============================================================
   CSS rewriter
   ============================================================ */

function rewriteCss(css, base, ctx) {
  let out = '';
  let i = 0;
  const len = css.length;

  while (i < len) {
    if (css[i] === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      const e = end < 0 ? len : end + 2;
      out += css.slice(i, e);
      i = e;
      continue;
    }

    if (css[i] === '@' && css.slice(i, i + 7).toLowerCase() === '@import') {
      const semi = css.indexOf(';', i);
      const end = semi < 0 ? len : semi + 1;
      const rule = css.slice(i, end);
      let match = /^@import\s+url\(\s*(['"]?)([^'")]+)\1\s*\)/i.exec(rule);
      let raw = '';
      let prefix = '';
      let suffix = '';
      if (match) {
        raw = match[2];
        prefix = '@import url("';
        suffix = '")' + rule.slice(match[0].length);
      } else {
        match = /^@import\s+(['"])([^'"]+)\1/i.exec(rule);
        if (match) {
          raw = match[2];
          prefix = '@import "';
          suffix = '"' + rule.slice(match[0].length);
        }
      }
      if (raw) {
        const url = resolveUrl(raw, base);
        const token = isNonFetchable(url) ? raw : ctx.token({ kind: 'stylesheet', url });
        out += prefix + token + suffix;
      } else {
        out += rule;
      }
      i = end;
      continue;
    }

    const isUrl = (css[i] === 'u' || css[i] === 'U') &&
      css.slice(i, i + 4).toLowerCase() === 'url(' &&
      (i === 0 || /[^a-z0-9_-]/i.test(css[i - 1]));
    if (isUrl) {
      let j = i + 4;
      while (j < len && /\s/.test(css[j])) j++;
      let quote = '';
      if (css[j] === '"' || css[j] === "'") { quote = css[j]; j++; }
      const start = j;
      while (j < len) {
        if (quote) { if (css[j] === quote) break; }
        else if (css[j] === ')') break;
        if (css[j] === '\\') j++;
        j++;
      }
      const raw = css.slice(start, j);
      let k = j;
      if (quote && css[k] === quote) k++;
      while (k < len && /\s/.test(css[k])) k++;
      if (css[k] === ')') k++;
      const abs = resolveUrl(raw, base);
      if (isNonFetchable(abs)) {
        out += css.slice(i, k);
      } else {
        const dest = /\.(woff2?|ttf|otf|eot)(?:[?#]|$)/i.test(abs) ? 'font' : 'image';
        out += `url("${ctx.token({ kind: 'asset', url: abs, dest })}")`;
      }
      i = k;
      continue;
    }

    out += css[i++];
  }
  return out;
}

/* ============================================================
   HTML rewriter
   ============================================================ */

const inflight = new Map();

function newContext(url, docId, depth) {
  return {
    id: Math.random().toString(36).slice(2, 8),
    seq: 0,
    url,
    docId,
    depth,
    pending: new Map(),
    resolved: new Map(),
    favicon: null,
    title: '',
    errors: 0,
    token(item) {
      const token = `__os_asset_${this.id}_${this.seq++}__`;
      this.pending.set(token, item);
      return token;
    }
  };
}

function findBase(html, url) {
  const match = /<base\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(html);
  if (!match) return url;
  const raw = match[1] ?? match[2] ?? match[3] ?? '';
  return resolveUrl(decodeEntities(raw), url) || url;
}

function rewriteSrcset(value, base) {
  return String(value).split(',').map((part) => {
    const trimmed = part.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('data:')) return trimmed;
    const space = trimmed.search(/\s/);
    const url = space < 0 ? trimmed : trimmed.slice(0, space);
    const descriptor = space < 0 ? '' : trimmed.slice(space);
    const abs = resolveUrl(url, base);
    return isNonFetchable(abs) ? trimmed : abs + descriptor;
  }).filter(Boolean).join(', ');
}

function rewriteSrcsetTokens(value, base, ctx) {
  return String(value).split(',').map((part) => {
    const trimmed = part.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('data:')) return trimmed;
    const space = trimmed.search(/\s/);
    const url = space < 0 ? trimmed : trimmed.slice(0, space);
    const descriptor = space < 0 ? '' : trimmed.slice(space);
    const abs = resolveUrl(url, base);
    if (isNonFetchable(abs)) return trimmed;
    return ctx.token({ kind: 'asset', url: abs, dest: 'image' }) + descriptor;
  }).filter(Boolean).join(', ');
}

function handleStartTag(tag, ctx, base) {
  const name = tag.name;
  const get = (n) => getAttr(tag, n);
  const set = (n, v) => setAttr(tag, n, v);
  const del = (n) => delAttr(tag, n);

  if (name === 'meta') {
    const equiv = (get('http-equiv') || '').toLowerCase();
    if (equiv === 'content-security-policy' || equiv === 'content-security-policy-report-only' ||
        equiv === 'x-frame-options' || equiv === 'origin-trial') {
      return '';
    }
    if (equiv === 'refresh') {
      const content = get('content') || '';
      const match = /^\s*(\d+(?:\.\d+)?)\s*;\s*url\s*=\s*(['"]?)(.*?)\2\s*$/i.exec(content);
      if (match) {
        set('content', match[1]);
        set('data-os-refresh', `${match[1]}|${resolveUrl(match[3], base)}`);
      }
    }
    return serializeTag(tag);
  }

  if (name === 'base') return '';

  if (name === 'link') {
    const rel = (get('rel') || '').toLowerCase();
    if (rel.includes('preconnect') || rel.includes('dns-prefetch')) return '';
    const href = get('href');
    if (!href) return serializeTag(tag);
    if (rel.includes('stylesheet')) {
      set('href', ctx.token({ kind: 'stylesheet', url: resolveUrl(href, base) }));
      del('integrity');
      del('crossorigin');
      return serializeTag(tag);
    }
    if (rel.includes('icon')) {
      const abs = resolveUrl(href, base);
      ctx.favicon = abs;
      set('href', ctx.token({ kind: 'asset', url: abs, dest: 'image' }));
      return serializeTag(tag);
    }
    if (rel.includes('manifest')) {
      set('href', ctx.token({ kind: 'asset', url: resolveUrl(href, base), dest: 'empty' }));
      return serializeTag(tag);
    }
    if (rel.includes('preload') || rel.includes('modulepreload')) {
      const as = (get('as') || '').toLowerCase();
      set('href', ctx.token({ kind: 'asset', url: resolveUrl(href, base), dest: as || 'empty' }));
      return serializeTag(tag);
    }
    return serializeTag(tag);
  }

  if (name === 'script') {
    const src = get('src');
    if (src) {
      set('src', ctx.token({ kind: 'asset', url: resolveUrl(src, base), dest: 'script' }));
      del('integrity');
      del('crossorigin');
    }
    return serializeTag(tag);
  }

  if (name === 'style') {
    // content is handled by the raw-text branch
    return serializeTag(tag);
  }

  if (name === 'img' || (name === 'input' && (get('type') || '').toLowerCase() === 'image')) {
    const src = get('src');
    if (src && !isNonFetchable(resolveUrl(src, base))) {
      set('data-os-src', resolveUrl(src, base));
      set('src', TRANSPARENT_GIF);
    }
    const srcset = get('srcset');
    if (srcset) {
      set('data-os-srcset', rewriteSrcset(srcset, base));
      del('srcset');
    }
    return serializeTag(tag);
  }

  if (name === 'source') {
    const srcset = get('srcset');
    if (srcset) {
      set('data-os-srcset', rewriteSrcset(srcset, base));
      del('srcset');
    }
    const src = get('src');
    if (src) {
      set('data-os-media', resolveUrl(src, base));
      set('src', resolveUrl(src, base));
    }
    return serializeTag(tag);
  }

  if (name === 'video') {
    const poster = get('poster');
    if (poster && !isNonFetchable(resolveUrl(poster, base))) {
      set('data-os-poster', resolveUrl(poster, base));
      set('poster', TRANSPARENT_GIF);
    }
    const src = get('src');
    if (src) {
      set('data-os-media', resolveUrl(src, base));
      set('src', resolveUrl(src, base));
    }
    return serializeTag(tag);
  }

  if (name === 'audio' || name === 'track') {
    const src = get('src');
    if (src) {
      set('data-os-media', resolveUrl(src, base));
      set('src', resolveUrl(src, base));
    }
    return serializeTag(tag);
  }

  if (name === 'iframe' || name === 'frame') {
    const src = get('src');
    if (src && !/^(about:|javascript:|data:)/i.test(src)) {
      set('data-os-frame', resolveUrl(src, base));
      set('src', 'about:blank');
    }
    return serializeTag(tag);
  }

  if (name === 'embed') {
    const src = get('src');
    if (src && !isNonFetchable(resolveUrl(src, base))) {
      set('data-os-src', resolveUrl(src, base));
      del('src');
    }
    return serializeTag(tag);
  }

  if (name === 'object') {
    const data = get('data');
    if (data && !isNonFetchable(resolveUrl(data, base))) {
      set('data-os-src', resolveUrl(data, base));
      del('data');
    }
    return serializeTag(tag);
  }

  if (name === 'a' || name === 'area') {
    const href = get('href');
    if (href != null && !/^javascript:/i.test(href)) {
      const abs = resolveUrl(href, base);
      set('data-os-href', abs);
      set('href', abs.startsWith('#') ? abs : '#');
    }
    return serializeTag(tag);
  }

  if (name === 'form') {
    const action = get('action');
    if (action) {
      set('data-os-action', resolveUrl(action, base));
      set('action', '#');
    }
    return serializeTag(tag);
  }

  if (name === 'button' || name === 'input') {
    const action = get('formaction');
    if (action) {
      set('data-os-formaction', resolveUrl(action, base));
      del('formaction');
    }
    return serializeTag(tag);
  }

  if (name === 'body' || name === 'table' || name === 'td' || name === 'th') {
    const bg = get('background');
    if (bg && !isNonFetchable(resolveUrl(bg, base))) {
      set('data-os-src', resolveUrl(bg, base));
      del('background');
    }
    return serializeTag(tag);
  }

  if (name === 'use' || name === 'image') {
    const href = get('href') ?? get('xlink:href');
    if (href && !href.startsWith('#')) {
      const abs = resolveUrl(href, base);
      set('data-os-src', abs);
      set('href', '');
      del('xlink:href');
    }
    return serializeTag(tag);
  }

  return serializeTag(tag);
}

function scanHtml(html, ctx, base) {
  let out = '';
  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt < 0) { out += html.slice(i); break; }
    out += html.slice(i, lt);

    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      const e = end < 0 ? len : end + 3;
      out += html.slice(lt, e);
      i = e;
      continue;
    }

    if (html[lt + 1] === '!' || html[lt + 1] === '?') {
      const end = html.indexOf('>', lt + 2);
      const e = end < 0 ? len : end + 1;
      out += html.slice(lt, e);
      i = e;
      continue;
    }

    if (html[lt + 1] === '/') {
      const end = html.indexOf('>', lt + 2);
      const e = end < 0 ? len : end + 1;
      out += html.slice(lt, e);
      i = e;
      continue;
    }

    if (lt + 1 >= len || !/[a-zA-Z]/.test(html[lt + 1])) {
      out += '<';
      i = lt + 1;
      continue;
    }

    const tag = parseTag(html, lt);
    if (!tag.name) { out += html.slice(lt, tag.end); i = tag.end; continue; }

    const rewritten = handleStartTag(tag, ctx, base);

    if (RAW_TEXT.has(tag.name)) {
      const closeRe = new RegExp(`</${tag.name}\\s*>`, 'i');
      const rest = html.slice(tag.end);
      const match = closeRe.exec(rest);
      const contentEnd = match ? tag.end + match.index : len;
      const content = html.slice(tag.end, contentEnd);
      const after = match ? contentEnd + match[0].length : len;
      let newContent = content;
      if (tag.name === 'style') {
        const styleBase = resolveUrl(getAttr(tag, 'data-os-base') || '', base) || base;
        newContent = rewriteCss(content, styleBase, ctx);
      } else if (tag.name === 'title') {
        ctx.title = decodeEntities(content).replace(/\s+/g, ' ').trim();
      }
      out += rewritten + newContent + (match ? match[0] : '');
      i = after;
      continue;
    }

    out += rewritten;
    i = tag.end;
  }

  return out;
}

/* ============================================================
   Pending asset resolution
   ============================================================ */

function limitConcurrency(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve().then(fn).then(resolve, reject).finally(() => {
      active--;
      next();
    });
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    next();
  });
}

const assetLimit = limitConcurrency(ASSET_CONCURRENCY);

async function loadStylesheet(url, ctx, depth = 0) {
  const key = cacheKey(url);
  const cached = assets.get(key);
  if (cached && isFresh(cached)) {
    if (ctx.docId) { cached.refs.add(ctx.docId); addDocRef(ctx.docId, key); }
    return cached.blobUrl;
  }
  if (inflight.has(key)) return inflight.get(key);

  const task = (async () => {
    const res = await request(url, { headers: assetHeaders(url, ctx.url, 'style') });
    const contentType = res.headers.get('content-type') || '';
    const text = decodeText(res.body, contentType);
    const child = newContext(res.url, ctx.docId, depth);
    const css = rewriteCss(text, res.url, child);
    if (depth < 4) await resolvePending(child);
    const finalCss = substituteTokens(css, child.resolved);
    const blobUrl = blobUrlFor(te.encode(finalCss), 'text/css; charset=utf-8');
    const policy = parseCachePolicy(res.headers);
    const entry = {
      key,
      blobUrl,
      mime: 'text/css; charset=utf-8',
      size: finalCss.length,
      refs: new Set(ctx.docId ? [ctx.docId] : []),
      created: now(),
      used: now(),
      etag: policy.etag,
      lastModified: policy.lastModified,
      expiresAt: policy.expiresAt,
      noStore: policy.noStore
    };
    assets.set(key, entry);
    if (ctx.docId) addDocRef(ctx.docId, key);
    return blobUrl;
  })().finally(() => inflight.delete(key));

  inflight.set(key, task);
  return task;
}

async function resolvePending(ctx) {
  const items = [...ctx.pending.entries()];
  if (!items.length) return;

  const deadline = now() + ASSET_DEADLINE;
  await Promise.all(items.map(([token, item]) => assetLimit(async () => {
    const remaining = deadline - now();
    if (remaining <= 0) {
      ctx.resolved.set(token, item.url);
      return;
    }
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), remaining);
    });
    const work = (async () => {
      try {
        if (item.kind === 'stylesheet') {
          return await loadStylesheet(item.url, ctx, (ctx.depth || 0) + 1);
        }
        const asset = await fetchAsset(item.url, {
          docId: ctx.docId,
          base: ctx.url,
          referer: ctx.url,
          dest: item.dest
        });
        return asset.blobUrl || item.url;
      } catch (err) {
        ctx.errors++;
        return item.url;
      }
    })();
    const result = await Promise.race([work, timeout]);
    clearTimeout(timer);
    ctx.resolved.set(token, result || item.url);
  })));
}

function substituteTokens(text, resolved) {
  if (!resolved.size) return text;
  return text.replace(/__os_asset_[a-z0-9]+_\d+__/g, (token) => resolved.get(token) || token);
}

/* ============================================================
   Document rewriting
   ============================================================ */

function injectBootstrap(html, cfg) {
  if (!bootstrapSource) return html;
  const json = JSON.stringify(cfg)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const payload =
    `<script id="__os_cfg" type="application/json">${json}</script>` +
    `<script data-os-bootstrap>${bootstrapSource}</script>`;

  const head = /<head\b[^>]*>/i.exec(html);
  if (head) {
    const at = head.index + head[0].length;
    return html.slice(0, at) + payload + html.slice(at);
  }
  const root = /<html\b[^>]*>/i.exec(html);
  if (root) {
    const at = root.index + root[0].length;
    return html.slice(0, at) + payload + html.slice(at);
  }
  const doctype = /<!doctype[^>]*>/i.exec(html);
  if (doctype) {
    const at = doctype.index + doctype[0].length;
    return html.slice(0, at) + payload + html.slice(at);
  }
  return payload + html;
}

async function rewriteDocument(html, url, docId, tabId, depth) {
  const base = findBase(html, url);
  const ctx = newContext(url, docId, depth);
  let output = scanHtml(html, ctx, base);
  await resolvePending(ctx);
  output = substituteTokens(output, ctx.resolved);

  const cfg = {
    v: VERSION,
    url,
    base,
    site: originOf(url),
    origin: ORIGIN,
    doc: docId,
    tab: tabId,
    depth,
    title: ctx.title,
    flags: {
      blockWebRTC: config.blockWebRTC,
      proxyMedia: config.proxyMedia
    }
  };

  output = injectBootstrap(output, cfg);
  return { html: output, favicon: ctx.favicon, title: ctx.title, errors: ctx.errors, base };
}

/* ============================================================
   WebSocket tunnelling
   ============================================================ */

function wsFrame(opcode, payload) {
  const len = payload.length;
  const extra = len < 126 ? 0 : len < 65536 ? 2 : 8;
  const headerLen = 2 + extra + 4;
  const out = new Uint8Array(headerLen + len);
  out[0] = 0x80 | opcode;
  let off = 2;
  if (len < 126) {
    out[1] = 0x80 | len;
  } else if (len < 65536) {
    out[1] = 0x80 | 126;
    new DataView(out.buffer).setUint16(2, len);
    off = 4;
  } else {
    out[1] = 0x80 | 127;
    new DataView(out.buffer).setBigUint64(2, BigInt(len));
    off = 10;
  }
  const mask = crypto.getRandomValues(new Uint8Array(4));
  out.set(mask, off);
  for (let i = 0; i < len; i++) out[off + 4 + i] = payload[i] ^ mask[i & 3];
  return out;
}

async function readWsFrame(reader) {
  const head = await reader.exact(2);
  const fin = (head[0] & 0x80) !== 0;
  const opcode = head[0] & 0x0f;
  const masked = (head[1] & 0x80) !== 0;
  let len = head[1] & 0x7f;
  if (len === 126) {
    const b = await reader.exact(2);
    len = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint16(0);
  } else if (len === 127) {
    const b = await reader.exact(8);
    len = Number(new DataView(b.buffer, b.byteOffset, b.byteLength).getBigUint64(0));
  }
  if (len > MAX_ASSET_BYTES) throw new Error('WebSocket frame is too large');
  let mask = null;
  if (masked) mask = await reader.exact(4);
  const payload = await reader.exact(len);
  if (mask) {
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
  }
  return { fin, opcode, payload };
}

class WispWebSocket {
  constructor(tabId, id, url) {
    this.tabId = tabId;
    this.id = id;
    this.url = url;
    this.stream = null;
    this.reader = null;
    this.open = false;
    this.closed = false;
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.native = null;
  }

  emit(event, data, extra) {
    emit({ t: 'ws-event', tabId: this.tabId, wsId: this.id, event, data, ...(extra || {}) },
      data instanceof ArrayBuffer ? [data] : []);
  }

  async openWisp() {
    const u = new URL(this.url);
    if (u.protocol !== 'ws:') throw new Error('TLS WebSockets need the relay or the native fallback');
    const client = await ensureWisp();
    const port = Number(u.port) || 80;
    const stream = client.createStream(u.hostname, port);
    const reader = new StreamReader(stream);
    this.stream = stream;
    this.reader = reader;

    const key = b64(crypto.getRandomValues(new Uint8Array(16)));
    const protocol = this.protocols && this.protocols.length
      ? `Sec-WebSocket-Protocol: ${this.protocols.join(', ')}\r\n`
      : '';
    const request =
      `GET ${u.pathname || '/'}${u.search} HTTP/1.1\r\n` +
      `Host: ${u.host}\r\n` +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Key: ${key}\r\n` +
      'Sec-WebSocket-Version: 13\r\n' +
      protocol +
      '\r\n';
    stream.send(te.encode(request));

    const rawHead = await reader.head();
    const parsed = parseResponseHead(rawHead);
    if (parsed.status !== 101) throw new Error(`WebSocket upgrade failed (HTTP ${parsed.status})`);

    this.open = true;
    this.emit('open', null, {
      protocol: parsed.headers.get('sec-websocket-protocol') || ''
    });
    this._pump();
  }

  async _pump() {
    try {
      for (;;) {
        const frame = await readWsFrame(this.reader);
        if (frame.opcode === 0x8) {
          this.emit('close', null, { code: 1000, reason: 'remote close' });
          this.close();
          return;
        }
        if (frame.opcode === 0x9) {
          this.stream?.send(wsFrame(0xA, frame.payload));
          continue;
        }
        if (frame.opcode === 0xA) continue;
        if (frame.opcode === 0x0) {
          this.fragments.push(frame.payload);
          if (!frame.fin) continue;
          const joined = concat(this.fragments);
          const opcode = this.fragmentOpcode;
          this.fragments = [];
          this._deliver(opcode, joined);
          continue;
        }
        if (!frame.fin) {
          this.fragmentOpcode = frame.opcode;
          this.fragments = [frame.payload];
          continue;
        }
        this._deliver(frame.opcode, frame.payload);
      }
    } catch (err) {
      if (!this.closed) {
        this.emit('error', String(err.message || err));
        this.close();
      }
    }
  }

  _deliver(opcode, payload) {
    if (opcode === 0x1) {
      this.emit('message', td.decode(payload));
    } else {
      const copy = payload.slice();
      this.emit('message', copy.buffer, { binary: true });
    }
  }

  openNative() {
    const ws = new WebSocket(this.url, this.protocols && this.protocols.length ? this.protocols : undefined);
    ws.binaryType = 'arraybuffer';
    this.native = ws;
    ws.onopen = () => {
      this.open = true;
      this.emit('open', null, { protocol: ws.protocol || '' });
    };
    ws.onmessage = (event) => {
      if (typeof event.data === 'string') this.emit('message', event.data);
      else {
        const buf = event.data.slice(0);
        this.emit('message', buf, { binary: true });
      }
    };
    ws.onerror = () => this.emit('error', 'WebSocket error');
    ws.onclose = (event) => {
      this.closed = true;
      this.emit('close', null, { code: event.code || 1006, reason: event.reason || '' });
    };
  }

  send(data) {
    if (!this.open) return;
    const payload = typeof data === 'string' ? te.encode(data) : toBytes(data);
    const opcode = typeof data === 'string' ? 0x1 : 0x2;
    if (this.native) { this.native.send(data); return; }
    this.stream?.send(wsFrame(opcode, payload));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    if (this.native) {
      try { this.native.close(code, reason); } catch { /* ignore */ }
    } else if (this.stream) {
      try {
        const reasonBytes = te.encode(String(reason).slice(0, 120));
        const payload = new Uint8Array(2 + reasonBytes.length);
        new DataView(payload.buffer).setUint16(0, code);
        payload.set(reasonBytes, 2);
        this.stream.send(wsFrame(0x8, payload));
      } catch { /* ignore */ }
      try { this.stream.close(); } catch { /* ignore */ }
    }
  }
}

/* ============================================================
   Tab state
   ============================================================ */

let docSeq = 0;
let wsSeq = 0;

function tabState(tabId) {
  let tab = tabs.get(tabId);
  if (!tab) {
    tab = {
      id: tabId,
      currentDocId: null,
      docs: new Set(),
      lastUrl: '',
      abort: null,
      sockets: new Map(),
      loading: false
    };
    tabs.set(tabId, tab);
  }
  return tab;
}

function emitProgress(tabId, phase, loaded, total) {
  emit({ t: 'progress', tabId, phase, loaded, total });
}

function classifyError(err) {
  const message = String(err && err.message ? err.message : err).toLowerCase();
  if (message.includes('timeout')) return 'timeout';
  if (message.includes('redirect')) return 'redirect';
  if (message.includes('cannot decode')) return 'encoding';
  if (message.includes('https')) return 'tls';
  if (message.includes('wisp')) return 'relay';
  if (message.includes('relay')) return 'relay';
  if (message.includes('refused')) return 'refused';
  if (message.includes('closed')) return 'network';
  if (message.includes('too large')) return 'size';
  return 'network';
}

function friendlyError(code, message) {
  switch (code) {
    case 'timeout': return 'The site took too long to respond.';
    case 'redirect': return 'The site redirected too many times.';
    case 'relay': return 'The proxy relay could not be reached. Check the relay URL in Browser settings.';
    case 'refused': return 'The connection was refused by the server.';
    case 'encoding': return 'The response used an encoding this browser cannot decode.';
    case 'size': return 'The response was too large to render.';
    case 'tls': return 'HTTPS needs an HTTP relay. WISP raw streams cannot terminate TLS.';
    default: return message || 'The page could not be loaded.';
  }
}

/* ============================================================
   Document loading
   ============================================================ */

const BLOCKED_RESPONSE_HEADERS = new Set([
  'content-encoding', 'content-length', 'transfer-encoding', 'connection',
  'set-cookie', 'set-cookie2', 'strict-transport-security', 'alt-svc',
  'content-security-policy', 'content-security-policy-report-only',
  'x-frame-options', 'cross-origin-opener-policy', 'cross-origin-embedder-policy',
  'cross-origin-resource-policy', 'clear-site-data', 'report-to', 'nel',
  'permissions-policy', 'expect-ct', 'public-key-pins'
]);

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function wrapNonHtml(mime, blobUrl, url) {
  const type = (mime || '').split(';')[0].trim().toLowerCase();
  const shell = (inner, extraStyle = '') =>
    `<!doctype html><html><head><meta charset="utf-8"><style>` +
    `html,body{margin:0;height:100%;background:#1b1b1b;color:#eee;font:14px/1.5 system-ui,sans-serif}` +
    `body{display:flex;align-items:center;justify-content:center;overflow:auto}` +
    `img,video{max-width:100%;max-height:100%;object-fit:contain}` +
    `pre{max-width:100%;white-space:pre-wrap;word-break:break-word;padding:24px;margin:0}` +
    `iframe{border:0;width:100%;height:100%}` + extraStyle +
    `</style></head><body>${inner}</body></html>`;

  if (type.startsWith('image/')) return shell(`<img src="${blobUrl}" alt="">`);
  if (type.startsWith('video/')) return shell(`<video src="${blobUrl}" controls autoplay></video>`);
  if (type.startsWith('audio/')) return shell(`<audio src="${blobUrl}" controls autoplay></audio>`);
  if (type === 'application/pdf') return shell(`<iframe src="${blobUrl}" title="PDF"></iframe>`);
  if (type.startsWith('text/plain')) {
    return shell(`<pre>${escapeHtml('')}</pre>`);
  }
  return shell(
    `<div style="padding:24px;text-align:center">` +
    `<div style="opacity:.7;margin-bottom:8px">This file can’t be displayed here.</div>` +
    `<div style="font-weight:600;margin-bottom:16px">${escapeHtml(url)}</div>` +
    `<a href="${blobUrl}" download style="color:#7cb8ff">Download the file</a></div>`
  );
}

async function loadDocument(tabId, url, opts = {}) {
  const tab = tabState(tabId);
  const child = !!opts.child;
  if (!child && tab.abort) {
    try { tab.abort.abort(); } catch { /* ignore */ }
  }
  const abort = new AbortController();
  if (!child) {
    tab.abort = abort;
    tab.loading = true;
    tab.lastUrl = url;
  }

  const docId = `${tabId}#${++docSeq}`;
  const started = now();
  const method = opts.method || 'GET';

  emitProgress(tabId, 'connect', 0, 0);

  try {
    const headers = headersFor(url, {
      'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'sec-fetch-dest': 'document',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-site': opts.site || 'none',
      'upgrade-insecure-requests': '1',
      'cache-control': opts.reload ? 'no-cache' : 'max-age=0',
      ...(opts.headers || {})
    });
    if (opts.referer) headers.referer = opts.referer;
    if (opts.origin) headers.origin = opts.origin;

    const res = await request(url, {
      method,
      body: opts.body || null,
      headers,
      signal: abort.signal
    });
    if (abort.signal.aborted) throw new Error('aborted');
    emitProgress(tabId, 'response', 0, 0);

    const contentType = res.headers.get('content-type') || '';
    const mime = sniffMime(res.url, contentType, res.body);
    const type = mime.split(';')[0].trim().toLowerCase();

    let html;
    let title = '';
    let favicon = null;
    let assetCount = 0;

    if (type === 'text/html' || type === 'application/xhtml+xml' || type === '') {
      const source = decodeText(res.body, contentType);
      emitProgress(tabId, 'rewrite', 0, 0);
      const result = await rewriteDocument(source, res.url, docId, tabId, opts.depth || 0);
      html = result.html;
      title = result.title;
      favicon = result.favicon;
      assetCount = result.errors;
    } else if (type === 'text/plain') {
      const text = decodeText(res.body, contentType);
      html = `<!doctype html><html><head><meta charset="utf-8"><style>` +
        `html,body{margin:0;background:#fff;color:#111}pre{margin:0;padding:16px;white-space:pre-wrap;` +
        `word-break:break-word;font:13px/1.55 ui-monospace,Consolas,monospace}</style></head>` +
        `<body><pre>${escapeHtml(text)}</pre></body></html>`;
      title = res.url.split('/').pop() || res.url;
    } else {
      const rawBlob = blobUrlFor(res.body, mime);
      html = wrapNonHtml(mime, rawBlob, res.url);
      title = decodeURIComponent(res.url.split('/').pop() || res.url);
      setTimeout(() => { try { URL.revokeObjectURL(rawBlob); } catch { /* ignore */ } }, 60000);
    }

    if (abort.signal.aborted) throw new Error('aborted');
    emitProgress(tabId, 'finalize', 0, 0);

    const blobUrl = blobUrlFor(te.encode(html), 'text/html; charset=utf-8');
    documents.set(docId, { blobUrl, url: res.url, tabId });
    tab.docs.add(docId);

    if (!child) {
      const previous = tab.currentDocId;
      tab.currentDocId = docId;
      if (previous && previous !== docId) releaseDocument(previous);
    }

    if (!favicon && !child) {
      // The favicon is decorative; never hold the document hostage to it.
      const pendingDoc = docId;
      const pendingUrl = res.url;
      void guessFavicon(pendingUrl).then((icon) => {
        if (!icon) return;
        if (tabs.get(tabId)?.currentDocId !== pendingDoc) return;
        emit({ t: 'favicon', tabId, docId: pendingDoc, favicon: icon });
      }).catch(() => {});
    }
    if (!child) {
      tab.lastUrl = res.url;
      tab.loading = false;
    }

    const result = {
      t: 'document',
      tabId,
      docId,
      url: res.url,
      blobUrl,
      title: title || new URL(res.url).hostname,
      favicon,
      secure: res.url.startsWith('https:'),
      status: res.status,
      transport: res.transport || 'direct',
      elapsed: now() - started,
      assets: assetCount,
      token: opts.token || null,
      child
    };
    return result;
  } catch (err) {
    if (abort.signal.aborted) return null;
    if (!child) tab.loading = false;
    const code = classifyError(err);
    return {
      t: 'error',
      tabId,
      url,
      code,
      message: friendlyError(code, err.message),
      detail: String(err.message || err),
      token: opts.token || null,
      transport: config.wispUrl ? 'wisp' : config.bareUrl ? 'bare' : 'direct'
    };
  } finally {
    if (tab.abort === abort) tab.abort = null;
  }
}

async function guessFavicon(url) {
  try {
    const u = new URL(url);
    const candidate = `${u.origin}/favicon.ico`;
    const key = cacheKey(candidate);
    const cached = assets.get(key);
    if (cached && isFresh(cached)) return cached.blobUrl;
    const res = await request(candidate, {
      headers: assetHeaders(candidate, url, 'image')
    });
    if (res.status !== 200 || !res.body.byteLength) return null;
    const mime = sniffMime(candidate, res.headers.get('content-type'), res.body);
    if (!mime.startsWith('image/')) return null;
    const policy = parseCachePolicy(res.headers);
    const entry = {
      key,
      blobUrl: blobUrlFor(res.body, mime),
      mime,
      size: res.body.byteLength,
      refs: new Set(),
      created: now(),
      used: now(),
      etag: policy.etag,
      lastModified: policy.lastModified,
      expiresAt: policy.expiresAt
    };
    assets.set(key, entry);
    return entry.blobUrl;
  } catch {
    return null;
  }
}

async function navigate(tabId, url, opts = {}) {
  const result = await loadDocument(tabId, url, opts);
  if (result) emit(result);
  return result;
}

/* ============================================================
   IPC handlers
   ============================================================ */

function normalizeHeaders(input) {
  const out = {};
  if (!input) return out;
  if (Array.isArray(input)) {
    for (const pair of input) {
      if (!pair || pair.length < 2) continue;
      const key = String(pair[0]).toLowerCase();
      const value = String(pair[1]);
      out[key] = out[key] ? `${out[key]}, ${value}` : value;
    }
  } else {
    for (const [key, value] of Object.entries(input)) {
      if (value != null) out[String(key).toLowerCase()] = String(value);
    }
  }
  return out;
}

function tabReferer(tabId) {
  const tab = tabs.get(tabId);
  return tab?.lastUrl || '';
}

async function handleFetch(msg) {
  const { tabId, reqId } = msg;
  const tab = tabState(tabId);
  const referer = tab.lastUrl || msg.url;
  try {
    const headers = headersFor(msg.url, {
      'accept': msg.accept || '*/*',
      'sec-fetch-dest': msg.dest || 'empty',
      'sec-fetch-mode': msg.mode || 'cors',
      'sec-fetch-site': msg.site || 'same-origin',
      ...normalizeHeaders(msg.headers)
    });
    if (referer) headers.referer = referer;
    headers.origin = originOf(referer || msg.url);

    const res = await request(msg.url, {
      method: msg.method || 'GET',
      body: msg.body == null ? null : toBytes(msg.body),
      headers,
      signal: tab.abort?.signal
    });

    const outHeaders = [];
    for (const [key, value] of res.headers) {
      if (BLOCKED_RESPONSE_HEADERS.has(key)) continue;
      outHeaders.push([key, value]);
    }

    const body = res.body.byteOffset === 0 && res.body.byteLength === res.body.buffer.byteLength
      ? res.body.buffer
      : res.body.buffer.slice(res.body.byteOffset, res.body.byteOffset + res.body.byteLength);

    emit({
      t: 'fetch-result',
      tabId,
      reqId,
      ok: true,
      status: res.status,
      statusText: res.statusText,
      headers: outHeaders,
      url: res.url,
      body
    }, [body]);
  } catch (err) {
    emit({
      t: 'fetch-result',
      tabId,
      reqId,
      ok: false,
      error: friendlyError(classifyError(err), err.message)
    });
  }
}

async function handleBeacon(msg) {
  const tab = tabs.get(msg.tabId);
  try {
    const headers = headersFor(msg.url, {
      'accept': '*/*',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'no-cors',
      'sec-fetch-site': 'same-origin',
      ...normalizeHeaders(msg.headers)
    });
    if (tab?.lastUrl) headers.referer = tab.lastUrl;
    await request(msg.url, {
      method: 'POST',
      body: msg.body == null ? null : toBytes(msg.body),
      headers
    });
  } catch {
    // Beacons are fire-and-forget by definition.
  }
}

async function handleAsset(msg) {
  const { tabId, reqId } = msg;
  const tab = tabState(tabId);
  try {
    const asset = await fetchAsset(msg.url, {
      docId: tab.currentDocId,
      referer: tab.lastUrl,
      dest: msg.dest || 'image',
      noStore: !!msg.noStore
    });
    emit({
      t: 'asset-result',
      tabId,
      reqId,
      ok: true,
      url: msg.url,
      blobUrl: asset.blobUrl,
      mime: asset.mime
    });
  } catch (err) {
    emit({
      t: 'asset-result',
      tabId,
      reqId,
      ok: false,
      url: msg.url,
      error: String(err.message || err)
    });
  }
}

async function handleSheet(msg) {
  const { tabId, reqId } = msg;
  const tab = tabState(tabId);
  try {
    const absolute = new URL(msg.url, tab.lastUrl || undefined).href;
    const blobUrl = await loadStylesheet(absolute, {
      url: tab.lastUrl || absolute,
      docId: tab.currentDocId,
      depth: 0
    });
    emit({
      t: 'sheet-result',
      tabId,
      reqId,
      ok: true,
      url: absolute,
      blobUrl
    });
  } catch (err) {
    emit({
      t: 'sheet-result',
      tabId,
      reqId,
      ok: false,
      url: msg.url,
      error: String(err.message || err)
    });
  }
}

async function handleFrame(msg) {
  const { tabId, reqId, url, depth } = msg;
  const tab = tabState(tabId);
  try {
    if ((depth || 0) > 3) throw new Error('Frames nested too deeply');
    const result = await loadDocument(tabId, url, {
      depth: (depth || 0) + 1,
      referer: tab.lastUrl,
      child: true
    });
    if (!result || result.t === 'error') throw new Error(result?.message || 'Frame failed');
    emit({
      t: 'frame-result',
      tabId,
      reqId,
      ok: true,
      url: result.url,
      blobUrl: result.blobUrl,
      title: result.title
    });
  } catch (err) {
    emit({ t: 'frame-result', tabId, reqId, ok: false, error: String(err.message || err) });
  }
}

function handleWsOpen(msg) {
  const { tabId, reqId, url, protocols } = msg;
  const tab = tabState(tabId);
  const id = `ws${++wsSeq}`;
  const socket = new WispWebSocket(tabId, id, url);
  socket.protocols = Array.isArray(protocols) ? protocols : [];
  tab.sockets.set(id, socket);

  const start = async () => {
    try {
      const u = new URL(url);
      if (u.protocol === 'ws:' && config.wispUrl) await socket.openWisp();
      else socket.openNative();
      emit({ t: 'ws-open', tabId, reqId, ok: true, wsId: id, protocol: socket.protocols[0] || '' });
    } catch (err) {
      try { socket.openNative(); } catch { /* ignore */ }
      if (socket.native) {
        emit({ t: 'ws-open', tabId, reqId, ok: true, wsId: id, protocol: '' });
      } else {
        tab.sockets.delete(id);
        emit({ t: 'ws-open', tabId, reqId, ok: false, error: String(err.message || err) });
      }
    }
  };
  void start();
}

function handleWsSend(msg) {
  const tab = tabs.get(msg.tabId);
  const socket = tab?.sockets.get(msg.wsId);
  if (!socket) return;
  try { socket.send(msg.data); } catch (err) { socket.emit('error', String(err.message || err)); }
}

function handleWsClose(msg) {
  const tab = tabs.get(msg.tabId);
  const socket = tab?.sockets.get(msg.wsId);
  if (!socket) return;
  socket.close(msg.code || 1000, msg.reason || '');
  tab.sockets.delete(msg.wsId);
}

function releaseTab(tabId) {
  const tab = tabs.get(tabId);
  if (!tab) return;
  try { tab.abort?.abort(); } catch { /* ignore */ }
  for (const socket of tab.sockets.values()) {
    try { socket.close(); } catch { /* ignore */ }
  }
  tab.sockets.clear();
  for (const docId of tab.docs) releaseDocument(docId);
  tab.docs.clear();
  tabs.delete(tabId);
}

/* ============================================================
   Configuration
   ============================================================ */

function deriveEndpoints(raw) {
  let value = String(raw || '').trim();
  if (!value) return { wispUrl: '', bareUrl: '' };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = 'https://' + value;
  let u;
  try { u = new URL(value); } catch { return { wispUrl: '', bareUrl: '' }; }

  const secure = u.protocol === 'wss:' || u.protocol === 'https:';
  const wsProto = secure ? 'wss:' : 'ws:';
  const httpProto = secure ? 'https:' : 'http:';
  const path = u.pathname.replace(/\/+$/, '');

  let wispPath;
  let barePath;
  if (/\/wisp$/i.test(path)) {
    wispPath = path + '/';
    barePath = path.slice(0, -5) || '/';
  } else if (/\/v3$/i.test(path)) {
    barePath = path + '/';
    wispPath = '/wisp/';
  } else {
    wispPath = `${path}/wisp/`;
    barePath = `${path}/`;
  }
  return {
    wispUrl: `${wsProto}//${u.host}${wispPath}`,
    bareUrl: `${httpProto}//${u.host}${barePath}`
  };
}

function setConfig(patch) {
  const next = { ...config, ...patch };
  if (Object.prototype.hasOwnProperty.call(patch, 'relay')) {
    const derived = deriveEndpoints(patch.relay);
    next.wispUrl = patch.wispUrl || derived.wispUrl;
    next.bareUrl = patch.bareUrl || derived.bareUrl;
  }
  const wispChanged = next.wispUrl !== config.wispUrl;
  config = next;
  if (wispChanged) {
    resetWispPools();
    try { wispClient?.close(); } catch { /* ignore */ }
    wispClient = null;
    wispOpening = null;
  }
}

/* ============================================================
   Boot + message pump
   ============================================================ */

async function boot() {
  if (bootstrapped) return;
  bootstrapped = true;
  try {
    const res = await fetch(new URL('./browser-bootstrap.js', self.location.href).href, { cache: 'no-cache' });
    if (res.ok) bootstrapSource = await res.text();
  } catch (err) {
    log('error', `bootstrap load failed: ${err.message}`);
  }
  emit({
    t: 'ready',
    version: VERSION,
    relay: config.relay,
    wisp: config.wispUrl,
    bare: config.bareUrl,
    bootstrap: bootstrapSource.length
  });
}

self.onmessage = (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;

  switch (msg.t) {
    case 'init':
      setConfig(msg.config || {});
      void boot();
      break;
    case 'config':
      setConfig(msg.config || {});
      emit({ t: 'config-ack', config: { relay: config.relay, wispUrl: config.wispUrl, bareUrl: config.bareUrl, transport: config.transport } });
      break;
    case 'open':
      void navigate(msg.tabId, msg.url, {
        reload: msg.reload,
        referer: msg.referer,
        depth: 0,
        token: msg.token
      });
      break;
    case 'navigate':
      void navigate(msg.tabId, msg.url, {
        method: msg.method || 'GET',
        body: msg.body ? toBytes(msg.body) : null,
        headers: normalizeHeaders(msg.headers),
        referer: msg.referer,
        origin: msg.origin,
        depth: 0,
        token: msg.token
      });
      break;
    case 'reload': {
      const tab = tabs.get(msg.tabId);
      void navigate(msg.tabId, msg.url || tab?.lastUrl, { reload: true, depth: 0, token: msg.token });
      break;
    }
    case 'stop': {
      const tab = tabs.get(msg.tabId);
      try { tab?.abort?.abort(); } catch { /* ignore */ }
      break;
    }
    case 'release':
      releaseTab(msg.tabId);
      break;
    case 'fetch':
      void handleFetch(msg);
      break;
    case 'asset':
      void handleAsset(msg);
      break;
    case 'sheet':
      void handleSheet(msg);
      break;
    case 'frame':
      void handleFrame(msg);
      break;
    case 'submit':
      void navigate(msg.tabId, msg.url, {
        method: msg.method || 'POST',
        body: msg.body ? toBytes(msg.body) : null,
        headers: normalizeHeaders(msg.headers),
        referer: tabReferer(msg.tabId),
        origin: originOf(tabReferer(msg.tabId) || msg.url),
        token: msg.token
      });
      break;
    case 'beacon':
      void handleBeacon(msg);
      break;
    case 'ws-open':
      handleWsOpen(msg);
      break;
    case 'ws-send':
      handleWsSend(msg);
      break;
    case 'ws-close':
      handleWsClose(msg);
      break;
    case 'cache-clear':
      clearCache();
      emit({ t: 'cache-cleared' });
      break;
    case 'stats':
      emit({
        t: 'stats',
        stats: {
          ...stats,
          entries: assets.size,
          memory: assets.bytes,
          docs: documents.size,
          tabs: tabs.size
        }
      });
      break;
    case 'ping':
      emit({ t: 'pong', time: now() });
      break;
    default:
      break;
  }
};

self.addEventListener('unhandledrejection', (event) => {
  log('error', `unhandled: ${event.reason?.message || event.reason}`);
});

