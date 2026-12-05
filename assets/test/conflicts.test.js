import { test, beforeEach, afterEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createStore, resetStores } from "../js/live_slice/store.js";
import { createMemoryStorage } from "../js/live_slice/storage.js";
import { createFakeTabs } from "./support/fake_tabs.js";
import { nextTurn } from "./support/fake_live_view.js";

beforeEach(() => resetStores());

const tea = { id: "a", title: "Tea", version: 1 };
const findTask = (state, id) => state.tasks.find((task) => task.id === id);
const versionOf = (state, id) => findTask(state, id)?.version ?? null;
const titleOf = (store, id = "a") => findTask(store.getState(), id)?.title;
// What a server answers: the record as it holds it now.
const serverTasks = (title, version) => ({ tasks: [{ id: "a", title, version }] });

const taskActions = ({ rename = {}, ...actions } = {}) => ({
  rename: {
    apply: (state, id, title) => ({
      tasks: state.tasks.map((task) => (task.id === id ? { ...task, title } : task)),
    }),
    server: "rename",
    base: (state, id) => versionOf(state, id),
    ...rename,
  },
  add: { apply: (state, id, title) => ({ tasks: [...state.tasks, { id, title, version: 0 }] }), server: "add" },
  ...actions,
});

function taskStore({ actions, ...options } = {}) {
  return createStore("tasks", { state: { tasks: [tea] }, actions: taskActions(actions), ...options });
}

// Records the settlement of a promise without awaiting it.
function track(promise) {
  const outcome = { settled: false };
  promise.then(
    (value) => Object.assign(outcome, { settled: true, value }),
    (reason) => Object.assign(outcome, { settled: true, reason }),
  );
  return outcome;
}

const bases = (store) => store.pending().map(({ base }) => base);

// `rename` declaring the record it changes: the task id.
const byTask = { record: (id) => id };
// Tasks a and b, both at version 1: equal versions of different records.
const twoTasks = (versionOfB = 1) => ({
  tasks: [
    { id: "a", title: "Tea", version: 1 },
    { id: "b", title: "Milk", version: versionOfB },
  ],
});

describe("base", () => {
  test("is computed from the confirmed state when the action is called, not from the optimistic one", () => {
    const store = taskStore({
      actions: {
        bump: { apply: (state) => ({ tasks: state.tasks.map((task) => ({ ...task, version: 9 })) }), server: "bump" },
      },
    });

    store.actions.bump();
    store.actions.rename("a", "Green tea");

    assert.equal(findTask(store.getState(), "a").version, 9);
    assert.deepEqual(
      store.pending().map(({ action, base }) => [action, base]),
      [
        ["bump", undefined],
        ["rename", 1],
      ],
    );
    assert.equal(Object.hasOwn(store.pending()[0], "base"), false);
  });

  test("is stored as a JSON copy, and undefined becomes null", () => {
    const store = taskStore({
      actions: {
        stamped: { server: "stamped", base: () => ({ at: new Date(0), skip: undefined }) },
        unknown: { server: "unknown", base: () => undefined },
      },
    });

    store.actions.stamped();
    store.actions.unknown();

    assert.deepEqual(bases(store), [{ at: "1970-01-01T00:00:00.000Z" }, null]);
  });

  test("a base that throws or is not JSON throws to the caller and records nothing", () => {
    const store = taskStore({
      actions: {
        broken: {
          server: "broken",
          base: () => {
            throw new Error("bad base");
          },
        },
        big: { server: "big", base: () => 1n },
      },
    });

    assert.throws(() => store.actions.broken(), /bad base/);
    assert.throws(() => store.actions.big(), TypeError);
    assert.deepEqual(store.pending(), []);
  });

  test("invalid base, record or onConflict definitions throw when the store is created", () => {
    for (const action of [
      { server: "x", base: 1 },
      { server: "x", onConflict: "retry" },
      { server: "x", record: "id" },
    ]) {
      resetStores();
      assert.throws(() => createStore("tasks", { actions: { bad: action } }), TypeError);
    }
  });
});

