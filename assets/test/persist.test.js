import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createStore, resetStores } from "../js/live_slice/store.js";
import { createMemoryStorage } from "../js/live_slice/storage.js";

beforeEach(() => resetStores());

// A memory storage that records every call and can be told to fail.
function spyStorage(records = {}) {
  const memory = createMemoryStorage();
  const calls = [];
  const failures = {};
  const seeded = Promise.all(Object.entries(records).map(([name, record]) => memory.set(name, record)));

  const call = (method) => async (...args) => {
    await seeded;
    calls.push([method, ...args.map((arg) => structuredClone(arg))]);
    if (failures[method]) throw failures[method];
    return memory[method](...args);
  };
  return { get: call("get"), set: call("set"), remove: call("remove"), calls, failures, memory };
}

const writes = (storage) =>
  storage.calls.filter(([method]) => method === "set").map(([, , record]) => recordOf(record));

// A stored record without the write stamps that share persisted keys between tabs.
const recordOf = (record) => {
  if (record === undefined || record === null) return record;
  const { seq: _seq, stamps: _stamps, ...rest } = record;
  return rest;
};


// Waits until the store has written what it scheduled.
const settle = async (store) => {
  await store.ready;
  await store.flush();
};

function settingsStore(options = {}) {
  return createStore("settings", {
    state: { theme: "light", sidebar: true, draft: "" },
    actions: {
      rename: { apply: (_state, theme) => ({ theme }), server: "rename" },
    },
    ...options,
    persist: { keys: ["theme", "sidebar"], version: 1, ...options.persist },
  });
}

describe("stores without persist", () => {
  test("are hydrated at once and ready resolves", async () => {
    const store = createStore("plain", { state: { count: 0 } });

    assert.equal(store.hydrated, true);
    assert.equal(await store.ready, undefined);
  });

  test("flush resolves without writing anything", async () => {
    const store = createStore("plain", { state: { count: 0 } });

    assert.equal(await store.flush(), undefined);
  });

  test("persist no key", () => {
    const store = createStore("plain", { state: { count: 0 } });

    assert.deepEqual(store.persistedKeys, []);
  });
});

describe("persistedKeys", () => {
  test("lists the persisted keys once each, as a copy", () => {
    const store = createStore("settings", {
      state: { theme: "light", sidebar: true, draft: "" },
      persist: { keys: ["theme", "sidebar", "theme"], storage: createMemoryStorage(), locks: null, BroadcastChannel: null },
    });

    assert.deepEqual(store.persistedKeys, ["theme", "sidebar"]);
    store.persistedKeys.push("draft");
    assert.deepEqual(store.persistedKeys, ["theme", "sidebar"]);
  });
});

describe("hydration", () => {
  test("replaces the initial values of persisted keys with the stored ones, asynchronously", async () => {
    const storage = spyStorage({ settings: { version: 1, state: { theme: "dark", sidebar: false } } });
    const store = settingsStore({ persist: { storage } });

    assert.equal(store.hydrated, false);
    assert.equal(store.getState().theme, "light");

    await store.ready;

    assert.equal(store.hydrated, true);
    assert.deepEqual(store.getState(), { theme: "dark", sidebar: false, draft: "" });
    assert.deepEqual(store.getInitialState(), { theme: "light", sidebar: true, draft: "" });
  });

  test("notifies subscribers once, with hydrated already true", async () => {
    const storage = spyStorage({ settings: { version: 1, state: { theme: "dark", sidebar: false } } });
    const store = settingsStore({ persist: { storage } });
    const calls = [];
    store.subscribe((next) => calls.push([next.theme, next.sidebar, store.hydrated]));

    await store.ready;

    assert.deepEqual(calls, [["dark", false, true]]);
  });

  test("restores only the listed keys", async () => {
    const storage = spyStorage({ settings: { version: 1, state: { theme: "dark", draft: "stale", other: 1 } } });
    const store = settingsStore({ persist: { storage } });

    await store.ready;

    assert.deepEqual(store.getState(), { theme: "dark", sidebar: true, draft: "" });
  });

  test("keeps the initial state when nothing is stored", async () => {
    const store = settingsStore({ persist: { storage: spyStorage() } });

    await store.ready;

    assert.deepEqual(store.getState(), { theme: "light", sidebar: true, draft: "" });
  });

  test("a key written before hydration finished keeps the newer value; the others hydrate", async () => {
    const storage = spyStorage({ settings: { version: 1, state: { theme: "dark", sidebar: false } } });
    const store = settingsStore({ persist: { storage } });

    store.setState({ theme: "blue" });
    await store.ready;

    assert.deepEqual(store.getState(), { theme: "blue", sidebar: false, draft: "" });
  });

  test("a server action called before hydration is replayed on the hydrated state", async () => {
    const storage = spyStorage({ settings: { version: 1, state: { theme: "dark", sidebar: false } } });
    const store = createStore("settings", {
      state: { theme: "light", sidebar: true },
      actions: { toggle: { apply: (state) => ({ sidebar: !state.sidebar }), server: "toggle" } },
      persist: { keys: ["theme", "sidebar"], storage },
    });

    store.actions.toggle();
    assert.equal(store.getState().sidebar, false);
    await store.ready;

    assert.equal(store.getState().sidebar, true);
    assert.equal(store.pending().length, 1);
  });

  test("ignores an invalid stored record and reports it", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const storage = spyStorage({ settings: { state: "not a record" } });
    const store = settingsStore({ persist: { storage } });

    await store.ready;

    assert.equal(store.getState().theme, "light");
    assert.equal(errors.length, 1);
  });
});

