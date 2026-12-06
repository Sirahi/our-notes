// Our Notes — Cloudflare Worker.
//  * Serves the app (src/public, inlined by build.mjs into ASSETS).
//  * Google sign-in (OpenID Connect, no libraries), invite-only access with owner / editor / viewer roles.
//  * Sync API over D1, change history with undo, recently-deleted notes.
//  * Hub Durable Object: WebSocket connections for instant updates and "who is editing what".

const ASSETS = /*__ASSETS__*/ {};

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (email TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS sessions_email ON sessions(email)`,
  `CREATE TABLE IF NOT EXISTS counter (k TEXT PRIMARY KEY, v INTEGER NOT NULL)`,
  `INSERT OR IGNORE INTO counter (k, v) VALUES ('seq', 0)`,
  `CREATE TABLE IF NOT EXISTS notes (
     id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
     deleted INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER,
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT, seq INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS members (
     note_id TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
     removed INTEGER NOT NULL DEFAULT 0, added_by TEXT, added_at INTEGER, seq INTEGER NOT NULL,
     PRIMARY KEY (note_id, email))`,
  `CREATE INDEX IF NOT EXISTS members_email ON members(email)`,
  `CREATE TABLE IF NOT EXISTS items (
     id TEXT PRIMARY KEY, note_id TEXT NOT NULL, parent_id TEXT, pos REAL NOT NULL DEFAULT 0,
     kind TEXT NOT NULL DEFAULT 'check', text TEXT NOT NULL DEFAULT '', checked INTEGER NOT NULL DEFAULT 0,
     deleted INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, updated_by TEXT, seq INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS history (
     id INTEGER PRIMARY KEY AUTOINCREMENT, note_id TEXT NOT NULL, item_id TEXT, email TEXT NOT NULL,
     at INTEGER NOT NULL, action TEXT NOT NULL, label TEXT, before TEXT, after TEXT,
     undone INTEGER NOT NULL DEFAULT 0, undone_at INTEGER, undone_by TEXT)`,
  `CREATE INDEX IF NOT EXISTS history_note ON history(note_id, id)`,
  `CREATE INDEX IF NOT EXISTS history_item ON history(item_id, id)`,
  `CREATE INDEX IF NOT EXISTS notes_seq ON notes(seq)`,
  `CREATE INDEX IF NOT EXISTS members_seq ON members(seq)`,
  `CREATE INDEX IF NOT EXISTS items_seq ON items(seq)`,
  `CREATE INDEX IF NOT EXISTS items_note ON items(note_id)`,
];

// Columns added after 1.0.2; applied to older databases the first time a query needs them.
const UPGRADES = [
  'ALTER TABLE history ADD COLUMN undone INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE history ADD COLUMN undone_at INTEGER',
  'ALTER TABLE history ADD COLUMN undone_by TEXT',
];
const SEQ = `(SELECT v FROM counter WHERE k = 'seq')`;
const BUMP = `UPDATE counter SET v = v + 1 WHERE k = 'seq'`;
const KINDS = new Set(['check', 'bullet', 'text']);
const MAX_OPS = 15; // keeps each request well under D1's per-request query limit
const MAX_MEMBERS = 20;
const DAY = 86_400_000;
const SESSION_DAYS = 60;
const COALESCE_MS = 120_000; // typing within 2 minutes becomes one history entry
const TRASH_DAYS = 30;
const HISTORY_DAYS = 90;
const EDITOR_ROLES = `('owner', 'editor')`;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;
    if (!p.startsWith('/api/') && !p.startsWith('/auth/')) return serveAsset(url);
    try {
      if (!env.DB) throw new HttpError(500, 'Database binding "DB" is not configured on this Worker.');
      let body = {};
      if (request.method === 'POST') {
        const text = await request.text();
        if (text.length > 1_000_000) throw new HttpError(413, 'Request too large');
        try { body = text ? JSON.parse(text) : {}; } catch { throw new HttpError(400, 'Invalid JSON'); }
        if (!body || typeof body !== 'object') body = {};
      }
      try {
        return await route(request, env, ctx, url, body);
      } catch (e) {
        if (/no such table/i.test(String(e && e.message))) { // fresh database: create tables, retry once
          await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
          return await route(request, env, ctx, url, body);
        }
        if (/no such column/i.test(String(e && e.message))) { // older database: add new columns, retry once
          for (const sql of UPGRADES) {
            try { await env.DB.prepare(sql).run(); } catch (err) { if (!/duplicate column/i.test(String(err && err.message))) throw err; }
          }
          return await route(request, env, ctx, url, body);
        }
        throw e;
      }
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (!(e instanceof HttpError)) console.error(e);
      return json({ error: e instanceof HttpError ? e.message : 'Server error' }, status);
    }
  },
};

async function route(request, env, ctx, url, body) {
  const p = url.pathname;
  const m = request.method;
  if (m === 'POST') checkOrigin(request, url); // blocks cross-site form posts (CSRF)

  if (p === '/auth/google/start' && m === 'GET') return googleStart(env, url);
  if (p === '/auth/google/callback' && m === 'GET') return googleCallback(request, env, url);
  if (p === '/auth/dev' && m === 'POST') return devLogin(env, url, body);
  if (p === '/api/config' && m === 'GET') return json({ google: googleConfigured(env), dev: env.DEV_LOGIN === '1' });

  const me = await auth(request, env);
  if (p === '/api/ws' && m === 'GET') return connectHub(request, env, url, me);
  if (p === '/api/me' && m === 'GET') return json({ email: me.email, name: me.name, canCreate: me.canCreate });
  if (p === '/api/logout' && m === 'POST') return logout(env, me, body, url);
  if (p === '/api/sync' && m === 'POST') return sync(request, env, ctx, me, body);
  if (p === '/api/members' && m === 'POST') return setMember(request, env, ctx, me, body);
  if (p === '/api/leave' && m === 'POST') return leaveNote(request, env, ctx, me, body);
  if (p === '/api/history' && m === 'GET') return getHistory(env, me, url);
  if (p === '/api/undo' && m === 'POST') return undoRedo(request, env, ctx, me, body, false);
  if (p === '/api/redo' && m === 'POST') return undoRedo(request, env, ctx, me, body, true);
  if (p === '/api/trash' && m === 'GET') return getTrash(env, me);
  if (p === '/api/restore-note' && m === 'POST') return restoreNote(request, env, ctx, me, body);
  throw new HttpError(404, 'Not found');
}

// ================================================================ auth

function allowedEmails(env) {
  return new Set(String(env.ALLOWED_EMAILS || '').split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean));
}
function googleConfigured(env) {
  return !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
}
function isEmail(s) {
  return typeof s === 'string' && s.length <= 254 && /^[^\s@,;:<>()]+@[^\s@,;:<>()]+\.[^\s@,;:<>()]+$/.test(s);
}

// Anyone on ALLOWED_EMAILS, plus anyone who has been invited to a note.
async function canSignIn(env, email) {
  if (allowedEmails(env).has(email)) return true;
  const row = await env.DB.prepare('SELECT 1 AS ok FROM members WHERE email = ? AND removed = 0 LIMIT 1').bind(email).first();
  return !!row;
}

async function auth(request, env) {
  const sid = getCookie(request, 'sid');
  if (!sid) throw new HttpError(401, 'Not signed in');
  const hash = await sha256hex(sid);
  const row = await env.DB.prepare(
    'SELECT s.email, s.expires_at, u.name FROM sessions s LEFT JOIN users u ON u.email = s.email WHERE s.token_hash = ?'
  ).bind(hash).first();
  const now = Date.now();
  if (!row || row.expires_at < now) throw new HttpError(401, 'Not signed in');
  if (row.expires_at - now < (SESSION_DAYS - 7) * DAY) { // slide the expiry at most once a week
    await env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').bind(now + SESSION_DAYS * DAY, hash).run();
  }
  return {
    email: row.email,
    name: row.name || row.email.split('@')[0],
    canCreate: allowedEmails(env).has(row.email),
    hash,
  };
}

async function createSession(env, email, name, url) {
  const token = randomToken();
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (email, name, created_at) VALUES (?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET name = CASE WHEN excluded.name != '' THEN excluded.name ELSE users.name END`
    ).bind(email, String(name || '').slice(0, 80), now),
    env.DB.prepare('INSERT INTO sessions (token_hash, email, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .bind(await sha256hex(token), email, now, now + SESSION_DAYS * DAY),
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now),
  ]);
  return cookie('sid', token, url, { maxAge: 400 * 86400 });
}

