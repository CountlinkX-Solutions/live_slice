import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createStore, ensureStore, getStore, removeStore, resetStores } from "../js/live_slice/store.js";
import { createMemoryStorage } from "../js/live_slice/storage.js";
import { createFakeTabs } from "./support/fake_tabs.js";
import { nextTurn } from "./support/fake_live_view.js";

beforeEach(() => resetStores());

const NO_TABS = { locks: null, BroadcastChannel: null };

function persisted(name, storage, tabApis = NO_TABS) {
  return createStore(name, {
    state: { theme: "light" },
    actions: { rename: { apply: (_state, theme) => ({ theme }), server: "rename" } },
    persist: { keys: ["theme"], storage, ...tabApis },
  });
}

describe("ensureStore", () => {
  test("creates the store when no store has that name", () => {
    const store = ensureStore("map:a", { state: { selectedId: null } });

    assert.equal(getStore("map:a"), store);
    assert.deepEqual(store.getState(), { selectedId: null });
  });

  test("returns the existing store and does not apply the definition again", () => {
    const first = ensureStore("map:a", { state: { selectedId: 1 } });
    first.setState({ selectedId: 2 });

    const second = ensureStore("map:a", { state: { selectedId: null, extra: true } });

    assert.equal(second, first);
    assert.deepEqual(second.getState(), { selectedId: 2 });
  });

  test("validates the name like createStore", () => {
    assert.throws(() => ensureStore("", {}), TypeError);
    assert.throws(() => ensureStore(undefined, {}), TypeError);
  });
});