describe("record", () => {
  test("is computed from the arguments when the action is called and listed as a JSON copy", () => {
    const store = taskStore({
      actions: {
        rename: byTask,
        tag: { server: "tag", base: () => 1, record: (id, label) => ({ id, label, at: new Date(0) }) },
      },
    });

    store.actions.rename("a", "Green tea");
    store.actions.tag("a", "drinks");
    store.actions.add("b", "Milk");

    assert.deepEqual(
      store.pending().map(({ action, record }) => [action, record]),
      [
        ["rename", "a"],
        ["tag", { id: "a", label: "drinks", at: "1970-01-01T00:00:00.000Z" }],
        ["add", undefined],
      ],
    );
    assert.equal(Object.hasOwn(store.pending()[2], "record"), false);
  });

  test("null or undefined declares no record for that call", () => {
    const store = taskStore({ actions: { rename: { record: (id) => (id === "a" ? undefined : null) } } });

    store.actions.rename("a", "Green tea");
    store.actions.rename("b", "Oat milk");

    assert.deepEqual(
      store.pending().map((mutation) => Object.hasOwn(mutation, "record")),
      [false, false],
    );
  });

  test("a record that throws or is not JSON throws to the caller and records nothing", () => {
    const store = taskStore({
      actions: {
        broken: {
          server: "broken",
          record: () => {
            throw new Error("bad record");
          },
        },
        big: { server: "big", record: () => 1n },
      },
    });

    assert.throws(() => store.actions.broken(), /bad record/);
    assert.throws(() => store.actions.big(), TypeError);
    assert.deepEqual(store.pending(), []);
  });
});

describe("conflict", () => {
  test("rolls the mutation back, merges the server's state and rejects the promise with the conflict", async () => {
    const store = taskStore();
    const promise = store.actions.rename("a", "Green tea");

    assert.equal(store.conflict(store.pending()[0].id, serverTasks("Black tea", 2), "stale"), true);

    assert.deepEqual(store.getState().tasks, [{ id: "a", title: "Black tea", version: 2 }]);
    assert.deepEqual(store.pending(), []);
    await assert.rejects(promise, (error) => {
      assert.deepEqual(error, { conflict: true, reason: "stale", state: serverTasks("Black tea", 2) });
      return true;
    });
  });

  test("is reported to onConflict, onRejected and onSettled, in that order", () => {
    const store = taskStore();
    const events = [];
    store.onConflict((event) => events.push(["onConflict", event]));
    store.onRejected((event) => events.push(["onRejected", event]));
    store.onSettled((event) => events.push(["onSettled", event]));
    store.actions.rename("a", "Green tea");
    const { id, at } = store.pending()[0];

    store.conflict(id, serverTasks("Black tea", 2), "stale");

    const described = { id, action: "rename", server: "rename", args: ["a", "Green tea"], at, base: 1 };
    const conflict = { reason: "stale", conflict: true, state: serverTasks("Black tea", 2) };
    assert.deepEqual(events, [
      ["onConflict", { ...described, ...conflict }],
      ["onRejected", { ...described, ...conflict }],
      ["onSettled", { ...described, status: "rejected", ...conflict }],
    ]);
  });

  test("without a reason or a state, the reason is \"conflict\" and the state null", async () => {
    const store = taskStore();
    const promise = store.actions.rename("a", "Green tea");

    store.conflict(store.pending()[0].id);

    assert.equal(titleOf(store), "Tea");
    await assert.rejects(promise, (error) => {
      assert.deepEqual(error, { conflict: true, reason: "conflict", state: null });
      return true;
    });
  });

  test("later pending mutations stay applied on top of the server's state", () => {
    const store = taskStore();
    store.actions.rename("a", "Green tea");
    store.actions.add("b", "Milk");

    store.conflict(store.pending()[0].id, serverTasks("Black tea", 2));

    assert.deepEqual(
      store.getState().tasks.map(({ title }) => title),
      ["Black tea", "Milk"],
    );
  });

  test("ignores an unknown or already settled id", () => {
    const store = taskStore();
    store.actions.rename("a", "Green tea");
    const { id } = store.pending()[0];
    store.confirm(id);

    assert.equal(store.conflict(id, serverTasks("Black tea", 2)), false);
    assert.equal(store.conflict("unknown"), false);
    assert.equal(titleOf(store), "Green tea");
  });

  test("onConflict returns an unsubscribe function and rejects a non-function listener", () => {
    const store = taskStore();
    const events = [];
    const unsubscribe = store.onConflict((event) => events.push(event));
    unsubscribe();
    store.actions.rename("a", "Green tea");
    store.conflict(store.pending()[0].id);

    assert.deepEqual(events, []);
    assert.throws(() => store.onConflict("nope"), TypeError);
  });

  test("an action without a resolver and without a base can conflict too", async () => {
    const store = taskStore();
    const promise = store.actions.add("b", "Milk");
    const settled = [];
    store.onSettled((event) => settled.push(event));

    store.conflict(store.pending()[0].id, serverTasks("Tea", 1), "taken");

    assert.equal(Object.hasOwn(settled[0], "base"), false);
    assert.equal(settled[0].conflict, true);
    await assert.rejects(promise, (error) => error.conflict === true && error.reason === "taken");
  });
});