async function logout(env, me, body, url) {
  if (body.all) await env.DB.prepare('DELETE FROM sessions WHERE email = ?').bind(me.email).run();
  else await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(me.hash).run();
  return json({ ok: true }, 200, { 'set-cookie': cookie('sid', '', url, { maxAge: 0 }) });
}

async function devLogin(env, url, body) {
  if (env.DEV_LOGIN !== '1') throw new HttpError(404, 'Not found');
  const email = String(body.email || '').trim().toLowerCase();
  if (!isEmail(email)) throw new HttpError(400, 'Enter an email address');
  if (!(await canSignIn(env, email))) throw new HttpError(403, 'This account has not been invited');
  const c = await createSession(env, email, email.split('@')[0], url);
  return json({ ok: true }, 200, { 'set-cookie': c });
}

// ---------------------------------------------------------------- Google (OpenID Connect + PKCE)

async function googleStart(env, url) {
  if (!googleConfigured(env)) throw new HttpError(500, 'Google sign-in is not configured');
  const state = randomToken();
  const verifier = randomToken();
  const nonce = randomToken();
  const payload = [state, verifier, nonce, Date.now()].join('.');
  const sig = await hmac(env.GOOGLE_CLIENT_SECRET, payload);
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: url.origin + '/auth/google/callback',
    response_type: 'code',
    scope: 'openid email profile',
    state,
    nonce,
    code_challenge: b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))),
    code_challenge_method: 'S256',
    prompt: 'select_account',
  });
  // The state lives in a signed, short-lived cookie, so signing in costs no database writes until it succeeds.
  return redirect('https://accounts.google.com/o/oauth2/v2/auth?' + params,
    [cookie('oauth', payload + '.' + sig, url, { maxAge: 600, path: '/auth/google/callback' })]);
}

