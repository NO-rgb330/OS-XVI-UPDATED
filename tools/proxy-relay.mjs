#!/usr/bin/env node
/* ============================================================
   OS-XVI BROWSER — local test relay
   ------------------------------------------------------------
   Dependency-free WISP v2 + Bare v3 relay with a demo site,
   used to exercise the embedded browser end to end.

     node tools/proxy-relay.mjs [--port 8787]

   Endpoints
     ws://127.0.0.1:8787/wisp/   WISP v2 (raw TCP multiplexing)
     http://127.0.0.1:8787/v3/   Bare v3 HTTP relay (TLS upstream)
     http://127.0.0.1:8787/      demo site
     http://127.0.0.1:8787/health

   The relay is for local development only. It deliberately has no
   host or port filtering, so do not expose it to a network.
   ============================================================ */

import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SITE = path.join(HERE, 'test-site');

const argPort = (() => {
  const i = process.argv.indexOf('--port');
  if (i >= 0 && process.argv[i + 1]) return Number(process.argv[i + 1]);
  return Number(process.env.PORT || 8787);
})();
const PORT = Number.isFinite(argPort) && argPort > 0 ? argPort : 8787;
const HOST = process.env.HOST || '127.0.0.1';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const SEND_BUFFER = 128;

/* ============================================================
   Logging
   ============================================================ */

const started = Date.now();
function log(...args) {
  const t = ((Date.now() - started) / 1000).toFixed(2).padStart(7);
  console.log(`[relay ${t}]`, ...args);
}

/* ============================================================
   WebSocket framing
   ============================================================ */

class WSConn {
  constructor(socket, head) {
    this.socket = socket;
    this.buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    this.closed = false;
    this.onmessage = null;
    this.onclose = null;
    this.fragments = [];
    this.fragmentOpcode = 0;

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._data(chunk));
    socket.on('close', () => this._closed());
    socket.on('error', () => this._closed());
  }

  _data(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const frame = this._parse();
      if (!frame) break;
      this._handle(frame);
      if (this.closed) break;
    }
  }

  _parse() {
    const b = this.buf;
    if (b.length < 2) return null;
    const fin = (b[0] & 0x80) !== 0;
    const opcode = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f;
    let off = 2;
    if (len === 126) {
      if (b.length < 4) return null;
      len = b.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (b.length < 10) return null;
      len = Number(b.readBigUInt64BE(2));
      off = 10;
    }
    const maskLen = masked ? 4 : 0;
    if (b.length < off + maskLen + len) return null;
    let mask = null;
    if (masked) {
      mask = b.subarray(off, off + 4);
      off += 4;
    }
    const payload = Buffer.from(b.subarray(off, off + len));
    if (mask) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    }
    this.buf = b.subarray(off + len);
    return { fin, opcode, payload };
  }

  _handle(frame) {
    if (frame.opcode === 0x8) {
      this.send(frame.payload, 0x8);
      this.close();
      return;
    }
    if (frame.opcode === 0x9) {
      this.send(frame.payload, 0xA);
      return;
    }
    if (frame.opcode === 0xA) return;

    if (frame.opcode === 0x0) {
      this.fragments.push(frame.payload);
      if (!frame.fin) return;
      const payload = Buffer.concat(this.fragments);
      const opcode = this.fragmentOpcode;
      this.fragments = [];
      this._message(opcode, payload);
      return;
    }

    if (!frame.fin) {
      this.fragmentOpcode = frame.opcode;
      this.fragments = [frame.payload];
      return;
    }
    this._message(frame.opcode, frame.payload);
  }

  _message(opcode, payload) {
    if (!this.onmessage) return;
    try {
      this.onmessage(opcode === 0x1 ? payload.toString('utf8') : payload);
    } catch (err) {
      log('ws handler error:', err.message);
    }
  }

  send(payload, opcode = 0x2) {
    if (this.closed || this.socket.destroyed) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode;
    this.socket.write(Buffer.concat([header, payload]));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.socket.end(); } catch { /* ignore */ }
    this.onclose?.();
  }

  _closed() {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }
}

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

/* ============================================================
   WISP v2 server
   ============================================================ */

const WISP = { CONNECT: 1, DATA: 2, CONTINUE: 3, CLOSE: 4, INFO: 5 };

function wispPacket(type, streamId, payload = Buffer.alloc(0)) {
  const out = Buffer.alloc(5 + payload.length);
  out[0] = type;
  out.writeUInt32LE(streamId >>> 0, 1);
  payload.copy(out, 5);
  return out;
}