describe("conflict resolver", () => {
  const rebasing = (resolve = ({ args }) => ({ args })) => ({ actions: { rename: { onConflict: resolve } } });

  test("returning { args } resubmits the call as a new mutation in its place, based on the server's state", () => {
    const store = taskStore(rebasing());
    const events = [];
    store.onConflict((event) => events.push(["onConflict", event.id, event.resubmittedAs]));
    store.onRejected((event) => events.push(["onRejected", event.id]));
    store.onSettled((event) => events.push(["onSettled", event.id, event.status, event.resubmittedAs]));
    store.onPending((event) => events.push(["onPending", event.id]));
    store.actions.rename("a", "Green tea");
    store.actions.add("b", "Milk");
    const [{ id: old, at: calledAt }, { id: milk }] = store.pending();
    events.length = 0;

    store.conflict(old, serverTasks("Black tea", 2), "stale");

    const [resubmitted, next] = store.pending();
    assert.notEqual(resubmitted.id, old);
    assert.deepEqual(resubmitted, {
      id: resubmitted.id,
      action: "rename",
      server: "rename",
      args: ["a", "Green tea"],
      base: 2,
      // A resubmission keeps the time of the call.
      at: calledAt,
    });
    assert.ok(Number.isInteger(calledAt));
    assert.equal(next.id, milk);
    assert.deepEqual(store.getState().tasks, [
      { id: "a", title: "Green tea", version: 2 },
      { id: "b", title: "Milk", version: 0 },
    ]);
    assert.deepEqual(events, [
      ["onConflict", old, resubmitted.id],
      ["onSettled", old, "resubmitted", resubmitted.id],
      ["onPending", resubmitted.id],
    ]);
  });

  test("the caller's promise follows the resubmitted mutation", async () => {
    const store = taskStore(rebasing());
    const outcome = track(store.actions.rename("a", "Green tea"));
    store.conflict(store.pending()[0].id, serverTasks("Black tea", 2));
    await nextTurn();
    assert.equal(outcome.settled, false);

    store.confirm(store.pending()[0].id, serverTasks("Green tea", 3));
    await nextTurn();

    assert.deepEqual(outcome, { settled: true, value: undefined });
  });

  test("receives the conflicted call, the server's state and the new confirmed state", () => {
    const calls = [];
    const store = taskStore(
      rebasing((context) => {
        calls.push(context);
        return null;
      }),
    );
    store.actions.rename("a", "Green tea");
    store.actions.add("b", "Milk");
    const { id, at } = store.pending()[0];

    store.conflict(id, serverTasks("Black tea", 2), "stale");

    assert.deepEqual(calls, [
      {
        id,
        action: "rename",
        args: ["a", "Green tea"],
        at,
        base: 1,
        reason: "stale",
        serverState: serverTasks("Black tea", 2),
        state: serverTasks("Black tea", 2),
      },
    ]);
  });

  test("returning null or undefined gives up: the conflict is reported as without a resolver", async () => {
    for (const resolution of [null, undefined]) {
      resetStores();
      const store = taskStore(rebasing(() => resolution));
      const rejected = [];
      store.onRejected((event) => rejected.push(event.conflict));
      const promise = store.actions.rename("a", "Green tea");

      store.conflict(store.pending()[0].id, serverTasks("Black tea", 2));

      assert.deepEqual(store.pending(), []);
      assert.deepEqual(rejected, [true]);
      await assert.rejects(promise, (error) => error.conflict === true);
    }
  });

  test("a resolver that throws or returns something else gives up, with console.error", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const resolvers = [
      () => {
        throw new Error("resolver failed");
      },
      () => ({ args: "Green tea" }),
      () => true,
    ];

    for (const resolve of resolvers) {
      resetStores();
      const store = taskStore(rebasing(resolve));
      const promise = store.actions.rename("a", "Green tea");

      store.conflict(store.pending()[0].id, serverTasks("Black tea", 2));

      assert.deepEqual(store.pending(), []);
      await assert.rejects(promise, (error) => error.conflict === true);
    }
    assert.equal(errors.length, 3);
  });

  test("resubmissions of one call are bounded by maxResubmits, 3 by default", async () => {
    let calls = 0;
    const store = taskStore(
      rebasing(({ args }) => {
        calls += 1;
        return { args };
      }),
    );
    const promise = store.actions.rename("a", "Green tea");

    for (let version = 2; version <= 5; version++) {
      store.conflict(store.pending()[0].id, serverTasks("Black tea", version));
    }

    assert.equal(store.maxResubmits, 3);
    assert.equal(calls, 3);
    assert.deepEqual(store.pending(), []);
    await assert.rejects(promise, (error) => error.conflict === true);
  });

  test("maxResubmits is set per store; 0 never calls the resolver; invalid values throw", () => {
    let calls = 0;
    const store = taskStore({
      maxResubmits: 0,
      ...rebasing(({ args }) => {
        calls += 1;
        return { args };
      }),
    });
    store.actions.rename("a", "Green tea");
    store.conflict(store.pending()[0].id);
    assert.equal(calls, 0);

    for (const maxResubmits of [-1, 1.5, "3", null]) {
      resetStores();
      assert.throws(() => taskStore({ maxResubmits }), TypeError, String(maxResubmits));
    }
  });

  test("a resubmitted mutation whose apply throws on the server's state is rejected with the error", async (t) => {
    t.mock.method(console, "error", () => {});
    const store = taskStore({
      actions: {
        rename: {
          apply: (state, id, title) => {
            if (!findTask(state, id)) throw new Error("gone");
            return { tasks: state.tasks.map((task) => (task.id === id ? { ...task, title } : task)) };
          },
          onConflict: ({ args }) => ({ args }),
        },
      },
    });
    const promise = store.actions.rename("a", "Green tea");

    store.conflict(store.pending()[0].id, { tasks: [] });

    assert.deepEqual(store.pending(), []);
    await assert.rejects(promise, /gone/);
  });
});