async function googleCallback(request, env, url) {
  const clear = cookie('oauth', '', url, { maxAge: 0, path: '/auth/google/callback' });
  const fail = (code) => redirect('/#login-error=' + code, [clear]);
  if (!googleConfigured(env)) return fail('not_configured');
  if (url.searchParams.get('error')) return fail('cancelled');
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const parts = (getCookie(request, 'oauth') || '').split('.');
  if (!code || parts.length !== 5) return fail('expired');
  const [cState, verifier, nonce, ts, sig] = parts;
  const expected = await hmac(env.GOOGLE_CLIENT_SECRET, parts.slice(0, 4).join('.'));
  if (!timingSafeEqual(sig, expected) || cState !== state || Date.now() - Number(ts) > 600_000) return fail('expired');

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: url.origin + '/auth/google/callback',
      grant_type: 'authorization_code',
      code_verifier: verifier,
    }),
  });
  const tok = await res.json().catch(() => ({}));
  if (!res.ok || !tok.id_token) return fail('google');
  // The ID token came straight from Google's token endpoint over TLS, so its claims can be trusted
  // without checking the signature (OpenID Connect Core 3.1.3.7). The claims are still validated.
  let c;
  try { c = JSON.parse(new TextDecoder().decode(b64urlDecode(tok.id_token.split('.')[1]))); } catch { return fail('google'); }
  const okIssuer = c.iss === 'https://accounts.google.com' || c.iss === 'accounts.google.com';
  if (!okIssuer || c.aud !== env.GOOGLE_CLIENT_ID || !(c.exp * 1000 > Date.now()) || c.nonce !== nonce ||
      !c.email || c.email_verified !== true) return fail('google');
  const email = String(c.email).toLowerCase();
  if (!(await canSignIn(env, email))) return fail('not_invited');
  const sid = await createSession(env, email, c.given_name || c.name || '', url);
  return redirect('/', [sid, clear]);
}

// ================================================================ sync

async function sync(request, env, ctx, me, body) {
  const since = Math.max(0, Math.floor(Number(body.since) || 0));
  const ops = Array.isArray(body.ops) ? body.ops : [];
  if (ops.length > MAX_OPS) throw new HttpError(413, 'Too many changes in one request');
  const affected = await applyOps(env, me, ops);
  poke(env, ctx, affected, request.headers.get('x-cid'));
  return json(await readChanges(env, me.email, since));
}

const ph = (a) => a.map(() => '?').join(', ');

