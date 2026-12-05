// A small in-memory stand-in for the parts of IndexedDB the storage adapter
// and the chunk cache use: open with an upgrade, object stores, and readonly
// or readwrite transactions over one or several stores with get, getAll,
// put, delete and clear. Like the real API, requests and transactions
// complete asynchronously, in order, and put clones the value at once (so a
// value that cannot be cloned throws synchronously). A failed request fires
// its `error` event at the request and then at the transaction while
// `transaction.error` is still null, and only then aborts the transaction.
//
// `databases` outlives the adapters created on it, so creating a second
// adapter on the same factory behaves like a page reload.
//
// A closed connection throws InvalidStateError from transaction(), like the
// real one. `versionChange()` asks every open connection to close (another
// tab upgrading the database), `forceClose()` closes them as the browser
// does when storage is cleared, and `blockOpens` makes opens report
// `blocked` and wait for `unblock()`.
export function createFakeIndexedDB() {
  // The stored databases by name; also callable, as IDBFactory.databases(),
  // which resolves with their names and versions.
  const stored = new Map();
  const databases = Object.assign(
    async () => [...stored].map(([name, database]) => ({ name, version: database.version })),
    {
      get: (name) => stored.get(name),
      set: (name, database) => stored.set(name, database),
      has: (name) => stored.has(name),
      keys: () => stored.keys(),
      delete: (name) => stored.delete(name),
    },
  );
  const fake = {
    databases,
    opens: [],
    connections: [],
    // Set these to make the next operations fail.
    failOpen: null,
    failWrites: null,
    blockOpens: false,
    waiting: [],
    open(name, version) {
      fake.opens.push({ name, version });
      const request = { result: undefined, error: null };

      const finish = () => {
        if (fake.failOpen) {
          request.error = fake.failOpen;
          request.onerror?.({ target: request });
          return;
        }

        let database = fake.databases.get(name);
        if (!database) {
          database = { version: 0, stores: new Map() };
          fake.databases.set(name, database);
        }
        request.result = connection(fake, database);
        if (database.version < version) {
          database.version = version;
          request.onupgradeneeded?.({ target: request });
        }
        request.onsuccess?.({ target: request });
      };

      later(() => {
        if (!fake.blockOpens) return finish();
        request.onblocked?.({ target: request });
        fake.waiting.push(finish);
      });
      return request;
    },
    versionChange() {
      for (const db of fake.connections) if (!db.closed) db.onversionchange?.({ target: db });
    },
    forceClose() {
      for (const db of fake.connections) {
        if (db.closed) continue;
        db.closed = true;
        db.onclose?.({ target: db });
      }
    },
    unblock() {
      fake.blockOpens = false;
      for (const finish of fake.waiting.splice(0)) later(finish);
    },
  };
  return fake;
}

function connection(fake, database) {
  const db = {
    closed: false,
    objectStoreNames: { contains: (name) => database.stores.has(name) },
    createObjectStore(name) {
      database.stores.set(name, new Map());
    },
    close() {
      db.closed = true;
    },
    transaction(storeNames, mode) {
      if (db.closed) throw new DOMException("The database connection is closing.", "InvalidStateError");
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      for (const name of names) {
        if (!database.stores.has(name)) throw new Error(`NotFoundError: no object store ${name}`);
      }

      const operations = [];
      const transaction = {
        error: null,
        objectStore(name = names[0]) {
          if (!names.includes(name)) throw new Error(`NotFoundError: ${name} is not in this transaction`);
          const records = database.stores.get(name);
          const queue = (run) => {
            const request = { result: undefined, error: null };
            operations.push({ request, run });
            return request;
          };
          return {
            get: (key) => queue(() => clone(records.get(key))),
            // Values in key order, as the real getAll returns them.
            getAll: () =>
              queue(() =>
                [...records.keys()]
                  .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
                  .map((key) => clone(records.get(key))),
              ),
            clear: () => {
              if (mode !== "readwrite") throw new Error("ReadOnlyError");
              return queue(() => {
                if (fake.failWrites) throw fake.failWrites;
                records.clear();
              });
            },
            put: (value, key) => {
              if (mode !== "readwrite") throw new Error("ReadOnlyError");
              const copy = structuredClone(value);
              return queue(() => {
                if (fake.failWrites) throw fake.failWrites;
                records.set(key, copy);
                return key;
              });
            },
            delete: (key) => {
              if (mode !== "readwrite") throw new Error("ReadOnlyError");
              return queue(() => {
                if (fake.failWrites) throw fake.failWrites;
                records.delete(key);
              });
            },
          };
        },
        abort() {
          transaction.aborted = true;
        },
      };

      later(() => {
        // Requests queued by a success callback run in the same transaction,
        // and abort() stops it at any point, as with the real API.
        for (const { request, run } of operations) {
          if (transaction.aborted) break;
          try {
            request.result = run();
            request.onsuccess?.({ target: request });
          } catch (error) {
            // As the specification orders it: the request's `error` event,
            // which bubbles to the transaction (its target is still the
            // request, and `transaction.error` is still null), then the
            // transaction aborts with that error and fires `abort`.
            request.error = error;
            const event = { type: "error", target: request };
            request.onerror?.(event);
            transaction.onerror?.(event);
            transaction.error = error;
            transaction.onabort?.({ type: "abort", target: transaction });
            return;
          }
        }
        if (transaction.aborted) {
          transaction.onabort?.({ target: transaction });
          return;
        }
        transaction.oncomplete?.({ target: transaction });
      });
      return transaction;
    },
  };
  fake.connections.push(db);
  return db;
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function later(callback) {
  setTimeout(callback, 0);
}
