/**
 * Local persistence of collaborative documents (see live_slice/crdt).
 *
 * A document storage is any object with these asynchronous methods, keyed by
 * document name:
 *
 *   {
 *     load(doc),                             // resolves with {updates, generation, meta, carry, pending}
 *     append(doc, update, generation, info), // stores the update if the stored generation is `generation`
 *     compact(doc, merge),                   // replaces the stored updates with merge(updates), atomically
 *     setGeneration(doc, decide),            // changes the stored generation, atomically
 *     settle(doc, contains, generation),     // optional: marks pending updates the server has
 *     listPending(),                         // optional: the documents holding pending updates
 *   }
 *
 * Updates are Yjs updates (Uint8Array), so their order does not matter and
 * storing one twice is harmless. Next to them a storage keeps the
 * generation of the copy (see "Generations" in crdt.js): a string, or null
 * when none was recorded (a copy that was never reset, or one written before
 * generations existed).
 *
 * - `load` resolves with the stored updates and that generation, read
 *   together, and `meta`, the metadata of the delete that made the
 *   generation (see `onReset` in crdt.js), or null.
 * - `append` stores the update only when the stored generation is
 *   `generation` (null matches null), checked in the same transaction, and
 *   resolves with whether it did: a tab that still holds the copy of a
 *   deleted document cannot put it back into a copy another tab has reset.
 *   Without `generation` (undefined) it always stores. `info` is
 *   `{pending, at}`: `pending` is true for an update holding local changes
 *   the server has not acknowledged yet, made at `at` (milliseconds since
 *   the epoch), stored in the same write as the update, so a copy can never
 *   hold unsent changes without saying so. An update stored without `info`
 *   (also one written before this existed) counts as pending.
 * - `load` and `setGeneration` also resolve with `pending`, the pending
 *   updates as `{update, at}` (`at` null when unknown); a storage written
 *   before this existed resolves without it, and the binding then takes
 *   every stored update as pending until a sync proves otherwise.
 * - `settle` (optional) calls `contains(update)` synchronously for each
 *   pending update and marks those it accepts as acknowledged, in one
 *   transaction, when the stored generation is `generation`; it resolves
 *   with the number of updates still pending. Without it, what a reload
 *   reports as unsent is settled by the next sync again.
 * - `listPending` (optional) resolves with `[{doc, since}]`, the documents
 *   that hold pending updates and the time of the oldest one (null when
 *   unknown), for `listUnsentDocuments` and `deliverUnsentDocuments`.
 * - `compact` calls `merge` synchronously with every stored update and stores
 *   its result in their place, with no other write in between, also from
 *   another tab: an update another tab appended is either merged or kept,
 *   never lost. Pending updates are merged apart from the others (into one
 *   pending update of the earliest time), so compaction never makes an
 *   unsent change look acknowledged. It resolves with the number of updates
 *   it replaced.
 * - `setGeneration` calls `decide(generation, current)` synchronously with
 *   the stored generation and `current`, everything `load` would resolve
 *   with, read in the same transaction. When it returns `{generation,
 *   clear, meta, carry, append}`, that generation and `meta` (null when
 *   absent) are stored, with `clear` every stored update is deleted, `carry`
 *   is stored next to the generation (absent: the stored one stays while the
 *   generation stays, and is dropped with a new one), and each `{update,
 *   pending, at}` of `append` is stored as `append` would store it, all in
 *   the same transaction; when it returns null nothing changes. It resolves
 *   with what is stored afterwards, `{updates, generation, meta, carry,
 *   pending}`. A storage written before `meta` existed resolves without it:
 *   the binding then reads null. `carry` and `append` serve carry-over (see
 *   "Carry-over" in crdt.js): a storage that does not pass `current` or
 *   store them still works, with the limits said there.
 * - `carry` is the record of what carry-overs onto the stored generation
 *   handled, `{seen, carried}`, each `{client: [[start, end], ...]}` (Yjs
 *   client ids and clock ranges); null when none.
 *
 * Adapters may reject; the binding then reports the first failure with
 * `console.error` and keeps the document in memory only.
 *
 * `createIndexedDBDocumentStorage()` is the default when IndexedDB exists;
 * `createMemoryDocumentStorage()` keeps updates for the lifetime of the page
 * (for tests, or to share a document between bindings of one page).
 */