describe("versions", () => {
  test("a stored version that differs discards the stored state when there is no migrate", async () => {
    const storage = spyStorage({ settings: { version: 1, state: { theme: "dark" } } });
    const store = settingsStore({ persist: { storage, version: 2 } });

    await settle(store);

    assert.equal(store.getState().theme, "light");
    assert.equal(await storage.memory.get("settings"), undefined);
  });

  test("migrate receives the old state and version, and its result is used and written back", async () => {
    const storage = spyStorage({ settings: { version: 1, state: { colors: "dark" } } });
    const migrations = [];
    const store = settingsStore({
      persist: {
        storage,
        version: 2,
        migrate: (state, version) => {
          migrations.push([state, version]);
          return { theme: state.colors };
        },
      },
    });

    await settle(store);

    assert.deepEqual(migrations, [[{ colors: "dark" }, 1]]);
    assert.equal(store.getState().theme, "dark");
    assert.deepEqual(recordOf(await storage.memory.get("settings")), {
      version: 2,
      state: { theme: "dark", sidebar: true },
      pending: [],
    });
  });

  test("a migrate that throws is reported and the stored state is discarded", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const storage = spyStorage({ settings: { version: 1, state: { theme: "dark" } } });
    const store = settingsStore({
      persist: {
        storage,
        version: 2,
        migrate: () => {
          throw new Error("cannot migrate");
        },
      },
    });

    await settle(store);

    assert.equal(store.getState().theme, "light");
    assert.equal(errors.length, 1);
    assert.equal(await storage.memory.get("settings"), undefined);
  });
});