describe("base refresh", () => {
  test("two quick edits of one record: confirming the first moves the base of the second", () => {
    const store = taskStore();
    store.actions.rename("a", "Green tea");
    store.actions.rename("a", "Black tea");
    assert.deepEqual(bases(store), [1, 1]);

    store.confirm(store.pending()[0].id, serverTasks("Green tea", 2));

    assert.deepEqual(bases(store), [2]);
  });

  test("edits queued while offline follow the versions the server confirms, one after the other", () => {
    const store = taskStore();
    for (const title of ["Green tea", "Black tea", "White tea"]) store.actions.rename("a", title);

    store.confirm(store.pending()[0].id, serverTasks("Green tea", 2));
    assert.deepEqual(bases(store), [2, 2]);

    store.confirm(store.pending()[0].id, serverTasks("Black tea", 3));
    assert.deepEqual(bases(store), [3]);
  });

  test("a confirmation without a server state moves the base when apply set the version", () => {
    const store = taskStore({
      actions: {
        rename: {
          apply: (state, id, title) => ({
            tasks: state.tasks.map((task) => (task.id === id ? { ...task, title, version: task.version + 1 } : task)),
          }),
        },
      },
    });
    store.actions.rename("a", "Green tea");
    store.actions.rename("a", "Black tea");

    store.confirm(store.pending()[0].id);

    assert.deepEqual(bases(store), [2]);
  });

  test("a version that changed from elsewhere first keeps the recorded base, so the edit conflicts", () => {
    const store = taskStore();
    store.actions.add("b", "Milk");
    store.actions.rename("a", "Green tea");

    // Another client's change, as a patch.
    store.setState(serverTasks("Black tea", 2));
    store.confirm(store.pending()[0].id, {
      tasks: [
        { id: "a", title: "Black tea", version: 2 },
        { id: "b", title: "Milk", version: 1 },
      ],
    });

    assert.deepEqual(bases(store), [1]);
  });

  test("an earlier call of the same declared record whose effect came before its reply moves the next base", () => {
    const store = taskStore({ actions: { rename: byTask } });
    store.actions.rename("a", "Green tea");
    store.actions.rename("a", "Black tea");
    const [first] = store.pending();
    // Pushed; the server applies it (version 2), but the reply is lost.
    store.recordAttempt(first.id);

    // On the reconnect, the new LiveView's mount patch already holds it.
    store.setState(serverTasks("Green tea", 2));
    // Sent again, the server knows its id and answers as the first time.
    store.confirm(first.id, serverTasks("Green tea", 2));

    assert.deepEqual(bases(store), [2]);
  });

  test("records are compared by content", () => {
    const store = taskStore({ actions: { rename: { record: (id) => (id === "a" ? { type: "task", id } : null) } } });
    // The second call builds its key with the fields in another order.
    store.actions.rename("a", "Green tea");
    store.actions.rename("a", "Black tea");
    const [first] = store.pending();
    store.recordAttempt(first.id);

    store.setState(serverTasks("Green tea", 2));
    store.confirm(first.id, serverTasks("Green tea", 2));

    assert.deepEqual(bases(store), [2]);
  });

  test("without a declared record, a call whose effect came before its reply does not move the next base", () => {
    const store = taskStore();
    store.actions.rename("a", "Green tea");
    store.actions.rename("a", "Black tea");
    const [first] = store.pending();
    store.recordAttempt(first.id);

    store.setState(serverTasks("Green tea", 2));
    store.confirm(first.id, serverTasks("Green tea", 2));

    // The library cannot tell this version from another client's: the second call conflicts.
    assert.deepEqual(bases(store), [1]);
  });

  // Two different records at the same version, while the user's first call's reply is lost: the reconnect's
  // mount patch carries the user's own rename of a and another user's rename of b.
  const collision = (store) => {
    store.actions.rename("a", "Green tea");
    store.actions.rename("b", "Oat milk");
    const [first] = store.pending();
    store.recordAttempt(first.id);
    const mount = {
      tasks: [
        { id: "a", title: "Green tea", version: 2 },
        { id: "b", title: "Soy milk", version: 2 },
      ],
    };
    store.setState(mount);
    store.confirm(first.id, mount);
  };

  test("a call on another declared record keeps its base when both records had the same version", () => {
    const store = createStore("tasks", { state: twoTasks(), actions: taskActions({ rename: byTask }) });

    collision(store);

    // The rename of b goes out on version 1 and conflicts with the other user's rename.
    assert.deepEqual(bases(store), [1]);
  });

  test("a call on another declared record keeps its base when the versions differed too", () => {
    const store = createStore("tasks", { state: twoTasks(7), actions: taskActions({ rename: byTask }) });
    store.actions.rename("a", "Green tea");
    store.actions.rename("b", "Oat milk");
    const [first] = store.pending();
    store.recordAttempt(first.id);
    const mount = {
      tasks: [
        { id: "a", title: "Green tea", version: 2 },
        { id: "b", title: "Soy milk", version: 8 },
      ],
    };
    store.setState(mount);
    store.confirm(first.id, mount);

    assert.deepEqual(bases(store), [7]);
  });

  test("without a declared record, equal versions of two records never move a base either", () => {
    const store = createStore("tasks", { state: twoTasks(), actions: taskActions() });

    collision(store);

    assert.deepEqual(bases(store), [1]);
  });

  test("a confirmation does not move the base of a call on another declared record, also inside the reply", () => {
    const store = createStore("tasks", { state: twoTasks(), actions: taskActions({ rename: byTask }) });
    store.actions.rename("a", "Green tea");
    store.actions.rename("b", "Oat milk");

    // Another user renamed b while the server handled the rename of a; only the reply carries it.
    store.confirm(store.pending()[0].id, {
      tasks: [
        { id: "a", title: "Green tea", version: 2 },
        { id: "b", title: "Soy milk", version: 2 },
      ],
    });

    assert.deepEqual(bases(store), [1]);
  });

  test("without declared records, a change inside the reply still moves the base, as it always did", () => {
    const store = createStore("tasks", { state: twoTasks(), actions: taskActions() });
    store.actions.rename("a", "Green tea");
    store.actions.rename("b", "Oat milk");

    store.confirm(store.pending()[0].id, {
      tasks: [
        { id: "a", title: "Green tea", version: 2 },
        { id: "b", title: "Soy milk", version: 2 },
      ],
    });

    assert.deepEqual(bases(store), [2]);
  });

  test("declared records: queued edits of one record still follow each other, and a call without a record too", () => {
    const store = taskStore({ actions: { rename: byTask } });
    store.actions.add("b", "Milk");
    for (const title of ["Green tea", "Black tea"]) store.actions.rename("a", title);

    // The add declares no record: the rule from before applies.
    store.confirm(store.pending()[0].id, {
      tasks: [
        { id: "a", title: "Tea", version: 1 },
        { id: "b", title: "Milk", version: 1 },
      ],
    });
    assert.deepEqual(bases(store), [1, 1]);

    store.confirm(store.pending()[0].id, {
      tasks: [
        { id: "a", title: "Green tea", version: 2 },
        { id: "b", title: "Milk", version: 1 },
      ],
    });
    assert.deepEqual(bases(store), [2]);
  });

  test("an earlier call on another record does not move a base that a change from elsewhere made stale", () => {
    const store = createStore("tasks", {
      state: { tasks: [tea, { id: "b", title: "Milk", version: 1 }] },
      actions: taskActions(),
    });
    store.actions.rename("b", "Oat milk");
    store.actions.rename("a", "Green tea");
    store.recordAttempt(store.pending()[0].id);

    // Another client renamed task a; its patch comes before the reply.
    const renamedA = { id: "a", title: "Black tea", version: 2 };
    store.setState({ tasks: [renamedA, { id: "b", title: "Milk", version: 1 }] });
    store.confirm(store.pending()[0].id, { tasks: [renamedA, { id: "b", title: "Oat milk", version: 2 }] });

    assert.deepEqual(bases(store), [1]);
  });

  test("a mutation already pushed keeps the base it was sent with", () => {
    const store = taskStore();
    store.actions.rename("a", "Green tea");
    store.actions.rename("a", "Black tea");
    store.recordAttempt(store.pending()[1].id);

    store.confirm(store.pending()[0].id, serverTasks("Green tea", 2));

    assert.deepEqual(bases(store), [1]);
  });
});