const PREFIX = "live_slice_crdt";
// Version 2 added the `meta` store, which holds the generation.
const DATABASE_VERSION = 2;
const UPDATES = "updates";
const META = "meta";
const GENERATION = "generation";
// The metadata of the delete that made the generation.
const RESET_META = "resetMeta";
// What carry-overs onto the generation already handled (see "Carry-over" in crdt.js).
const CARRY = "carry";
const BOTH = [UPDATES, META];
// How long an open reported as blocked by another tab's connection may wait.
const BLOCKED_TIMEOUT = 10_000;
// Errors that mean the connection is gone: the call is tried once more on a
// new connection (see storage.js).
const LOST_CONNECTION = new Set(["InvalidStateError", "AbortError", "UnknownError"]);

let lastId = 0;

// Unique keys across tabs: a time, a random part and a counter of this page.
function newId() {
  lastId += 1;
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${lastId.toString(36)}`;
}

/**
 * Keeps the updates of each document in its own IndexedDB database, named
 * `<prefix>:<document name>` (`live_slice_crdt:notes:42` by default), in one
 * object store, `updates`, of `{id, update}` records keyed by `id`, and its
 * generation under the key `"generation"` of a second store, `meta` (with the
 * delete's metadata, `"resetMeta"`, and the carry record, `"carry"`). A database
 * per document lets a document be read without reading the others, with the
 * plain `getAll()` every IndexedDB has (y-indexeddb does the same). The
 * connection handling follows storage.js: connections are opened on first use
 * and reopened when another tab or the browser closed them, a call that finds
 * its connection gone is tried once more, and an open blocked by another tab
 * waits up to `blockedTimeout`.
 *
 * To remove a document's local copy, for example on sign-out, delete its
 * database: `indexedDB.deleteDatabase("live_slice_crdt:" + name)`.
 *
 * @param {{indexedDB?: IDBFactory, prefix?: string, blockedTimeout?: number}} [options]
 *   `indexedDB` defaults to `globalThis.indexedDB`; when there is none, every call rejects.
 * @returns {{load: Function, append: Function, compact: Function, setGeneration: Function}}
 */
export function createIndexedDBDocumentStorage({
  indexedDB = globalThis.indexedDB,
  prefix = PREFIX,
  blockedTimeout = BLOCKED_TIMEOUT,
} = {}) {
  const connections = new Map();

  const open = (doc) => {
    const existing = connections.get(doc);
    if (existing) return existing;

    const opening = openDatabase(indexedDB, `${prefix}:${doc}`, blockedTimeout, () => forget(doc, opening));
    connections.set(doc, opening);
    opening.catch(() => forget(doc, opening));
    return opening;
  };

  const forget = (doc, closed) => {
    if (connections.get(doc) === closed) connections.delete(doc);
  };

  // Closes the connection of `doc`, if one is open or opening.
  const close = (doc) => {
    const opening = connections.get(doc);
    if (!opening) return;
    connections.delete(doc);
    opening.then(
      (db) => db.close(),
      () => {},
    );
  };

  const run = async (doc, mode, operation) => {
    const opened = open(doc);
    try {
      return await transact(await opened, mode, operation);
    } catch (error) {
      if (!LOST_CONNECTION.has(error?.name)) throw error;
      forget(doc, opened);
      return transact(await open(doc), mode, operation);
    }
  };

  // Reads the updates, the generation, its metadata and its carry record,
  // then calls `done` with them (requests of one transaction complete in
  // order, so the last one's success means every read is done).
  const readAll = (stores, done) => {
    const updates = stores.get(UPDATES).getAll();
    const generation = stores.get(META).get(GENERATION);
    const meta = stores.get(META).get(RESET_META);
    const carry = stores.get(META).get(CARRY);
    carry.onsuccess = () =>
      done({
        updates: updates.result.map((entry) => entry?.update),
        generation: generation.result ?? null,
        meta: meta.result ?? null,
        carry: carry.result ?? null,
        pending: pendingOf(updates.result),
      });
  };

  return {
    load: (doc) => run(doc, "readonly", readAll),
    append: (doc, update, generation, info) =>
      run(doc, "readwrite", (stores, done, guard) => {
        const write = () => {
          const id = newId();
          stores.get(UPDATES).put({ id, update, ...recordInfo(info) }, id);
          done(true);
        };
        if (generation === undefined) return write();
        const stored = stores.get(META).get(GENERATION);
        stored.onsuccess = () => guard(() => ((stored.result ?? null) === generation ? write() : done(false)));
      }),
    // One readwrite transaction: what another tab appends lands before the
    // read (and is merged) or after the write (and is kept).
    compact: (doc, merge) =>
      run(doc, "readwrite", (stores, done, guard) => {
        const store = stores.get(UPDATES);
        const read = store.getAll();
        read.onsuccess = () =>
          guard(() => {
            let replaced = 0;
            for (const group of groupsToCompact(read.result)) {
              const merged = merge(group.map((entry) => entry?.update));
              for (const entry of group) store.delete(entry.id);
              const id = newId();
              store.put({ id, update: merged, ...mergedInfo(group) }, id);
              replaced += group.length;
            }
            done(replaced);
          });
      }),
    // Every database of this prefix (IDBFactory.databases()), read one by
    // one. A connection opened only for the listing is closed after its
    // read; a database that cannot be read is reported and left out.
    listPending: async () => {
      if (typeof indexedDB?.databases !== "function") {
        throw new Error("live_slice: this browser cannot list its IndexedDB databases");
      }
      const found = [];
      for (const info of await indexedDB.databases()) {
        if (typeof info?.name !== "string" || !info.name.startsWith(`${prefix}:`)) continue;
        const doc = info.name.slice(prefix.length + 1);
        const wasOpen = connections.has(doc);
        try {
          const { pending } = await run(doc, "readonly", readAll);
          if (pending.length > 0) found.push({ doc, since: oldest(pending) });
        } catch (error) {
          console.error(`live_slice: could not read the local copy of "${doc}" to list it`, error);
        } finally {
          if (!wasOpen) close(doc);
        }
      }
      return found;
    },
    settle: (doc, contains, generation) =>
      run(doc, "readwrite", (stores, done, guard) => {
        const store = stores.get(UPDATES);
        const read = store.getAll();
        const stored = stores.get(META).get(GENERATION);
        stored.onsuccess = () =>
          guard(() => {
            const pending = read.result.filter(isPending);
            if (generation !== undefined && (stored.result ?? null) !== generation) return done(pending.length);
            let remaining = 0;
            for (const entry of pending) {
              if (contains(entry.update)) store.put({ ...entry, pending: false }, entry.id);
              else remaining += 1;
            }
            done(remaining);
          });
      }),
    setGeneration: (doc, decide) =>
      run(doc, "readwrite", (stores, done, guard) => {
        readAll(stores, (current) =>
          guard(() => {
            const change = decide(current.generation, current);
            if (change) {
              stores.get(META).put(change.generation, GENERATION);
              stores.get(META).put(change.meta ?? null, RESET_META);
              stores.get(META).put(carryAfter(change, current), CARRY);
              if (change.clear) stores.get(UPDATES).clear();
              for (const { update, ...info } of appendedBy(change)) {
                const id = newId();
                stores.get(UPDATES).put({ id, update, ...recordInfo(info) }, id);
              }
            }
            readAll(stores, done);
          }),
        );
      }),
  };
}

/**
 * Keeps updates and generations in memory, for the lifetime of the page.
 * Updates are copied on the way in and out.
 *
 * @returns {{load: Function, append: Function, compact: Function, setGeneration: Function}}
 */
export function createMemoryDocumentStorage() {
  const docs = new Map();
  const copy = (update) => (update instanceof Uint8Array ? update.slice() : update);
  // Records as the IndexedDB storage keeps them: {update, pending, at}.
  const entry = (doc) => {
    if (!docs.has(doc)) docs.set(doc, { records: [], generation: null, meta: null, carry: null });
    return docs.get(doc);
  };
  const read = (doc) => ({
    updates: entry(doc).records.map(({ update }) => copy(update)),
    generation: entry(doc).generation,
    meta: entry(doc).meta,
    carry: structuredClone(entry(doc).carry),
    pending: pendingOf(entry(doc).records).map(({ update, at }) => ({ update: copy(update), at })),
  });

  return {
    async load(doc) {
      return read(doc);
    },
    async append(doc, update, generation, info) {
      if (generation !== undefined && entry(doc).generation !== generation) return false;
      entry(doc).records.push({ update: copy(update), ...recordInfo(info) });
      return true;
    },
    async compact(doc, merge) {
      let replaced = 0;
      for (const group of groupsToCompact(entry(doc).records)) {
        const merged = { update: copy(merge(group.map(({ update }) => copy(update)))), ...mergedInfo(group) };
        entry(doc).records = [...entry(doc).records.filter((record) => !group.includes(record)), merged];
        replaced += group.length;
      }
      return replaced;
    },
    async settle(doc, contains, generation) {
      const pending = entry(doc).records.filter(isPending);
      if (generation !== undefined && entry(doc).generation !== generation) return pending.length;
      let remaining = 0;
      for (const record of pending) {
        if (contains(copy(record.update))) record.pending = false;
        else remaining += 1;
      }
      return remaining;
    },
    async listPending() {
      return [...docs.keys()]
        .map((doc) => ({ doc, pending: pendingOf(entry(doc).records) }))
        .filter(({ pending }) => pending.length > 0)
        .map(({ doc, pending }) => ({ doc, since: oldest(pending) }));
    },
    async setGeneration(doc, decide) {
      const current = read(doc);
      const change = decide(current.generation, current);
      if (change) {
        const stored = entry(doc);
        stored.carry = structuredClone(carryAfter(change, current));
        stored.generation = change.generation;
        stored.meta = change.meta ?? null;
        if (change.clear) stored.records = [];
        for (const { update, ...info } of appendedBy(change)) stored.records.push({ update: copy(update), ...recordInfo(info) });
      }
      return read(doc);
    },
  };
}

// The carry record a change leaves: the one it gives, or else the stored one
// while the generation stays (null with a new generation).
function carryAfter(change, current) {
  if (change.carry !== undefined) return change.carry ?? null;
  return change.generation === current.generation ? (current.carry ?? null) : null;
}

// The updates a change stores with it, as `{update, pending, at}`.
function appendedBy(change) {
  return Array.isArray(change.append) ? change.append.filter((entry) => entry?.update instanceof Uint8Array) : [];
}

export const DOCUMENT_STORAGE_METHODS = Object.freeze(["load", "append", "compact", "setGeneration"]);

// What a stored record says about the server's acknowledgement (see `append`).
function recordInfo(info) {
  if (info === undefined || info === null) return {};
  return info.pending === true ? { pending: true, at: Number.isFinite(info.at) ? info.at : null } : { pending: false };
}

// A record stored without the flag counts as pending: nothing says the server has it.
function isPending(record) {
  return record?.pending !== false;
}

function pendingOf(records) {
  return records.filter(isPending).map((record) => ({ update: record?.update, at: record?.at ?? null }));
}

// The records compaction merges: the acknowledged ones and the pending ones
// apart, each group only when it holds two or more.
function groupsToCompact(records) {
  const pending = records.filter(isPending);
  const acknowledged = records.filter((record) => !isPending(record));
  return [acknowledged, pending].filter((group) => group.length >= 2);
}

function oldest(pending) {
  const times = pending.map(({ at }) => at).filter(Number.isFinite);
  return times.length > 0 ? Math.min(...times) : null;
}

function mergedInfo(group) {
  if (!isPending(group[0])) return { pending: false };
  const times = group.map((record) => record?.at).filter(Number.isFinite);
  return { pending: true, at: times.length > 0 ? Math.min(...times) : null };
}

export function isDocumentStorage(storage) {
  return (
    typeof storage === "object" &&
    storage !== null &&
    DOCUMENT_STORAGE_METHODS.every((method) => typeof storage[method] === "function")
  );
}

// Runs `operation(stores, done, guard)` in one transaction over both object
// stores (`stores` maps their names to them) and resolves with the value
// passed to `done` once it completed, as in storage.js: an operation that
// throws, now or in a `guard`ed callback, aborts the transaction and rejects
// with that error.
function transact(db, mode, operation) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(BOTH, mode);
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
    const stores = new Map(BOTH.map((name) => [name, transaction.objectStore(name)]));
    guard(() => operation(stores, (value) => (result = value), guard));
  });
}

// Opens the database of one document; `onClosed` is called once the
// connection closes (see storage.js).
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
      for (const name of BOTH) if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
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