// Applies note/item/pin changes with permission checks, and records history. Returns affected note ids.
// Recording a change empties that note's redo stack. Undo/redo pass record: false (they move entries
// between the stacks instead) and `extra` statements to run in the same transaction.
async function applyOps(env, me, rawOps, now = Date.now(), { record = true, extra = [] } = {}) {
  const db = env.DB;
  const ops = rawOps.filter((o) => o && typeof o === 'object' && isId(o.id) &&
    (o.t === 'note' || o.t === 'pin' || (o.t === 'item' && isId(o.note_id)))).slice(0, MAX_OPS);
  if (!ops.length) {
    if (extra.length) await db.batch(extra);
    return [];
  }

  const noteIds = [...new Set(ops.map((o) => (o.t === 'item' ? o.note_id : o.id)))];
  const itemIds = [...new Set(ops.filter((o) => o.t === 'item').map((o) => o.id))];
  const histKeys = [...itemIds, ...ops.filter((o) => o.t === 'note').map((o) => '#' + o.id)];
  const pre = [
    db.prepare(`SELECT n.id, n.owner, n.title, n.deleted, m.role FROM notes n
                LEFT JOIN members m ON m.note_id = n.id AND m.email = ? AND m.removed = 0
                WHERE n.id IN (${ph(noteIds)})`).bind(me.email, ...noteIds),
    db.prepare(`SELECT id, item_id, email, action, at FROM history WHERE item_id IN (${ph(histKeys)}) AND at > ? AND undone = 0 ORDER BY id DESC`)
      .bind(...histKeys, now - COALESCE_MS),
  ];
  if (itemIds.length) {
    pre.push(db.prepare(`SELECT id, note_id, text, checked, deleted FROM items WHERE id IN (${ph(itemIds)})`).bind(...itemIds));
  }
  const [notesR, histR, itemsR] = await db.batch(pre);
  const notes = new Map(notesR.results.map((r) => [r.id, r]));
  const lastHist = new Map();
  for (const h of histR.results) if (!lastHist.has(h.item_id)) lastHist.set(h.item_id, h);
  const before = new Map(((itemsR && itemsR.results) || []).map((r) => [r.id, r]));

  const stmts = [];
  const hist = [];
  const histNotes = new Set();
  const addHist = (noteId, stmt) => { if (record) { hist.push(stmt); histNotes.add(noteId); } };
  const touched = new Set();
  const affected = new Set();
  const canEdit = (n) => n && !n.deleted && (n.role === 'owner' || n.role === 'editor');
  const memberGuard = `EXISTS (SELECT 1 FROM members WHERE note_id = ? AND email = ? AND removed = 0 AND role IN ${EDITOR_ROLES})`;

  const logText = (key, noteId, itemId, action, label, beforeObj, afterObj) => {
    const last = lastHist.get(key);
    if (last && last.email === me.email && (last.action === action || (action === 'edit' && last.action === 'add')) &&
        now - last.at < COALESCE_MS) {
      addHist(noteId, db.prepare('UPDATE history SET at = ?, label = ?, after = ? WHERE id = ?')
        .bind(now, label, JSON.stringify(afterObj), last.id));
    } else {
      addHist(noteId, histInsert(db, noteId, itemId, me.email, now, action, label, beforeObj, afterObj));
    }
  };

  for (const op of ops) {
    if (op.t === 'pin') {
      if (!notes.get(op.id) || !notes.get(op.id).role) continue;
      stmts.push(db.prepare(`UPDATE members SET pinned = ?, seq = ${SEQ} WHERE note_id = ? AND email = ? AND removed = 0`)
        .bind(bit(op.f && op.f.pinned), op.id, me.email));
      affected.add(op.id);
    } else if (op.t === 'note') {
      const f = cleanNoteFields(op.f || {});
      const n = notes.get(op.id);
      if (!n) { // create
        if (!me.canCreate || f.deleted) continue;
        stmts.push(db.prepare(
          `INSERT INTO notes (id, owner, title, deleted, created_at, updated_at, updated_by, seq)
           VALUES (?, ?, ?, 0, ?, ?, ?, ${SEQ}) ON CONFLICT(id) DO NOTHING`
        ).bind(op.id, me.email, f.title || '', now, now, me.email));
        stmts.push(db.prepare(
          `INSERT INTO members (note_id, email, role, pinned, removed, added_by, added_at, seq)
           VALUES (?, ?, 'owner', 0, 0, ?, ?, ${SEQ}) ON CONFLICT(note_id, email) DO NOTHING`
        ).bind(op.id, me.email, me.email, now));
        notes.set(op.id, { id: op.id, owner: me.email, title: f.title || '', deleted: 0, role: 'owner' });
        affected.add(op.id);
        continue;
      }
      if (!canEdit(n)) continue;
      if ('title' in f && f.title !== n.title) {
        stmts.push(db.prepare(
          `UPDATE notes SET title = ?, updated_at = ?, updated_by = ?, seq = ${SEQ} WHERE id = ? AND deleted = 0 AND ${memberGuard}`
        ).bind(f.title, now, me.email, op.id, op.id, me.email));
        logText('#' + op.id, op.id, '#' + op.id, 'rename', f.title, { title: n.title }, { title: f.title });
        n.title = f.title;
        affected.add(op.id);
      }
      if (f.deleted === 1 && n.role === 'owner') {
        stmts.push(db.prepare(
          `UPDATE notes SET deleted = 1, deleted_at = ?, updated_at = ?, updated_by = ?, seq = ${SEQ} WHERE id = ? AND owner = ?`
        ).bind(now, now, me.email, op.id, me.email));
        addHist(op.id, histInsert(db, op.id, null, me.email, now, 'delete_note', n.title, null, null));
        affected.add(op.id);
      }
    } else { // item
      const n = notes.get(op.note_id);
      if (!canEdit(n)) continue;
      const b = before.get(op.id);
      if (b && b.note_id !== op.note_id) continue;
      const f = cleanItemFields(op.f || {});
      const keys = Object.keys(f);
      if (!keys.length) continue;
      const v = { parent_id: null, pos: 0, kind: 'check', text: '', checked: 0, deleted: 0, ...f };
      const set = [...keys.map((k) => `${k} = excluded.${k}`),
        'updated_at = excluded.updated_at', 'updated_by = excluded.updated_by', 'seq = excluded.seq'].join(', ');
      stmts.push(db.prepare(
        `INSERT INTO items (id, note_id, parent_id, pos, kind, text, checked, deleted, updated_at, updated_by, seq)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${SEQ}
         WHERE ${memberGuard} AND EXISTS (SELECT 1 FROM notes WHERE id = ? AND deleted = 0)
         ON CONFLICT(id) DO UPDATE SET ${set} WHERE items.note_id = excluded.note_id`
      ).bind(op.id, op.note_id, v.parent_id, v.pos, v.kind, v.text, v.checked, v.deleted, now, me.email,
        op.note_id, me.email, op.note_id));
      touched.add(op.note_id);

      // history
      if (!b) {
        if (!v.deleted) logText(op.id, op.note_id, op.id, 'add', v.text, null, { text: v.text });
      } else {
        const label = 'text' in f ? f.text : b.text;
        if ('deleted' in f && f.deleted !== b.deleted) {
          addHist(op.note_id, histInsert(db, op.note_id, op.id, me.email, now, f.deleted ? 'delete' : 'restore', label, null, null));
        }
        if ('checked' in f && f.checked !== b.checked) {
          addHist(op.note_id, histInsert(db, op.note_id, op.id, me.email, now, f.checked ? 'check' : 'uncheck', label,
            { checked: b.checked }, { checked: f.checked }));
        }
        if ('text' in f && f.text !== b.text) {
          logText(op.id, op.note_id, op.id, 'edit', f.text, { text: b.text }, { text: f.text });
        }
      }
    }
  }

  for (const noteId of touched) {
    stmts.push(db.prepare(`UPDATE notes SET updated_at = ?, updated_by = ?, seq = ${SEQ} WHERE id = ? AND deleted = 0`)
      .bind(now, me.email, noteId));
    affected.add(noteId);
  }
  // a new change makes whatever was undone before it impossible to redo
  const dropRedo = [...histNotes].map((id) => db.prepare('DELETE FROM history WHERE note_id = ? AND undone = 1').bind(id));
  if (stmts.length) await db.batch([db.prepare(BUMP), ...stmts, ...dropRedo, ...hist, ...extra]);
  else if (extra.length) await db.batch(extra);
  return [...affected];
}

