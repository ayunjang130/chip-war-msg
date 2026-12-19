// cup/store.js
// Saved data for MSX Cup: accounts, the email allowlist, tournaments and
// teams. Everything is kept in memory (one server, small data) and written
// through to a backend so it survives restarts and deploys:
//   firestore - FIREBASE_SERVICE_ACCOUNT is set (production on Render)
//   file      - CUP_DATA_DIR is set (local testing): one JSON file per collection
//   memory    - neither: data lasts until the server restarts (the admin page warns)
// Each saved document is { json: '<the object as JSON>', at: <ms> }: one
// string field, so Firestore's rules about nested arrays, undefined values
// and field names never get in the way.
'use strict';

const fs = require('fs');
const path = require('path');

const COLLECTIONS = ['users', 'tournaments', 'teams', 'config'];
const PREFIX = 'cup_';

function memoryBackend() {
  return {
    kind: 'memory',
    async loadAll() {
      return [];
    },
    async write() {},
    async remove() {}
  };
}

function fileBackend(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const cache = {};
  const fileOf = (col) => path.join(dir, PREFIX + col + '.json');
  function readCol(col) {
    if (cache[col]) return cache[col];
    try {
      cache[col] = JSON.parse(fs.readFileSync(fileOf(col), 'utf8'));
    } catch (e) {
      cache[col] = {};
    }
    return cache[col];
  }
  function save(col) {
    const tmp = fileOf(col) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cache[col], null, 1));
    fs.renameSync(tmp, fileOf(col));
  }
  return {
    kind: 'file',
    where: dir,
    async loadAll(col) {
      return Object.entries(readCol(col)).map(([id, doc]) => [id, JSON.parse(doc.json)]);
    },
    async write(col, id, obj) {
      readCol(col)[id] = { json: JSON.stringify(obj), at: Date.now() };
      save(col);
    },
    async remove(col, id) {
      delete readCol(col)[id];
      save(col);
    }
  };
}

// The service account can be pasted as JSON, or as base64 of the JSON
// (some dashboards mangle the line breaks in the private key).
function parseServiceAccount(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const tryJson = (t) => {
    try {
      const o = JSON.parse(t);
      return o && o.private_key && o.client_email ? o : null;
    } catch (e) {
      return null;
    }
  };
  let sa = tryJson(text);
  if (!sa) sa = tryJson(Buffer.from(text, 'base64').toString('utf8'));
  if (sa && typeof sa.private_key === 'string') sa.private_key = sa.private_key.replace(/\\n/g, '\n');
  return sa;
}

let firebaseApp = null;
function firebaseAppFrom(serviceAccount) {
  if (firebaseApp) return firebaseApp;
  // required only when configured: the SDK is large
  const { initializeApp, cert } = require('firebase-admin/app');
  firebaseApp = initializeApp({ credential: cert(serviceAccount), projectId: serviceAccount.project_id }, 'msx-cup');
  return firebaseApp;
}

function firestoreBackend(serviceAccount) {
  const { getFirestore } = require('firebase-admin/firestore');
  const db = getFirestore(firebaseAppFrom(serviceAccount));
  const col = (c) => db.collection(PREFIX + c);
  return {
    kind: 'firestore',
    where: serviceAccount.project_id,
    async loadAll(c) {
      const snap = await col(c).get();
      const out = [];
      snap.forEach((doc) => {
        const d = doc.data();
        if (d && typeof d.json === 'string') {
          try {
            out.push([doc.id, JSON.parse(d.json)]);
          } catch (e) {
            console.error('[cup] unreadable document ' + c + '/' + doc.id);
          }
        }
      });
      return out;
    },
    async write(c, id, obj) {
      await col(c).doc(id).set({ json: JSON.stringify(obj), at: Date.now() });
    },
    async remove(c, id) {
      await col(c).doc(id).delete();
    }
  };
}

