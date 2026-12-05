// A server action's promise carries its mutation `id` and a `queued` promise
// that tells whether the call had to wait for a connection; pending() entries
// and every listener event about a call carry the time the call was made.
import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createStore, resetStores } from "../js/live_slice/store.js";
import { createLiveSliceHook } from "../js/live_slice/bridge.js";
import { createMemoryStorage } from "../js/live_slice/storage.js";
import { FakeLiveView, createDom, nextTurn, setOnline } from "./support/fake_live_view.js";
import { createFakeTabs } from "./support/fake_tabs.js";

beforeEach(() => resetStores());

function todoStore(options = {}, create = createStore) {
  return create("todos", {
    state: { todos: [], versions: { t1: 1 } },
    actions: {
      add: { apply: (state, title) => ({ todos: [...state.todos, title] }), server: "add" },
      rename: {
        apply: (state, title) => ({ todos: [title] }),
        server: "rename",
        base: (state) => state.versions.t1,
        record: () => ["todo", "t1"],
        onConflict: ({ args }) => ({ args }),
      },
    },
    ...options,
  });
}

const valueOf = (promise) => {
  const box = { value: "pending" };
  promise.then((value) => (box.value = value));
  return box;
};

describe("the promise of a server action", () => {
  test("carries the call's id and a queued promise; an existing await keeps working", async () => {
    const store = todoStore();
    const call = store.actions.add("tea");

    assert.equal(call.id, store.pending()[0].id);
    assert.ok(call.queued instanceof Promise);
    store.confirm(call.id);
    assert.equal(await call, undefined);
    assert.equal(await call.queued, false);
  });

  test("queued resolves true once a transport reports the call waits for a connection, and onQueued is called", async () => {
    const store = todoStore();
    const events = [];
    store.onQueued((event) => events.push(event));
    const call = store.actions.add("tea");
    const queued = valueOf(call.queued);

    assert.equal(store.markQueued(call.id), true);
    assert.equal(store.markQueued(call.id), false);
    assert.equal(store.markQueued("unknown"), false);
    await nextTurn();

    assert.equal(queued.value, true);
    assert.deepEqual(events, [{ id: call.id, action: "add", server: "add", args: ["tea"], at: store.pending()[0].at }]);
    store.confirm(call.id);
    assert.equal(await call.queued, true);
  });

  test("queued resolves false for a call rejected or cancelled before it waited", async () => {
    const store = todoStore();
    const rejected = store.actions.add("tea");
    const cancelled = store.actions.add("milk");
    rejected.catch(() => {});
    cancelled.catch(() => {});

    store.reject(rejected.id, "refused");
    store.cancel(cancelled.id);

    assert.equal(await rejected.queued, false);
    assert.equal(await cancelled.queued, false);
  });

  test("a resubmitted call keeps the promise and its queued answer", async () => {
    const store = todoStore();
    const call = store.actions.rename("Tea");
    store.recordAttempt(call.id);
    store.conflict(call.id, { versions: { t1: 2 } });
    const [{ id }] = store.pending();

    store.markQueued(id);
    assert.equal(await call.queued, true);
  });
});