function histInsert(db, noteId, itemId, email, at, action, label, beforeObj, afterObj) {
  return db.prepare('INSERT INTO history (note_id, item_id, email, at, action, label, before, after) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(noteId, itemId, email, at, action, label == null ? null : String(label).slice(0, 300),
      beforeObj ? JSON.stringify(beforeObj) : null, afterObj ? JSON.stringify(afterObj) : null);
}

async function readChanges(env, email, since) {
  const db = env.DB;
  const fresh = since === 0;
  const [counter, notes, gone, members, items] = await db.batch([
    db.prepare(`SELECT v FROM counter WHERE k = 'seq'`),
    db.prepare(`SELECT n.id, n.owner, n.title, n.deleted, n.created_at, n.updated_at, n.updated_by, m.role, m.pinned
                FROM notes n JOIN members m ON m.note_id = n.id AND m.email = ? AND m.removed = 0
                WHERE (n.seq > ? OR m.seq > ?)${fresh ? ' AND n.deleted = 0' : ''}`).bind(email, since, since),
    db.prepare(`SELECT note_id FROM members WHERE email = ? AND removed = 1 AND seq > ?`).bind(email, fresh ? Number.MAX_SAFE_INTEGER : since),
    db.prepare(`SELECT m.note_id, m.email, m.role, m.removed, u.name FROM members m
                JOIN members me ON me.note_id = m.note_id AND me.email = ? AND me.removed = 0
                LEFT JOIN users u ON u.email = m.email
                WHERE m.seq > ?`).bind(email, since),
    db.prepare(`SELECT i.id, i.note_id, i.parent_id, i.pos, i.kind, i.text, i.checked, i.deleted, i.updated_at, i.updated_by
                FROM items i JOIN members m ON m.note_id = i.note_id AND m.email = ? AND m.removed = 0
                JOIN notes n ON n.id = i.note_id
                WHERE i.seq > ? AND n.deleted = 0${fresh ? ' AND i.deleted = 0' : ''}`).bind(email, since),
  ]);
  return {
    seq: (counter.results[0] && counter.results[0].v) || 0,
    notes: notes.results,
    gone: gone.results.map((r) => r.note_id),
    members: members.results,
    items: items.results,
  };
}

// ================================================================ sharing

async function setMember(request, env, ctx, me, body) {
  const noteId = body.note_id;
  const email = String(body.email || '').trim().toLowerCase();
  const role = body.role;
  if (!isId(noteId)) throw new HttpError(400, 'Bad note');
  if (!isEmail(email)) throw new HttpError(400, 'That does not look like an email address');
  if (!['editor', 'viewer', 'remove'].includes(role)) throw new HttpError(400, 'Bad role');
  if (email === me.email) throw new HttpError(400, 'You already own this note');
  const db = env.DB;
  const [n, count] = await db.batch([
    db.prepare('SELECT owner, deleted FROM notes WHERE id = ?').bind(noteId),
    db.prepare('SELECT COUNT(*) AS c FROM members WHERE note_id = ? AND removed = 0').bind(noteId),
  ]);
  const note = n.results[0];
  if (!note || note.deleted || note.owner !== me.email) throw new HttpError(403, 'Only the owner can change who has access');
  if (role !== 'remove' && count.results[0].c >= MAX_MEMBERS) throw new HttpError(400, 'Too many people on this note');
  const now = Date.now();
  const change = role === 'remove'
    ? db.prepare(`UPDATE members SET removed = 1, seq = ${SEQ} WHERE note_id = ? AND email = ? AND role != 'owner'`).bind(noteId, email)
    : db.prepare(`INSERT INTO members (note_id, email, role, pinned, removed, added_by, added_at, seq)
                  VALUES (?, ?, ?, 0, 0, ?, ?, ${SEQ})
                  ON CONFLICT(note_id, email) DO UPDATE SET role = excluded.role, removed = 0, seq = excluded.seq
                  WHERE members.role != 'owner'`).bind(noteId, email, role, me.email, now);
  await db.batch([
    db.prepare(BUMP), change, ...bumpWholeNote(db, noteId),
    histInsert(db, noteId, null, me.email, now, role === 'remove' ? 'unshare' : 'share', email, null, { role }),
  ]);
  poke(env, ctx, [noteId], request.headers.get('x-cid'));
  return json({ ok: true });
}

async function leaveNote(request, env, ctx, me, body) {
  const noteId = body.note_id;
  if (!isId(noteId)) throw new HttpError(400, 'Bad note');
  const db = env.DB;
  await db.batch([
    db.prepare(BUMP),
    db.prepare(`UPDATE members SET removed = 1, seq = ${SEQ} WHERE note_id = ? AND email = ? AND role != 'owner'`).bind(noteId, me.email),
    ...bumpWholeNote(db, noteId),
    histInsert(db, noteId, null, me.email, Date.now(), 'left', me.email, null, null),
  ]);
  poke(env, ctx, [noteId], request.headers.get('x-cid'));
  return json({ ok: true });
}

