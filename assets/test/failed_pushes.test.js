// Server actions whose pushes got no reply `maxAttempts` times: kept as failed
// by default (`keepFailed` is true), rejected with "push_failed" with
// `keepFailed: false`.
import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createStore, resetStores } from "../js/live_slice/store.js";
import { createLiveSliceHook } from "../js/live_slice/bridge.js";
import { createMemoryStorage } from "../js/live_slice/storage.js";
import { FakeLiveView, createDom, nextTurn } from "./support/fake_live_view.js";
import { createFakeTabs } from "./support/fake_tabs.js";

beforeEach(() => resetStores());

// Notes by id. `edit` changes one note (its record), `log` declares none.
function notesStore(options = {}, create = createStore) {
  return create("notes", {
    state: { notes: {}, versions: { a: 1, b: 1 }, log: [] },
    actions: {
      edit: {
        apply: (state, id, text) => ({ notes: { ...state.notes, [id]: text } }),
        server: "edit",
        base: (state, id) => state.versions[id] ?? null,
        record: (id) => ["note", id],
      },
      log: { apply: (state, line) => ({ log: [...state.log, line] }), server: "log" },
    },
    ...options,
  });
}

// Records three pushes without a reply and gives up, as the bridge does.
function failPushes(store, id) {
  while (!store.exhausted(id)) store.recordAttempt(id);
  return store.pushFailed(id);
}

const settledState = (promise) => {
  const state = { value: "pending" };
  promise.then(
    () => (state.value = "resolved"),
    (reason) => (state.value = `rejected: ${reason}`),
  );
  return state;
};

describe("by default", () => {
  test("a mutation the transport gave up on is kept as failed, applied, its promise waiting", async () => {
    const store = notesStore();
    const failed = [];
    store.onFailed(({ id }) => failed.push(id));
    const outcome = settledState(store.actions.edit("a", "draft"));
    const [{ id }] = store.pending();

    assert.equal(store.keepFailed, true);
    assert.equal(failPushes(store, id), true);
    await nextTurn();

    assert.equal(store.pending()[0].failed, true);
    assert.deepEqual(failed, [id]);
    assert.deepEqual(store.getState().notes, { a: "draft" });
    assert.equal(outcome.value, "pending");
    assert.equal(store.retry(id), true);
  });

  test("a call kept as failed by the default, with no onFailed listener, is reported with console.warn once per store", (t) => {
    const warnings = [];
    t.mock.method(console, "warn", (message) => warnings.push(message));
    const store = notesStore();
    store.actions.edit("a", "first");
    store.actions.log("second");
    const [first, second] = store.pending();

    failPushes(store, first.id);
    failPushes(store, second.id);

    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /"edit" of store "notes".*kept as failed.*retry\(id\).*discard\(id\).*onFailed.*keepFailed: false/s);

    // Not when a listener hears of it, nor when the store asked for keepFailed itself.
    for (const [options, listen] of [[{}, true], [{ keepFailed: true }, false]]) {
      resetStores();
      const other = notesStore(options);
      if (listen) other.onFailed(() => {});
      other.actions.edit("a", "first");
      failPushes(other, other.pending()[0].id);
    }
    assert.equal(warnings.length, 1);
  });
});

describe("keepFailed: false", () => {
  test("a mutation the transport gave up on is rejected with push_failed and rolled back, as before", async () => {
    const store = notesStore({ keepFailed: false });
    const outcome = store.actions.edit("a", "draft");
    const [{ id }] = store.pending();

    assert.equal(store.exhausted(id), false);
    assert.equal(failPushes(store, id), true);

    await assert.rejects(outcome, (reason) => reason === "push_failed");
    assert.deepEqual(store.pending(), []);
    assert.deepEqual(store.getState().notes, {});
    assert.equal(store.keepFailed, false);
  });
});

