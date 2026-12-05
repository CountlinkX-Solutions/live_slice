/**
 * Storage adapters for persisted stores (see the `persist` option of
 * `createStore`).
 *
 * A storage adapter is any object with these asynchronous methods, keyed by
 * store name:
 *
 *   {
 *     get(name),          // resolves with the record, or undefined
 *     set(name, record),  // resolves once the record is stored
 *     remove(name),       // resolves once the record is gone
 *     update(name, fn),   // optional: see below
 *   }
 *
 * `update(name, fn)` is an atomic read-modify-write: it calls `fn` with the
 * stored record (or undefined) and stores what `fn` returns, unless it returns
 * undefined, with no other write in between, also from another tab. `fn` is
 * synchronous. If `fn` throws or the result cannot be stored, nothing is
 * written and `update` rejects. Every tab of an origin shares the records, so
 * a persisted store writes through `update`; an adapter without it gets a
 * `get` followed by a `set`, which another tab can interleave with (its write
 * between the two is then lost).
 *
 * A record is `{version, state, pending}`: plain data that must survive the
 * structured clone algorithm, which is what IndexedDB uses to store values.
 * Adapters may reject (or throw); a persisted store reports the first failure
 * with `console.error` and keeps working in memory.
 *
 * `createIndexedDBStorage()` is the default when IndexedDB exists, and
 * `createMemoryStorage()` is the fallback when it does not (and handy in
 * tests). Both implement `update`.
 */

const DATABASE = "live_slice";
const DATABASE_VERSION = 1;
const OBJECT_STORE = "stores";
// How long an open reported as blocked by another tab's connection may wait.
const BLOCKED_TIMEOUT = 10_000;
// Errors that mean the connection is gone (closed by a version change, by the
// browser, or a transient backing store failure): the call is tried once
// more on a new connection.
const LOST_CONNECTION = new Set(["InvalidStateError", "AbortError", "UnknownError"]);

/**
 * Keeps records in IndexedDB: one database (`live_slice` by default) with one
 * object store, `stores`, whose keys are store names. The database is opened
 * on first use and the connection is reused until it closes: when another tab
 * upgrades the database (the connection is closed to let it) or the browser
 * closes it, the next call opens a new one. A call that finds the connection
 * gone is tried once more on a new connection; any other error rejects. An
 * open that another tab blocks waits for it, up to `blockedTimeout`. A failed
 * open rejects that call, and the next call tries again.
 *
 * @param {{database?: string, indexedDB?: IDBFactory, blockedTimeout?: number}} [options]
 *   `indexedDB` defaults to `globalThis.indexedDB`; when there is none, every call rejects.
 *   `blockedTimeout` is in milliseconds, 10 seconds by default.
 * @returns {{get: Function, set: Function, remove: Function, update: Function}}
 */
