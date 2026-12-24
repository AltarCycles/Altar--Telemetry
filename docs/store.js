/* Runs kept on this phone (IndexedDB), so a reload or a day without signal does not lose them.
 * Two object stores under one key: 'meta' (small, listed often) and 'data' (the file bytes, read only when a run is opened).
 * The key is name:size:crc32 of the whole file, so the same run saved twice is one entry and two different runs that happen
 * to share a number (the logger reuses numbers after its card is cleared) stay apart.
 *   RunStore.save({ name, bytes, info, source }) -> meta        RunStore.list() -> [meta], newest first
 *   RunStore.load(id) -> Uint8Array or null                      RunStore.remove(id)
 *   RunStore.match(name, size, firstBytes) -> Uint8Array or null (a stored copy of that file, told by its first bytes) */
(function (root) {
'use strict';
const DB = 'altar-telemetry', VER = 1;
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise(function (res, rej) {
    if (!root.indexedDB) { rej(new Error('This browser has no storage for runs.')); return; }
    const rq = root.indexedDB.open(DB, VER);
    rq.onupgradeneeded = function () {
      const db = rq.result;
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('data')) db.createObjectStore('data');
    };
    rq.onsuccess = function () { res(rq.result); };
    rq.onerror = function () { rej(rq.error || new Error('Could not open storage.')); };
    rq.onblocked = function () { rej(new Error('Storage is in use by another tab.')); };
  });
  dbp.catch(function () { dbp = null; });
  return dbp;
}
function tx(names, mode, work) {
  return open().then(function (db) {
    return new Promise(function (res, rej) {
      const t = db.transaction(names, mode);
      let out;
      t.oncomplete = function () { res(out); };
      t.onerror = t.onabort = function () { rej(t.error || new Error('Storage write failed (the phone may be out of space).')); };
      work(t, function (v) { out = v; });
    });
  });
}
function hex8(n) { return ('0000000' + (n >>> 0).toString(16)).slice(-8); }

function save(rec) {
  const bytes = rec.bytes, info = rec.info || {};
  const id = rec.name + ':' + bytes.length + ':' + hex8(root.ATL.crc32(bytes, 0, bytes.length));
  const meta = { id: id, name: rec.name, size: bytes.length, savedAt: Date.now(), source: rec.source || 'logger',
    run: info.run || null, startUtc: info.startUtc || null, seconds: info.seconds || 0, calibrated: !!info.calibrated, cleanEnd: !!info.cleanEnd };
  return tx(['meta', 'data'], 'readwrite', function (t, done) {
    const m = t.objectStore('meta'), g = m.get(id);
    g.onsuccess = function () {
      if (g.result) { meta.savedAt = g.result.savedAt; done(g.result); return; }      // already here: keep the first save's time
      m.put(meta); t.objectStore('data').put(bytes.slice().buffer, id); done(meta);
    };
  });
}
function list() {
  return tx(['meta'], 'readonly', function (t, done) {
    const rq = t.objectStore('meta').getAll();
    rq.onsuccess = function () {
      // by recording time when the log has one, else by when it was saved; newest first
      const key = function (m) { return m.startUtc ? Date.parse(m.startUtc.replace(' ', 'T') + 'Z') : m.savedAt; };
      done(rq.result.sort(function (a, b) { return key(b) - key(a); }));
    };
  });
}
function load(id) {
  return tx(['data'], 'readonly', function (t, done) {
    const rq = t.objectStore('data').get(id);
    rq.onsuccess = function () { done(rq.result ? new Uint8Array(rq.result) : null); };
  });
}
function remove(id) {
  return tx(['meta', 'data'], 'readwrite', function (t) { t.objectStore('meta').delete(id); t.objectStore('data').delete(id); });
}
async function match(name, size, first) {
  const metas = (await list()).filter(function (m) { return m.name === name && m.size === size; });
  for (const m of metas) {
    const b = await load(m.id);
    if (!b || b.length !== size || first.length > b.length) continue;
    let same = true;
    for (let i = 0; i < first.length; i++) if (b[i] !== first[i]) { same = false; break; }
    if (same) return b;
  }
  return null;
}
// Ask the browser not to clear this site's storage when the phone runs low. Returns true, false or null (cannot tell).
async function persist() {
  try { if (root.navigator.storage && root.navigator.storage.persist) return (await root.navigator.storage.persisted()) || (await root.navigator.storage.persist()); } catch (e) {}
  return null;
}
root.RunStore = { save: save, list: list, load: load, remove: remove, match: match, persist: persist };
})(typeof globalThis !== 'undefined' ? globalThis : this);
