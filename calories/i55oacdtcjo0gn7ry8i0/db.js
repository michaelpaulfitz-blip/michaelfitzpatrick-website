// Entries live in IndexedDB on this device. Export/import in Settings is the backup.

const DB_NAME = 'calories';
const STORE = 'entries';

let dbPromise = null;
function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const store = req.result.createObjectStore(STORE, { keyPath: 'id' });
        store.createIndex('date', 'date');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function tx(mode, fn) {
  return open().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    let result;
    Promise.resolve(fn(store)).then((r) => { result = r; });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

function reqP(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export const db = {
  put: (entry) => tx('readwrite', (s) => reqP(s.put(entry))),
  putMany: (entries) => tx('readwrite', (s) => Promise.all(entries.map((e) => reqP(s.put(e))))),
  remove: (id) => tx('readwrite', (s) => reqP(s.delete(id))),
  clear: () => tx('readwrite', (s) => reqP(s.clear())),
  all: () => tx('readonly', (s) => reqP(s.getAll())),
  byDate: (date) => tx('readonly', (s) => reqP(s.index('date').getAll(date))),
  range: (from, to) => tx('readonly', (s) => reqP(s.index('date').getAll(IDBKeyRange.bound(from, to)))),
};