describe("keepFailed", () => {
  test("keeps the mutation pending as failed: same id, args, base and record, still applied, promise waiting", async () => {
    const store = notesStore({ keepFailed: true });
    const failed = [];
    store.onFailed((event) => failed.push(event));
    const outcome = settledState(store.actions.edit("a", "draft"));
    const [{ id, at }] = store.pending();

    assert.equal(failPushes(store, id), true);
    await nextTurn();

    const entry = { id, action: "edit", server: "edit", args: ["a", "draft"], base: 1, record: ["note", "a"] };
    assert.deepEqual(store.pending(), [{ ...entry, at, failed: true }]);
    assert.deepEqual(failed, [{ ...entry, at, failed: true, reason: "push_failed" }]);
    assert.deepEqual(store.getState().notes, { a: "draft" });
    assert.equal(outcome.value, "pending");
    assert.equal(store.exhausted(id), true);
  });

  test("retry(id) makes it sendable again with the same id, base and record, for maxAttempts more pushes", () => {
    const store = notesStore({ keepFailed: true });
    const retried = [];
    store.onRetry((event) => retried.push(event.id));
    store.actions.edit("a", "draft");
    const [{ id, at }] = store.pending();
    failPushes(store, id);

    assert.equal(store.retry(id), true);

    assert.deepEqual(retried, [id]);
    assert.deepEqual(store.pending(), [
      { id, action: "edit", server: "edit", args: ["a", "draft"], base: 1, record: ["note", "a"], at },
    ]);
    assert.equal(store.exhausted(id), false);
    // Attempts go on counting: the server sees the next attempt of the same id.
    assert.equal(store.recordAttempt(id), 4);
    store.recordAttempt(id);
    store.recordAttempt(id);
    assert.equal(store.exhausted(id), true);
    // Only a failed mutation can be retried.
    assert.equal(store.retry("unknown"), false);
    store.retry(id);
    assert.equal(store.retry(id), false);
  });

  test("discard(id) rolls a failed mutation back, rejects its promise with \"discarded\" and reports it to onSettled", async () => {
    const store = notesStore({ keepFailed: true });
    const settled = [];
    const rejected = [];
    store.onSettled(({ id, status, reason }) => settled.push([id, status, reason]));
    store.onRejected((event) => rejected.push(event));
    const outcome = store.actions.edit("a", "draft");
    store.actions.edit("b", "kept");
    const [{ id }, { id: other }] = store.pending();

    // Only a failed mutation can be discarded.
    assert.equal(store.discard(other), false);
    failPushes(store, id);
    assert.equal(store.discard(id), true);

    await assert.rejects(outcome, (reason) => reason === "discarded");
    assert.deepEqual(store.getState().notes, { b: "kept" });
    assert.deepEqual(store.pending().map(({ id }) => id), [other]);
    assert.deepEqual(settled, [[id, "discarded", undefined]]);
    assert.deepEqual(rejected, []);
    assert.equal(store.discard(id), false);
  });

  test("a later mutation of the same record, or one without a record, waits blocked behind a failed one", () => {
    const store = notesStore({ keepFailed: true });
    store.actions.edit("a", "first");
    store.actions.edit("a", "second");
    store.actions.edit("b", "other note");
    store.actions.log("no record");
    const [first] = store.pending();
    failPushes(store, first.id);

    assert.deepEqual(
      store.pending().map(({ args, failed = false, blocked = false }) => [args[1] ?? args[0], failed, blocked]),
      [
        ["first", true, false],
        ["second", false, true],
        ["other note", false, false],
        ["no record", false, true],
      ],
    );

    store.retry(first.id);
    assert.equal(store.pending().some(({ blocked }) => blocked), false);
  });

  test("a failed mutation without a record blocks every later one", () => {
    const store = notesStore({ keepFailed: true });
    store.actions.log("first");
    store.actions.edit("b", "other note");
    failPushes(store, store.pending()[0].id);

    assert.equal(store.pending()[1].blocked, true);
  });

  test("is persisted with the queue: a reload restores the failed mutation as failed, and a retry as sendable", async () => {
    const storage = createMemoryStorage();
    const persisted = () => notesStore({ keepFailed: true, persist: { keys: ["notes"], storage } });
    let store = persisted();
    await store.ready;
    store.actions.edit("a", "draft");
    const [{ id }] = store.pending();
    failPushes(store, id);
    await store.flush();

    resetStores();
    store = persisted();
    const restored = [];
    store.onPending((event) => restored.push(event));
    await store.ready;

    assert.deepEqual(restored.map(({ id, failed }) => [id, failed]), [[id, true]]);
    assert.equal(store.pending()[0].failed, true);
    assert.deepEqual(store.getState().notes, { a: "draft" });

    store.retry(id);
    await store.flush();
    resetStores();
    store = persisted();
    await store.ready;
    assert.equal(store.pending()[0].failed, undefined);
    assert.equal(store.exhausted(id), false);
  });

  test("a failure and a retry reach the other tabs that hold the mutation", async (t) => {
    // Each import of store.js with its own query string is one tab.
    const tabA = await import("../js/live_slice/store.js?failed-pushes=a");
    const tabB = await import("../js/live_slice/store.js?failed-pushes=b");
    t.after(() => Promise.all([tabA.resetStores(), tabB.resetStores()]));
    const storage = createMemoryStorage();
    const tabs = createFakeTabs();
    const options = {
      keepFailed: true,
      persist: { keys: ["notes"], storage, locks: tabs.locks, BroadcastChannel: tabs.BroadcastChannel },
    };
    const turns = async () => {
      for (let i = 0; i < 6; i++) await nextTurn();
    };

    const first = notesStore(options, tabA.createStore);
    await first.ready;
    first.actions.edit("a", "draft");
    const [{ id }] = first.pending();
    await first.flush();
    const second = notesStore(options, tabB.createStore);
    await second.ready;
    const failedInFirst = [];
    first.onFailed((event) => failedInFirst.push(event.id));

    failPushes(second, id);
    await turns();
    assert.equal(first.pending()[0].failed, true);
    assert.deepEqual(failedInFirst, [id]);

    first.retry(id);
    await turns();
    assert.equal(second.pending()[0].failed, undefined);
    assert.equal(second.exhausted(id), false);
  });
});