describe("writes", () => {
  test("write the listed keys of the confirmed state with the version", async () => {
    const storage = spyStorage();
    const store = settingsStore({ persist: { storage } });
    await store.ready;

    store.setState({ theme: "dark", draft: "not persisted" });
    await store.flush();

    assert.deepEqual(writes(storage), [{ version: 1, state: { theme: "dark", sidebar: true }, pending: [] }]);
  });

  test("coalesce a burst of changes into one write, shortly after the first change", async (t) => {
    const storage = spyStorage();
    const store = settingsStore({ persist: { storage } });
    await store.ready;
    t.mock.timers.enable({ apis: ["setTimeout"] });

    store.setState({ theme: "dark" });
    store.setState({ sidebar: false });
    store.setState({ theme: "blue" });
    t.mock.timers.tick(99);
    await store.ready;
    assert.deepEqual(writes(storage), []);

    t.mock.timers.tick(1);
    t.mock.timers.reset();
    await store.flush();
    assert.deepEqual(writes(storage), [{ version: 1, state: { theme: "blue", sidebar: false }, pending: [] }]);
  });

  test("never write optimistic values, only confirmed ones", async () => {
    const storage = spyStorage();
    const store = settingsStore({ persist: { storage } });
    await store.ready;

    store.actions.rename("dark");
    await store.flush();
    assert.equal(writes(storage).at(-1)?.state.theme ?? "light", "light");

    store.confirm(store.pending()[0].id);
    await store.flush();
    assert.equal(writes(storage).at(-1).state.theme, "dark");
  });

  test("skip a write when the persisted keys did not change", async () => {
    const storage = spyStorage();
    const store = settingsStore({ persist: { storage } });
    await store.ready;

    store.setState({ theme: "dark" });
    await store.flush();
    store.setState({ draft: "only a draft" });
    await store.flush();

    assert.equal(writes(storage).length, 1);
  });

  test("do not happen before hydration, so the stored record is not overwritten with initial values", async () => {
    const stored = { version: 1, state: { theme: "dark", sidebar: false } };
    const storage = spyStorage({ settings: stored });
    const store = settingsStore({ persist: { storage } });

    store.setState({ draft: "typed early" });
    await settle(store);

    assert.deepEqual((await storage.memory.get("settings")).state, stored.state);
  });

  test("changes made before hydration are written once it finished", async () => {
    const storage = spyStorage({ settings: { version: 1, state: { theme: "dark", sidebar: false } } });
    const store = settingsStore({ persist: { storage } });

    store.setState({ theme: "blue" });
    await settle(store);

    assert.deepEqual(recordOf(await storage.memory.get("settings")), {
      version: 1,
      state: { theme: "blue", sidebar: false },
      pending: [],
    });
  });

  test("a hydrated record that nothing changed is not written back", async () => {
    const storage = spyStorage({ settings: { version: 1, state: { theme: "dark", sidebar: false } } });
    const store = settingsStore({ persist: { storage } });

    await settle(store);

    assert.deepEqual(writes(storage), []);
  });

  test("survive a new store on the same storage, as after a reload", async () => {
    const storage = spyStorage();
    const first = settingsStore({ persist: { storage } });
    await first.ready;
    first.setState({ theme: "dark" });
    await first.flush();

    resetStores();
    const second = settingsStore({ persist: { storage } });
    await second.ready;

    assert.equal(second.getState().theme, "dark");
  });
});

describe("storage failures", () => {
  test("a failing read is reported once; the store is ready with its initial state and stays in memory", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const storage = spyStorage();
    storage.failures.get = new Error("InvalidStateError");
    const store = settingsStore({ persist: { storage } });

    await store.ready;
    store.setState({ theme: "dark" });
    await store.flush();

    assert.equal(store.hydrated, true);
    assert.equal(store.getState().theme, "dark");
    assert.equal(errors.length, 1);
    assert.deepEqual(writes(storage), []);
  });

  test("a failing write is reported once and later changes stay in memory", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const storage = spyStorage();
    storage.failures.set = new Error("QuotaExceededError");
    const store = settingsStore({ persist: { storage } });
    await store.ready;

    store.setState({ theme: "dark" });
    await store.flush();
    store.setState({ theme: "blue" });
    await store.flush();

    assert.equal(store.getState().theme, "blue");
    assert.equal(errors.length, 1);
    assert.equal(writes(storage).length, 1);
  });

  test("a value that cannot be structured-cloned is reported instead of breaking the store", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const store = settingsStore({ persist: { storage: createMemoryStorage() } });
    await store.ready;

    assert.doesNotThrow(() => store.setState({ theme: () => "dark" }));
    await store.flush();

    assert.equal(errors.length, 1);
    assert.equal(typeof store.getState().theme, "function");
  });

  test("a storage that throws synchronously is handled like one that rejects", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const storage = {
      get() {
        throw new Error("sync failure");
      },
      set() {},
      remove() {},
    };
    const store = settingsStore({ persist: { storage } });

    await store.ready;

    assert.equal(store.hydrated, true);
    assert.equal(errors.length, 1);
  });
});

