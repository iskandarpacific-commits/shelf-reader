// Tiny IndexedDB wrapper. Everything the library knows lives on this phone.
const DB_NAME = 'shelf';
const DB_VERSION = 1;
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('progress')) db.createObjectStore('progress', { keyPath: 'bookId' });
      if (!db.objectStoreNames.contains('highlights')) {
        const h = db.createObjectStore('highlights', { keyPath: 'id' });
        h.createIndex('bookId', 'bookId');
      }
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

function tx(store, mode, fn) {
  return open().then(db => new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    Promise.resolve(fn(s)).then(v => { out = v; });
    t.oncomplete = () => resolve(out && out.result !== undefined && out instanceof IDBRequest ? out.result : out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

function reqP(r) {
  return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}

export const db = {
  async get(store, key) { const d = await open(); return reqP(d.transaction(store).objectStore(store).get(key)); },
  async all(store) { const d = await open(); return reqP(d.transaction(store).objectStore(store).getAll()); },
  async byIndex(store, index, key) { const d = await open(); return reqP(d.transaction(store).objectStore(store).index(index).getAll(key)); },
  put(store, value) { return tx(store, 'readwrite', s => { s.put(value); }); },
  del(store, key) { return tx(store, 'readwrite', s => { s.delete(key); }); },
  async getMeta(key, fallback) { const r = await this.get('meta', key); return r ? r.value : fallback; },
  setMeta(key, value) { return this.put('meta', { key, value }); },
  async removeBook(id) {
    const hs = await this.byIndex('highlights', 'bookId', id);
    const d = await open();
    return new Promise((resolve, reject) => {
      const t = d.transaction(['books', 'files', 'progress', 'highlights'], 'readwrite');
      t.objectStore('books').delete(id);
      t.objectStore('files').delete(id);
      t.objectStore('files').delete(id + '.pdf');
      t.objectStore('files').delete(IDBKeyRange.bound(`tr:${id}:`, `tr:${id}:\uffff`)); // translated chapters
      t.objectStore('progress').delete(id);
      hs.forEach(h => t.objectStore('highlights').delete(h.id));
      t.oncomplete = resolve; t.onerror = () => reject(t.error);
    });
  }
};