// Re-send a whole note to everyone on it (used when access changes).
function bumpWholeNote(db, noteId) {
  return [
    db.prepare(`UPDATE notes SET seq = ${SEQ} WHERE id = ?`).bind(noteId),
    db.prepare(`UPDATE members SET seq = ${SEQ} WHERE note_id = ?`).bind(noteId),
    db.prepare(`UPDATE items SET seq = ${SEQ} WHERE note_id = ?`).bind(noteId),
  ];
}

// ================================================================ history, undo, trash

async function memberRole(env, noteId, email) {
  const r = await env.DB.prepare('SELECT m.role, n.deleted FROM members m JOIN notes n ON n.id = m.note_id WHERE m.note_id = ? AND m.email = ? AND m.removed = 0')
    .bind(noteId, email).first();
  return r && !r.deleted ? r.role : null;
}

async function getHistory(env, me, url) {
  const noteId = url.searchParams.get('note');
  if (!isId(noteId) || !(await memberRole(env, noteId, me.email))) throw new HttpError(404, 'Note not found');
  const [r, undoTop, redoTop] = await Promise.all([
    env.DB.prepare(
      `SELECT h.id, h.item_id, h.email, h.at, h.action, h.label, h.before, h.after, h.undone, u.name
       FROM history h LEFT JOIN users u ON u.email = h.email WHERE h.note_id = ? ORDER BY h.id DESC LIMIT 200`
    ).bind(noteId).all(),
    stackTop(env.DB, noteId, false),
    stackTop(env.DB, noteId, true),
  ]);
  return json({
    entries: r.results.map((h) => ({ ...h, before: parse(h.before), after: parse(h.after) })),
    undo: undoTop.length ? undoTop[0].id : null, // what the Undo / Redo buttons would act on
    redo: redoTop.length ? redoTop[0].id : null,
  });
}

// Each note has two stacks made of its history entries:
//   undo stack: changes that can be undone (undone = 0), newest on top
//   redo stack: changes that were undone (undone = 1); the most recently undone is on top. Any new
//               change clears it (see applyOps), so these are always the newest entries.
// Entries written together (same person, same moment, e.g. ticking a child that ticks its parent)
// form one step. Returns that top step's entries, in the order to apply them.
const UNDOABLE = `('add', 'delete', 'restore', 'check', 'uncheck', 'edit', 'rename')`;
async function stackTop(db, noteId, redo) {
  if (!redo) {
    const top = await db.prepare(`SELECT email, at FROM history WHERE note_id = ? AND undone = 0 AND action IN ${UNDOABLE}
                                  ORDER BY id DESC LIMIT 1`).bind(noteId).first();
    if (!top) return [];
    return (await db.prepare(`SELECT * FROM history WHERE note_id = ? AND undone = 0 AND action IN ${UNDOABLE}
                              AND email = ? AND at = ? ORDER BY id DESC`).bind(noteId, top.email, top.at).all()).results;
  }
  const top = await db.prepare(`SELECT undone_at FROM history WHERE note_id = ? AND undone = 1 ORDER BY id ASC LIMIT 1`)
    .bind(noteId).first();
  if (!top) return [];
  return (await db.prepare(`SELECT * FROM history WHERE note_id = ? AND undone = 1 AND undone_at = ? ORDER BY id ASC`)
    .bind(noteId, top.undone_at).all()).results;
}

// Undo pops the top step off the undo stack and onto the redo stack; redo does the reverse. Neither
// writes a new history entry: the entry itself is marked undone (shown greyed out) or not.
async function undoRedo(request, env, ctx, me, body, redo) {
  const db = env.DB;
  const noteId = body.note_id;
  if (!isId(noteId)) throw new HttpError(400, 'Bad note');
  const role = await memberRole(env, noteId, me.email);
  if (role !== 'owner' && role !== 'editor') throw new HttpError(403, 'You can only view this note');
  const step = await stackTop(db, noteId, redo);
  if (!step.length) throw new HttpError(409, redo ? 'Nothing to redo' : 'Nothing to undo');
  if (body.id != null && Number(body.id) !== step[0].id) {
    throw new HttpError(409, 'Someone just changed this note. Have another look and try again.');
  }

  const rows = (await db.prepare('SELECT id, parent_id, deleted, updated_at FROM items WHERE note_id = ?').bind(noteId).all()).results;
  const kids = new Map();
  for (const r of rows) { if (!kids.has(r.parent_id)) kids.set(r.parent_id, []); kids.get(r.parent_id).push(r); }
  const subtree = (id, pick) => {
    const out = [id];
    const walk = (p) => { for (const c of kids.get(p) || []) if (pick(c)) { out.push(c.id); walk(c.id); } };
    walk(id);
    return out;
  };
  const itemF = new Map(); // item id -> fields to set (several entries may touch one item)
  const set = (id, f) => itemF.set(id, Object.assign(itemF.get(id) || {}, f));
  const hide = (h) => { for (const id of subtree(h.item_id, (c) => !c.deleted)) set(id, { deleted: 1 }); };
  const unhide = (h, at, slack) => {
    for (const id of subtree(h.item_id, (c) => c.deleted && Math.abs(c.updated_at - at) <= slack)) set(id, { deleted: 0 });
  };
  let title = null;
  for (const h of step) {
    const state = parse(redo ? h.after : h.before) || {};
    switch (h.action) {
      case 'rename': title = state.title || ''; break;
      case 'check': case 'uncheck': set(h.item_id, { checked: state.checked ? 1 : 0 }); break;
      case 'edit': set(h.item_id, { text: state.text || '' }); break;
      case 'add': case 'restore': // undo hides it again; redo brings back what that undo hid
        if (redo) unhide(h, h.undone_at, 0); else hide(h);
        break;
      case 'delete': // undo brings back the item and whatever was deleted along with it
        if (redo) hide(h); else unhide(h, h.at, 5000);
        break;
    }
  }
  const ops = [...itemF].map(([id, f]) => ({ t: 'item', id, note_id: noteId, f }));
  if (title !== null) ops.push({ t: 'note', id: noteId, f: { title } });

  const now = Date.now();
  const ids = step.map((h) => h.id);
  const mark = redo
    ? db.prepare(`UPDATE history SET undone = 0, undone_at = NULL, undone_by = NULL WHERE id IN (${ph(ids)})`).bind(...ids)
    : db.prepare(`UPDATE history SET undone = 1, undone_at = ?, undone_by = ? WHERE id IN (${ph(ids)})`).bind(now, me.email, ...ids);
  const affected = await applyOps(env, me, ops, now, { record: false, extra: [mark] });
  poke(env, ctx, affected.length ? affected : [noteId], request.headers.get('x-cid'));
  return json({ ok: true, count: step.length });
}

