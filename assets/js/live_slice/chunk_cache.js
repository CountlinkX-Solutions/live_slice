/**
 * A persistent chunk cache for the chunk loader (see `data.js`), in
 * IndexedDB, apart from the stores' persisted records.
 *
 *   import { createChunkCache, createChunkLoader } from "live_slice/data";
 *
 *   const cache = createChunkCache({ maxBytes: 50 * 1024 * 1024 });
 *   createChunkLoader({ ...options, cache });
 *
 * - Its own database (`live_slice_chunks` by default), with three object
 *   stores: `values` (the chunk values), `entries` (small records
 *   `{scope, key, format, version, size, used}`) and `meta` (the running
 *   totals). Entries are keyed by scope (the loader's name) and chunk key.
 * - Values are stored with the structured clone algorithm, so typed arrays
 *   and ArrayBuffers round-trip as they are, without JSON. A value that
 *   cannot be cloned is skipped.
 * - An entry matches a read only with the same dataset version (the
 *   loader's) and the same cache `version` (the app's, bumped when the shape
 *   of decoded values changes). `prune(scope, version)` removes the entries
 *   of a scope with another version; the loader calls it when its version
 *   changes. Entries of other versions are otherwise left to eviction.
 * - Bounds: at most `maxEntries` entries and `maxBytes` estimated bytes.
 *   After a write that goes beyond either, the least recently used entries
 *   (by their last read or write) are removed, in the same transaction. A
 *   single value larger than `maxBytes` is not stored. The size is an
 *   estimate (see `estimateSize`), not what the browser uses on disk; the
 *   browser's own quota may still refuse a write, which is then a failure.
 * - Failures degrade to no cache: a read that fails, or takes longer than
 *   `readTimeout`, misses; a write that fails stores nothing. The first
 *   failure is reported with `console.error`; calls keep trying, so a
 *   transient failure does not turn the cache off. As in `storage.js`, a
 *   connection closed by another tab's upgrade or by the browser is opened
 *   again (the call is tried once more), and an open blocked by another tab
 *   waits at most `blockedTimeout`.
 * - Tabs: every tab of an origin shares the database. Each write, with its
 *   eviction, is one readwrite transaction, which IndexedDB runs one at a
 *   time, so the totals and the bounds hold. Reads take a readonly
 *   transaction and update the last-used stamps afterwards, only for entries
 *   still there: a tab may evict an entry another tab just read (that tab
 *   already holds the value in memory), and a tab's eviction does not know
 *   which chunks another tab shows.
 */

const DATABASE = "live_slice_chunks";
const DATABASE_VERSION = 1;
const ENTRIES = "entries";
const VALUES = "values";
const META = "meta";
const TOTALS = "totals";
const ALL_STORES = [ENTRIES, VALUES, META];
const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
const BLOCKED_TIMEOUT = 10_000;
const READ_TIMEOUT = 1_000;
// Errors that mean the connection is gone: the call is tried once more on a
// new connection (see storage.js).
const LOST_CONNECTION = new Set(["InvalidStateError", "AbortError", "UnknownError"]);

/**
 * @param {{name?: string, version?: number | string, maxBytes?: number, maxEntries?: number,
 *   indexedDB?: IDBFactory, blockedTimeout?: number, readTimeout?: number}} [options]
 *   `name` is the database name. `version` (1) is the cache format version. `maxBytes` (50 MiB)
 *   and `maxEntries` (unbounded) bound the cache; `indexedDB` defaults to `globalThis.indexedDB`.
 *   `blockedTimeout` (10 s) and `readTimeout` (1 s) are in milliseconds.
 * @returns {{
 *   read: (scope: string, keys: string[], version: any) => Promise<Map<string, any>>,
 *   write: (scope: string, entries: Array<{key: string, value: any}>, version: any) => Promise<void>,
 *   prune: (scope: string, version: any) => Promise<void>,
 *   clear: () => Promise<void>,
 *   usage: () => Promise<{entries: number, bytes: number}>,
 * }} Every method resolves, also when IndexedDB fails.
 */