describe("persisted conflicts", () => {
  const persisted = (storage, options = {}) =>
    taskStore({ ...options, persist: { keys: ["tasks"], storage, locks: null, BroadcastChannel: null } });

  test("the base and the resubmission count are stored with the mutation, in its place, and restored", async () => {
    const storage = createMemoryStorage();
    const store = persisted(storage, { actions: { rename: { onConflict: ({ args }) => ({ args }) } } });
    await store.ready;
    store.actions.rename("a", "Green tea");
    store.actions.add("b", "Milk");
    await store.flush();
    const [first, second] = store.pending();
    assert.deepEqual(
      (await storage.get("tasks")).pending.map(({ id, base }) => [id, base]),
      [
        [first.id, 1],
        [second.id, undefined],
      ],
    );

    store.conflict(first.id, serverTasks("Black tea", 2));
    await store.flush();
    const [resubmitted] = store.pending();

    assert.deepEqual((await storage.get("tasks")).pending, [
      { id: resubmitted.id, action: "rename", args: ["a", "Green tea"], attempts: 0, at: first.at, base: 2, resubmits: 1 },
      { id: second.id, action: "add", args: ["b", "Milk"], attempts: 0, at: second.at },
    ]);

    await resetStores();
    const reloaded = persisted(storage, { actions: { rename: { onConflict: ({ args }) => ({ args }) } } });
    await reloaded.ready;
    assert.deepEqual(
      reloaded.pending().map(({ id, base }) => [id, base]),
      [
        [resubmitted.id, 2],
        [second.id, undefined],
      ],
    );
  });

  test("a stored mutation without a base, of an action that declares one, is restored with base null", async () => {
    const storage = createMemoryStorage();
    await storage.set("tasks", {
      version: 1,
      state: { tasks: [tea] },
      pending: [{ id: "m1", action: "rename", args: ["a", "Green tea"], attempts: 0 }],
    });
    const store = persisted(storage);
    await store.ready;

    assert.deepEqual(store.pending(), [
      { id: "m1", action: "rename", server: "rename", args: ["a", "Green tea"], base: null },
    ]);
  });

  test("the record is stored with the mutation and restored, also without the action declaring it now", async () => {
    const storage = createMemoryStorage();
    const store = persisted(storage, { actions: { rename: byTask } });
    await store.ready;
    store.actions.rename("a", "Green tea");
    store.actions.add("b", "Milk");
    await store.flush();

    assert.deepEqual(
      (await storage.get("tasks")).pending.map(({ action, record }) => [action, record]),
      [
        ["rename", "a"],
        ["add", undefined],
      ],
    );

    await resetStores();
    // The record was computed when the call was made; it is never computed again.
    const reloaded = persisted(storage);
    await reloaded.ready;
    assert.deepEqual(
      reloaded.pending().map(({ action, record }) => [action, record]),
      [
        ["rename", "a"],
        ["add", undefined],
      ],
    );
  });

  // Two renames of task a; the first is pushed, applied by the server, then the page reloads before the reply.
  const reloadedAfterLostReply = async (options) => {
    const storage = createMemoryStorage();
    const store = persisted(storage, options);
    await store.ready;
    store.actions.rename("a", "Green tea");
    store.actions.rename("a", "Black tea");
    store.recordAttempt(store.pending()[0].id);
    await store.flush();

    await resetStores();
    const reloaded = persisted(storage, options);
    await reloaded.ready;
    const [first] = reloaded.pending();
    reloaded.setState(serverTasks("Green tea", 2));
    reloaded.confirm(first.id, serverTasks("Green tea", 2));
    return reloaded;
  };

  test("after a reload, a call of the same declared record whose effect came before its reply moves the next base", async () => {
    assert.deepEqual(bases(await reloadedAfterLostReply({ actions: { rename: byTask } })), [2]);
  });

  test("after a reload, calls stored without a record do not follow each other", async () => {
    assert.deepEqual(bases(await reloadedAfterLostReply()), [1]);
  });

  test("after a reload, a call on another declared record at the same version keeps its base", async () => {
    const storage = createMemoryStorage();
    const options = { state: twoTasks(), actions: taskActions({ rename: byTask }) };
    const open = () =>
      createStore("tasks", { ...options, persist: { keys: ["tasks"], storage, locks: null, BroadcastChannel: null } });
    const store = open();
    await store.ready;
    store.actions.rename("a", "Green tea");
    store.actions.rename("b", "Oat milk");
    store.recordAttempt(store.pending()[0].id);
    await store.flush();

    await resetStores();
    const reloaded = open();
    await reloaded.ready;
    const mount = {
      tasks: [
        { id: "a", title: "Green tea", version: 2 },
        { id: "b", title: "Soy milk", version: 2 },
      ],
    };
    reloaded.setState(mount);
    reloaded.confirm(reloaded.pending()[0].id, mount);

    assert.deepEqual(bases(reloaded), [1]);
  });

  test("a mutation called before hydration gets its base from the hydrated state", async () => {
    const storage = createMemoryStorage();
    await storage.set("tasks", { version: 1, state: { tasks: [{ ...tea, version: 4 }] }, pending: [] });
    const store = persisted(storage);

    store.actions.rename("a", "Green tea");
    assert.deepEqual(bases(store), [1]);
    await store.ready;

    assert.deepEqual(bases(store), [4]);
  });
});