describe("at", () => {
  test("pending() entries carry the time the call was made, in milliseconds", () => {
    const store = todoStore();
    const before = Date.now();
    store.actions.add("tea");
    const after = Date.now();

    const [{ at }] = store.pending();
    assert.ok(Number.isInteger(at) && at >= before && at <= after, `${at} in [${before}, ${after}]`);
  });

  test("is persisted with the queue, and kept by a resubmission", async () => {
    const storage = createMemoryStorage();
    const persisted = () => todoStore({ persist: { keys: ["todos"], storage } });
    let store = persisted();
    await store.ready;
    store.actions.add("tea");
    const [{ id, at }] = store.pending();
    assert.ok(Number.isInteger(at));
    await store.flush();
    assert.equal((await storage.get("todos")).pending[0].at, at);

    resetStores();
    store = persisted();
    await store.ready;
    assert.deepEqual(store.pending().map((entry) => [entry.id, entry.at]), [[id, at]]);

    store.actions.rename("Tea");
    const renamed = store.pending()[1];
    store.recordAttempt(renamed.id);
    store.conflict(renamed.id, { versions: { t1: 2 } });
    assert.equal(store.pending()[1].at, renamed.at);
    assert.notEqual(store.pending()[1].id, renamed.id);
  });

  test("an entry stored without one has none", async () => {
    const storage = createMemoryStorage();
    await storage.set("todos", { version: 1, state: {}, pending: [{ id: "m1", action: "add", args: ["tea"] }] });
    const store = todoStore({ persist: { keys: ["todos"], storage } });
    await store.ready;

    assert.equal(Object.hasOwn(store.pending()[0], "at"), false);
  });

  // A store whose actions cover every outcome: `edit` parks a conflict for a
  // person, `tick` is sent again by its resolver.
  const outcomesStore = (options = {}, create = createStore) =>
    create("calls", {
      state: { notes: {}, versions: { a: 1 } },
      actions: {
        add: { apply: (state, id, text) => ({ notes: { ...state.notes, [id]: text } }), server: "add" },
        edit: {
          apply: (state, id, text) => ({ notes: { ...state.notes, [id]: text } }),
          server: "edit",
          base: (state, id) => state.versions[id] ?? null,
          record: (id) => ["note", id],
          onConflict: "park",
        },
        tick: {
          apply: () => undefined,
          server: "tick",
          base: (state, id) => state.versions[id] ?? null,
          record: (id) => ["tick", id],
          onConflict: (context) => {
            contexts.push(context);
            return { args: context.args };
          },
        },
      },
      ...options,
    });
  const contexts = [];
  const failPushes = (store, id) => {
    while (!store.exhausted(id)) store.recordAttempt(id);
    store.pushFailed(id);
  };
  const KINDS = ["onPending", "onQueued", "onFailed", "onRetry", "onConflict", "onRejected", "onSettled"];
  const listenAll = (store) => {
    const events = [];
    for (const kind of KINDS) store[kind]((event) => events.push({ kind, ...event }));
    return events;
  };

  test("every listener event about a call carries its at, the value pending() reports", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
    contexts.length = 0;
    const store = outcomesStore();
    const events = listenAll(store);
    const times = new Map();
    // Each call at its own time; resubmissions keep the time of the call.
    const call = (action, ...args) => {
      t.mock.timers.tick(10);
      const promise = store.actions[action](...args);
      promise.catch(() => {});
      times.set(promise.id, Date.now());
      assert.equal(store.pending().find(({ id }) => id === promise.id).at, Date.now());
      return promise.id;
    };

    const kept = call("add", "k", "kept");
    store.markQueued(kept);
    failPushes(store, kept);
    store.retry(kept);
    store.confirm(kept);
    store.reject(call("add", "r", "refused"), "refused");
    const discarded = call("add", "d", "dropped");
    failPushes(store, discarded);
    store.discard(discarded);
    store.cancel(call("add", "c", "cancelled"));

    const parked = call("edit", "a", "mine");
    store.recordAttempt(parked);
    store.conflict(parked, { versions: { a: 2 } });
    store.resolveConflict(parked, "mine");
    const mine = store.pending().at(-1).id;
    times.set(mine, times.get(parked));
    store.confirm(mine);
    const theirs = call("edit", "a", "again");
    store.recordAttempt(theirs);
    store.conflict(theirs, { versions: { a: 3 } });
    store.resolveConflict(theirs, "theirs");

    const ticked = call("tick", "a");
    store.recordAttempt(ticked);
    store.conflict(ticked, null);
    times.set(store.pending().at(-1).id, times.get(ticked));

    assert.deepEqual(
      [...new Set(events.map(({ kind }) => kind))].sort(),
      [...KINDS].sort(),
      "every kind of listener was called",
    );
    for (const event of events) {
      assert.equal(event.at, times.get(event.id), `${event.kind} of ${event.id} (${event.status ?? ""})`);
    }
    assert.deepEqual(contexts.map(({ at }) => at), [times.get(ticked)]);
  });

  test("events about calls restored after a reload, or dropped by it, carry the stored at", async () => {
    const storage = createMemoryStorage();
    await storage.set("calls", {
      version: 1,
      state: {},
      pending: [
        { id: "m1", action: "add", args: ["k", "kept"], attempts: 3, failures: 1, at: 111 },
        { id: "m2", action: "removed", args: [], at: 222 },
      ],
    });
    const store = outcomesStore({ persist: { keys: ["notes"], storage } });
    const events = listenAll(store);
    await store.ready;

    store.retry("m1");
    store.confirm("m1");

    assert.deepEqual(
      events.map(({ kind, id, at, status }) => [kind, id, at, status]),
      [
        ["onPending", "m1", 111, undefined],
        ["onRejected", "m2", 222, undefined],
        ["onSettled", "m2", 222, "rejected"],
        ["onRetry", "m1", 111, undefined],
        ["onSettled", "m1", 111, "confirmed"],
      ],
    );
  });

  test("events in a tab that adopted the call, or heard of it from another tab, carry the call's at", async (t) => {
    const tabA = await import("../js/live_slice/store.js?queued-events=a");
    const tabB = await import("../js/live_slice/store.js?queued-events=b");
    t.after(() => Promise.all([tabA.resetStores(), tabB.resetStores()]));
    const storage = createMemoryStorage();
    const tabs = createFakeTabs();
    const options = { persist: { keys: ["notes"], storage, locks: tabs.locks, BroadcastChannel: tabs.BroadcastChannel } };
    const turns = async () => {
      for (let i = 0; i < 6; i++) await nextTurn();
    };

    const sender = outcomesStore(options, tabB.createStore);
    sender.claimQueue(() => {});
    const caller = outcomesStore(options, tabA.createStore);
    await caller.ready;
    const inSender = listenAll(sender);
    const inCaller = listenAll(caller);
    const call = caller.actions.add("k", "kept");
    const { at } = caller.pending()[0];
    await caller.flush();
    await turns();

    failPushes(sender, call.id);
    await turns();
    sender.retry(call.id);
    await turns();
    sender.confirm(call.id);
    await turns();

    assert.deepEqual(
      inSender.map((event) => [event.kind, event.at]),
      [
        ["onPending", at],
        ["onFailed", at],
        ["onRetry", at],
        ["onSettled", at],
      ],
    );
    assert.deepEqual(
      inCaller.map((event) => [event.kind, event.at]),
      [
        ["onPending", at],
        ["onFailed", at],
        ["onRetry", at],
        ["onSettled", at],
      ],
    );
  });

  test("reaches another tab with the call", async (t) => {
    const tabA = await import("../js/live_slice/store.js?queued=a");
    const tabB = await import("../js/live_slice/store.js?queued=b");
    t.after(() => Promise.all([tabA.resetStores(), tabB.resetStores()]));
    const storage = createMemoryStorage();
    const tabs = createFakeTabs();
    const options = { persist: { keys: ["todos"], storage, locks: tabs.locks, BroadcastChannel: tabs.BroadcastChannel } };

    const second = todoStore(options, tabB.createStore);
    second.claimQueue(() => {});
    const first = todoStore(options, tabA.createStore);
    await first.ready;
    first.actions.add("tea");
    await first.flush();
    for (let i = 0; i < 6; i++) await nextTurn();

    assert.ok(Number.isInteger(first.pending()[0].at));
    assert.equal(second.pending()[0].at, first.pending()[0].at);
  });
});

