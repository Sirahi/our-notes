// Server tests: starts the dev server on a throwaway database and checks sign-in, sharing,
// permissions, history/undo and trash end to end. No dependencies.  Usage: node tests/api.test.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8790 + Math.floor(Math.random() * 100);
const B = 'http://127.0.0.1:' + PORT;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-test-'));
const server = spawn(process.execPath, [path.join(ROOT, 'dev-server.mjs')], {
  env: { ...process.env, PORT: String(PORT), DEV_DB: path.join(tmp, 'test.sqlite'), NO_WATCH: '1', NODE_NO_WARNINGS: '1' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
let up = false;
for (let i = 0; i < 50 && !up; i++) {
  try { up = (await fetch(B + '/')).ok; } catch { await new Promise((r) => setTimeout(r, 200)); }
}
if (!up) { console.error('dev server did not start'); server.kill(); process.exit(1); }

let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
async function call(path, body, cookie, extra = {}) {
  const r = await fetch(B + path, { method: body ? 'POST' : 'GET', redirect: 'manual', headers: { 'content-type': 'application/json', origin: B, ...(cookie ? { cookie } : {}), ...extra }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, j: await r.json().catch(() => null), h: r.headers };
}
async function login(email) {
  const r = await call('/auth/dev', { email });
  const c = r.h.getSetCookie().find(x => x.startsWith('sid='));
  return c ? c.split(';')[0] : null;
}
ok((await call('/api/config')).j.dev === true, 'config says dev mode');
ok((await call('/auth/dev', { email: 'stranger@x.com' })).status === 403, 'uninvited email rejected');
const A = await login('me@example.com'), W = await login('wife@example.com');
ok(A && W, 'allowed users sign in');
ok((await call('/api/sync', { since: 0 }, A, { origin: 'https://evil.com' })).status === 403, 'cross-site POST blocked');
ok((await call('/api/me', null, 'sid=bogus')).status === 401, 'bogus session rejected');
const me = (await call('/api/me', null, A)).j; ok(me.email === 'me@example.com' && me.canCreate, '/api/me');

let r = await call('/api/sync', { since: 0, ops: [
  { t: 'note', id: 'n1', f: { title: 'Groceries', created: 1 } },
  { t: 'item', id: 'i1', note_id: 'n1', f: { pos: 1, kind: 'check', text: 'Milk' } },
  { t: 'item', id: 'i2', note_id: 'n1', f: { pos: 2, kind: 'check', text: 'Eggs' } },
] }, A);
ok(r.j.notes.length === 1 && r.j.notes[0].role === 'owner' && r.j.items.length === 2, 'create note, owner role');
ok(r.j.members.length === 1 && r.j.members[0].role === 'owner', 'owner membership');
let aSeq = r.j.seq;
r = await call('/api/sync', { since: 0 }, W); ok(r.j.notes.length === 0 && r.j.items.length === 0, 'wife sees nothing before invite');
let wSeq = r.j.seq;
ok((await call('/api/members', { note_id: 'n1', email: 'friend@gmail.com', role: 'viewer' }, W)).status === 403, 'non-owner cannot invite');
ok((await call('/api/members', { note_id: 'n1', email: 'wife@example.com', role: 'viewer' }, A)).status === 200, 'owner invites wife as viewer');
r = await call('/api/sync', { since: wSeq }, W);
ok(r.j.notes.length === 1 && r.j.notes[0].role === 'viewer' && r.j.items.length === 2 && r.j.members.length === 2, 'wife receives note+items+members as viewer');
wSeq = r.j.seq;
await call('/api/sync', { since: wSeq, ops: [{ t: 'item', id: 'i1', note_id: 'n1', f: { text: 'HACK' } }, { t: 'item', id: 'iX', note_id: 'n1', f: { text: 'new' } }, { t: 'note', id: 'n1', f: { title: 'HACK', deleted: 1 } }] }, W);
r = await call('/api/sync', { since: 0 }, A);
ok(r.j.items.find(i => i.id === 'i1').text === 'Milk' && !r.j.items.find(i => i.id === 'iX') && r.j.notes[0].title === 'Groceries', 'viewer writes rejected');
await call('/api/members', { note_id: 'n1', email: 'wife@example.com', role: 'editor' }, A);
await call('/api/sync', { since: 0, ops: [{ t: 'item', id: 'i1', note_id: 'n1', f: { checked: 1 } }, { t: 'note', id: 'n1', f: { deleted: 1 } }] }, W);
r = await call('/api/sync', { since: 0 }, A);
ok(r.j.items.find(i => i.id === 'i1').checked === 1 && r.j.notes.length === 1, 'editor can check; cannot delete note');
// guest creation: invite a non-allowlisted friend, they can sign in but not create
await call('/api/members', { note_id: 'n1', email: 'friend@gmail.com', role: 'viewer' }, A);
const F = await login('friend@gmail.com'); ok(!!F, 'invited guest can sign in');
ok((await call('/api/me', null, F)).j.canCreate === false, 'guest cannot create');
await call('/api/sync', { since: 0, ops: [{ t: 'note', id: 'fn', f: { title: 'spam' } }] }, F);
r = await call('/api/sync', { since: 0 }, F); ok(r.j.notes.length === 1 && r.j.notes[0].id === 'n1', 'guest note creation ignored');
// typing coalesces history
for (const t of ['B', 'Br', 'Bre', 'Bread']) await call('/api/sync', { since: 0, ops: [{ t: 'item', id: 'i3', note_id: 'n1', f: { pos: 3, kind: 'check', text: t } }] }, A);
await call('/api/sync', { since: 0, ops: [{ t: 'item', id: 'i2', note_id: 'n1', f: { deleted: 1 } }] }, A);
await call('/api/sync', { since: 0, ops: [{ t: 'item', id: 'i1', note_id: 'n1', f: { text: 'Oat milk' } }] }, W);
let hist = (await call('/api/history?note=n1', null, A)).j.entries;
console.log(hist.map(e => `${e.email.split('@')[0]} ${e.action} ${e.label}`).join(' | '));
ok(hist.filter(e => e.item_id === 'i3').length === 1 && hist.find(e => e.item_id === 'i3').label === 'Bread', 'typing coalesced to one "add Bread"');
ok((await call('/api/history?note=n1', null, (await login('wife@example.com')))).status === 200, 'member can read history');
// Undo/redo live in the app (command pattern); the server records each command's ops under its id
// and marks those history lines undone/done when the app sends the undo/redo ops.
const H = async () => (await call('/api/history?note=n1', null, A)).j.entries;
const items = async () => new Map((await call('/api/sync', { since: 0 }, A)).j.items.map((i) => [i.id, i]));
const sync1 = (ops, who = A) => call('/api/sync', { since: 0, ops }, who);
let before = (await H()).length;
await sync1([{ t: 'item', id: 'i2', note_id: 'n1', f: { deleted: 0 }, a: 'cmd-restore' }]); // bring Eggs back
await sync1([
  { t: 'item', id: 'i1', note_id: 'n1', f: { checked: 0 }, a: 'cmd-1' },
  { t: 'item', id: 'i3', note_id: 'n1', f: { checked: 1 }, a: 'cmd-1' },
]);
let hs = await H();
ok(hs.length === before + 3 && hs.filter((e) => e.action_id === 'cmd-1').length === 2, 'history lines carry their command id');
await sync1([
  { t: 'item', id: 'i3', note_id: 'n1', f: { checked: 0 }, u: 'cmd-1' },
  { t: 'item', id: 'i1', note_id: 'n1', f: { checked: 1 }, u: 'cmd-1' },
]);
let it = await items();
hs = await H();
ok(it.get('i1').checked === 1 && it.get('i3').checked === 0, 'undo ops change the data');
ok(hs.length === before + 3, 'undo adds no history lines');
ok(hs.filter((e) => e.action_id === 'cmd-1').every((e) => e.undone === 1), "the command's lines are marked undone");
await sync1([{ t: 'item', id: 'i1', note_id: 'n1', f: {}, r: 'cmd-1' }]); // field already changed by someone: empty op still marks
hs = await H();
ok(hs.filter((e) => e.action_id === 'cmd-1').every((e) => e.undone === 0), 'redo marks them done again (even with no field change)');
await sync1([{ t: 'item', id: 'i1', note_id: 'n1', f: {}, u: 'cmd-1' }]);
await sync1([{ t: 'item', id: 'i3', note_id: 'n1', f: { text: 'Bread rolls' }, a: 'cmd-2' }]);
hs = await H();
ok(hs.some((e) => e.action_id === 'cmd-1' && e.undone === 1) && hs.length === before + 4, 'a new command keeps undone lines in history');
await call('/api/sync', { since: 0, ops: [{ t: 'item', id: 'i3', note_id: 'n1', f: { text: 'Bread' }, a: 'cmd-3' }] }, A);
hs = await H();
ok(hs.filter((e) => e.action_id === 'cmd-3').length === 1 && hs.filter((e) => e.action_id === 'cmd-2').length === 1, 'edits from different commands are not merged together');
await sync1([{ t: 'note', id: 'n1', f: { title: 'Shopping' }, a: 'cmd-4' }]);
await sync1([{ t: 'note', id: 'n1', f: { title: 'Groceries' }, u: 'cmd-4' }]);
hs = await H();
ok((await call('/api/sync', { since: 0 }, A)).j.notes[0].title === 'Groceries' && hs.find((e) => e.action_id === 'cmd-4').undone === 1, 'rename undo');
await sync1([{ t: 'item', id: 'i1', note_id: 'n1', f: {}, r: 'cmd-1' }], F);
ok((await H()).some((e) => e.action_id === 'cmd-1' && e.undone === 1), "a viewer cannot mark someone's change");
ok((await call('/api/undo', { note_id: 'n1' }, A)).status === 404, 'no server-side undo endpoint');
// remove wife -> gone
wSeq = (await call('/api/sync', { since: 0 }, W)).j.seq;
await call('/api/members', { note_id: 'n1', email: 'wife@example.com', role: 'remove' }, A);
r = await call('/api/sync', { since: wSeq }, W); ok(r.j.gone.includes('n1'), 'removed member told note is gone');
ok((await call('/api/sync', { since: 0 }, W)).j.notes.length === 0, 'removed member sees nothing');
// delete + trash + restore
await call('/api/members', { note_id: 'n1', email: 'wife@example.com', role: 'editor' }, A);
wSeq = (await call('/api/sync', { since: 0 }, W)).j.seq;
await call('/api/sync', { since: 0, ops: [{ t: 'note', id: 'n1', f: { deleted: 1 } }] }, A);
r = await call('/api/sync', { since: wSeq }, W); ok(r.j.notes.some(n => n.id === 'n1' && n.deleted === 1), 'members told note deleted');
const trash = (await call('/api/trash', null, A)).j; ok(trash.notes.length === 1 && trash.notes[0].title === 'Groceries', 'note in trash');
ok((await call('/api/trash', null, W)).j.notes.length === 0, 'trash only shows own notes');
ok((await call('/api/restore-note', { id: 'n1' }, W)).status === 404, 'non-owner cannot restore');
await call('/api/restore-note', { id: 'n1' }, A);
r = await call('/api/sync', { since: 0 }, W); ok(r.j.notes.length === 1 && r.j.items.length === 3, 'restored note back for wife with items');
// logout all
const A2 = await login('me@example.com');
await call('/api/logout', { all: true }, A);
ok((await call('/api/me', null, A2)).status === 401, 'sign out everywhere revokes other sessions');
// html headers
const html = await fetch(B + '/'); const csp = html.headers.get('content-security-policy');
ok(csp.includes("connect-src 'self' ws://127.0.0.1:" + PORT), 'CSP allows own websocket only');


await new Promise((r) => { server.once('exit', r); server.kill(); });
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may still hold the file briefly */ }
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