describe("keepFailed across tabs", () => {
  test("a discard announced by another tab does not drop a call this tab retried and has in flight; its answer applies in both", async (t) => {
    const tabA = await import("../js/live_slice/store.js?discard-race=a");
    const tabB = await import("../js/live_slice/store.js?discard-race=b");
    t.after(() => Promise.all([tabA.resetStores(), tabB.resetStores()]));
    const storage = createMemoryStorage();
    const tabs = createFakeTabs();
    const options = {
      keepFailed: true,
      maxAttempts: 1,
      persist: { keys: ["notes"], storage, locks: tabs.locks, BroadcastChannel: tabs.BroadcastChannel },
    };
    const turns = async () => {
      for (let i = 0; i < 8; i++) await nextTurn();
    };
    const a = notesStore(options, tabA.createStore);
    const b = notesStore(options, tabB.createStore);
    await Promise.all([a.ready, b.ready]);
    b.claimQueue(() => {});
    await turns();

    const call = a.actions.edit("a", "mine");
    const outcome = settledState(call);
    await a.flush();
    await turns();
    const { id } = call;
    b.recordAttempt(id);
    b.pushFailed(id);
    await turns();
    assert.equal(a.pending()[0].failed, true);

    // B retries and pushes; A discards before it hears of the retry.
    b.retry(id);
    b.recordAttempt(id);
    assert.equal(a.discard(id), true);
    await turns();
    assert.deepEqual(b.pending().map((entry) => entry.id), [id]);

    // The server applied it.
    assert.equal(b.confirm(id, { versions: { a: 2, b: 1 } }), true);
    await turns();
    assert.equal(b.getState().notes.a, "mine");
    assert.equal(a.getState().notes.a, "mine");
    assert.equal(a.getState().versions.a, 2);
    assert.equal(outcome.value, "rejected: discarded");
  });
});