export function createChunkCache({
  name = DATABASE,
  version: format = 1,
  maxBytes = DEFAULT_MAX_BYTES,
  maxEntries = Infinity,
  indexedDB = globalThis.indexedDB,
  blockedTimeout = BLOCKED_TIMEOUT,
  readTimeout = READ_TIMEOUT,
} = {}) {
  const invalid = (problem) => new TypeError(`live_slice: createChunkCache ${problem}`);
  if (typeof name !== "string" || name === "") throw invalid("needs a name, a non-empty string");
  if (!isBound(maxBytes)) throw invalid("maxBytes must be a positive number");
  if (!isBound(maxEntries)) throw invalid("maxEntries must be a positive integer or Infinity");
  if (typeof format !== "number" && typeof format !== "string") throw invalid("version must be a number or a string");

  let connection;
  let reported = false;
  let lastStamp = 0;

  const report = (error) => {
    if (reported) return;
    reported = true;
    console.error("live_slice: the chunk cache failed; chunks are loaded without it while it fails", error);
  };

  // Increasing within this page, so the order of reads and writes is kept
  // even within one millisecond.
  const stamp = () => {
    const now = Date.now();
    lastStamp = now > lastStamp ? now : lastStamp + 0.001;
    return lastStamp;
  };

  const open = () => {
    if (connection) return connection;
    const opening = openDatabase(indexedDB, name, blockedTimeout, () => forget(opening));
    connection = opening;
    opening.catch(() => forget(opening));
    return opening;
  };

  const forget = (closed) => {
    if (connection === closed) connection = undefined;
  };

  const run = async (mode, stores, operation) => {
    const opened = open();
    try {
      return await transact(await opened, stores, mode, operation);
    } catch (error) {
      if (!LOST_CONNECTION.has(error?.name)) throw error;
      forget(opened);
      return transact(await open(), stores, mode, operation);
    }
  };

  const matches = (entry, version) =>
    entry !== undefined && entry !== null && entry.format === format && Object.is(entry.version, version);

  const within = ({ bytes, count }) => bytes <= maxBytes && count <= maxEntries;

  // Updates the last-used stamp of entries still there with that version.
  const touch = (scope, keys, version) => {
    const used = stamp();
    run("readwrite", [ENTRIES], (stores, _done, guard) => {
      for (const key of keys) {
        const id = entryId(scope, key);
        const read = stores[ENTRIES].get(id);
        read.onsuccess = () =>
          guard(() => {
            if (matches(read.result, version)) stores[ENTRIES].put({ ...read.result, used }, id);
          });
      }
    }).catch(report);
  };

  // Removes the least recently used entries until the bounds hold, and
  // stores the totals counted from the entries themselves.
  const evict = (stores, guard) => {
    const all = stores[ENTRIES].getAll();
    all.onsuccess = () =>
      guard(() => {
        const entries = all.result.sort((a, b) => a.used - b.used);
        const totals = { bytes: 0, count: entries.length };
        for (const entry of entries) totals.bytes += entry.size;
        for (const entry of entries) {
          if (within(totals)) break;
          const id = entryId(entry.scope, entry.key);
          stores[ENTRIES].delete(id);
          stores[VALUES].delete(id);
          totals.bytes -= entry.size;
          totals.count -= 1;
        }
        stores[META].put(totals, TOTALS);
      });
  };

  return {
    async read(scope, keys, version) {
      const found = new Map();
      if (keys.length === 0) return found;
      let timer;
      const timeout = new Promise((resolve) => (timer = setTimeout(() => resolve(false), readTimeout)));
      const reading = run("readonly", [ENTRIES, VALUES], (stores, _done, guard) => {
        for (const key of keys) {
          const id = entryId(scope, key);
          const entry = stores[ENTRIES].get(id);
          entry.onsuccess = () =>
            guard(() => {
              if (!matches(entry.result, version)) return;
              const value = stores[VALUES].get(id);
              value.onsuccess = () => {
                if (value.result !== undefined) found.set(key, value.result);
              };
            });
        }
      }).then(() => true);

      try {
        if (!(await Promise.race([reading, timeout]))) {
          reading.catch(() => {});
          return new Map();
        }
      } catch (error) {
        report(error);
        return new Map();
      } finally {
        clearTimeout(timer);
      }
      if (found.size > 0) touch(scope, [...found.keys()], version);
      return found;
    },

    async write(scope, items, version) {
      // The last value of a key wins within a batch.
      const batch = new Map();
      for (const { key, value } of items) {
        const size = estimateSize(value);
        if (size <= maxBytes) batch.set(entryId(scope, key), { key, value, size });
      }
      if (batch.size === 0) return;
      const used = stamp();

      try {
        await run("readwrite", ALL_STORES, (stores, _done, guard) => {
          const totalsRead = stores[META].get(TOTALS);
          const previous = [...batch.keys()].map((id) => [id, stores[ENTRIES].get(id)]);
          previous.at(-1)[1].onsuccess = () =>
            guard(() => {
              const totals = isTotals(totalsRead.result) ? { ...totalsRead.result } : { bytes: 0, count: 0 };
              for (const [id, read] of previous) {
                const { key, value, size } = batch.get(id);
                try {
                  // Throws at once (DataCloneError) for a value that cannot be cloned.
                  stores[VALUES].put(value, id);
                } catch (error) {
                  report(error);
                  continue;
                }
                stores[ENTRIES].put({ scope, key, format, version, size, used }, id);
                if (read.result) {
                  totals.bytes -= read.result.size;
                  totals.count -= 1;
                }
                totals.bytes += size;
                totals.count += 1;
              }
              if (within(totals)) stores[META].put(totals, TOTALS);
              else evict(stores, guard);
            });
        });
      } catch (error) {
        report(error);
      }
    },

    async prune(scope, version) {
      try {
        await run("readwrite", ALL_STORES, (stores, _done, guard) => {
          const all = stores[ENTRIES].getAll();
          all.onsuccess = () =>
            guard(() => {
              const totals = { bytes: 0, count: 0 };
              for (const entry of all.result) {
                if (entry.scope === scope && !matches(entry, version)) {
                  const id = entryId(entry.scope, entry.key);
                  stores[ENTRIES].delete(id);
                  stores[VALUES].delete(id);
                } else {
                  totals.bytes += entry.size;
                  totals.count += 1;
                }
              }
              stores[META].put(totals, TOTALS);
            });
        });
      } catch (error) {
        report(error);
      }
    },

    async clear() {
      try {
        await run("readwrite", ALL_STORES, (stores) => {
          for (const store of ALL_STORES) stores[store].clear();
        });
      } catch (error) {
        report(error);
      }
    },

    async usage() {
      try {
        const totals = await run("readonly", [META], (stores, done) => {
          const read = stores[META].get(TOTALS);
          read.onsuccess = () => done(read.result);
        });
        return isTotals(totals) ? { entries: totals.count, bytes: totals.bytes } : { entries: 0, bytes: 0 };
      } catch (error) {
        report(error);
        return { entries: 0, bytes: 0 };
      }
    },
  };
}

