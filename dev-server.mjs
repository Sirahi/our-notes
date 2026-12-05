// Local test server: runs dist/worker.js under Node, with Node's built-in SQLite standing in for D1
// and a small built-in WebSocket server standing in for the Durable Object hub. No dependencies.
//
//   node dev-server.mjs                  -> http://localhost:8787
//   node dev-server.mjs --host 0.0.0.0   -> also reachable from your phone on the same Wi-Fi
//
// Sign in with any address in DEV_EMAILS (default: me@example.com, wife@example.com).
// Google sign-in is not used locally.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from './build.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const host = args.includes('--host') ? args[args.indexOf('--host') + 1] : '127.0.0.1';
const port = Number(process.env.PORT || 8787);

// ---------------------------------------------------------------- fake D1
const dbFile = process.env.DEV_DB || path.join(ROOT, '.dev', 'dev.sqlite');
fs.mkdirSync(path.dirname(dbFile), { recursive: true });
const sqlite = new DatabaseSync(dbFile);
const norm = (v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v);
class Stmt {
  constructor(sql, params = []) { this.sql = sql; this.params = params; }
  bind(...p) { return new Stmt(this.sql, p.map(norm)); }
  rows() { return sqlite.prepare(this.sql).all(...this.params).map((r) => ({ ...r })); }
  async all() { return { results: this.rows(), success: true, meta: {} }; }
  async first(col) { const r = this.rows()[0]; return r == null ? null : col ? r[col] : r; }
  async run() { const r = sqlite.prepare(this.sql).run(...this.params); return { success: true, meta: { changes: r.changes } }; }
}
const DB = {
  prepare: (sql) => new Stmt(sql),
  async batch(stmts) {
    sqlite.exec('BEGIN');
    try {
      const out = stmts.map((s) => ({ results: s.rows(), success: true, meta: {} }));
      sqlite.exec('COMMIT');
      return out;
    } catch (e) {
      sqlite.exec('ROLLBACK');
      throw e;
    }
  },
};

// ---------------------------------------------------------------- fake Durable Object hub
const sockets = new Set();
const hubCtx = {
  acceptWebSocket: (ws) => sockets.add(ws),
  getWebSockets: () => [...sockets].filter((ws) => !ws.closed),
};
let hub = null;
const env = {
  DB,
  DEV_LOGIN: '1',
  ALLOWED_EMAILS: process.env.DEV_EMAILS || 'me@example.com,wife@example.com',
  HUB: {
    idFromName: () => 'hub',
    get: () => ({ fetch: (u, init) => hub.fetch(new Request(u, init)) }),
  },
};
const ctx = { waitUntil: (p) => Promise.resolve(p).catch((e) => console.error(e)) };

let worker = null;
async function load() {
  const { outFile, version } = build();
  const mod = await import(pathToFileURL(outFile).href + '?v=' + Date.now());
  worker = mod.default;
  hub = new mod.Hub(hubCtx, env);
  for (const ws of sockets) ws.close(); // clients reconnect to the new code
  sockets.clear();
  console.log('built', version);
}
await load();
let timer = 0;
if (!process.env.NO_WATCH) fs.watch(path.join(ROOT, 'src'), { recursive: true }, () => {
  clearTimeout(timer);
  timer = setTimeout(() => load().catch((e) => console.error(e)), 150);
});

// ---------------------------------------------------------------- HTTP
const server = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const request = new Request(`http://${req.headers.host}${req.url}`, {
      method: req.method,
      headers: req.headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
      redirect: 'manual',
    });
    const response = await worker.fetch(request, env, ctx);
    const headers = {};
    response.headers.forEach((v, k) => { if (k !== 'set-cookie') headers[k] = v; });
    const cookies = response.headers.getSetCookie();
    if (cookies.length) headers['set-cookie'] = cookies;
    res.writeHead(response.status, headers);
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (e) {
    console.error(e);
    res.writeHead(500);
    res.end(String(e));
  }
});

// ---------------------------------------------------------------- WebSocket (minimal RFC 6455)
server.on('upgrade', async (req, socket) => {
  socket.on('error', () => {});
  const origin = `http://${req.headers.host}`;
  const reject = (code, text) => socket.end(`HTTP/1.1 ${code} ${text}\r\n\r\n`);
  if (!req.url.startsWith('/api/ws')) return reject(404, 'Not Found');
  if (req.headers.origin !== origin) return reject(403, 'Forbidden');
  const meRes = await worker.fetch(new Request(origin + '/api/me', { headers: { cookie: req.headers.cookie || '' } }), env, ctx);
  if (meRes.status !== 200) return reject(401, 'Unauthorized');
  const me = await meRes.json();
  const cid = new URL(req.url, origin).searchParams.get('cid');
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const ws = devSocket(socket);
  const h = hub;
  h.accept(ws, { email: me.email, name: me.name, cid, note: null, item: null });
  ws.onText = (t) => (t === 'ping' ? ws.send('pong') : h.webSocketMessage(ws, t));
  ws.onClose = () => { h.webSocketClose(ws, 1000); sockets.delete(ws); };
});

function devSocket(socket) {
  let buf = Buffer.alloc(0);
  const frame = (op, data) => {
    const len = data.length;
    const head = len < 126 ? Buffer.from([0x80 | op, len])
      : len < 65536 ? Buffer.from([0x80 | op, 126, len >> 8, len & 255])
      : (() => { const b = Buffer.alloc(10); b[0] = 0x80 | op; b[1] = 127; b.writeBigUInt64BE(BigInt(len), 2); return b; })();
    return Buffer.concat([head, data]);
  };
  const ws = {
    closed: false,
    att: null,
    send(s) { if (!ws.closed) socket.write(frame(1, Buffer.from(String(s)))); },
    close() { if (ws.closed) return; ws.closed = true; try { socket.end(frame(8, Buffer.alloc(0))); } catch { /* gone */ } },
    serializeAttachment(a) { ws.att = JSON.parse(JSON.stringify(a)); },
    deserializeAttachment() { return ws.att && JSON.parse(JSON.stringify(ws.att)); },
  };
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const op = buf[0] & 0x0f;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      const masked = buf[1] & 0x80;
      const maskAt = off;
      if (masked) off += 4;
      if (buf.length < off + len) return;
      let payload = buf.subarray(off, off + len);
      if (masked) { const mask = buf.subarray(maskAt, maskAt + 4); payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4])); }
      buf = buf.subarray(off + len);
      if (op === 1) ws.onText && ws.onText(payload.toString());
      else if (op === 8) ws.close();
      else if (op === 9) socket.write(frame(10, payload));
    }
  });
  socket.on('close', () => { const was = ws.closed; ws.closed = true; if (ws.onClose) ws.onClose(was); });
  return ws;
}

server.listen(port, host, () => {
  console.log(`Our Notes dev server: http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  console.log(`Sign in as: ${env.ALLOWED_EMAILS.split(',').join(' or ')}`);
});