describe("flush and the page lifecycle", () => {
  test("flush writes a scheduled change at once and resolves once it is written", async () => {
    const storage = spyStorage();
    const store = settingsStore({ persist: { storage } });
    await store.ready;

    store.setState({ theme: "dark" });
    await store.flush();

    assert.deepEqual(recordOf(await storage.memory.get("settings")), {
      version: 1,
      state: { theme: "dark", sidebar: true },
      pending: [],
    });
  });

  test("a scheduled write is flushed on pagehide and when the document becomes hidden", async (t) => {
    const page = new EventTarget();
    const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
    globalThis.addEventListener = page.addEventListener.bind(page);
    globalThis.removeEventListener = page.removeEventListener.bind(page);
    globalThis.document = document;
    t.after(() => {
      delete globalThis.addEventListener;
      delete globalThis.removeEventListener;
      delete globalThis.document;
    });

    const storage = spyStorage();
    const store = settingsStore({ persist: { storage } });
    await store.ready;

    store.setState({ theme: "dark" });
    page.dispatchEvent(new Event("pagehide"));
    await store.ready;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(writes(storage).at(-1)?.state.theme, "dark");

    store.setState({ theme: "blue" });
    document.visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(writes(storage).at(-1)?.state.theme, "blue");

    resetStores();
    store.setState({ theme: "green" });
    page.dispatchEvent(new Event("pagehide"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(writes(storage).at(-1)?.state.theme, "blue");
  });
});

describe("resetStores", () => {
  test("skips the writes still queued and resolves once the write in flight finished", async () => {
    const memory = createMemoryStorage();
    const gate = Promise.withResolvers();
    const sets = [];
    // A slow storage without update: each write is a get, then a set that waits for the gate.
    const storage = {
      get: (name) => memory.get(name),
      remove: (name) => memory.remove(name),
      set: async (name, record) => {
        sets.push(record.state.email);
        await gate.promise;
        return memory.set(name, record);
      },
    };
    const store = createStore("profile", { state: { email: "" }, persist: { keys: ["email"], storage } });
    await store.ready;
    store.setState({ email: "alice@example.com" });
    store.flush();
    await new Promise((resolve) => setImmediate(resolve));
    store.setState({ email: "alice2@example.com" });
    store.flush();

    const reset = resetStores();
    assert.ok(reset instanceof Promise);
    let done = false;
    reset.then(() => (done = true));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(done, false);

    gate.resolve();
    await reset;
    await memory.remove("profile");
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(sets, ["alice@example.com"]);
    assert.equal(await memory.get("profile"), undefined);
  });

  test("resolves at once when no store persists anything", async () => {
    createStore("plain", { state: {} });

    assert.equal(await resetStores(), undefined);
  });
});

describe("options", () => {
  test("invalid persist options throw when the store is created", () => {
    const storage = createMemoryStorage();
    for (const persist of [
      null,
      "theme",
      {},
      { keys: "theme" },
      { keys: [1] },
      { keys: [""] },
      { keys: ["theme"], version: "1" },
      { keys: ["theme"], version: 1.5 },
      { keys: ["theme"], storage: {} },
      { keys: ["theme"], storage: { get() {}, set() {} } },
      { keys: ["theme"], storage, migrate: "yes" },
      { keys: ["theme"], storage, migratePending: "yes" },
      { keys: ["theme"], storage, locks: {} },
      { keys: ["theme"], storage, BroadcastChannel: "channel" },
    ]) {
      resetStores();
      assert.throws(() => createStore("settings", { persist }), TypeError, JSON.stringify(persist));
    }
  });

  test("version defaults to 1", async () => {
    const storage = spyStorage();
    const store = createStore("settings", { state: { theme: "light" }, persist: { keys: ["theme"], storage } });
    await store.ready;

    store.setState({ theme: "dark" });
    await store.flush();

    assert.deepEqual(writes(storage), [{ version: 1, state: { theme: "dark" }, pending: [] }]);
  });

  test("without a storage, a store persists in memory when IndexedDB is not available", async () => {
    assert.equal(globalThis.indexedDB, undefined);
    const options = { state: { theme: "light" }, persist: { keys: ["theme"] } };
    const first = createStore("default-storage", options);
    await first.ready;
    first.setState({ theme: "dark" });
    await first.flush();

    resetStores();
    const second = createStore("default-storage", options);
    await second.ready;

    assert.equal(second.getState().theme, "dark");
  });
});