describe("removeStore", () => {
  test("removes that store only, and a store can be created again under its name", async () => {
    const removed = createStore("map:a", { state: { selectedId: 1 } });
    const kept = createStore("map:b", { state: {} });

    assert.equal(await removeStore("map:a"), undefined);

    assert.equal(getStore("map:a"), undefined);
    assert.equal(getStore("map:b"), kept);
    const again = createStore("map:a", { state: { selectedId: null } });
    assert.notEqual(again, removed);
    assert.deepEqual(again.getState(), { selectedId: null });
  });

  test("resolves at once for a name that has no store", async () => {
    assert.equal(await removeStore("missing"), undefined);
  });

  test("drops the subscribers and listeners of the removed store", async () => {
    const store = createStore("cart", {
      state: { items: [] },
      actions: { add: { apply: (state, sku) => ({ items: [...state.items, sku] }), server: "add" } },
    });
    const calls = [];
    store.subscribe((state) => state.items, (items) => calls.push(["items", items]));
    store.subscribe(() => calls.push(["state"]));
    store.onPending(() => calls.push(["pending"]));
    store.onRejected(() => calls.push(["rejected"]));
    store.onSettled(() => calls.push(["settled"]));

    await removeStore("cart");
    store.setState({ items: ["tea"] });
    store.actions.add("milk");
    store.reject(store.pending()[0].id, "nope");

    assert.deepEqual(calls, []);
  });

  test("a store created again under the name does not notify the old subscribers", async () => {
    const old = createStore("map:a", { state: { selectedId: null } });
    const calls = [];
    old.subscribe((state) => state.selectedId, (id) => calls.push(id));

    await removeStore("map:a");
    createStore("map:a", { state: { selectedId: null } }).setState({ selectedId: 3 });

    assert.deepEqual(calls, []);
  });

  test("stops persisting and keeps the stored record, which a store created again restores", async () => {
    const storage = createMemoryStorage();
    const store = persisted("settings", storage);
    await store.ready;
    store.setState({ theme: "dark" });
    await store.flush();

    await removeStore("settings");
    store.setState({ theme: "blue" });
    await store.flush();
    for (let i = 0; i < 3; i++) await nextTurn();

    assert.equal((await storage.get("settings")).state.theme, "dark");
    const again = persisted("settings", storage);
    await again.ready;
    assert.equal(again.getState().theme, "dark");
  });

  test("waits for the write in flight and skips the queued ones, like resetStores", async () => {
    const memory = createMemoryStorage();
    const gate = Promise.withResolvers();
    const sets = [];
    const storage = {
      get: (name) => memory.get(name),
      remove: (name) => memory.remove(name),
      set: async (name, record) => {
        sets.push(record.state.theme);
        await gate.promise;
        return memory.set(name, record);
      },
    };
    const store = persisted("settings", storage);
    await store.ready;
    store.setState({ theme: "dark" });
    store.flush();
    await nextTurn();
    store.setState({ theme: "blue" });
    store.flush();

    let done = false;
    const removing = removeStore("settings").then(() => (done = true));
    await nextTurn();
    assert.equal(done, false);

    gate.resolve();
    await removing;
    assert.deepEqual(sets, ["dark"]);
    assert.equal((await memory.get("settings")).state.theme, "dark");
  });

  test("with clearPersisted, replaces the stored record with a marker of the clear once the write in flight finished", async () => {
    const memory = createMemoryStorage();
    const gate = Promise.withResolvers();
    const storage = {
      get: (name) => memory.get(name),
      remove: (name) => memory.remove(name),
      set: async (name, record) => {
        await gate.promise;
        return memory.set(name, record);
      },
    };
    const store = persisted("settings", storage);
    await store.ready;
    store.setState({ theme: "dark" });
    store.flush();
    await nextTurn();

    const removing = removeStore("settings", { clearPersisted: true });
    gate.resolve();
    await removing;

    // Nothing of the state or the queue is left: only the clear's id.
    const record = await memory.get("settings");
    assert.deepEqual(Object.keys(record), ["cleared"]);
    assert.equal(typeof record.cleared, "string");
  });

  // A page after a sign-out creates its stores again, and writes keys that are
  // not persisted (a connection state, a listing) before they have hydrated.
  test("a store created again writes nothing over the marker until a persisted value or a call changes", async () => {
    const storage = createMemoryStorage();
    const first = persisted("settings", storage);
    await first.ready;
    first.setState({ theme: "dark" });
    await first.flush();
    await removeStore("settings", { clearPersisted: true });
    const marker = await storage.get("settings");

    const again = createStore("settings", {
      state: { theme: "light", connection: "connecting" },
      persist: { keys: ["theme"], storage, ...NO_TABS },
    });
    again.setState({ connection: "connected" });
    await again.ready;
    await again.flush();
    again.setState({ connection: "offline" });
    await again.flush();
    assert.deepEqual(await storage.get("settings"), marker);

    // A persisted value is written, in a record of the clear's epoch.
    again.setState({ theme: "blue" });
    await again.flush();
    const record = await storage.get("settings");
    assert.equal(record.state.theme, "blue");
    assert.equal(record.epoch, marker.cleared);
  });

  test("a new store whose keys that are not persisted change while it hydrates writes no record", async () => {
    const storage = createMemoryStorage();
    const store = createStore("fresh", {
      state: { theme: "light", listing: null },
      persist: { keys: ["theme"], storage, ...NO_TABS },
    });
    store.setState({ listing: [] });
    await store.ready;
    await store.flush();

    assert.equal(await storage.get("fresh"), undefined);
  });

  test("a call made while it hydrates is still written", async () => {
    const storage = createMemoryStorage();
    const store = persisted("calls", storage);
    store.actions.rename("dark");
    await store.ready;
    await store.flush();

    const record = await storage.get("calls");
    assert.deepEqual(
      record.pending.map(({ action, args }) => [action, args]),
      [["rename", ["dark"]]],
    );
  });

  test("clearPersisted on a store without persist changes nothing else", async () => {
    createStore("plain", { state: {} });

    assert.equal(await removeStore("plain", { clearPersisted: true }), undefined);
    assert.equal(getStore("plain"), undefined);
  });

  test("a failing clearPersisted is reported and still resolves", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const memory = createMemoryStorage();
    let failing = false;
    const storage = {
      get: (name) => memory.get(name),
      set: async (name, record) => {
        if (failing) throw new Error("quota");
        return memory.set(name, record);
      },
      remove: (name) => memory.remove(name),
    };
    const store = persisted("settings", storage);
    await store.ready;

    failing = true;
    assert.equal(await removeStore("settings", { clearPersisted: true }), undefined);
    assert.equal(errors.length, 1);
    assert.match(String(errors[0][0]), /settings/);
  });

  test("releases the queue claim and closes the channel, so another tab takes over", async () => {
    const tabs = createFakeTabs();
    const storage = createMemoryStorage();
    const store = persisted("tasks", storage, tabs);
    await store.ready;
    const granted = [];
    store.claimQueue(() => granted.push("removed"));
    for (let i = 0; i < 4; i++) await nextTurn();
    assert.deepEqual(granted, ["removed"]);
    assert.equal(tabs.locks.isHeld("live_slice:tasks"), true);
    assert.equal(tabs.channels.size, 1);

    await removeStore("tasks");
    for (let i = 0; i < 4; i++) await nextTurn();

    assert.equal(tabs.locks.isHeld("live_slice:tasks"), false);
    assert.equal(tabs.channels.size, 0);
  });
});
