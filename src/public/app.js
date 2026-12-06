'use strict';
(() => {
  // ================================================================ state
  const INDENT = 26;
  const OPS_PER_REQUEST = 12;
  const POLL_FAST = 3000; // when the live connection is down
  const POLL_SLOW = 30000; // safety net while live

  const LS = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full / private mode */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
  };

  const S = {
    me: LS.get('nb.me', null), // { email, name, canCreate }
    config: { google: false, dev: false },
    seq: 0,
    notes: new Map(), // id -> note (+ role, pinned for me)
    members: new Map(), // note id -> Map(email -> { email, role, name })
    items: new Map(),
    pending: new Map(), // "item:<id>" -> { t, id, note_id, f: {changed fields}, v }
    collapsed: new Set(LS.get('nb.collapsed', [])),
    filter: LS.get('nb.filter', 'all'),
    query: '',
    route: null, // open note id
    activeId: null, // item being edited
    status: 'idle',
    cid: Math.random().toString(36).slice(2) + Date.now().toString(36), // this tab's connection id
    presence: new Map(), // note id -> [{ cid, email, name, item }]
  };

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const rowEls = new Map();
  let renderedNoteId = null;
  let drag = null;
  const flashIds = new Set();

  const ICON = {
    chevron: '<svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>',
    grip: '<svg viewBox="0 0 24 24"><path d="M5 8h14M5 12h14M5 16h14"/></svg>',
    people: '<svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="3.2"/><path d="M3 19c.6-3.3 3-5 6-5s5.4 1.7 6 5"/><circle cx="17" cy="9" r="2.4"/><path d="M16.5 14c2.3.2 3.9 1.7 4.5 4.5"/></svg>',
    lock: '<svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 018 0v3"/></svg>',
    eye: '<svg viewBox="0 0 24 24"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
    pin: '<svg viewBox="0 0 24 24"><path d="M9 4h6l-1 6 3 3H7l3-3-1-6zM12 13v7"/></svg>',
  };

  // ================================================================ utils
  function uid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16));
    return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  }
  const now = () => Date.now();
  const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');
  function h(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function ago(ts) {
    const s = Math.max(0, (now() - ts) / 1000);
    if (s < 45) return 'just now';
    if (s < 3600) return Math.round(s / 60) + 'm ago';
    if (s < 86400) return Math.round(s / 3600) + 'h ago';
    if (s < 86400 * 7) return Math.round(s / 86400) + 'd ago';
    return new Date(ts).toLocaleDateString();
  }
  const trunc = (s, n = 60) => { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

  // People
  function personName(email, fallbackName) {
    if (S.me && email === S.me.email) return 'You';
    if (fallbackName) return cap(fallbackName);
    for (const m of S.members.values()) { const p = m.get(email); if (p && p.name) return cap(p.name); }
    return email ? email.split('@')[0] : 'Someone';
  }
  function colorOf(email) {
    let x = 0;
    for (const c of String(email)) x = (x * 31 + c.charCodeAt(0)) >>> 0;
    return `hsl(${x % 360} 62% 48%)`;
  }
  function avatar(email, name) {
    const a = h('span', 'av', (name || email || '?').trim()[0] || '?');
    a.style.setProperty('--c', colorOf(email));
    a.title = name || email;
    return a;
  }
  function membersOf(noteId) {
    return [...(S.members.get(noteId) || new Map()).values()];
  }
  function noteRole(n) { return n ? n.role || (n.owner === S.me.email ? 'owner' : 'viewer') : null; }
  function canEdit(noteId) { const r = noteRole(S.notes.get(noteId)); return r === 'owner' || r === 'editor'; }
  function isShared(n) { return membersOf(n.id).length > 1 || n.owner !== S.me.email; }

  let toastTimer = 0;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 2800);
  }

  // ================================================================ persistence
  let saveTimer = 0;
  function saveCache() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 400);
  }
  function saveNow() {
    clearTimeout(saveTimer);
    if (!S.me) return;
    LS.set('nb.cache', {
      email: S.me.email,
      seq: S.seq,
      notes: [...S.notes.values()],
      items: [...S.items.values()].filter((i) => !i.deleted),
      members: [...S.members].map(([id, m]) => [id, [...m.values()]]),
    });
    LS.set('nb.pending', [...S.pending.values()]);
    LS.set('nb.undo', { email: S.me.email, notes: [...histories].map(([id, h]) => [id, { undos: h.undos, redos: h.redos }]) });
  }
  function loadCache() {
    const c = LS.get('nb.cache', null);
    if (!c || !S.me || c.email !== S.me.email) return;
    S.seq = c.seq || 0;
    S.notes = new Map((c.notes || []).map((n) => [n.id, n]));
    S.items = new Map((c.items || []).map((i) => [i.id, i]));
    S.members = new Map((c.members || []).map(([id, list]) => [id, new Map(list.map((p) => [p.email, p]))]));
    S.pending = new Map((LS.get('nb.pending', []) || []).map((e) => {
      e.tag = e.tag || '';
      e.k = e.k || e.t + ':' + e.id + '|' + e.tag;
      return [e.k, e];
    }));
    const u = LS.get('nb.undo', null);
    histories.clear();
    if (u && u.email === S.me.email) {
      for (const [id, h] of u.notes || []) {
        const hist = new History();
        hist.undos = (h.undos || []).map(EditCommand.from);
        hist.redos = (h.redos || []).map(EditCommand.from);
        histories.set(id, hist);
      }
    }
  }
  function clearLocal() {
    S.seq = 0;
    S.notes.clear();
    S.items.clear();
    S.members.clear();
    S.pending.clear();
    histories.clear();
    LS.del('nb.cache');
    LS.del('nb.pending');
    LS.del('nb.undo');
  }
  function saveCollapsed() { LS.set('nb.collapsed', [...S.collapsed]); }

  // ================================================================ mutations (local first, then queued)
  // Ops wait in S.pending, one entry per item/note per command, in order. `tag` names the command:
  // 'a:<id>' did it, 'u:<id>' undid it, 'r:<id>' redid it, '' = not undoable (e.g. creating a note).
  function queue(t, id, noteId, f, tag = '') {
    const key = t + ':' + id + '|' + tag;
    const e = S.pending.get(key) || { k: key, t, id, note_id: noteId, f: {}, v: 0, tag };
    Object.assign(e.f, f);
    e.v++;
    S.pending.set(key, e);
    saveCache();
    setStatus('pending');
    scheduleSync();
  }
  // All unsent fields for one item/note, merged in order (null if none).
  function pendingFields(t, id) {
    let f = null;
    for (const e of S.pending.values()) if (e.t === t && e.id === id) f = Object.assign(f || {}, e.f);
    return f;
  }
  function bumpNote(noteId) {
    const n = S.notes.get(noteId);
    if (n) { n.updated_at = now(); n.updated_by = S.me.email; }
  }
  // setItem / createItem / setNote are the only ways the app changes data. They run inside a
  // command, which records the change so it can be undone.
  function setItem(id, f) {
    const it = S.items.get(id);
    if (!it || !canEdit(it.note_id)) return;
    track('item', id, Object.keys(f));
    Object.assign(it, f, { updated_at: now(), updated_by: S.me.email });
    queue('item', id, it.note_id, f, tagNow());
    bumpNote(it.note_id);
  }
  function setNote(id, f) {
    const n = S.notes.get(id);
    if (!n) return;
    track('note', id, Object.keys(f));
    Object.assign(n, f, { updated_at: now(), updated_by: S.me.email });
    queue('note', id, null, f, tagNow());
  }

  // ================================================================ commands: undo & redo
  // Command pattern. Every edit runs as a command through its note's History:
  //   history.execute(cmd)  runs it, puts it on the undo stack, empties the redo stack
  //   history.undo()        takes the newest command off the undo stack, undoes it, puts it on redo
  //   history.redo()        the reverse
  // EditCommand records which fields its edit changed (before -> after), so every kind of edit
  // undoes the same way. On a shared note, undo/redo skip any field someone else has changed
  // since, so their work is never overwritten.
  const ITEM_FIELDS = ['parent_id', 'pos', 'kind', 'text', 'checked', 'deleted'];
  const MERGE_MS = 2000; // typing in the same line within this time stays one command
  const MAX_UNDO = 100;
  const same = (a, b) => (a ?? null) === (b ?? null);
  let recording = null; // the command whose edit is running right now
  let quiet = 0; // > 0 while making changes that are deliberately not undoable

  function track(t, id, keys, created = false) {
    if (recording) recording.track(t, id, keys, created);
    else if (!quiet) console.error('Change made outside a command', t, id, keys);
  }
  const tagNow = () => (recording ? 'a:' + recording.id : '');
  function quietly(fn) {
    quiet++;
    try { return fn(); } finally { quiet--; }
  }

  class Command {
    constructor(noteId, name) {
      this.id = uid();
      this.noteId = noteId;
      this.name = name;
      this.at = now();
    }
    execute() {}
    undo() {}
    redo() {}
  }

  class EditCommand extends Command {
    constructor(noteId, name, edit, mergeKey = null) {
      super(noteId, name);
      this.edit = edit; // the function that makes the change
      this.mergeKey = mergeKey;
      this.changes = []; // [{ t: 'item' | 'note', id, created, before: {field: value}, after: {...}, snap }]
    }
    static from(o) { return Object.assign(new EditCommand(o.noteId, o.name, null, o.mergeKey), o); }
    toJSON() {
      const { id, noteId, name, at, mergeKey, changes, caretBefore, caretAfter } = this;
      return { id, noteId, name, at, mergeKey, changes, caretBefore, caretAfter };
    }

    execute() {
      if (!this.caretBefore) this.caretBefore = caretNow(); // typing on keeps the first one
      const outer = recording;
      recording = this;
      let result;
      try { result = this.edit(); } finally { recording = outer; }
      this.caretAfter = caretNow();
      this.at = now();
      // note where each field ended up; forget fields that ended where they started
      this.changes = this.changes.filter((c) => {
        const cur = c.t === 'item' ? S.items.get(c.id) : S.notes.get(c.id);
        if (!cur) return false;
        for (const k of c.created ? ITEM_FIELDS : Object.keys(c.before)) c.after[k] = cur[k] ?? null;
        if (c.t === 'item') c.snap = Object.fromEntries(ITEM_FIELDS.map((k) => [k, cur[k] ?? null]));
        if (c.created) return true;
        for (const k of Object.keys(c.before)) if (same(c.before[k], c.after[k])) { delete c.before[k]; delete c.after[k]; }
        return Object.keys(c.before).length > 0;
      });
      return result;
    }
    track(t, id, keys, created) {
      let c = this.changes.find((x) => x.t === t && x.id === id);
      if (!c) {
        c = { t, id, created, before: created ? { deleted: 1 } : {}, after: {} };
        this.changes.push(c);
      }
      if (c.created) return;
      const cur = t === 'item' ? S.items.get(id) : S.notes.get(id);
      for (const k of keys) if (!(k in c.before)) c.before[k] = cur ? cur[k] ?? null : null;
    }
    undo() { this.apply('before', 'after', 'u'); }
    redo() { this.apply('after', 'before', 'r'); }
    // Sets each recorded field to its `to` value where it still holds its `from` value.
    apply(to, from, tag) {
      const list = to === 'before' ? [...this.changes].reverse() : this.changes;
      for (const c of list) {
        const cur = c.t === 'item' ? (S.items.get(c.id) || { ...c.snap, deleted: 1 }) : (S.notes.get(c.id) || {});
        const f = {};
        for (const [k, v] of Object.entries(c[to])) {
          const untouched = (c.created && to === 'after') || same(cur[k], c[from][k]);
          if (untouched && !same(cur[k], v)) f[k] = v;
        }
        applyFields(c, this.noteId, f, tag + ':' + this.id);
      }
    }
  }

  // Writes undo/redo results. Always queues an op (even an empty one): it tells the server to
  // mark this command's history lines undone or done again.
  function applyFields(c, noteId, f, tag) {
    const stamp = { updated_at: now(), updated_by: S.me.email };
    if (c.t === 'item') {
      let it = S.items.get(c.id);
      if (!it && Object.keys(f).length) { it = { id: c.id, note_id: noteId, ...c.snap, deleted: 1 }; S.items.set(c.id, it); }
      if (it) Object.assign(it, f, stamp);
      queue('item', c.id, noteId, f, tag);
    } else {
      const n = S.notes.get(c.id);
      if (n) Object.assign(n, f, stamp);
      queue('note', c.id, null, f, tag);
    }
    bumpNote(noteId);
  }

  class History {
    constructor() {
      this.undos = [];
      this.redos = [];
    }
    execute(cmd) {
      if (recording) return cmd.edit(); // already inside a command: becomes part of it
      const last = this.undos[this.undos.length - 1];
      let result;
      if (cmd.mergeKey && last && last.mergeKey === cmd.mergeKey && !this.redos.length && now() - last.at < MERGE_MS) {
        last.edit = cmd.edit; // still typing in the same line: grow the same command
        result = last.execute();
        if (!last.changes.length) this.undos.pop();
      } else {
        result = cmd.execute();
        if (!cmd.changes.length) return result; // nothing changed, nothing to undo
        this.undos.push(cmd);
        if (this.undos.length > MAX_UNDO) this.undos.shift();
      }
      this.redos = [];
      historyChanged();
      return result;
    }
    undo() {
      const cmd = this.undos.pop();
      if (cmd) { cmd.undo(); this.redos.push(cmd); historyChanged(); }
      return cmd;
    }
    redo() {
      const cmd = this.redos.pop();
      if (cmd) { cmd.redo(); this.undos.push(cmd); historyChanged(); }
      return cmd;
    }
  }

  const histories = new Map(); // note id -> History
  function historyOf(noteId) {
    if (!histories.has(noteId)) histories.set(noteId, new History());
    return histories.get(noteId);
  }
  // Runs `edit` as one undoable command on a note. Returns whatever `edit` returns.
  function command(noteId, name, edit, mergeKey = null) {
    if (!noteId || !canEdit(noteId)) return undefined;
    return historyOf(noteId).execute(new EditCommand(noteId, name, edit, mergeKey));
  }
  function historyChanged() {
    saveCache();
    updateUndoButtons();
  }
  function undoRedo(redo) {
    const noteId = S.route;
    if (!noteId || !canEdit(noteId)) return;
    const typing = !!caretNow(); // only move the cursor if the keyboard is up; never pop it open
    const cmd = redo ? historyOf(noteId).redo() : historyOf(noteId).undo();
    if (!cmd) return;
    render();
    const title = $('#note-title');
    if (document.activeElement === title) title.value = (S.notes.get(noteId) || {}).title || '';
    if (typing) restoreCaret(redo ? cmd.caretAfter : cmd.caretBefore);
    toast((redo ? 'Redone: ' : 'Undone: ') + cmd.name);
  }
  // Where the cursor is: { id, off } in an item, { title: true, off } in the title, or null.
  function caretNow() {
    const a = document.activeElement;
    if (!a) return null;
    if (a.id === 'note-title') return { title: true, off: a.selectionStart || 0 };
    if (a.classList && a.classList.contains('txt')) return { id: a.closest('.row').dataset.id, off: caretOffset(a) };
    return null;
  }
  function restoreCaret(c) {
    if (c && c.title) {
      const t = $('#note-title');
      t.focus({ preventScroll: true });
      const off = Math.min(c.off, t.value.length);
      t.setSelectionRange(off, off);
    } else if (c && rowEls.has(c.id)) {
      focusItem(c.id, Math.min(c.off, rowEls.get(c.id)._txt.textContent.length));
    } // otherwise the cursor stays where it is (render keeps it if its line still exists)
  }
  function updateUndoButtons() {
    const editable = !!S.route && canEdit(S.route);
    const h = S.route && histories.get(S.route);
    $('#undo-btn').hidden = $('#redo-btn').hidden = !editable;
    $('#undo-btn').disabled = !(h && h.undos.length);
    $('#redo-btn').disabled = !(h && h.redos.length);
  }
  const quote = (t) => '“' + trunc(t || '') + '”';

  function setPinned(id, pinned) {
    const n = S.notes.get(id);
    if (!n) return;
    n.pinned = pinned;
    queue('pin', id, null, { pinned });
  }

  // ---------------------------------------------------------------- tree helpers
  function buildTree(noteId) {
    const list = [];
    for (const it of S.items.values()) if (it.note_id === noteId && !it.deleted) list.push(it);
    const byId = new Map(list.map((i) => [i.id, i]));
    const parentOf = new Map();
    for (const it of list) {
      let p = it.parent_id && byId.has(it.parent_id) ? it.parent_id : '';
      if (p) { // guard against cycles created by two people moving things at once
        const seen = new Set([it.id]);
        let q = p;
        while (q) {
          if (seen.has(q)) { p = ''; break; }
          seen.add(q);
          const qi = byId.get(q);
          q = qi && qi.parent_id && byId.has(qi.parent_id) ? qi.parent_id : '';
        }
      }
      parentOf.set(it.id, p);
    }
    const kids = new Map();
    for (const it of list) {
      const p = parentOf.get(it.id);
      if (!kids.has(p)) kids.set(p, []);
      kids.get(p).push(it);
    }
    for (const arr of kids.values()) arr.sort((a, b) => a.pos - b.pos || (a.id < b.id ? -1 : 1));
    return { byId, parentOf, kids };
  }
  function flatten(T) {
    const out = [];
    const walk = (p, d) => {
      for (const it of T.kids.get(p) || []) {
        const ch = T.kids.get(it.id);
        const hasKids = !!(ch && ch.length);
        out.push({ it, depth: d, hasKids });
        if (hasKids && !S.collapsed.has(it.id)) walk(it.id, d + 1);
      }
    };
    walk('', 0);
    return out;
  }
  function descendants(T, id) {
    const out = [];
    const walk = (p) => { for (const c of T.kids.get(p) || []) { out.push(c); walk(c.id); } };
    walk(id);
    return out;
  }
  function sib(id) {
    const it = S.items.get(id);
    const T = buildTree(it.note_id);
    const p = T.parentOf.get(id) || '';
    const sibs = T.kids.get(p) || [];
    return { it, T, p, sibs, idx: sibs.findIndex((s) => s.id === id) };
  }
  // Position for inserting at `index` among the children of parentId (ignoring `exclude`).
  function placeAt(T, parentId, index, exclude) {
    const sibs = (T.kids.get(parentId || '') || []).filter((s) => !exclude.has(s.id));
    const a = index > 0 ? sibs[index - 1].pos : null;
    const b = index < sibs.length ? sibs[index].pos : null;
    let pos;
    if (a == null && b == null) pos = 1;
    else if (a == null) pos = b - 1;
    else if (b == null) pos = a + 1;
    else pos = (a + b) / 2;
    if (a != null && b != null && !(pos > a && pos < b)) {
      sibs.forEach((s, i) => setItem(s.id, { pos: (i < index ? i : i + 1) + 1 }));
      pos = index + 1;
    }
    return pos;
  }

  // ---------------------------------------------------------------- item actions
  function createItem(noteId, parentId, index, kind, text, checked = 0) {
    if (!canEdit(noteId)) return null;
    const T = buildTree(noteId);
    const pos = placeAt(T, parentId, index, new Set());
    const it = {
      id: uid(), note_id: noteId, parent_id: parentId || null, pos, kind, text,
      checked, deleted: 0, updated_at: now(), updated_by: S.me.email,
    };
    track('item', it.id, [], true);
    S.items.set(it.id, it);
    queue('item', it.id, noteId, { parent_id: it.parent_id, pos, kind, text, checked, deleted: 0 }, tagNow());
    bumpNote(noteId);
    return it.id;
  }
  function moveItem(id, parentId, index) {
    const it = S.items.get(id);
    const T = buildTree(it.note_id);
    const pos = placeAt(T, parentId, index, new Set([id]));
    setItem(id, { parent_id: parentId || null, pos });
  }
  function indent(id) {
    const { it, T, p, sibs, idx } = sib(id);
    if (idx <= 0) return false;
    const np = sibs[idx - 1];
    if (S.collapsed.delete(np.id)) saveCollapsed();
    moveItem(id, np.id, (T.kids.get(np.id) || []).length);
    settleParents(it.note_id, p);
    settleParents(it.note_id, np.id);
    return true;
  }
  function outdent(id) {
    const { it, T, p } = sib(id);
    if (!p) return false;
    const gp = T.parentOf.get(p) || '';
    const gs = T.kids.get(gp) || [];
    moveItem(id, gp, gs.findIndex((s) => s.id === p) + 1);
    settleParents(it.note_id, p);
    settleParents(it.note_id, gp);
    return true;
  }
  function moveUp(id) {
    const { p, idx } = sib(id);
    if (idx <= 0) return false;
    moveItem(id, p, idx - 1);
    return true;
  }
  function moveDown(id) {
    const { p, sibs, idx } = sib(id);
    if (idx < 0 || idx >= sibs.length - 1) return false;
    moveItem(id, p, idx + 1);
    return true;
  }
  function deleteItem(id) {
    const { it, T, p } = sib(id);
    for (const d of [it, ...descendants(T, id)]) setItem(d.id, { deleted: 1 });
    settleParents(it.note_id, p);
  }
  function toggleCheck(id) {
    const { it, T } = sib(id);
    const v = it.checked ? 0 : 1;
    setItem(id, { checked: v });
    // A parent's tick means "everything under it is done": the whole sub-tree follows it ...
    for (const d of descendants(T, id)) if (d.kind === 'check' && !d.checked !== !v) setItem(d.id, { checked: v });
    // ... and parents follow their children.
    settleParents(it.note_id, T.parentOf.get(id));
  }
  // From parentId upward: each checkbox parent is ticked exactly when all its checkbox children are.
  // A parent left with no checkbox children keeps its tick.
  function settleParents(noteId, parentId) {
    const T = buildTree(noteId);
    for (let p = parentId; p; p = T.parentOf.get(p)) {
      const parent = T.byId.get(p);
      if (!parent || parent.kind !== 'check') break;
      const boxes = (T.kids.get(p) || []).filter((c) => c.kind === 'check');
      if (!boxes.length) break;
      const done = boxes.every((c) => c.checked) ? 1 : 0;
      if (!parent.checked === !done) break;
      setItem(p, { checked: done });
    }
  }
  function setKind(id, kind) {
    const it = S.items.get(id);
    if (!it) return;
    setItem(id, { kind: it.kind === kind ? 'text' : kind });
  }
  function toggleCollapse(id) {
    if (S.collapsed.has(id)) S.collapsed.delete(id); else S.collapsed.add(id);
    saveCollapsed();
    render();
  }

  // ================================================================ server calls & sync
  let syncing = false;
  let syncAgain = false;
  let syncTimer = 0;

  function scheduleSync(ms) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(sync, ms != null ? ms : live.ready ? 150 : 450);
  }

  function setStatus(s) {
    S.status = s;
    const label = { offline: 'Offline', error: 'Sync error' }[s] || '';
    const title = {
      ok: live.ready ? 'Live — changes appear instantly' : 'All changes synced',
      pending: 'Saving…', offline: 'Offline — changes are kept on this phone', error: 'Could not sync — will retry',
    }[s] || '';
    for (const e of $$('.status')) {
      e.className = 'status s-' + s + (s === 'ok' && !live.ready ? ' s-poll' : '');
      e.textContent = label;
      e.title = title;
    }
  }

  async function api(path, body) {
    const r = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', 'x-cid': S.cid },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      credentials: 'same-origin',
    });
    let j = null;
    try { j = await r.json(); } catch { /* not json */ }
    if (!r.ok) {
      const e = new Error((j && j.error) || 'HTTP ' + r.status);
      e.status = r.status;
      throw e;
    }
    return j;
  }

  async function sync() {
    if (!S.me) return;
    if (syncing) { syncAgain = true; return; }
    syncing = true;
    clearTimeout(syncTimer);
    try {
      do {
        syncAgain = false;
        const order = { note: 0, item: 1, pin: 2 };
        const batch = [...S.pending.values()].sort((a, b) => order[a.t] - order[b.t]).slice(0, OPS_PER_REQUEST);
        const sent = batch.map((e) => [e.k, e.v]);
        const since = S.seq;
        const res = await api('/api/sync', {
          since,
          ops: batch.map((e) => ({ t: e.t, id: e.id, note_id: e.note_id, f: e.f, ...(e.tag ? { [e.tag[0]]: e.tag.slice(2) } : {}) })),
        });
        for (const [k, v] of sent) {
          const e = S.pending.get(k);
          if (e && e.v === v) S.pending.delete(k);
        }
        if (res.seq < since) { // server database was reset: start over
          S.seq = 0; S.notes.clear(); S.items.clear(); S.members.clear();
          syncAgain = true;
          continue;
        }
        applyRemote(res);
        if (S.pending.size) syncAgain = true;
      } while (syncAgain);
      setStatus('ok');
    } catch (e) {
      if (e.status === 401) signedOut('Please sign in again');
      else setStatus(navigator.onLine === false || e instanceof TypeError ? 'offline' : 'error');
    } finally {
      syncing = false;
      saveCache();
    }
  }

  function dropNote(id) {
    S.notes.delete(id);
    S.members.delete(id);
    for (const [iid, it] of S.items) if (it.note_id === id) S.items.delete(iid);
    for (const [k, e] of S.pending) if (e.id === id || e.note_id === id) S.pending.delete(k);
    histories.delete(id);
  }

  function applyRemote(res) {
    let changed = false;
    let lostCurrent = false;
    const lose = (id) => {
      if (!S.notes.has(id)) return;
      dropNote(id);
      if (S.route === id) lostCurrent = true;
      changed = true;
    };
    for (const id of res.gone || []) lose(id);
    for (const n of res.notes) {
      if (n.deleted) { lose(n.id); continue; }
      const merged = Object.assign({}, n, pendingFields('note', n.id), pendingFields('pin', n.id));
      const prev = S.notes.get(n.id);
      if (!prev || JSON.stringify(prev) !== JSON.stringify(merged)) changed = true;
      S.notes.set(n.id, merged);
    }
    for (const m of res.members || []) {
      if (!S.members.has(m.note_id)) S.members.set(m.note_id, new Map());
      const map = S.members.get(m.note_id);
      if (m.removed) map.delete(m.email);
      else map.set(m.email, { email: m.email, role: m.role, name: m.name || '' });
      changed = true;
    }
    for (const it of res.items) {
      if (!S.notes.has(it.note_id)) continue;
      const p = pendingFields('item', it.id);
      const prev = S.items.get(it.id);
      const merged = Object.assign({}, it, p);
      if (merged.deleted) {
        if (prev) { S.items.delete(it.id); changed = true; }
        continue;
      }
      if (!prev || prev.text !== merged.text || prev.checked !== merged.checked || prev.kind !== merged.kind ||
          prev.pos !== merged.pos || (prev.parent_id || null) !== (merged.parent_id || null)) {
        changed = true;
        if (it.updated_by !== S.me.email && !p && it.note_id === S.route) flashIds.add(it.id);
      }
      S.items.set(it.id, merged);
    }
    S.seq = res.seq;
    if (lostCurrent) {
      toast('That note was deleted or you no longer have access');
      goList();
    } else if (changed) {
      render();
    }
  }

  // ================================================================ live connection (instant updates + presence)
  const live = { ws: null, ready: false, retry: 0, timer: 0, ping: 0 };

  function connectLive() {
    if (!S.me || live.ws || document.visibilityState !== 'visible') return;
    let ws;
    try {
      ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/ws?cid=' + S.cid);
    } catch { return; }
    live.ws = ws;
    ws.onopen = () => {
      live.ready = true;
      live.retry = 0;
      clearInterval(live.ping);
      live.ping = setInterval(() => { try { ws.send('ping'); } catch { /* closed */ } }, 25000);
      sendPresence(true);
      sync();
      setStatus(S.pending.size ? 'pending' : 'ok');
    };
    ws.onmessage = (e) => {
      if (e.data === 'pong') return;
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m.t === 'poke') sync();
      else if (m.t === 'presence') {
        S.presence.set(m.note, (m.list || []).filter((p) => p.cid !== S.cid));
        renderPresence();
      }
    };
    ws.onclose = () => {
      clearInterval(live.ping);
      const wasReady = live.ready;
      live.ws = null;
      live.ready = false;
      S.presence.clear();
      renderPresence();
      if (wasReady) setStatus(S.status);
      if (S.me && document.visibilityState === 'visible') {
        clearTimeout(live.timer);
        live.timer = setTimeout(connectLive, Math.min(30000, 1000 * 2 ** live.retry++));
      }
    };
    ws.onerror = () => {};
  }
  function disconnectLive() {
    clearTimeout(live.timer);
    if (live.ws) { try { live.ws.close(); } catch { /* ignore */ } }
  }

  let presenceTimer = 0;
  let lastPresence = '';
  function sendPresence(force) {
    clearTimeout(presenceTimer);
    presenceTimer = setTimeout(() => {
      if (!live.ready) return;
      const msg = JSON.stringify({ t: 'presence', note: S.route, item: S.route ? S.activeId : null });
      if (msg === lastPresence && !force) return;
      lastPresence = msg;
      try { live.ws.send(msg); } catch { /* closed */ }
    }, force ? 0 : 120);
  }

  function renderPresence() {
    const box = $('#presence');
    box.textContent = '';
    for (const el of rowEls.values()) { el.classList.remove('others'); }
    if (!S.route) return;
    const list = S.presence.get(S.route) || [];
    const seen = new Set();
    for (const p of list) {
      if (p.email === S.me.email || seen.has(p.email)) continue;
      seen.add(p.email);
      const a = avatar(p.email, p.name);
      a.title = cap(p.name || p.email) + ' is here';
      box.append(a);
    }
    for (const p of list) {
      if (!p.item || p.email === S.me.email) continue;
      const row = rowEls.get(p.item);
      if (!row) continue;
      row.classList.add('others');
      row.style.setProperty('--c', colorOf(p.email));
      row._who.textContent = cap(p.name || p.email.split('@')[0]);
    }
  }

  // ================================================================ rendering
  function show(view) {
    for (const v of ['login', 'list', 'note']) $('#' + v + '-view').hidden = v !== view;
    if (view !== 'note') document.body.classList.remove('editing', 'readonly');
  }

  function render() {
    if (drag) return;
    if (!S.me) { renderLogin(); return; }
    if (S.route) renderNote(); else renderList();
  }

  function renderLogin() {
    show('login');
    $('#google-btn').hidden = !S.config.google;
    $('#dev-form').hidden = !S.config.dev;
    const m = /login-error=([a-z_]+)/.exec(location.hash);
    const err = $('#login-error');
    if (m) {
      err.textContent = {
        not_invited: 'This Google account has not been invited yet. Ask the note owner to invite this exact address.',
        cancelled: 'Sign-in was cancelled.',
        expired: 'Sign-in took too long. Please try again.',
        not_configured: 'Google sign-in is not set up on the server yet.',
      }[m[1]] || 'Google sign-in failed. Please try again.';
      err.hidden = false;
      history.replaceState(null, '', '#/');
    }
    if (!S.config.google && !S.config.dev && err.hidden) {
      err.textContent = 'Sign-in is not configured on the server yet.';
      err.hidden = false;
    }
  }

  // ---------------------------------------------------------------- list
  function renderList() {
    show('list');
    $('#account-btn').textContent = '';
    $('#account-btn').append((S.me.name || S.me.email)[0].toUpperCase());
    $('#new-note').hidden = !S.me.canCreate;
    for (const b of $$('#filter button')) b.classList.toggle('on', b.dataset.f === S.filter);

    const byNote = new Map();
    for (const it of S.items.values()) {
      if (it.deleted) continue;
      if (!byNote.has(it.note_id)) byNote.set(it.note_id, []);
      byNote.get(it.note_id).push(it);
    }
    const q = S.query.trim().toLowerCase();
    let notes = [...S.notes.values()].filter((n) => !n.deleted);
    if (S.filter === 'shared') notes = notes.filter(isShared);
    if (S.filter === 'private') notes = notes.filter((n) => !isShared(n));
    if (q) {
      notes = notes.filter((n) => (n.title || '').toLowerCase().includes(q) ||
        (byNote.get(n.id) || []).some((i) => i.text.toLowerCase().includes(q)));
    }
    notes.sort((a, b) => (b.pinned - a.pinned) || (b.updated_at - a.updated_at));

    const wrap = $('#cards');
    wrap.textContent = '';
    const pinned = notes.filter((n) => n.pinned);
    const rest = notes.filter((n) => !n.pinned);
    if (pinned.length) {
      wrap.append(h('div', 'section-label', 'Pinned'));
      for (const n of pinned) wrap.append(card(n, byNote.get(n.id) || []));
      if (rest.length) wrap.append(h('div', 'section-label', 'Notes'));
    }
    for (const n of rest) wrap.append(card(n, byNote.get(n.id) || []));

    const empty = $('#list-empty');
    empty.hidden = notes.length > 0;
    empty.textContent = q ? 'Nothing matches “' + S.query.trim() + '”.'
      : S.filter === 'shared' ? 'No shared notes yet. Open a note and tap “Private” to invite someone.'
      : S.filter === 'private' ? 'No private notes.'
      : S.me.canCreate ? 'No notes yet. Tap + to make one.'
      : 'Nothing has been shared with you yet.';
  }

  function shareLabel(n) {
    const role = noteRole(n);
    if (role !== 'owner') return role === 'viewer' ? 'View only · ' + personName(n.owner) : 'From ' + personName(n.owner);
    const others = membersOf(n.id).length - 1;
    return others > 0 ? 'Shared · ' + others : 'Private';
  }

  function card(n, items) {
    const c = h('button', 'card');
    c.type = 'button';
    const top = h('div', 'card-top');
    const ordered = flatten(buildTree(n.id)).map((r) => r.it);
    const firstText = (ordered.find((i) => i.text.trim()) || {}).text;
    const title = h('div', 'card-title' + (n.title || firstText ? '' : ' untitled'), n.title || firstText || 'Untitled');
    const icons = h('div', 'card-icons');
    if (n.pinned) icons.insertAdjacentHTML('beforeend', ICON.pin);
    if (isShared(n)) { icons.insertAdjacentHTML('beforeend', ICON.people); icons.lastElementChild.classList.add('shared-ic'); }
    top.append(title, icons);
    c.append(top);

    const previewTexts = ordered.map((i) => i.text.trim()).filter(Boolean).filter((t) => t !== title.textContent).slice(0, 3);
    if (previewTexts.length) c.append(h('div', 'card-preview', previewTexts.join(' · ')));

    const meta = h('div', 'card-meta');
    meta.append(h('span', 'badge' + (isShared(n) ? ' shared' : ''), shareLabel(n)));
    meta.append(h('span', '', ago(n.updated_at) + (n.updated_by && n.updated_by !== S.me.email ? ' · ' + personName(n.updated_by) : '')));
    const checks = items.filter((i) => i.kind === 'check');
    if (checks.length) {
      const done = checks.filter((i) => i.checked).length;
      meta.append(h('span', '', done + '/' + checks.length));
      const bar = h('div', 'progress');
      const fill = h('i');
      fill.style.width = Math.round((done / checks.length) * 100) + '%';
      bar.append(fill);
      meta.append(bar);
    }
    c.append(meta);
    c.addEventListener('click', () => openNote(n.id));
    return c;
  }

  // ---------------------------------------------------------------- note
  function renderNote() {
    const n = S.notes.get(S.route);
    if (!n || n.deleted) { goList(); return; }
    show('note');
    const editable = canEdit(n.id);
    document.body.classList.toggle('readonly', !editable);
    $('#readonly-banner').hidden = editable;
    if (renderedNoteId !== n.id) {
      $('#items').textContent = '';
      rowEls.clear();
      renderedNoteId = n.id;
    }
    const title = $('#note-title');
    title.readOnly = !editable;
    if (document.activeElement !== title && title.value !== (n.title || '')) title.value = n.title || '';

    const share = $('#share-btn');
    const role = noteRole(n);
    share.innerHTML = isShared(n) ? (role === 'viewer' ? ICON.eye : ICON.people) : ICON.lock;
    share.append(shareLabel(n));
    share.classList.toggle('on', isShared(n));

    const people = membersOf(n.id).filter((m) => m.email !== S.me.email);
    $('#note-meta').textContent = (people.length ? 'With ' + people.map((m) => personName(m.email, m.name)).join(', ') : 'Only you') +
      ' · edited ' + ago(n.updated_at) + (n.updated_by && n.updated_by !== S.me.email ? ' by ' + personName(n.updated_by) : '');

    // remember focus so re-ordering rows never drops the keyboard
    const active = document.activeElement;
    const activeId = active && active.classList && active.classList.contains('txt') ? active.closest('.row').dataset.id : null;
    const activeOff = activeId ? caretOffset(active) : 0;

    const flat = flatten(buildTree(n.id));
    const container = $('#items');
    const want = new Set(flat.map((r) => r.it.id));
    for (const [id, el] of rowEls) if (!want.has(id)) { el.remove(); rowEls.delete(id); }
    let cursor = container.firstElementChild;
    for (const r of flat) {
      let el = rowEls.get(r.it.id);
      if (!el) { el = makeRow(r.it.id); rowEls.set(r.it.id, el); }
      updateRow(el, r, editable);
      if (cursor === el) cursor = cursor.nextElementSibling;
      else container.insertBefore(el, cursor);
    }
    if (activeId && rowEls.has(activeId) && document.activeElement !== rowEls.get(activeId)._txt) {
      focusItem(activeId, activeOff);
    }
    for (const id of flashIds) {
      const el = rowEls.get(id);
      if (el) { el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }
    }
    flashIds.clear();
    renderPresence();
    updateToolbar();
    updateUndoButtons();
  }

  function updateRow(row, r, editable) {
    const it = r.it;
    row.style.setProperty('--d', r.depth);
    row.classList.remove('kind-check', 'kind-bullet', 'kind-text');
    row.classList.add('kind-' + it.kind);
    row.classList.toggle('checked', !!it.checked && it.kind === 'check');
    row.classList.toggle('has-kids', r.hasKids);
    row.classList.toggle('collapsed', r.hasKids && S.collapsed.has(it.id));
    const txt = row._txt;
    const mode = editable ? (PLAINTEXT ? 'plaintext-only' : 'true') : 'false';
    if (txt.contentEditable !== mode) txt.contentEditable = mode;
    if (txt.textContent !== it.text) {
      if (document.activeElement === txt) {
        const off = caretOffset(txt);
        txt.textContent = it.text;
        setCaret(txt, Math.min(off, it.text.length));
      } else {
        txt.textContent = it.text;
      }
    }
  }

  let PLAINTEXT = false;
  function makeRow(id) {
    const row = h('div', 'row');
    row.dataset.id = id;
    const caret = h('button', 'caret');
    caret.type = 'button';
    caret.tabIndex = -1;
    caret.setAttribute('aria-label', 'Expand or collapse');
    caret.innerHTML = ICON.chevron;
    const mark = h('span', 'mark');
    const box = h('button', 'box');
    box.type = 'button';
    box.tabIndex = -1;
    box.setAttribute('aria-label', 'Toggle done');
    mark.append(box);
    const txt = h('div', 'txt');
    txt.spellcheck = true;
    txt.setAttribute('autocapitalize', 'sentences');
    txt.setAttribute('enterkeyhint', 'enter');
    txt.dataset.ph = 'List item';
    const handle = h('div', 'handle');
    handle.innerHTML = ICON.grip;
    handle.setAttribute('aria-label', 'Drag to move');
    const who = h('span', 'who');
    row.append(caret, mark, txt, who, handle);
    row._txt = txt;
    row._who = who;

    for (const b of [caret, box]) b.addEventListener('mousedown', (e) => e.preventDefault());
    caret.addEventListener('click', () => toggleCollapse(id));
    box.addEventListener('click', () => {
      const it = S.items.get(id);
      if (it && it.kind === 'check' && canEdit(it.note_id)) { checkCommand(id); render(); }
    });
    txt.addEventListener('input', () => {
      let text = txt.textContent;
      if (text.includes('\n')) { text = text.replace(/\n/g, ' '); txt.textContent = text; setCaret(txt, text.length); }
      const it = S.items.get(id);
      if (it) command(it.note_id, 'Typing in ' + quote(text), () => setItem(id, { text }), 'text:' + id);
    });
    txt.addEventListener('keydown', (e) => onKey(e, id, txt));
    txt.addEventListener('beforeinput', (e) => {
      if (e.inputType === 'insertParagraph' || e.inputType === 'insertLineBreak') { e.preventDefault(); onEnter(id, txt); }
    });
    txt.addEventListener('paste', (e) => onPaste(e, id, txt));
    txt.addEventListener('focus', () => {
      S.activeId = id;
      document.body.classList.add('editing');
      placeToolbar();
      updateToolbar();
      sendPresence();
    });
    txt.addEventListener('blur', () => {
      setTimeout(() => {
        const a = document.activeElement;
        if (!a || !a.classList || !a.classList.contains('txt')) {
          S.activeId = null;
          document.body.classList.remove('editing');
          sendPresence();
        }
      }, 0);
    });
    handle.addEventListener('pointerdown', (e) => startDrag(e, id));
    return row;
  }

  // ---------------------------------------------------------------- caret helpers
  function caretOffset(el) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return 0;
    const r = sel.getRangeAt(0);
    if (!el.contains(r.startContainer)) return 0;
    const pre = document.createRange();
    pre.selectNodeContents(el);
    pre.setEnd(r.startContainer, r.startOffset);
    return pre.toString().length;
  }
  function setCaret(el, off) {
    if (document.activeElement !== el) el.focus({ preventScroll: true });
    const sel = window.getSelection();
    const range = document.createRange();
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node, left = off, placed = false;
    while ((node = walker.nextNode())) {
      if (left <= node.length) { range.setStart(node, left); placed = true; break; }
      left -= node.length;
    }
    if (!placed) { range.selectNodeContents(el); range.collapse(false); }
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  }
  function focusItem(id, off) {
    const row = rowEls.get(id);
    if (!row) return;
    const txt = row._txt;
    setCaret(txt, off == null ? txt.textContent.length : off);
    keepVisible(row);
  }
  function keepVisible(row) {
    const vv = window.visualViewport;
    const viewH = vv ? vv.height : window.innerHeight;
    const r = row.getBoundingClientRect();
    const bottomLimit = viewH - 60;
    const topLimit = $('#note-view .bar').getBoundingClientRect().bottom + 8;
    if (r.bottom > bottomLimit) window.scrollBy(0, r.bottom - bottomLimit);
    else if (r.top < topLimit) window.scrollBy(0, r.top - topLimit);
  }

  // ---------------------------------------------------------------- typing
  function onKey(e, id, txt) {
    if (e.isComposing) return;
    if (e.key === 'Enter' && !e.shiftKey && !(e.metaKey || e.ctrlKey)) { e.preventDefault(); onEnter(id, txt); return; }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); checkCommand(id); render(); return; }
    if (e.key === 'Backspace') { onBackspace(e, id, txt); return; }
    if (e.key === 'Tab') { e.preventDefault(); act(e.shiftKey ? 'outdent' : 'indent'); return; }
    if (e.altKey && e.key === 'ArrowUp') { e.preventDefault(); act('up'); return; }
    if (e.altKey && e.key === 'ArrowDown') { e.preventDefault(); act('down'); return; }
    if (e.key === 'Escape') { txt.blur(); }
  }

  function checkCommand(id) {
    const it = S.items.get(id);
    if (it) command(it.note_id, (it.checked ? 'Uncheck ' : 'Check ') + quote(it.text), () => toggleCheck(id));
  }

  function onEnter(id, txt) {
    const it = S.items.get(id);
    if (it) command(it.note_id, 'New line', () => enterEdit(id, txt));
  }
  function enterEdit(id, txt) {
    const it = S.items.get(id);
    if (!it || !canEdit(it.note_id)) return;
    const text = txt.textContent;
    const off = caretOffset(txt);
    const { T, p, idx } = sib(id);
    if (text === '') {
      if (p) { outdent(id); render(); focusItem(id, 0); return; }
      if (it.kind !== 'text') { setItem(id, { kind: 'text' }); render(); focusItem(id, 0); return; }
    }
    if (off === 0 && text !== '') {
      createItem(it.note_id, p, idx, it.kind, '');
      render();
      focusItem(id, 0);
      return;
    }
    const before = text.slice(0, off);
    const after = text.slice(off);
    if (after) { txt.textContent = before; setItem(id, { text: before }); }
    const kids = T.kids.get(id) || [];
    const nid = kids.length && !S.collapsed.has(id)
      ? createItem(it.note_id, id, 0, kids[0].kind, after)
      : createItem(it.note_id, p, idx + 1, it.kind, after);
    render();
    focusItem(nid, 0);
  }

  function onBackspace(e, id, txt) {
    const it = S.items.get(id);
    if (it) command(it.note_id, 'Join lines', () => backspaceEdit(e, id, txt));
  }
  function backspaceEdit(e, id, txt) {
    const sel = window.getSelection();
    if (!sel || !sel.isCollapsed || caretOffset(txt) !== 0) return;
    const { it, T } = sib(id);
    if ((T.kids.get(id) || []).length) return; // keep items that still have sub-items
    const flat = flatten(T);
    const i = flat.findIndex((r) => r.it.id === id);
    const prev = i > 0 ? flat[i - 1].it : null;
    const text = txt.textContent;
    if (!prev) {
      if (text === '' && it.kind !== 'text') { e.preventDefault(); setItem(id, { kind: 'text' }); render(); focusItem(id, 0); }
      return;
    }
    e.preventDefault();
    const joinAt = prev.text.length;
    if (text) setItem(prev.id, { text: prev.text + text });
    deleteItem(id);
    render();
    focusItem(prev.id, joinAt);
  }

  function parseLine(line) {
    const m = /^[ \t]*/.exec(line)[0];
    const depth = Math.floor(m.replace(/\t/g, '  ').length / 2);
    let s = line.slice(m.length).trimEnd();
    let kind = null, checked = 0, r;
    if ((r = /^(?:[-*•]\s*)?\[( |x|X)\]\s*/.exec(s))) { kind = 'check'; checked = r[1] === ' ' ? 0 : 1; }
    else if ((r = /^[☐◻□○◯]\s*/.exec(s))) kind = 'check';
    else if ((r = /^[☑✅✓✔☒]\s*/.exec(s))) { kind = 'check'; checked = 1; }
    else if ((r = /^[-*•·◦▪]\s+/.exec(s))) kind = 'bullet';
    if (r) s = s.slice(r[0].length);
    return { depth, text: s, kind, checked };
  }

  function onPaste(e, id, txt) {
    const it = S.items.get(id);
    if (it) command(it.note_id, 'Paste', () => pasteEdit(e, id, txt));
  }
  function pasteEdit(e, id, txt) {
    const data = (e.clipboardData && e.clipboardData.getData('text/plain')) || '';
    e.preventDefault();
    const lines = data.replace(/\r\n?/g, '\n').split('\n').filter((l) => l.trim() !== '');
    if (lines.length <= 1) { document.execCommand('insertText', false, (lines[0] || '').trim()); return; }
    const it = S.items.get(id);
    const parsed = lines.map(parseLine);
    const first = parsed.shift();
    document.execCommand('insertText', false, first.kind ? first.text : lines[0].replace(/\s+$/, ''));
    const base = first.depth;
    const stack = [{ depth: base, id, parent: sib(id).p }];
    let last = id;
    for (const L of parsed) {
      const d = Math.max(base, L.depth);
      while (stack.length > 1 && stack[stack.length - 1].depth > d) stack.pop();
      const top = stack[stack.length - 1];
      const kind = L.kind || it.kind;
      let nid;
      if (d > top.depth) {
        const kidsN = (buildTree(it.note_id).kids.get(top.id) || []).length;
        nid = createItem(it.note_id, top.id, kidsN, kind, L.text, L.checked);
        stack.push({ depth: d, id: nid, parent: top.id });
      } else {
        nid = createItem(it.note_id, top.parent, sib(top.id).idx + 1, kind, L.text, L.checked);
        stack[stack.length - 1] = { depth: top.depth, id: nid, parent: top.parent };
      }
      last = nid;
    }
    render();
    focusItem(last);
  }

  // ---------------------------------------------------------------- toolbar
  const ACT_NAMES = { check: 'Make checkbox', bullet: 'Make bullet', text: 'Make plain text', indent: 'Indent',
    outdent: 'Outdent', up: 'Move up', down: 'Move down', delete: 'Delete' };
  function act(name) {
    const it = S.activeId && S.items.get(S.activeId);
    if (name === 'done' || !it) { actEdit(name); return; }
    command(it.note_id, ACT_NAMES[name] + (name === 'delete' ? ' ' + quote(it.text) : ''), () => actEdit(name));
  }
  function actEdit(name) {
    const id = S.activeId;
    if (name === 'done') { if (document.activeElement) document.activeElement.blur(); return; }
    if (!id || !S.items.has(id) || !canEdit(S.items.get(id).note_id)) return;
    const row = rowEls.get(id);
    const off = row ? caretOffset(row._txt) : 0;
    if (name === 'delete') {
      const flat = flatten(buildTree(S.items.get(id).note_id));
      const i = flat.findIndex((r) => r.it.id === id);
      const prev = flat[i - 1] || null;
      const next = flat.slice(i + 1).find((r) => r.depth <= flat[i].depth) || null;
      deleteItem(id);
      render();
      const target = prev || next;
      if (target) focusItem(target.it.id); else if (document.activeElement) document.activeElement.blur();
      return;
    }
    const fn = { check: () => setKind(id, 'check'), bullet: () => setKind(id, 'bullet'),
      text: () => setItem(id, { kind: 'text' }), indent: () => indent(id), outdent: () => outdent(id),
      up: () => moveUp(id), down: () => moveDown(id) }[name];
    if (!fn) return;
    fn();
    render();
    focusItem(id, off);
  }

  function updateToolbar() {
    const it = S.activeId && S.items.get(S.activeId);
    for (const b of $$('#kbbar button')) b.classList.toggle('on', !!it && b.dataset.act === it.kind);
  }

  function placeToolbar() {
    const vv = window.visualViewport;
    const bar = $('#kbbar');
    if (!vv) return;
    const hidden = window.innerHeight - (vv.height + vv.offsetTop);
    bar.style.transform = hidden > 1 ? `translateY(${-hidden}px)` : '';
    document.body.classList.toggle('kb-open', hidden > 80);
  }

  // Buttons that must not steal focus from the text being edited (keeps the iPhone keyboard up).
  function onTap(el, fn) {
    let touched = false;
    el.addEventListener('touchstart', (e) => { e.preventDefault(); touched = true; el.classList.add('pressed'); }, { passive: false });
    el.addEventListener('touchend', (e) => {
      e.preventDefault();
      el.classList.remove('pressed');
      if (touched) { touched = false; fn(); }
    }, { passive: false });
    el.addEventListener('touchcancel', () => { touched = false; el.classList.remove('pressed'); });
    el.addEventListener('mousedown', (e) => e.preventDefault());
    el.addEventListener('click', () => fn());
  }

  // ---------------------------------------------------------------- drag & drop
  function startDrag(e, id) {
    if (e.button > 0 || drag || !canEdit(S.route)) return;
    e.preventDefault();
    const noteId = S.route;
    const flat = flatten(buildTree(noteId));
    const i = flat.findIndex((r) => r.it.id === id);
    if (i < 0) return;
    const d0 = flat[i].depth;
    let j = i + 1;
    while (j < flat.length && flat[j].depth > d0) j++;
    const moving = new Set(flat.slice(i, j).map((r) => r.it.id));
    const rest = flat.filter((r) => !moving.has(r.it.id));
    const rowEl = rowEls.get(id);
    const rect = rowEl.getBoundingClientRect();

    const ghost = rowEl.cloneNode(true);
    ghost.classList.add('ghost');
    ghost.classList.remove('flash', 'others');
    for (const t of $$('[contenteditable]', ghost)) t.removeAttribute('contenteditable');
    ghost.style.left = rect.left + 'px';
    ghost.style.width = rect.width + 'px';
    ghost.style.top = rect.top + 'px';
    if (moving.size > 1) ghost.append(h('span', 'ghost-count', '+' + (moving.size - 1)));
    const line = h('div', 'drop-line');
    document.body.append(ghost, line);
    for (const mid of moving) { const el = rowEls.get(mid); if (el) el.classList.add('drag-src'); }
    document.body.classList.add('dragging');

    drag = { id, noteId, d0, moving, rest, ghost, line, x0: e.clientX, y0: e.clientY, top0: rect.top, width: rect.width,
      x: e.clientX, y: e.clientY, target: null, raf: 0, pointerId: e.pointerId };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    window.addEventListener('pointermove', onDragMove, { passive: false });
    window.addEventListener('pointerup', onDragEnd);
    window.addEventListener('pointercancel', onDragCancel);
    updateDrag();
    drag.raf = requestAnimationFrame(dragTick);
  }
  function onDragMove(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    e.preventDefault();
    drag.x = e.clientX;
    drag.y = e.clientY;
    updateDrag();
  }
  function updateDrag() {
    const { rest, y, x } = drag;
    let i = 0;
    let into = null; // hovering over the middle of a folded parent drops the item inside it
    for (; i < rest.length; i++) {
      const row = rest[i];
      const r = rowEls.get(row.it.id).getBoundingClientRect();
      if (row.hasKids && S.collapsed.has(row.it.id) && y >= r.top + r.height * 0.25 && y <= r.bottom - r.height * 0.25) {
        into = row;
        break;
      }
      if (y < r.top + r.height / 2) break;
    }
    const intoEl = into && rowEls.get(into.it.id);
    if (drag.intoEl !== intoEl) {
      if (drag.intoEl) drag.intoEl.classList.remove('drop-into');
      if (intoEl) intoEl.classList.add('drop-into');
      drag.intoEl = intoEl;
    }
    drag.line.hidden = !!into;
    drag.ghost.classList.toggle('over-target', !!into);
    if (into) {
      drag.ghost.style.top = drag.top0 + (y - drag.y0) + 'px';
      const shift = (into.depth + 1 - drag.d0) * INDENT;
      drag.ghost.style.transform = `translateX(${shift}px)`;
      drag.ghost.style.width = drag.width - shift + 'px';
      drag.target = { into: into.it.id };
      return;
    }
    const prev = rest[i - 1];
    const next = rest[i];
    const maxD = prev ? prev.depth + 1 : 0;
    const minD = next ? next.depth : 0;
    const depth = Math.max(minD, Math.min(maxD, drag.d0 + Math.round((x - drag.x0) / INDENT)));
    const box = $('#items').getBoundingClientRect();
    let ly;
    if (prev) ly = rowEls.get(prev.it.id).getBoundingClientRect().bottom;
    else if (next) ly = rowEls.get(next.it.id).getBoundingClientRect().top;
    else ly = box.top;
    const left = box.left + 22 + depth * INDENT;
    drag.line.style.top = ly - 1.5 + 'px';
    drag.line.style.left = left + 'px';
    drag.line.style.width = Math.max(40, box.right - left - 40) + 'px';
    drag.ghost.style.top = drag.top0 + (y - drag.y0) + 'px';
    const shift = (depth - drag.d0) * INDENT;
    drag.ghost.style.transform = `translateX(${shift}px)`;
    drag.ghost.style.width = drag.width - shift + 'px';
    drag.target = { i, depth };
  }
  function dragTick() {
    if (!drag) return;
    const vv = window.visualViewport;
    const viewH = vv ? vv.height : window.innerHeight;
    const topEdge = $('#note-view .bar').getBoundingClientRect().bottom + 50;
    const bottomEdge = viewH - 70;
    let dy = 0;
    if (drag.y < topEdge) dy = -Math.ceil((topEdge - drag.y) / 5);
    else if (drag.y > bottomEdge) dy = Math.ceil((drag.y - bottomEdge) / 5);
    if (dy) { window.scrollBy(0, dy); updateDrag(); }
    drag.raf = requestAnimationFrame(dragTick);
  }
  function cleanupDrag() {
    cancelAnimationFrame(drag.raf);
    drag.ghost.remove();
    drag.line.remove();
    for (const mid of drag.moving) { const el = rowEls.get(mid); if (el) el.classList.remove('drag-src'); }
    if (drag.intoEl) drag.intoEl.classList.remove('drop-into');
    document.body.classList.remove('dragging');
    window.removeEventListener('pointermove', onDragMove);
    window.removeEventListener('pointerup', onDragEnd);
    window.removeEventListener('pointercancel', onDragCancel);
  }
  function onDragCancel() {
    if (!drag) return;
    cleanupDrag();
    drag = null;
    render();
  }
  function onDragEnd(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    cleanupDrag();
    const d = drag;
    drag = null;
    const moved = S.items.get(d.id);
    command(d.noteId, 'Move ' + quote(moved && moved.text), () => dropEdit(d));
    render();
  }
  function dropEdit(d) {
    if (d.target && d.target.into && S.notes.has(d.noteId) && S.items.has(d.id) && S.items.has(d.target.into)) {
      // Dropped onto a folded parent: becomes its last child; the parent stays folded and flashes.
      const parent = d.target.into;
      const T = buildTree(d.noteId);
      const oldParent = T.parentOf.get(d.id) || '';
      moveItem(d.id, parent, (T.kids.get(parent) || []).filter((s) => !d.moving.has(s.id)).length);
      settleParents(d.noteId, oldParent);
      settleParents(d.noteId, parent);
      flashIds.add(parent);
    } else if (d.target && S.notes.has(d.noteId) && S.items.has(d.id)) {
      const { i, depth } = d.target;
      let parent = '';
      let prevSib = null;
      for (let k = i - 1; k >= 0; k--) {
        const r = d.rest[k];
        if (r.depth === depth && !prevSib) prevSib = r.it.id;
        if (r.depth < depth) { parent = r.it.id; break; }
      }
      const T = buildTree(d.noteId);
      const sibs = (T.kids.get(parent) || []).filter((s) => !d.moving.has(s.id));
      const index = prevSib ? sibs.findIndex((s) => s.id === prevSib) + 1 : 0;
      const curParent = T.parentOf.get(d.id) || '';
      const curIdx = (T.kids.get(curParent) || []).findIndex((s) => s.id === d.id);
      if (curParent !== parent || curIdx !== index) {
        if (parent && S.collapsed.delete(parent)) saveCollapsed();
        moveItem(d.id, parent, index);
        if (curParent !== parent) { settleParents(d.noteId, curParent); settleParents(d.noteId, parent); }
      }
    }
  }

  // ================================================================ navigation & notes
  function openNote(id) {
    S.route = id;
    history.replaceState(null, '', '#/n/' + id);
    renderedNoteId = null;
    render();
    window.scrollTo(0, 0);
    sendPresence();
  }

  function goList() {
    const id = S.route;
    S.route = null;
    S.activeId = null;
    renderedNoteId = null;
    $('#items').textContent = '';
    rowEls.clear();
    history.replaceState(null, '', '#/');
    // Throw away notes I created but never wrote anything in.
    const n = id && S.notes.get(id);
    if (n && noteRole(n) === 'owner' && !n.title.trim() && membersOf(id).length <= 1) {
      const items = [...S.items.values()].filter((i) => i.note_id === id && !i.deleted);
      if (items.every((i) => !i.text.trim())) discardNote(id);
    }
    sendPresence();
    render();
    window.scrollTo(0, 0);
    sync();
  }

  function discardNote(id) {
    const unsynced = !!(pendingFields('note', id) || {}).created;
    if (unsynced) { dropNote(id); saveCache(); return; } // server never saw it
    quietly(() => setNote(id, { deleted: 1 }));
    histories.delete(id);
    S.notes.delete(id);
    for (const [iid, it] of S.items) if (it.note_id === id) S.items.delete(iid);
    for (const [k, e] of S.pending) if (e.note_id === id) S.pending.delete(k);
  }

  function newNote() {
    if (!S.me.canCreate) return;
    const id = uid();
    const t = now();
    S.notes.set(id, { id, owner: S.me.email, title: '', deleted: 0, role: 'owner', pinned: 0,
      created_at: t, updated_at: t, updated_by: S.me.email });
    S.members.set(id, new Map([[S.me.email, { email: S.me.email, role: 'owner', name: S.me.name }]]));
    queue('note', id, null, { title: '', created: 1 });
    quietly(() => createItem(id, '', 0, 'check', ''));
    openNote(id);
    $('#note-title').focus();
  }

  function noteMenu() {
    const n = S.notes.get(S.route);
    if (!n) return;
    const role = noteRole(n);
    const editable = canEdit(n.id);
    const all = [...S.items.values()].filter((i) => i.note_id === n.id && !i.deleted);
    const anyChecked = all.some((i) => i.kind === 'check' && i.checked);
    const actions = [
      { label: n.pinned ? 'Unpin' : 'Pin to top', run: () => { setPinned(n.id, n.pinned ? 0 : 1); render(); } },
      { label: 'History', run: () => openHistory(n.id) },
      { label: 'Expand all', run: () => { for (const i of all) S.collapsed.delete(i.id); saveCollapsed(); render(); } },
      { label: 'Collapse all', run: () => { const T = buildTree(n.id); for (const i of all) if ((T.kids.get(i.id) || []).length) S.collapsed.add(i.id); saveCollapsed(); render(); } },
    ];
    if (editable && anyChecked) {
      actions.push({ label: 'Uncheck all', run: () => {
        command(n.id, 'Uncheck all', () => { for (const i of all) if (i.checked) setItem(i.id, { checked: 0 }); });
        render();
      } });
      actions.push({ label: 'Delete checked items', danger: true, run: () => {
        command(n.id, 'Delete checked items', () => {
          for (const i of all) if (i.kind === 'check' && i.checked && S.items.has(i.id) && !S.items.get(i.id).deleted) deleteItem(i.id);
        });
        render();
      } });
    }
    if (role === 'owner') {
      actions.push({ label: 'Delete note', danger: true, run: () => {
        if (!confirm(isShared(n) ? 'Delete this note for everyone? You can restore it from Recently deleted for 30 days.' : 'Delete this note? You can restore it from Recently deleted for 30 days.')) return;
        quietly(() => setNote(n.id, { deleted: 1 }));
        S.notes.delete(n.id);
        goList();
      } });
    } else {
      actions.push({ label: 'Leave this note', danger: true, run: () => leaveNote(n.id) });
    }
    sheet(n.title || 'Note', actions);
  }

  // ================================================================ sharing
  async function memberChange(noteId, email, role) {
    try {
      await api('/api/members', { note_id: noteId, email, role });
      await sync();
      return true;
    } catch (e) {
      toast(e.status === undefined || e instanceof TypeError ? 'You need to be online to change sharing' : e.message);
      return false;
    }
  }

  async function leaveNote(noteId) {
    if (!confirm('Leave this note? You will lose access until the owner invites you again.')) return;
    try {
      await api('/api/leave', { note_id: noteId });
      dropNote(noteId);
      goList();
    } catch (e) { toast(e.message); }
  }

  function openShare() {
    const n = S.notes.get(S.route);
    if (!n) return;
    const owner = noteRole(n) === 'owner';
    const body = h('div', 'panel');
    const draw = () => {
      body.textContent = '';
      const list = membersOf(n.id).sort((a, b) => (a.role === 'owner' ? -1 : b.role === 'owner' ? 1 : a.email.localeCompare(b.email)));
      for (const m of list) {
        const row = h('div', 'person');
        row.append(avatar(m.email, m.name));
        const nm = h('div', 'person-name');
        nm.append(h('b', '', personName(m.email, m.name)), h('small', '', m.email));
        row.append(nm);
        if (m.role === 'owner') row.append(h('span', 'role', 'Owner'));
        else if (owner) {
          const sel = h('select');
          for (const [v, t] of [['editor', 'Can edit'], ['viewer', 'Can view'], ['remove', 'Remove']]) {
            const o = h('option', '', t);
            o.value = v;
            sel.append(o);
          }
          sel.value = m.role;
          sel.addEventListener('change', async () => {
            if (sel.value === 'remove' && !confirm('Remove ' + m.email + ' from this note?')) { sel.value = m.role; return; }
            await memberChange(n.id, m.email, sel.value);
            draw();
          });
          row.append(sel);
        } else row.append(h('span', 'role', m.role === 'editor' ? 'Can edit' : 'Can view'));
        body.append(row);
      }
      if (owner) {
        const form = h('form', 'invite');
        const input = h('input');
        input.type = 'email';
        input.placeholder = 'Gmail address to invite';
        input.autocapitalize = 'none';
        input.setAttribute('autocorrect', 'off');
        const role = h('select');
        for (const [v, t] of [['editor', 'Can edit'], ['viewer', 'Can view']]) { const o = h('option', '', t); o.value = v; role.append(o); }
        const btn = h('button', '', 'Invite');
        btn.type = 'submit';
        const hint = h('p', 'hint', 'They sign in with that Google account at ' + location.host + '. ');
        const shareLink = h('button', 'link-btn', navigator.share ? 'Send them the link' : 'Copy link');
        shareLink.type = 'button';
        shareLink.addEventListener('click', async () => {
          const url = location.origin + '/';
          try {
            if (navigator.share) await navigator.share({ title: 'Our Notes', text: 'I shared a note with you', url });
            else { await navigator.clipboard.writeText(url); toast('Link copied'); }
          } catch { /* cancelled */ }
        });
        hint.append(shareLink);
        form.append(input, role, btn, hint);
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const email = input.value.trim().toLowerCase();
          if (!email) return;
          btn.disabled = true;
          if (await memberChange(n.id, email, role.value)) { toast('Invited ' + email); draw(); }
          btn.disabled = false;
        });
        body.append(form);
      }
    };
    draw();
    const actions = owner ? [] : [{ label: 'Leave this note', danger: true, run: () => leaveNote(n.id) }];
    sheet(owner ? 'Share “' + (n.title || 'Untitled') + '”' : 'People on this note', actions, body, 'Done');
  }

  // ================================================================ history & trash
  const VERB = {
    add: 'added', delete: 'deleted', restore: 'restored', check: 'checked', uncheck: 'unchecked',
    edit: 'edited', rename: 'renamed the note to', delete_note: 'deleted the note', restore_note: 'restored the note',
    share: 'invited', unshare: 'removed', left: 'left the note',
  };

  function describe(e) {
    const who = personName(e.email, e.name);
    const q = (s) => '“' + trunc(s) + '”';
    switch (e.action) {
      case 'edit': return e.before && e.before.text ? `${who} changed ${q(e.before.text)} to ${q(e.after && e.after.text)}` : `${who} wrote ${q(e.after && e.after.text)}`;
      case 'add': return e.label ? `${who} added ${q(e.label)}` : `${who} added a line`;
      case 'rename': return `${who} renamed the note to ${q(e.label)}`;
      case 'share': return `${who} invited ${e.label} (${e.after && e.after.role === 'viewer' ? 'can view' : 'can edit'})`;
      case 'unshare': return `${who} removed ${e.label}`;
      case 'delete_note': case 'restore_note': case 'left': return `${who} ${VERB[e.action]}`;
      default: return `${who} ${VERB[e.action] || e.action} ${q(e.label)}`;
    }
  }

  // The note's activity log. Undo/Redo themselves are the buttons at the top of the note;
  // changes someone undid stay listed here, greyed out.
  async function openHistory(noteId) {
    const body = h('div', 'panel');
    body.append(h('div', 'panel-empty', 'Loading…'));
    sheet('History', [], body, 'Done');
    let res;
    try { res = await api('/api/history?note=' + encodeURIComponent(noteId)); }
    catch (e) { body.textContent = ''; body.append(h('div', 'panel-empty', 'You need to be online to see history.')); return; }
    body.textContent = '';
    if (!res.entries.length) { body.append(h('div', 'panel-empty', 'No changes yet.')); return; }
    let day = '';
    for (const e of res.entries) {
      const d = new Date(e.at).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
      if (d !== day) { day = d; body.append(h('div', 'day', d)); }
      const row = h('div', 'entry' + (e.undone ? ' undone' : ''));
      row.append(avatar(e.email, e.name));
      const text = h('div', 'entry-body');
      text.append(h('span', 'entry-text', describe(e)));
      const time = new Date(e.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
      text.append(h('small', '', e.undone ? time + ' · undone' : time));
      row.append(text);
      body.append(row);
    }
  }

  async function openTrash() {
    const body = h('div', 'panel');
    body.append(h('div', 'panel-empty', 'Loading…'));
    sheet('Recently deleted', [], body, 'Done');
    let res;
    try { res = await api('/api/trash'); }
    catch { body.textContent = ''; body.append(h('div', 'panel-empty', 'You need to be online to see deleted notes.')); return; }
    body.textContent = '';
    if (!res.notes.length) { body.append(h('div', 'panel-empty', 'Nothing deleted in the last ' + res.days + ' days.')); return; }
    for (const n of res.notes) {
      const row = h('div', 'entry');
      const text = h('div', 'entry-body', n.title || n.first || 'Untitled');
      text.append(h('small', '', 'Deleted ' + ago(n.deleted_at)));
      const b = h('button', 'restore', 'Restore');
      b.type = 'button';
      b.addEventListener('click', async () => {
        b.disabled = true;
        try { await api('/api/restore-note', { id: n.id }); await sync(); toast('Restored'); row.remove(); }
        catch (err) { toast(err.message); b.disabled = false; }
      });
      row.append(text, b);
      body.append(row);
    }
  }

  // ================================================================ sheet
  function sheet(title, actions, content, cancelLabel = 'Cancel') {
    const sh = $('#sheet');
    const panel = $('.sheet-panel', sh);
    panel.textContent = '';
    const group = h('div', 'sheet-group');
    if (title) group.append(h('div', 'sheet-title', title));
    if (content) group.append(content);
    for (const a of actions) {
      const b = h('button', 'sheet-btn' + (a.danger ? ' danger' : ''), a.label);
      b.type = 'button';
      b.addEventListener('click', () => { closeSheet(); a.run(); });
      group.append(b);
    }
    const cancel = h('div', 'sheet-group');
    const cb = h('button', 'sheet-btn cancel', cancelLabel);
    cb.type = 'button';
    cb.addEventListener('click', closeSheet);
    cancel.append(cb);
    panel.append(group, cancel);
    sh.hidden = false;
    requestAnimationFrame(() => requestAnimationFrame(() => sh.classList.add('open')));
  }
  function closeSheet() {
    const sh = $('#sheet');
    sh.classList.remove('open');
    if (document.activeElement && sh.contains(document.activeElement)) document.activeElement.blur();
    setTimeout(() => { if (!sh.classList.contains('open')) sh.hidden = true; }, 250);
    render();
  }

  // ================================================================ auth
  async function loadConfig() {
    try {
      S.config = await api('/api/config');
      LS.set('nb.config', S.config);
    } catch {
      S.config = LS.get('nb.config', S.config);
    }
  }
  async function refreshMe() {
    try {
      const me = await api('/api/me');
      if (S.me && S.me.email !== me.email) clearLocal();
      S.me = me;
      LS.set('nb.me', me);
      return true;
    } catch (e) {
      if (e.status === 401) { signedOut(); return false; }
      return !!S.me; // offline: keep going with what we have
    }
  }
  function signedOut(msg) {
    disconnectLive();
    S.me = null;
    LS.del('nb.me');
    S.route = null;
    setStatus('idle');
    render();
    if (msg) toast(msg);
  }
  async function signOut(all) {
    if (S.pending.size && !confirm('Some changes have not synced yet and will be lost. Sign out anyway?')) return;
    try { await api('/api/logout', { all: !!all }); } catch { /* offline: the cookie stays until next time */ }
    clearLocal();
    signedOut(all ? 'Signed out on all devices' : null);
  }
  async function afterSignIn() {
    loadCache();
    const m = /^#\/n\/([\w-]+)/.exec(location.hash);
    if (m && S.notes.has(m[1])) S.route = m[1];
    setStatus(S.pending.size ? 'pending' : 'idle');
    render();
    connectLive();
    await sync();
  }

  // ================================================================ boot
  function init() {
    try {
      const t = document.createElement('div');
      t.contentEditable = 'plaintext-only';
      PLAINTEXT = t.contentEditable === 'plaintext-only';
    } catch { PLAINTEXT = false; }

    $('#dev-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = $('#login-error');
      err.hidden = true;
      try {
        await api('/auth/dev', { email: $('#dev-email').value });
        if (await refreshMe()) await afterSignIn();
      } catch (ex) {
        err.textContent = ex.message || 'Could not sign in';
        err.hidden = false;
      }
    });

    $('#search').addEventListener('input', (e) => { S.query = e.target.value; renderList(); });
    for (const b of $$('#filter button')) {
      b.addEventListener('click', () => { S.filter = b.dataset.f; LS.set('nb.filter', S.filter); renderList(); });
    }
    $('#new-note').addEventListener('click', newNote);
    $('#account-btn').addEventListener('click', () => sheet((S.me.name || '') + ' · ' + S.me.email, [
      { label: 'Recently deleted', run: openTrash },
      { label: 'Sync now', run: () => sync() },
      { label: 'Sign out', danger: true, run: () => signOut(false) },
      { label: 'Sign out on all devices', danger: true, run: () => signOut(true) },
    ]));

    $('#back').addEventListener('click', goList);
    $('#share-btn').addEventListener('click', openShare);
    $('#note-menu').addEventListener('click', noteMenu);
    $('#note-title').addEventListener('input', (e) => { if (S.route && canEdit(S.route)) {
      const noteId = S.route;
      const title = e.target.value;
      command(noteId, 'Rename to ' + quote(title), () => setNote(noteId, { title }), 'title:' + noteId);
    } });
    $('#note-title').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      const flat = flatten(buildTree(S.route));
      if (flat.length) focusItem(flat[0].it.id);
      else { const id = command(S.route, 'New item', () => createItem(S.route, '', 0, 'check', '')); if (id) { render(); focusItem(id, 0); } }
    });
    const addAtEnd = () => {
      if (!S.route || !canEdit(S.route)) return;
      const T = buildTree(S.route);
      const roots = T.kids.get('') || [];
      const last = roots[roots.length - 1];
      const flat = flatten(T);
      const lastRow = flat[flat.length - 1];
      if (lastRow && lastRow.it.text === '') { focusItem(lastRow.it.id, 0); return; }
      const id = command(S.route, 'New item', () => createItem(S.route, '', roots.length, last ? last.kind : 'check', ''));
      render();
      if (id) focusItem(id, 0);
    };
    $('#add-item').addEventListener('click', addAtEnd);
    $('#tail').addEventListener('click', addAtEnd);

    for (const b of $$('#kbbar button')) onTap(b, () => act(b.dataset.act));
    onTap($('#undo-btn'), () => undoRedo(false));
    onTap($('#redo-btn'), () => undoRedo(true));
    document.addEventListener('keydown', (e) => {
      if (!S.route || !(e.metaKey || e.ctrlKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'z' || k === 'y') { e.preventDefault(); undoRedo(k === 'y' || e.shiftKey); }
    }, true);
    document.addEventListener('beforeinput', (e) => {
      if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') {
        e.preventDefault(); // the browser's own text undo would bypass our stacks
        undoRedo(e.inputType === 'historyRedo');
      }
    }, true);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', placeToolbar);
      window.visualViewport.addEventListener('scroll', placeToolbar);
    }
    $('.sheet-backdrop').addEventListener('click', closeSheet);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        if (S.me) { connectLive(); sync(); }
      } else {
        saveNow();
        disconnectLive(); // iOS would cut it anyway; reconnect cleanly when we come back
      }
    });
    window.addEventListener('pagehide', saveNow);
    window.addEventListener('online', () => { if (S.me) { connectLive(); sync(); } });
    let lastPoll = 0;
    setInterval(() => {
      if (document.visibilityState !== 'visible' || !S.me || drag) return;
      const every = live.ready ? POLL_SLOW : POLL_FAST;
      if (now() - lastPoll >= every) { lastPoll = now(); sync(); }
    }, 1000);
    setInterval(() => { if (S.me && !S.route) renderList(); }, 60000); // keep "5m ago" fresh

    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

    (async () => {
      const cfg = loadConfig();
      if (S.me) {
        afterSignIn(); // show cached notes straight away
        await cfg;
        const ok = await refreshMe();
        if (ok) render();
      } else {
        await cfg;
        if (await refreshMe() && S.me) await afterSignIn();
        else render();
      }
    })();
  }

  init();
})();