class WispSession {
  constructor(ws, version) {
    this.ws = ws;
    this.version = version;
    this.streams = new Map();
    this.closed = false;

    ws.onmessage = (data) => this._packet(data);
    ws.onclose = () => this._cleanup();

    if (version === 2) {
      // INFO: major 2, minor 0, no extensions
      ws.send(wispPacket(WISP.INFO, 0, Buffer.from([2, 0])));
    }
    // Stream 0 CONTINUE carries the server's send-buffer size in packets.
    ws.send(wispPacket(WISP.CONTINUE, 0, (() => {
      const p = Buffer.alloc(4);
      p.writeUInt32LE(SEND_BUFFER, 0);
      return p;
    })()));
  }

  _packet(data) {
    if (!Buffer.isBuffer(data) || data.length < 5) return;
    const type = data[0];
    const id = data.readUInt32LE(1);
    const payload = data.subarray(5);

    if (id === 0) return;
    const stream = this.streams.get(id);

    if (type === WISP.CONNECT) {
      if (stream || payload.length < 3) return;
      const streamType = payload[0];
      const port = payload.readUInt16LE(1);
      const host = payload.subarray(3).toString('utf8').trim();
      if (streamType !== 1) {
        this.ws.send(wispPacket(WISP.CLOSE, id, Buffer.from([0x04])));
        return;
      }
      this._connect(id, host, port);
      return;
    }

    if (!stream) return;

    if (type === WISP.DATA) {
      if (!stream.socket.destroyed) stream.socket.write(payload);
      return;
    }

    if (type === WISP.CLOSE) {
      this._drop(id, false);
    }
  }

  _connect(id, host, port) {
    const entry = { socket: null, pending: [], closed: false };
    this.streams.set(id, entry);

    const socket = net.connect({ host, port });
    entry.socket = socket;
    socket.setNoDelay(true);

    socket.on('connect', () => {
      for (const chunk of entry.pending) socket.write(chunk);
      entry.pending = [];
      log(`wisp tcp ${host}:${port} open (stream ${id})`);
    });
    socket.on('data', (chunk) => {
      if (this.closed) return;
      this.ws.send(wispPacket(WISP.DATA, id, chunk));
    });
    socket.on('close', () => {
      if (entry.closed) return;
      entry.closed = true;
      this.streams.delete(id);
      if (!this.closed) this.ws.send(wispPacket(WISP.CLOSE, id, Buffer.from([0x02])));
    });
    socket.on('error', (err) => {
      if (entry.closed) return;
      entry.closed = true;
      this.streams.delete(id);
      log(`wisp tcp ${host}:${port} failed: ${err.code || err.message}`);
      if (!this.closed) this.ws.send(wispPacket(WISP.CLOSE, id, Buffer.from([0x03])));
      socket.destroy();
    });
  }

  _drop(id, notify) {
    const entry = this.streams.get(id);
    if (!entry) return;
    this.streams.delete(id);
    entry.closed = true;
    try { entry.socket?.destroy(); } catch { /* ignore */ }
    if (notify && !this.closed) this.ws.send(wispPacket(WISP.CLOSE, id, Buffer.from([0x02])));
  }

  _cleanup() {
    if (this.closed) return;
    this.closed = true;
    for (const [id] of this.streams) this._drop(id, false);
    this.streams.clear();
  }
}

/* ============================================================
   Bare v3 relay
   ============================================================ */

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': '*',
  'access-control-allow-headers': '*',
  'access-control-expose-headers': '*',
  'access-control-max-age': '7200',
  'x-robots-tag': 'noindex'
};

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      parts.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

const FORBIDDEN_UPSTREAM = new Set([
  'connection', 'content-length', 'transfer-encoding', 'host'
]);