async function getTrash(env, me) {
  const db = env.DB;
  const now = Date.now();
  const old = `SELECT id FROM notes WHERE deleted = 1 AND deleted_at < ${now - TRASH_DAYS * DAY}`;
  // housekeeping: purge notes deleted long ago and old history
  await db.batch([
    db.prepare(`DELETE FROM items WHERE note_id IN (${old})`),
    db.prepare(`DELETE FROM members WHERE note_id IN (${old})`),
    db.prepare(`DELETE FROM history WHERE note_id IN (${old}) OR at < ?`).bind(now - HISTORY_DAYS * DAY),
    db.prepare(`DELETE FROM notes WHERE id IN (${old})`),
  ]);
  const r = await db.prepare(
    `SELECT * FROM (
       SELECT n.id, n.title, n.deleted_at,
         (SELECT text FROM items WHERE note_id = n.id AND deleted = 0 AND text != '' ORDER BY (parent_id IS NOT NULL), pos LIMIT 1) AS first
       FROM notes n WHERE n.owner = ? AND n.deleted = 1)
     WHERE title != '' OR first IS NOT NULL ORDER BY deleted_at DESC LIMIT 100`
  ).bind(me.email).all();
  return json({ notes: r.results, days: TRASH_DAYS });
}

async function restoreNote(request, env, ctx, me, body) {
  const id = body.id;
  if (!isId(id)) throw new HttpError(400, 'Bad note');
  const db = env.DB;
  const n = await db.prepare('SELECT owner, deleted, title FROM notes WHERE id = ?').bind(id).first();
  if (!n || n.owner !== me.email || !n.deleted) throw new HttpError(404, 'Note not found');
  const now = Date.now();
  await db.batch([
    db.prepare(BUMP),
    db.prepare(`UPDATE notes SET deleted = 0, deleted_at = NULL, updated_at = ?, updated_by = ? WHERE id = ? AND owner = ?`)
      .bind(now, me.email, id, me.email),
    ...bumpWholeNote(db, id),
    histInsert(db, id, null, me.email, now, 'restore_note', n.title, null, null),
  ]);
  poke(env, ctx, [id], request.headers.get('x-cid'));
  return json({ ok: true });
}

// ================================================================ real-time hub

function hubStub(env) {
  return env.HUB.get(env.HUB.idFromName('hub'));
}