describe("keepFailed with the bridge", () => {
  const LOST = new Error("unable to push hook event. LiveView not connected");

  function mount() {
    const window = createDom();
    const el = window.document.createElement("div");
    el.id = "notes-store";
    el.setAttribute("phx-hook", "LiveSlice");
    el.setAttribute("data-store", "notes");
    el.setAttribute("data-actions", "");
    window.document.body.appendChild(el);
    const live = new FakeLiveView();
    const hook = live.mount(createLiveSliceHook(), el);
    return { live, hook };
  }

  const sent = (live) => live.actions().map(({ payload }) => [payload.args.join(":"), payload.attempt]);

  test("a mutation that used up its attempts is kept as failed; the queue sends what it does not block", async () => {
    const store = notesStore({ keepFailed: true });
    const { live, hook } = mount();
    store.actions.edit("a", "first"); // attempt 1
    store.actions.edit("a", "second");
    store.actions.edit("b", "other note");
    const [{ id }] = store.pending();

    for (let attempt = 1; attempt < 3; attempt++) {
      hook.disconnected();
      hook.reconnected();
    }
    live.actions().at(-1).fail(LOST); // attempt 3 got no reply
    await nextTurn();
    assert.equal(store.pending()[0].failed, true);

    hook.disconnected();
    hook.reconnected();
    assert.deepEqual(sent(live), [
      ["a:first", 1],
      ["a:first", 2],
      ["a:first", 3],
      ["b:other note", 1],
    ]);

    live.actions().at(-1).respond({ ok: true });
    await nextTurn();
    // "a:second" waits behind the failed edit of the same note.
    assert.equal(live.actions().length, 4);

    store.retry(id);
    assert.deepEqual(live.actions().at(-1).payload, {
      store: "notes",
      action: "edit",
      args: ["a", "first"],
      id,
      attempt: 4,
      base: 1,
    });
    live.actions().at(-1).respond({ ok: true });
    await nextTurn();
    assert.deepEqual(sent(live).at(-1), ["a:second", 1]);
  });

  test("discarding a failed mutation lets the ones it blocked go", async () => {
    const store = notesStore({ keepFailed: true, maxAttempts: 1 });
    const { live, hook } = mount();
    store.actions.edit("a", "first");
    store.actions.edit("a", "second");
    const [{ id }] = store.pending();

    live.actions().at(-1).fail(LOST);
    await nextTurn();
    assert.equal(store.pending()[0].failed, true);
    hook.disconnected();
    hook.reconnected();
    assert.deepEqual(sent(live), [["a:first", 1]]);

    store.discard(id);
    assert.deepEqual(sent(live), [
      ["a:first", 1],
      ["a:second", 1],
    ]);
  });

  test("retry(id) sends at once after a push that failed without a disconnect (a timeout)", async () => {
    const store = notesStore({ keepFailed: true, maxAttempts: 1 });
    const { live } = mount();
    store.actions.edit("a", "first");
    const [{ id }] = store.pending();

    live.actions().at(-1).fail(new Error("timeout"));
    await nextTurn();
    assert.equal(store.pending()[0].failed, true);

    assert.equal(store.retry(id), true);
    await nextTurn();
    assert.deepEqual(sent(live), [
      ["a:first", 1],
      ["a:first", 2],
    ]);
  });

  test("a restored failed mutation is not sent until retried", async () => {
    const storage = createMemoryStorage();
    await storage.set("notes", {
      version: 1,
      state: { notes: {} },
      pending: [
        { id: "m1", action: "edit", args: ["a", "draft"], attempts: 3, base: 1, record: ["note", "a"], failures: 1 },
        { id: "m2", action: "edit", args: ["b", "other"], attempts: 0, base: 1, record: ["note", "b"] },
      ],
    });
    const store = notesStore({ keepFailed: true, persist: { keys: ["notes"], storage } });
    const { live } = mount();
    await store.ready;
    await nextTurn();

    assert.deepEqual(sent(live), [["b:other", 1]]);
    live.actions().at(-1).respond({ ok: true });
    await nextTurn();

    store.retry("m1");
    assert.deepEqual(sent(live).at(-1), ["a:draft", 4]);
  });

  test("by default, a stored mutation marked failed by another page is restored as failed and not sent", async () => {
    const storage = createMemoryStorage();
    await storage.set("notes", {
      version: 1,
      state: { notes: {} },
      pending: [{ id: "m1", action: "edit", args: ["a", "draft"], attempts: 3, failures: 1 }],
    });
    const store = notesStore({ persist: { keys: ["notes"], storage } });
    const { live } = mount();
    await store.ready;
    await nextTurn();

    assert.equal(store.pending()[0].failed, true);
    assert.deepEqual(live.actions(), []);
  });

  test("with keepFailed: false, a stored mutation marked failed by another page is rejected instead of sent", async () => {
    const storage = createMemoryStorage();
    await storage.set("notes", {
      version: 1,
      state: { notes: {} },
      pending: [{ id: "m1", action: "edit", args: ["a", "draft"], attempts: 3, failures: 1 }],
    });
    const store = notesStore({ keepFailed: false, persist: { keys: ["notes"], storage } });
    const settled = [];
    store.onSettled(({ id, status, reason }) => settled.push([id, status, reason]));
    const { live } = mount();
    await store.ready;
    await nextTurn();

    assert.deepEqual(settled, [["m1", "rejected", "push_failed"]]);
    assert.deepEqual(live.actions(), []);
  });
});