/**
 * The estimated size of a value in bytes, as the cache counts it against
 * `maxBytes`: the byte length of each ArrayBuffer (a typed array or DataView
 * counts its whole buffer, once per buffer, as structured clone stores it)
 * and of each Blob, plus about the JSON length of everything else (a string
 * its length plus quotes, a number or a Date 8, keys their length plus
 * punctuation; a Map counts its keys and values, a Set its values). Cheap:
 * one pass over the value, without serializing it.
 *
 * @param {any} value
 * @returns {number}
 */
export function estimateSize(value) {
  const seen = new Set();
  const stack = [value];
  let total = 0;

  while (stack.length > 0) {
    const item = stack.pop();
    switch (typeof item) {
      case "string":
        total += item.length + 2;
        break;
      case "number":
      case "bigint":
        total += 8;
        break;
      case "boolean":
        total += 5;
        break;
      case "object": {
        if (item === null) {
          total += 4;
          break;
        }
        const buffer = item instanceof ArrayBuffer ? item : ArrayBuffer.isView(item) ? item.buffer : null;
        if (buffer) {
          if (!seen.has(buffer)) total += buffer.byteLength;
          seen.add(buffer);
          break;
        }
        if (seen.has(item)) break;
        seen.add(item);
        if (Array.isArray(item)) {
          total += 2 + item.length;
          for (const element of item) stack.push(element);
        } else if (item instanceof Map) {
          total += 2;
          for (const [key, element] of item) {
            total += 2;
            stack.push(key, element);
          }
        } else if (item instanceof Set) {
          total += 2 + item.size;
          for (const element of item) stack.push(element);
        } else if (typeof Blob === "function" && item instanceof Blob) {
          total += item.size;
        } else if (item instanceof Date) {
          total += 8;
        } else if (item instanceof RegExp) {
          total += item.source.length + item.flags.length + 2;
        } else {
          total += 2;
          for (const [key, element] of Object.entries(item)) {
            total += key.length + 4;
            stack.push(element);
          }
        }
        break;
      }
      default:
        break;
    }
  }
  return total;
}

function entryId(scope, key) {
  return JSON.stringify([scope, key]);
}

function isTotals(value) {
  return typeof value === "object" && value !== null && Number.isFinite(value.bytes) && Number.isFinite(value.count);
}

function isBound(value) {
  return value === Infinity || (typeof value === "number" && Number.isFinite(value) && value > 0);
}

// Runs `operation(stores, done, guard)` in one transaction over `names` and
// resolves with the value passed to `done` once it completed, as in
// storage.js: an operation that throws, now or in a `guard`ed callback,
// aborts the transaction and rejects with that error.
function transact(db, names, mode, operation) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(names, mode);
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
    guard(() => {
      const stores = Object.fromEntries(names.map((store) => [store, transaction.objectStore(store)]));
      operation(stores, (value) => (result = value), guard);
    });
  });
}

// Opens the database, creating its object stores; `onClosed` is called once
// the connection closes (see storage.js).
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
      for (const store of ALL_STORES) {
        if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      if (settled) {
        db.close();
        return;
      }
      settled = true;
      clearTimeout(blockedTimer);
      db.onversionchange = () => {
        db.close();
        onClosed();
      };
      db.onclose = onClosed;
      resolve(db);
    };
    request.onerror = () => fail(request.error ?? new Error("live_slice: could not open IndexedDB"));
    request.onblocked = () => {
      blockedTimer ??= setTimeout(
        () => fail(new Error(`live_slice: opening IndexedDB was blocked by another tab for ${blockedTimeout} ms`)),
        blockedTimeout,
      );
    };
  });
}
