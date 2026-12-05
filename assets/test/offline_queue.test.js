import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createStore, resetStores } from "../js/live_slice/store.js";
import { createMemoryStorage } from "../js/live_slice/storage.js";

// A stored record without the write stamps that share persisted keys between tabs.
const recordOf = (record) => {
  if (record === undefined || record === null) return record;
  const { seq: _seq, stamps: _stamps, ...rest } = record;
  return rest;
};


beforeEach(() => resetStores());

const actions = {
  add: { apply: (state, id, title) => ({ todos: [...state.todos, { id, title }] }), server: "add" },
  rename: {
    apply: (state, id, title) => {
      if (!state.todos.some((todo) => todo.id === id)) throw new Error(`no todo ${id}`);
      return { todos: state.todos.map((todo) => (todo.id === id ? { ...todo, title } : todo)) };
    },
    server: "rename",
  },
  clear: () => ({ todos: [] }),
};

function todoStore(options = {}) {
  return createStore("todos", { state: { todos: [], filter: "all" }, actions, ...options });
}

function persistedTodos(storage, options = {}) {
  return todoStore({ ...options, persist: { keys: ["todos"], storage, ...options.persist } });
}

const storageWith = async (record) => {
  const storage = createMemoryStorage();
  if (record) await storage.set("todos", record);
  return storage;
};

const titles = (store) => store.getState().todos.map(({ title }) => title);

describe("onSettled", () => {
  test("reports every confirmed mutation", () => {
    const store = todoStore();
    const settled = [];
    store.onSettled((event) => settled.push(event));
    store.actions.add("a", "Tea");
    const [{ id, at }] = store.pending();

    store.confirm(id);

    assert.deepEqual(settled, [{ id, action: "add", server: "add", args: ["a", "Tea"], at, status: "confirmed" }]);
  });

  test("reports every rejected mutation with its reason, after onRejected", () => {
    const store = todoStore();
    const order = [];
    store.onRejected(() => order.push("onRejected"));
    store.onSettled((event) => order.push(event));
    store.actions.add("a", "Tea");
    const [{ id, at }] = store.pending();

    store.reject(id, "duplicate");

    assert.deepEqual(order, [
      "onRejected",
      { id, action: "add", server: "add", args: ["a", "Tea"], at, status: "rejected", reason: "duplicate" },
    ]);
  });

  test("reports a mutation rejected because its apply threw during a replay", (t) => {
    t.mock.method(console, "error", () => {});
    const store = todoStore();
    const settled = [];
    store.onSettled((event) => settled.push([event.action, event.status]));
    store.actions.add("a", "Tea");
    store.actions.rename("a", "Green tea");

    store.reject(store.pending()[0].id, "refused");

    assert.deepEqual(settled, [
      ["add", "rejected"],
      ["rename", "rejected"],
    ]);
  });

  test("returns an unsubscribe function and rejects a non-function listener", () => {
    const store = todoStore();
    const settled = [];
    const unsubscribe = store.onSettled((event) => settled.push(event));
    unsubscribe();
    store.actions.add("a", "Tea");
    store.confirm(store.pending()[0].id);

    assert.deepEqual(settled, []);
    assert.throws(() => store.onSettled("nope"), TypeError);
  });
});

describe("attempts", () => {
  test("recordAttempt counts the pushes of a pending mutation and attempts reads the count", () => {
    const store = todoStore();
    store.actions.add("a", "Tea");
    const [{ id }] = store.pending();

    assert.equal(store.attempts(id), 0);
    assert.equal(store.recordAttempt(id), 1);
    assert.equal(store.recordAttempt(id), 2);
    assert.equal(store.attempts(id), 2);
  });

  test("an unknown or settled id has no attempts", () => {
    const store = todoStore();
    store.actions.add("a", "Tea");
    const [{ id }] = store.pending();
    store.confirm(id);

    assert.equal(store.recordAttempt(id), 0);
    assert.equal(store.attempts(id), 0);
    assert.equal(store.attempts("unknown"), 0);
  });

  test("maxAttempts is 3 by default and can be set per store", () => {
    assert.equal(todoStore().maxAttempts, 3);
    resetStores();
    assert.equal(todoStore({ maxAttempts: 5 }).maxAttempts, 5);
    resetStores();
    assert.equal(todoStore({ maxAttempts: Infinity }).maxAttempts, Infinity);
  });

  test("an invalid maxAttempts throws when the store is created", () => {
    for (const maxAttempts of [0, -1, 1.5, "3", null]) {
      resetStores();
      assert.throws(() => todoStore({ maxAttempts }), TypeError, String(maxAttempts));
    }
  });
});