class Store {
  constructor(backend) {
    this.backend = backend;
    this.data = {};
    COLLECTIONS.forEach((c) => (this.data[c] = new Map()));
    this.dirty = new Map(); // "col/id" -> { col, id, del }
    this.timer = null;
    this.writing = null;
    this.lastError = null;
    this.lastErrorAt = 0;
    this.lastWriteAt = 0;
    this.failures = 0;
    this.loaded = false;
  }
  // Loads everything once at start. An attempt that takes longer than
  // limitMs fails (a database that doesn't answer shouldn't hang the Cup).
  async init(limitMs = 30000) {
    let timer = null;
    const slow = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('the database did not answer within ' + Math.round(limitMs / 1000) + ' seconds')), limitMs);
      if (timer.unref) timer.unref();
    });
    const load = (async () => {
      const fresh = {};
      for (const c of COLLECTIONS) {
        fresh[c] = new Map(await this.backend.loadAll(c));
      }
      return fresh;
    })();
    try {
      const fresh = await Promise.race([load, slow]);
      COLLECTIONS.forEach((c) => (this.data[c] = fresh[c]));
      this.loaded = true;
    } finally {
      clearTimeout(timer);
    }
  }
  get(col, id) {
    return this.data[col].get(id) || null;
  }
  all(col) {
    return Array.from(this.data[col].values());
  }
  put(col, id, obj) {
    this.data[col].set(id, obj);
    this.mark(col, id, false);
    return obj;
  }
  del(col, id) {
    this.data[col].delete(id);
    this.mark(col, id, true);
  }
  mark(col, id, del) {
    this.dirty.set(col + '/' + id, { col, id, del });
    if (!this.timer) this.timer = setTimeout(() => this.drain(), 150);
  }
  async drain() {
    this.timer = null;
    if (this.writing) return this.writing.then(() => this.drain());
    const batch = Array.from(this.dirty.values());
    this.dirty.clear();
    if (!batch.length) return;
    this.writing = (async () => {
      for (const w of batch) {
        try {
          const cur = this.data[w.col].get(w.id);
          if (w.del || !cur) await this.backend.remove(w.col, w.id);
          else await this.backend.write(w.col, w.id, cur);
          this.lastWriteAt = Date.now();
          this.failures = 0;
        } catch (err) {
          // keep it and try again later (newer changes to it win anyway)
          this.lastError = (err && err.message) || String(err);
          this.lastErrorAt = Date.now();
          this.failures += 1;
          console.error('[cup] save failed for ' + w.col + '/' + w.id + ': ' + this.lastError);
          const key = w.col + '/' + w.id;
          if (!this.dirty.has(key)) this.dirty.set(key, w);
        }
      }
    })();
    await this.writing;
    this.writing = null;
    if (this.dirty.size && !this.timer) this.timer = setTimeout(() => this.drain(), Math.min(30000, 1000 * 2 ** Math.min(this.failures, 5)));
  }
  // Wait for every change to be written (shutdown, tests).
  async flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (let i = 0; i < 5 && (this.dirty.size || this.writing); i++) await this.drain();
  }
  status() {
    return {
      backend: this.backend.kind,
      where: this.backend.where || null,
      saved: this.backend.kind !== 'memory',
      pending: this.dirty.size,
      lastWriteAt: this.lastWriteAt || null,
      lastError: this.lastError,
      lastErrorAt: this.lastErrorAt || null,
      counts: Object.fromEntries(COLLECTIONS.map((c) => [c, this.data[c].size]))
    };
  }
  // Admin "Test database": write, read back, delete one document.
  async selfTest() {
    const id = 'selftest';
    const obj = { at: Date.now(), n: Math.random() };
    await this.backend.write('config', id, obj);
    const rows = await this.backend.loadAll('config');
    const back = rows.find(([k]) => k === id);
    await this.backend.remove('config', id);
    if (this.backend.kind === 'memory') return { ok: true, note: 'No database configured: nothing is saved.' };
    return { ok: !!back && back[1].n === obj.n };
  }
}

function createStore(env) {
  const e = env || process.env;
  const sa = parseServiceAccount(e.FIREBASE_SERVICE_ACCOUNT);
  if (sa) return new Store(firestoreBackend(sa));
  if (e.FIREBASE_SERVICE_ACCOUNT) console.error('[cup] FIREBASE_SERVICE_ACCOUNT is set but is not a service-account JSON: data will not be saved.');
  if (e.CUP_DATA_DIR) return new Store(fileBackend(e.CUP_DATA_DIR));
  if (!e.FIREBASE_SERVICE_ACCOUNT && e.CUP_QUIET !== '1') console.warn('[cup] no FIREBASE_SERVICE_ACCOUNT: MSX Cup accounts, teams and results live in memory only and are lost when the server restarts.');
  return new Store(memoryBackend());
}

module.exports = { createStore, Store, memoryBackend, fileBackend, parseServiceAccount, firebaseAppFrom, COLLECTIONS };