export function createIndexedDBStorage({
  database = DATABASE,
  indexedDB = globalThis.indexedDB,
  blockedTimeout = BLOCKED_TIMEOUT,
} = {}) {
  let connection;

  const open = () => {
    if (connection) return connection;

    const opening = openDatabase(indexedDB, database, blockedTimeout, () => forget(opening));
    connection = opening;
    opening.catch(() => forget(opening));
    return opening;
  };

  // Drops a connection that closed or failed to open, so the next call opens
  // a new one.
  const forget = (closed) => {
    if (connection === closed) connection = undefined;
  };

  const run = async (mode, operation) => {
    const opened = open();
    try {
      return await transact(await opened, mode, operation);
    } catch (error) {
      if (!LOST_CONNECTION.has(error?.name)) throw error;
      forget(opened);
      return transact(await open(), mode, operation);
    }
  };

  // Runs `operation(objectStore, done, guard)` in one transaction and
  // resolves with the value passed to `done` once the transaction completed.
  // An operation that throws (put() throws at once for a value that cannot
  // be cloned) aborts the transaction and rejects with that error; `guard`
  // does the same for steps run later, in request callbacks.
  const transact = (db, mode, operation) =>
    new Promise((resolve, reject) => {
      const transaction = db.transaction(OBJECT_STORE, mode);
      let result;
      let failure;
      const fail = (error) => {
        failure ??= error;
        try {
          transaction.abort();
        } catch {
          // already finished
        }
      };
      transaction.oncomplete = () => resolve(result);
      // A failed request's error event bubbles here with the request as its
      // target, before IndexedDB puts the error on the transaction.
      transaction.onerror = (event) => reject(failure ?? event?.target?.error ?? transaction.error);
      transaction.onabort = () =>
        reject(failure ?? transaction.error ?? new Error("live_slice: IndexedDB transaction aborted"));

      const guard = (step) => {
        try {
          step();
        } catch (error) {
          fail(error);
        }
      };
      guard(() => operation(transaction.objectStore(OBJECT_STORE), (value) => (result = value), guard));
    });

  const request = (mode, call) =>
    run(mode, (store, done) => {
      const pending = call(store);
      pending.onsuccess = () => done(pending.result);
    });

  return {
    get: (name) => request("readonly", (store) => store.get(name)),
    set: async (name, record) => {
      await request("readwrite", (store) => store.put(record, name));
    },
    remove: async (name) => {
      await request("readwrite", (store) => store.delete(name));
    },
    // One readwrite transaction: no other write to the record, from this tab
    // or another one, can land between the read and the write.
    update: async (name, fn) => {
      await run("readwrite", (store, _done, guard) => {
        const read = store.get(name);
        read.onsuccess = () =>
          guard(() => {
            const next = fn(read.result);
            if (next !== undefined) store.put(next, name);
          });
      });
    },
  };
}

// Opens the database. `onClosed` is called once the connection closes: when
// another tab upgrades the database (it is closed to let it proceed) or when
// the browser closes it.
function openDatabase(indexedDB, database, blockedTimeout, onClosed) {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB?.open !== "function") {
      reject(new Error("live_slice: IndexedDB is not available"));
      return;
    }

    let settled = false;
    let blockedTimer;
    const fail = (error) => {
      settled = true;
      clearTimeout(blockedTimer);
      reject(error);
    };

    const request = indexedDB.open(database, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(OBJECT_STORE)) db.createObjectStore(OBJECT_STORE);
    };
    request.onsuccess = () => {
      const db = request.result;
      // An open given up on (blocked for too long) may still succeed later.
      if (settled) {
        db.close();
        return;
      }
      settled = true;
      clearTimeout(blockedTimer);
      // Let another tab that upgrades the database proceed.
      db.onversionchange = () => {
        db.close();
        onClosed();
      };
      db.onclose = onClosed;
      resolve(db);
    };
    request.onerror = () => fail(request.error ?? new Error("live_slice: could not open IndexedDB"));
    // Another tab's connection holds up an upgrade: it usually closes soon.
    request.onblocked = () => {
      blockedTimer ??= setTimeout(
        () => fail(new Error(`live_slice: opening IndexedDB was blocked by another tab for ${blockedTimeout} ms`)),
        blockedTimeout,
      );
    };
  });
}

/**
 * Keeps records in memory, for the lifetime of the page. Records are copied
 * with `structuredClone` on the way in and out, so a value IndexedDB would
 * refuse is refused here too.
 *
 * @returns {{get: Function, set: Function, remove: Function, update: Function}}
 */
export function createMemoryStorage() {
  const records = new Map();
  const read = (name) => (records.has(name) ? structuredClone(records.get(name)) : undefined);

  return {
    async get(name) {
      return read(name);
    },
    async set(name, record) {
      records.set(name, structuredClone(record));
    },
    async remove(name) {
      records.delete(name);
    },
    // Synchronous between the read and the write, so it is atomic.
    async update(name, fn) {
      const next = fn(read(name));
      if (next !== undefined) records.set(name, structuredClone(next));
    },
  };
}

let defaultStorage;

// The storage of persisted stores that do not name one: IndexedDB when the
// page has it, memory otherwise. Created on first use and shared.
export function getDefaultStorage() {
  defaultStorage ??=
    typeof globalThis.indexedDB?.open === "function" ? createIndexedDBStorage() : createMemoryStorage();
  return defaultStorage;
}

export function isStorage(storage) {
  return (
    typeof storage === "object" &&
    storage !== null &&
    ["get", "set", "remove"].every((method) => typeof storage[method] === "function")
  );
}