describe("persisted pending mutations", () => {
  test("are written with the record as id, action, args and attempts, without their optimistic effect", async () => {
    const storage = await storageWith();
    const store = persistedTodos(storage);
    await store.ready;

    store.actions.add("a", "Tea");
    const [{ id, at }] = store.pending();
    store.recordAttempt(id);
    await store.flush();

    assert.deepEqual(recordOf(await storage.get("todos")), {
      version: 1,
      state: { todos: [] },
      pending: [{ id, action: "add", args: ["a", "Tea"], attempts: 1, at }],
    });
  });

  test("leave the record once settled", async () => {
    const storage = await storageWith();
    const store = persistedTodos(storage);
    await store.ready;
    store.actions.add("a", "Tea");
    store.actions.add("b", "Milk");
    await store.flush();

    store.confirm(store.pending()[0].id);
    store.reject(store.pending()[0].id, "refused");
    await store.flush();

    assert.deepEqual(recordOf(await storage.get("todos")), {
      version: 1,
      state: { todos: [{ id: "a", title: "Tea" }] },
      pending: [],
    });
  });

  test("are restored with their ids and attempts, replayed on the hydrated state and announced", async () => {
    const storage = await storageWith({
      version: 1,
      state: { todos: [{ id: "a", title: "Tea" }] },
      pending: [
        { id: "m1", action: "add", args: ["b", "Milk"], attempts: 2 },
        { id: "m2", action: "rename", args: ["a", "Green tea"], attempts: 0 },
      ],
    });
    const store = persistedTodos(storage);
    const announced = [];
    store.onPending((mutation) => announced.push(mutation.id));

    await store.ready;

    assert.deepEqual(titles(store), ["Green tea", "Milk"]);
    assert.deepEqual(store.pending(), [
      { id: "m1", action: "add", server: "add", args: ["b", "Milk"] },
      { id: "m2", action: "rename", server: "rename", args: ["a", "Green tea"] },
    ]);
    assert.equal(store.attempts("m1"), 2);
    assert.deepEqual(announced, ["m1", "m2"]);
  });

  test("restored mutations come before the ones called while hydrating", async () => {
    const storage = await storageWith({
      version: 1,
      state: { todos: [] },
      pending: [{ id: "m1", action: "add", args: ["a", "Tea"], attempts: 0 }],
    });
    const store = persistedTodos(storage);

    store.actions.add("b", "Milk");
    await store.ready;

    assert.deepEqual(titles(store), ["Tea", "Milk"]);
    assert.equal(store.pending()[0].id, "m1");
  });

  test("settle through onRejected and onSettled, since their promises did not survive the reload", async () => {
    const storage = await storageWith({
      version: 1,
      state: { todos: [] },
      pending: [
        { id: "m1", action: "add", args: ["a", "Tea"], attempts: 0 },
        { id: "m2", action: "add", args: ["b", "Tea"], attempts: 0 },
      ],
    });
    const store = persistedTodos(storage);
    const events = [];
    store.onRejected(({ id, reason }) => events.push(["rejected", id, reason]));
    store.onSettled(({ id, status }) => events.push(["settled", id, status]));
    await store.ready;

    assert.equal(store.confirm("m1"), true);
    assert.equal(store.reject("m2", "duplicate"), true);

    assert.deepEqual(events, [
      ["settled", "m1", "confirmed"],
      ["rejected", "m2", "duplicate"],
      ["settled", "m2", "rejected"],
    ]);
    assert.deepEqual(titles(store), ["Tea"]);
  });

  test("a persisted mutation whose action is gone or no longer a server action is dropped and reported", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const storage = await storageWith({
      version: 1,
      state: { todos: [] },
      pending: [
        { id: "m1", action: "archive", args: [], attempts: 0 },
        { id: "m2", action: "clear", args: [], attempts: 0 },
        { id: "m3", action: "toString", args: [], attempts: 0 },
        { id: "m4", action: "add", args: ["a", "Tea"], attempts: 0 },
      ],
    });
    const store = persistedTodos(storage);

    await store.flush();

    assert.deepEqual(
      store.pending().map(({ id }) => id),
      ["m4"],
    );
    assert.equal(errors.length, 3);
    assert.deepEqual(
      (await storage.get("todos")).pending.map(({ id }) => id),
      ["m4"],
    );
  });

  test("malformed persisted mutations are dropped and reported", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const storage = await storageWith({
      version: 1,
      state: { todos: [] },
      pending: [null, { id: "", action: "add", args: [] }, { id: "m1", action: "add", args: "x" }, "m2"],
    });
    const store = persistedTodos(storage);

    await store.ready;

    assert.deepEqual(store.pending(), []);
    assert.equal(errors.length, 4);
  });

  test("a version change without migrate drops them with the state and reports them as version_mismatch", async () => {
    const storage = await storageWith({
      version: 1,
      state: { todos: [] },
      pending: [{ id: "m1", action: "add", args: ["a", "Tea"], attempts: 0 }],
    });
    const store = persistedTodos(storage, { persist: { version: 2 } });
    const events = [];
    store.onRejected(({ id, action, server, args, reason }) => events.push(["rejected", id, action, server, args, reason]));
    store.onSettled(({ id, status, reason }) => events.push(["settled", id, status, reason]));

    await store.flush();

    assert.deepEqual(store.pending(), []);
    assert.deepEqual(events, [
      ["rejected", "m1", "add", "add", ["a", "Tea"], "version_mismatch"],
      ["settled", "m1", "rejected", "version_mismatch"],
    ]);
    assert.equal(await storage.get("todos"), undefined);
  });

  test("a stored mutation whose action is gone is reported as unknown_action", async (t) => {
    t.mock.method(console, "error", () => {});
    const storage = await storageWith({
      version: 1,
      state: { todos: [] },
      pending: [
        { id: "m1", action: "archive", args: [1], attempts: 0 },
        { id: "m2", action: "clear", args: [], attempts: 0 },
      ],
    });
    const store = persistedTodos(storage);
    const events = [];
    store.onRejected(({ id, server, reason }) => events.push(["rejected", id, server, reason]));
    store.onSettled(({ id, status, reason }) => events.push(["settled", id, status, reason]));

    await store.ready;

    assert.deepEqual(events, [
      ["rejected", "m1", null, "unknown_action"],
      ["settled", "m1", "rejected", "unknown_action"],
      ["rejected", "m2", null, "unknown_action"],
      ["settled", "m2", "rejected", "unknown_action"],
    ]);
  });

  test("migratePending decides which ones survive a version change; the dropped ones are reported", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const storage = await storageWith({
      version: 1,
      state: { items: [] },
      pending: [
        { id: "m1", action: "add", args: ["a", "tea"], attempts: 2 },
        { id: "m2", action: "add", args: ["b", "milk"], attempts: 0 },
        { id: "m3", action: "add", args: ["c", "bread"], attempts: 0 },
      ],
    });
    const calls = [];
    const store = persistedTodos(storage, {
      persist: {
        version: 2,
        migrate: (old) => ({ todos: old.items }),
        migratePending: (entry, storedVersion) => {
          calls.push([entry.id, storedVersion]);
          if (entry.id === "m2") return null;
          if (entry.id === "m3") throw new Error("cannot migrate");
          return { ...entry, args: [entry.args[0], entry.args[1].toUpperCase()] };
        },
      },
    });
    const rejected = [];
    store.onRejected(({ id, reason }) => rejected.push([id, reason]));

    await store.flush();

    assert.deepEqual(calls, [
      ["m1", 1],
      ["m2", 1],
      ["m3", 1],
    ]);
    assert.deepEqual(titles(store), ["TEA"]);
    assert.equal(store.attempts("m1"), 2);
    assert.deepEqual(rejected, [
      ["m2", "version_mismatch"],
      ["m3", "version_mismatch"],
    ]);
    assert.equal(errors.length, 1);
    assert.deepEqual(
      (await storage.get("todos")).pending.map(({ id }) => id),
      ["m1"],
    );
  });

  test("migratePending keeps the queue across a version change even without migrate", async () => {
    const storage = await storageWith({
      version: 1,
      state: { todos: [{ id: "x", title: "Old" }] },
      pending: [{ id: "m1", action: "add", args: ["a", "Tea"], attempts: 0 }],
    });
    const store = persistedTodos(storage, { persist: { version: 2, migratePending: (entry) => entry } });

    await store.ready;

    assert.deepEqual(titles(store), ["Tea"]);
  });

  test("survive a migration", async () => {
    const storage = await storageWith({
      version: 1,
      state: { items: [] },
      pending: [{ id: "m1", action: "add", args: ["a", "Tea"], attempts: 1 }],
    });
    const store = persistedTodos(storage, { persist: { version: 2, migrate: (old) => ({ todos: old.items }) } });

    await store.ready;

    assert.deepEqual(titles(store), ["Tea"]);
    assert.equal(store.attempts("m1"), 1);
  });

  test("a mutation already pending under the same id is not restored twice", async () => {
    const storage = await storageWith({
      version: 1,
      state: { todos: [] },
      pending: [
        { id: "m1", action: "add", args: ["a", "Tea"], attempts: 0 },
        { id: "m1", action: "add", args: ["a", "Tea"], attempts: 0 },
      ],
    });
    const store = persistedTodos(storage);

    await store.ready;

    assert.deepEqual(titles(store), ["Tea"]);
  });
});