describe("conflicts across tabs", () => {
  let opened = [];
  let tabCount = 0;
  const openTab = async () => {
    const tab = await import(`../js/live_slice/store.js?conflict-tab=${++tabCount}`);
    opened.push(tab);
    return tab;
  };
  afterEach(async () => {
    for (const tab of opened) await tab.resetStores();
    opened = [];
  });
  const turns = async (count = 6) => {
    for (let i = 0; i < count; i++) await nextTurn();
  };

  const setup = async (actions) => {
    const storage = createMemoryStorage();
    const tabs = createFakeTabs();
    const options = () => ({
      state: { tasks: [tea] },
      actions: taskActions(actions),
      persist: { keys: ["tasks"], storage, ...tabs },
    });
    const a = (await openTab()).createStore("tasks", options());
    const b = (await openTab()).createStore("tasks", options());
    await Promise.all([a.ready, b.ready]);
    // b holds the queue and sends it, a calls the action.
    b.claimQueue(() => {});
    await turns();
    return { a, b };
  };

  test("a conflict in the holding tab rejects the call in the tab that made it, with the server's state", async () => {
    const { a, b } = await setup();
    const conflicts = [];
    a.onConflict(({ reason, state }) => conflicts.push([reason, state]));
    const outcome = track(a.actions.rename("a", "Green tea"));
    await a.flush();
    await turns();
    assert.deepEqual(bases(b), [1]);

    b.conflict(b.pending()[0].id, serverTasks("Black tea", 2), "stale");
    await turns();

    assert.deepEqual(outcome.reason, { conflict: true, reason: "stale", state: serverTasks("Black tea", 2) });
    assert.deepEqual(conflicts, [["stale", serverTasks("Black tea", 2)]]);
    assert.equal(titleOf(a), "Black tea");
    assert.deepEqual(a.pending(), []);
  });

  test("the tab that made two calls moves the second's base when its patch of the first beats the settlement", async () => {
    const { a, b } = await setup({ rename: byTask });
    a.actions.rename("a", "Green tea");
    a.actions.rename("a", "Black tea");
    await a.flush();
    await turns();
    const [first] = b.pending();
    b.recordAttempt(first.id);

    // a's own LiveView patches the first rename before b's announcement arrives.
    a.setState(serverTasks("Green tea", 2));
    b.confirm(first.id, serverTasks("Green tea", 2));
    await turns();

    // a sends the second call itself if it takes the queue over.
    assert.deepEqual(bases(b), [2]);
    assert.deepEqual(bases(a), [2]);
  });

  // Tab a makes two calls with `call(a)`, tab b holds the queue and pushes the first one, which the server
  // applies, then closes before the reply. Tab a takes the queue over; its LiveView's patch already holds
  // the first call (`server`), and the resend is answered ok.
  const takeover = async ({ state = { tasks: [tea] }, actions, call, server }) => {
    const storage = createMemoryStorage();
    const tabs = createFakeTabs();
    const options = () => ({ state, actions: taskActions(actions), persist: { keys: ["tasks"], storage, ...tabs } });
    const tabA = await openTab();
    const tabB = await openTab();
    const a = tabA.createStore("tasks", options());
    const b = tabB.createStore("tasks", options());
    await Promise.all([a.ready, b.ready]);
    b.claimQueue(() => {});
    await turns();

    call(a);
    await a.flush();
    await turns();
    b.recordAttempt(b.pending()[0].id);
    await b.flush();
    await tabB.resetStores();

    let granted = false;
    a.claimQueue(() => (granted = true));
    await turns();
    assert.equal(granted, true);
    const [first] = a.pending();
    assert.equal(a.attempts(first.id), 1);

    a.setState(server);
    a.confirm(first.id, server);
    return a;
  };

  const twoRenamesOfA = (store) => {
    store.actions.rename("a", "Green tea");
    store.actions.rename("a", "Black tea");
  };

  test("a tab that takes the queue over after the holder left with a call in flight", async () => {
    const a = await takeover({ actions: { rename: byTask }, call: twoRenamesOfA, server: serverTasks("Green tea", 2) });

    assert.deepEqual(bases(a), [2]);
  });

  test("a tab that takes the queue over: calls without a declared record do not follow each other", async () => {
    const a = await takeover({ call: twoRenamesOfA, server: serverTasks("Green tea", 2) });

    assert.deepEqual(bases(a), [1]);
  });

  test("a tab that takes the queue over: a call on another declared record at the same version keeps its base", async () => {
    const a = await takeover({
      state: twoTasks(),
      actions: { rename: byTask },
      call: (store) => {
        store.actions.rename("a", "Green tea");
        store.actions.rename("b", "Oat milk");
      },
      server: {
        tasks: [
          { id: "a", title: "Green tea", version: 2 },
          { id: "b", title: "Soy milk", version: 2 },
        ],
      },
    });

    assert.deepEqual(bases(a), [1]);
  });

  test("a resubmission in the holding tab carries the call on in the tab that made it", async () => {
    const { a, b } = await setup({ rename: { ...byTask, onConflict: ({ args }) => ({ args }) } });
    const outcome = track(a.actions.rename("a", "Green tea"));
    await a.flush();
    await turns();

    b.conflict(b.pending()[0].id, serverTasks("Black tea", 2), "stale");
    await turns();

    assert.deepEqual(a.pending(), b.pending());
    assert.deepEqual(
      a.pending().map(({ record }) => record),
      ["a"],
    );
    assert.deepEqual(bases(a), [2]);
    assert.equal(titleOf(a), "Green tea");
    assert.equal(outcome.settled, false);

    b.confirm(b.pending()[0].id, serverTasks("Green tea", 3));
    await turns();

    assert.deepEqual(outcome, { settled: true, value: undefined });
    assert.deepEqual(a.pending(), []);
  });
});