async function handleBare(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(200, { ...CORS, 'content-length': '0' });
    res.end();
    return;
  }

  const rawUrl = req.headers['x-bare-url'];
  const rawHeaders = req.headers['x-bare-headers'];
  if (!rawUrl || !rawHeaders) {
    res.writeHead(400, { ...CORS, 'content-type': 'application/json' });
    res.end(JSON.stringify({
      code: 'MISSING_BARE_HEADER',
      message: 'x-bare-url and x-bare-headers are required'
    }));
    return;
  }

  let remote;
  let forward;
  try {
    remote = new URL(String(rawUrl));
    forward = JSON.parse(String(rawHeaders));
  } catch (err) {
    res.writeHead(400, { ...CORS, 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 'INVALID_BARE_HEADER', message: err.message }));
    return;
  }

  if (remote.protocol !== 'http:' && remote.protocol !== 'https:') {
    res.writeHead(400, { ...CORS, 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 'INVALID_BARE_URL', message: 'Only http and https are supported' }));
    return;
  }

  const headers = {};
  for (const [key, value] of Object.entries(forward || {})) {
    const lower = String(key).toLowerCase();
    if (FORBIDDEN_UPSTREAM.has(lower)) continue;
    headers[lower] = Array.isArray(value) ? value.join(', ') : String(value);
  }

  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  const body = hasBody ? await readBody(req) : undefined;

  let upstream;
  try {
    upstream = await fetch(remote.href, {
      method: req.method,
      headers,
      body: hasBody && body && body.length ? body : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(45000)
    });
  } catch (err) {
    log(`bare ${req.method} ${remote.href} failed: ${err.code || err.message}`);
    res.writeHead(502, { ...CORS, 'content-type': 'application/json' });
    res.end(JSON.stringify({
      code: err.code === 'ENOTFOUND' ? 'HOST_NOT_FOUND' : 'CONNECTION_REFUSED',
      message: err.message
    }));
    return;
  }

  const buffer = Buffer.from(await upstream.arrayBuffer());
  const upstreamHeaders = {};
  upstream.headers.forEach((value, key) => {
    if (key === 'content-encoding') return;
    upstreamHeaders[key] = value;
  });

  const passStatus = String(req.headers['x-bare-pass-status'] || '')
    .split(',').map((v) => parseInt(v, 10)).filter(Number.isFinite);
  const status = passStatus.includes(upstream.status) ? upstream.status : 200;

  const out = { ...CORS };
  if (status !== 304) {
    out['x-bare-status'] = String(upstream.status);
    out['x-bare-status-text'] = upstream.statusText || '';
    out['x-bare-headers'] = JSON.stringify(upstreamHeaders);
    out['content-type'] = 'application/octet-stream';
  }

  const nullBody = status === 204 || status === 205 || status === 304;
  out['content-length'] = String(nullBody ? 0 : buffer.length);
  res.writeHead(status, out);
  res.end(nullBody ? undefined : buffer);
  log(`bare ${req.method} ${upstream.status} ${remote.href}`);
}