describe("queued with the bridge", () => {
  function mount({ offline = false } = {}) {
    const window = createDom();
    const el = window.document.createElement("div");
    el.id = "todos-store";
    el.setAttribute("data-store", "todos");
    el.setAttribute("data-actions", "");
    window.document.body.appendChild(el);
    const live = new FakeLiveView();
    const hook = live.mount({ ...createLiveSliceHook(), offline }, el);
    return { live, hook, window };
  }

  test("a call made while the browser is offline is queued at once; back online it is sent and settles", async () => {
    const store = todoStore();
    const { live, window } = mount();
    const reported = [];
    store.onQueued(({ id }) => reported.push(id));

    setOnline(window, false);
    const call = store.actions.add("tea");
    assert.equal(await call.queued, true);
    assert.deepEqual(reported, [call.id]);

    setOnline(window, true);
    live.actions()[0].respond({ ok: true });
    assert.equal(await call, undefined);
  });

  test("a call sent at once is not queued", async () => {
    const store = todoStore();
    const { live } = mount();

    const call = store.actions.add("tea");
    live.actions()[0].respond({ ok: true });

    await call;
    assert.equal(await call.queued, false);
  });

  test("the call in flight when the LiveView disconnects, and the ones behind it, are queued", async () => {
    const store = todoStore();
    const { hook } = mount();
    const first = store.actions.add("tea");
    const second = store.actions.add("milk");

    hook.disconnected();
    assert.equal(await first.queued, true);
    assert.equal(await second.queued, true);
    const third = store.actions.add("bread");
    assert.equal(await third.queued, true);
  });

  test("a page mounted offline, before its LiveView joined, queues the calls it holds", async () => {
    const store = todoStore();
    const call = store.actions.add("tea");
    mount({ offline: true });

    assert.equal(await call.queued, true);
  });
});