async function connectHub(request, env, url, me) {
  if ((request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') throw new HttpError(426, 'Expected a WebSocket');
  checkOrigin(request, url); // stops other websites from opening a socket with your cookie
  if (!env.HUB) throw new HttpError(501, 'Real-time updates are not configured');
  const cid = url.searchParams.get('cid');
  if (!isId(cid)) throw new HttpError(400, 'Bad connection id');
  const headers = new Headers(request.headers);
  headers.set('x-user', me.email);
  headers.set('x-name', encodeURIComponent(me.name));
  return hubStub(env).fetch('https://hub/connect?cid=' + cid, { headers });
}

// Tell everyone on these notes (except the device that made the change) to pull changes now.
function poke(env, ctx, noteIds, exceptCid) {
  if (!env.HUB || !noteIds || !noteIds.length) return;
  const task = (async () => {
    const r = await env.DB.prepare(`SELECT DISTINCT email FROM members WHERE note_id IN (${ph(noteIds)})`).bind(...noteIds).all();
    await hubStub(env).fetch('https://hub/poke', {
      method: 'POST',
      body: JSON.stringify({ emails: r.results.map((x) => x.email), except: exceptCid || null }),
    });
  })().catch((e) => console.error('poke failed', e));
  if (ctx && ctx.waitUntil) ctx.waitUntil(task);
}

export class Hub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    // Answer keep-alive pings without waking the object (keeps it free while idle).
    if (typeof WebSocketRequestResponsePair !== 'undefined' && ctx.setWebSocketAutoResponse) {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/poke') {
      const { emails = [], except = null } = await request.json();
      const set = new Set(emails);
      for (const ws of this.ctx.getWebSockets()) {
        const a = ws.deserializeAttachment() || {};
        if (set.has(a.email) && a.cid !== except) send(ws, { t: 'poke' });
      }
      return new Response('ok');
    }
    if (url.pathname === '/connect') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.accept(server, {
        email: request.headers.get('x-user'),
        name: decodeURIComponent(request.headers.get('x-name') || ''),
        cid: url.searchParams.get('cid'),
        note: null,
        item: null,
      });
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response('Not found', { status: 404 });
  }

  accept(ws, attachment) {
    this.ctx.acceptWebSocket(ws);
    ws.serializeAttachment(attachment);
  }

  async webSocketMessage(ws, message) {
    let m;
    try { m = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message)); } catch { return; }
    if (!m || m.t !== 'presence') return;
    const a = ws.deserializeAttachment();
    if (!a) return;
    const note = isId(m.note) ? m.note : null;
    const item = note && isId(m.item) ? m.item : null;
    if (note && note !== a.note) {
      const ok = await this.env.DB.prepare('SELECT 1 AS ok FROM members WHERE note_id = ? AND email = ? AND removed = 0')
        .bind(note, a.email).first();
      if (!ok) return;
    }
    const prevNote = a.note;
    a.note = note;
    a.item = item;
    ws.serializeAttachment(a);
    if (prevNote && prevNote !== note) this.broadcast(prevNote);
    if (note) this.broadcast(note);
  }

  async webSocketClose(ws, code) {
    const a = ws.deserializeAttachment();
    if (a) { a.closed = true; ws.serializeAttachment(a); if (a.note) this.broadcast(a.note); }
    try { ws.close(code === 1005 ? 1000 : code, 'bye'); } catch { /* already closed */ }
  }

  async webSocketError(ws) {
    return this.webSocketClose(ws, 1011);
  }

  broadcast(note) {
    const here = [];
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && !a.closed && a.note === note) here.push([ws, a]);
    }
    const list = here.map(([, a]) => ({ cid: a.cid, email: a.email, name: a.name, item: a.item }));
    for (const [ws] of here) send(ws, { t: 'presence', note, list });
  }
}

function send(ws, obj) {
  try { ws.send(JSON.stringify(obj)); } catch { /* socket gone */ }
}

// ================================================================ helpers

function isId(s) {
  return typeof s === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(s);
}
const bit = (v) => (v ? 1 : 0);
function parse(s) {
  try { return s ? JSON.parse(s) : null; } catch { return null; }
}

function cleanNoteFields(f) {
  const o = {};
  if ('title' in f) o.title = String(f.title ?? '').slice(0, 500);
  if ('deleted' in f) o.deleted = bit(f.deleted);
  return o;
}

function cleanItemFields(f) {
  const o = {};
  if ('parent_id' in f) o.parent_id = isId(f.parent_id) ? f.parent_id : null;
  if ('pos' in f && Number.isFinite(Number(f.pos))) o.pos = Number(f.pos);
  if ('kind' in f) o.kind = KINDS.has(f.kind) ? f.kind : 'check';
  if ('text' in f) o.text = String(f.text ?? '').slice(0, 20000);
  if ('checked' in f) o.checked = bit(f.checked);
  if ('deleted' in f) o.deleted = bit(f.deleted);
  return o;
}

function checkOrigin(request, url) {
  if (request.headers.get('origin') !== url.origin) throw new HttpError(403, 'Bad origin');
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

function redirect(location, cookies = []) {
  const headers = new Headers({ location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
  for (const c of cookies) headers.append('set-cookie', c);
  return new Response(null, { status: 302, headers });
}

function cookie(name, value, url, { maxAge, path = '/' }) {
  return `${name}=${value}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}` + (url.protocol === 'https:' ? '; Secure' : '');
}

function getCookie(request, name) {
  for (const part of (request.headers.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(s) {
  const t = s.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(t + '='.repeat((4 - (t.length % 4)) % 4)), (c) => c.charCodeAt(0));
}
function randomToken() {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));
}
async function sha256hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function hmac(secret, data) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('oauth-state:' + secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data))));
}
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function serveAsset(url) {
  const pathname = url.pathname;
  let asset = ASSETS[pathname];
  if (!asset && !/\.[a-z0-9]+$/i.test(pathname)) asset = ASSETS['/index.html'];
  if (!asset) return new Response('Not found', { status: 404 });
  const body = asset.b64 ? b64urlDecode(asset.body.replace(/\+/g, '-').replace(/\//g, '_')) : asset.body;
  const headers = {
    'content-type': asset.type,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': asset.b64 ? 'public, max-age=86400' : 'no-cache',
  };
  if (asset.type.startsWith('text/html')) {
    const ws = (url.protocol === 'https:' ? 'wss://' : 'ws://') + url.host;
    headers['content-security-policy'] = [
      "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:",
      `connect-src 'self' ${ws}`, "manifest-src 'self'", "worker-src 'self'", "base-uri 'none'",
      "form-action 'self'", "frame-ancestors 'none'",
    ].join('; ');
    headers['x-frame-options'] = 'DENY';
    headers['permissions-policy'] = 'camera=(), microphone=(), geolocation=()';
  }
  return new Response(body, { headers });
}