/* ============================================================
   Demo site
   ============================================================ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2'
};

function pngBytes(width = 64, height = 64, rgb = [40, 90, 160]) {
  const crcTable = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body), 0);
    return Buffer.concat([length, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const at = row + 1 + x * 3;
      raw[at] = rgb[0];
      raw[at + 1] = rgb[1];
      raw[at + 2] = rgb[2];
    }
  }
  const zlibStream = zlib;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlibStream.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

const PNG_ONE = pngBytes(64, 64, [38, 84, 150]);
const PNG_TWO = pngBytes(64, 64, [150, 84, 38]);

function serveFile(req, res, pathname) {
  const safe = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
  let file = path.join(SITE, safe);
  if (!file.startsWith(SITE)) {
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('Forbidden');
    return;
  }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
    file = path.join(file, 'index.html');
  }
  if (!fs.existsSync(file)) {
    res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><meta charset="utf-8"><title>404</title><h1>404</h1><p>' +
      pathname.replace(/[<>&]/g, '') + '</p>');
    return;
  }
  const ext = path.extname(file).toLowerCase();
  const data = fs.readFileSync(file);
  res.writeHead(200, {
    'content-type': MIME[ext] || 'application/octet-stream',
    'cache-control': ext === '.html' ? 'no-store' : 'public, max-age=60',
    'content-length': String(data.length)
  });
  res.end(data);
}

function echoPage(method, url, body) {
  const rows = [...url.searchParams.entries()]
    .map(([k, v]) => `<li><b>${escapeHtml(k)}</b> = ${escapeHtml(v)}</li>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>${method} echo</title>
<style>body{font:14px/1.5 system-ui;padding:24px;background:#fafafa;color:#111}code{background:#eee;padding:2px 4px}</style>
</head><body><h1>${method} echo</h1><p>Path: <code>${escapeHtml(url.pathname)}</code></p>
<ul>${rows || '<li>(no query parameters)</li>'}</ul>
${body ? `<p>Body:</p><pre>${escapeHtml(body)}</pre>` : ''}
<p><a href="/demo/">Back to the demo</a></p></body></html>`;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"]/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'
  }[c]));
}

async function handleDemo(req, res, url) {
  const pathname = url.pathname;

  if (pathname === '/demo/api') {
    const payload = {
      ok: true,
      method: req.method,
      time: new Date().toISOString(),
      items: [1, 2, 3],
      nested: { hello: 'world' }
    };
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    });
    res.end(JSON.stringify(payload));
    return;
  }

  if (pathname === '/demo/echo') {
    const body = req.method === 'GET' || req.method === 'HEAD'
      ? ''
      : (await readBody(req)).toString('utf8');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(echoPage(req.method, url, body));
    return;
  }

  if (pathname === '/demo/redirect') {
    res.writeHead(302, { location: '/demo/?redirected=1' });
    res.end();
    return;
  }

  if (pathname === '/demo/slow') {
    const delay = Math.min(5000, Number(url.searchParams.get('ms')) || 1200);
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><meta charset="utf-8"><title>Slow</title>' +
        '<h1>Slow response</h1><p>Waited ' + delay + 'ms.</p>');
    }, delay);
    return;
  }

  if (pathname === '/demo/pixel.png' || pathname === '/demo/pixel2.png') {
    const data = pathname.endsWith('2.png') ? PNG_TWO : PNG_ONE;
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(data.length) });
    res.end(data);
    return;
  }

  if (pathname === '/demo/icon.svg') {
    res.writeHead(200, { 'content-type': 'image/svg+xml' });
    res.end('<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48">' +
      '<rect width="48" height="48" rx="10" fill="#264f8f"/>' +
      '<circle cx="24" cy="24" r="12" fill="#fff"/></svg>');
    return;
  }

  if (pathname === '/demo/xfo') {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'none'; script-src 'none'; style-src 'none'",
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-embedder-policy': 'require-corp',
      'cross-origin-resource-policy': 'same-origin'
    });
    res.end('<!doctype html><meta charset="utf-8"><title>Header test</title>' +
      '<style>body{font:13px system-ui;background:#eef6ee;color:#173;padding:12px}</style>' +
      '<h1>Framing headers ignored</h1><p>This page was served with X-Frame-Options, CSP, COOP, COEP and CORP.</p>');
    return;
  }

  serveFile(req, res, pathname);
}

/* ============================================================
   HTTP server
   ============================================================ */

const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`); }
  catch {
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end('Bad request');
    return;
  }

  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, wisp: '/wisp/', bare: '/v3/' }));
    return;
  }

  if (url.pathname === '/v3/' || url.pathname === '/v3') {
    handleBare(req, res).catch((err) => {
      log('bare error:', err.message);
      if (!res.headersSent) res.writeHead(500, { ...CORS, 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'INTERNAL', message: err.message }));
    });
    return;
  }

  handleDemo(req, res, url).catch((err) => {
    log('demo error:', err.message);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('Internal error');
  });
});

server.on('upgrade', (req, socket, head) => {
  let url;
  try { url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`); }
  catch {
    socket.destroy();
    return;
  }

  if (!url.pathname.startsWith('/wisp') && url.pathname !== '/ws-echo') {
    socket.write('HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n');
    socket.destroy();
    return;
  }

  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.write('HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\n\r\n');
    socket.destroy();
    return;
  }

  if (url.pathname === '/ws-echo') {
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(key)}`
    ].join('\r\n') + '\r\n\r\n');
    const echo = new WSConn(socket, head);
    echo.onmessage = (data) => {
      if (typeof data === 'string') echo.send(Buffer.from(data, 'utf8'), 0x1);
      else echo.send(data, 0x2);
    };
    log('ws echo connection open');
    return;
  }

  const requested = String(req.headers['sec-websocket-protocol'] || '');
  const version = requested.split(',').map((s) => s.trim()).includes('wisp-v2') ? 2 : 1;
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey(key)}`
  ];
  if (version === 2) headers.push('Sec-WebSocket-Protocol: wisp-v2');
  socket.write(headers.join('\r\n') + '\r\n\r\n');

  const ws = new WSConn(socket, head);
  const session = new WispSession(ws, version);
  log(`wisp v${version} connection open`);
  ws.onclose = () => log('wisp connection closed');
  void session;
});

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT}/`);
  log(`  demo    http://${HOST}:${PORT}/demo/`);
  log(`  wisp    ws://${HOST}:${PORT}/wisp/`);
  log(`  bare    http://${HOST}:${PORT}/v3/`);
});
