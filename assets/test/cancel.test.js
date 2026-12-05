// cancel(id): a pending server action that was never pushed is dropped, as
// an undo. One pushed already cannot be cancelled.
import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createStore, resetStores } from "../js/live_slice/store.js";
import { createLiveSliceHook } from "../js/live_slice/bridge.js";
import { createMemoryStorage } from "../js/live_slice/storage.js";
import { FakeLiveView, createDom, nextTurn, setOnline } from "./support/fake_live_view.js";
import { createFakeTabs } from "./support/fake_tabs.js";

beforeEach(() => resetStores());

// Notes by id. `edit` changes one note (its record) and counts the edits of
// that note, `log` declares no record.
function notesStore(options = {}, create = createStore) {
  return create("notes", {
    state: { notes: {}, edits: {}, versions: { a: 1, b: 1 }, log: [] },
    actions: {
      edit: {
        apply: (state, id, text) => ({
          notes: { ...state.notes, [id]: text },
          edits: { ...state.edits, [id]: (state.edits[id] ?? 0) + 1 },
        }),
        server: "edit",
        base: (state, id) => state.versions[id] ?? null,
        record: (id) => ["note", id],
        onConflict: ({ args }) => ({ args }),
      },
      log: { apply: (state, line) => ({ log: [...state.log, line] }), server: "log" },
    },
    ...options,
  });
}

const outcomeOf = (promise) => {
  const outcome = { value: "pending" };
  promise.then(
    () => (outcome.value = "resolved"),
    (reason) => (outcome.value = `rejected: ${reason}`),
  );
  return outcome;
};

describe("cancel", () => {
  test("drops a call never pushed: rolled back, its promise rejected with \"cancelled\", reported to onSettled", async () => {
    const store = notesStore();
    const settled = [];
    const rejected = [];
    store.onSettled(({ id, status, reason }) => settled.push([id, status, reason]));
    store.onRejected((event) => rejected.push(event));
    const outcome = outcomeOf(store.actions.edit("a", "draft"));
    const [{ id }] = store.pending();

    assert.equal(store.cancel(id), true);
    await nextTurn();

    assert.equal(outcome.value, "rejected: cancelled");
    assert.deepEqual(store.getState().notes, {});
    assert.deepEqual(store.pending(), []);
    assert.deepEqual(settled, [[id, "cancelled", undefined]]);
    assert.deepEqual(rejected, []);
    assert.equal(store.cancel(id), false);
  });

  test("refuses a call pushed at least once: it may have reached the server", () => {
    const store = notesStore({ keepFailed: true, maxAttempts: 1 });
    store.actions.edit("a", "draft");
    const [{ id }] = store.pending();

    store.recordAttempt(id);
    assert.equal(store.cancel(id), false);
    assert.equal(store.pending().length, 1);

    // A failed call is dropped with discard(id), not cancel.
    store.pushFailed(id);
    assert.equal(store.cancel(id), false);
    assert.equal(store.cancel("unknown"), false);
  });

  test("later calls of the same record stay queued and are replayed without it", () => {
    const store = notesStore();
    store.actions.edit("a", "first");
    store.actions.edit("a", "second");
    store.actions.log("kept");
    const [first, second] = store.pending();

    store.cancel(first.id);

    assert.deepEqual(store.getState().notes, { a: "second" });
    // The later edit's apply ran again, on the state without the cancelled one.
    assert.deepEqual(store.getState().edits, { a: 1 });
    assert.deepEqual(store.getState().log, ["kept"]);
    assert.deepEqual(
      store.pending().map(({ id, base }) => [id, base]),
      [
        [second.id, 1],
        [store.pending()[1].id, undefined],
      ],
    );
  });

  test("an undo: cancelling the newest call", () => {
    const store = notesStore();
    store.actions.edit("a", "first");
    store.actions.edit("a", "typo");

    assert.equal(store.cancel(store.pending().at(-1).id), true);
    assert.deepEqual(store.getState().notes, { a: "first" });
  });

  test("a call resubmitted after a conflict is cancelled by the id of the original call too", async () => {
    const store = notesStore();
    const outcome = outcomeOf(store.actions.edit("a", "draft"));
    const [{ id }] = store.pending();
    store.recordAttempt(id);
    store.conflict(id, { versions: { a: 2, b: 1 } });
    const [resubmitted] = store.pending();
    assert.notEqual(resubmitted.id, id);

    assert.equal(store.cancel(id), true);
    await nextTurn();
    assert.equal(outcome.value, "rejected: cancelled");
    assert.deepEqual(store.pending(), []);
  });

  test("is removed from the persisted queue, so a reload does not restore it", async () => {
    const storage = createMemoryStorage();
    const persisted = () => notesStore({ persist: { keys: ["notes"], storage } });
    let store = persisted();
    await store.ready;
    store.actions.edit("a", "kept");
    store.actions.edit("b", "undone");
    await store.flush();
    assert.equal((await storage.get("notes")).pending.length, 2);

    store.cancel(store.pending()[1].id);
    await store.flush();
    assert.deepEqual(
      (await storage.get("notes")).pending.map(({ args }) => args[1]),
      ["kept"],
    );

    resetStores();
    store = persisted();
    await store.ready;
    assert.deepEqual(store.pending().map(({ args }) => args[1]), ["kept"]);
    assert.deepEqual(store.getState().notes, { a: "kept" });
  });

  test("is announced to the other tabs: one that holds the call unsent drops it, one that pushed it keeps it", async (t) => {
    const tabA = await import("../js/live_slice/store.js?cancel=a");
    const tabB = await import("../js/live_slice/store.js?cancel=b");
    const tabC = await import("../js/live_slice/store.js?cancel=c");
    t.after(() => Promise.all([tabA.resetStores(), tabB.resetStores(), tabC.resetStores()]));
    const storage = createMemoryStorage();
    const tabs = createFakeTabs();
    const options = { persist: { keys: ["notes"], storage, locks: tabs.locks, BroadcastChannel: tabs.BroadcastChannel } };
    const turns = async () => {
      for (let i = 0; i < 6; i++) await nextTurn();
    };

    const first = notesStore(options, tabA.createStore);
    await first.ready;
    const outcome = outcomeOf(first.actions.edit("a", "draft"));
    const [{ id }] = first.pending();
    await first.flush();

    // B holds the queue: it adopts the call and has not pushed it.
    const second = notesStore(options, tabB.createStore);
    const release = second.claimQueue(() => {});
    await turns();
    assert.deepEqual(second.pending().map((entry) => entry.id), [id]);
    // C restored it from storage too, and pushes it (as a page without
    // coordination would) as A cancels it, before either hears of the other.
    const third = notesStore(options, tabC.createStore);
    await third.ready;

    assert.equal(first.cancel(id), true);
    third.recordAttempt(id);
    await turns();
    assert.equal(outcome.value, "rejected: cancelled");
    assert.deepEqual(second.pending(), []);
    assert.deepEqual(third.pending().map((entry) => entry.id), [id]);
    release();
  });
});

describe("cancel in a tab that does not send the queue", () => {
  const twoTabs = async (t, suffix, extra = {}) => {
    const tabA = await import(`../js/live_slice/store.js?cancel-other=${suffix}a`);
    const tabB = await import(`../js/live_slice/store.js?cancel-other=${suffix}b`);
    t.after(() => Promise.all([tabA.resetStores(), tabB.resetStores()]));
    const storage = createMemoryStorage();
    const tabs = createFakeTabs();
    const options = {
      persist: { keys: ["notes", "versions"], storage, locks: tabs.locks, BroadcastChannel: tabs.BroadcastChannel },
      ...extra,
    };
    const a = notesStore(options, tabA.createStore);
    const b = notesStore(options, tabB.createStore);
    await Promise.all([a.ready, b.ready]);
    b.claimQueue(() => {});
    const turns = async () => {
      for (let i = 0; i < 8; i++) await nextTurn();
    };
    await turns();
    return { a, b, turns };
  };

  test("refuses a call the sending tab pushed", async (t) => {
    const { a, b, turns } = await twoTabs(t, "pushed");
    const call = a.actions.edit("a", "mine");
    call.catch(() => {});
    await a.flush();
    await turns();
    b.recordAttempt(call.id);
    await turns();

    assert.equal(a.cancel(call.id), false);
    assert.deepEqual(b.pending().map(({ id }) => id), [call.id]);
  });

  test("refuses a call parked or failed in the sending tab", async (t) => {
    const parking = {
      edit: {
        apply: (state, id, text) => ({ notes: { ...state.notes, [id]: text } }),
        server: "edit",
        base: (state, id) => state.versions[id] ?? null,
        record: (id) => ["note", id],
        onConflict: "park",
      },
    };
    for (const [suffix, settle] of [
      ["parked", (b, id) => b.conflict(id, { versions: { a: 2, b: 1 } }, "stale")],
      ["failed", (b, id) => b.pushFailed(id)],
    ]) {
      const { a, b, turns } = await twoTabs(t, suffix, { keepFailed: true, actions: parking });
      const call = a.actions.edit("b", "mine");
      call.catch(() => {});
      await a.flush();
      await turns();
      b.recordAttempt(call.id);
      settle(b, call.id);
      await turns();

      assert.equal(a.pending()[0][suffix === "parked" ? "parked" : "failed"] !== undefined, true, suffix);
      assert.equal(a.cancel(call.id), false, suffix);
    }
  });
});

describe("cancel with the bridge", () => {
  function mount() {
    const window = createDom();
    const el = window.document.createElement("div");
    el.id = "notes-store";
    el.setAttribute("data-store", "notes");
    el.setAttribute("data-actions", "");
    window.document.body.appendChild(el);
    const live = new FakeLiveView();
    const hook = live.mount(createLiveSliceHook(), el);
    return { live, hook, window };
  }

  test("a call queued offline and cancelled is never sent; the one in flight cannot be cancelled", async () => {
    const store = notesStore();
    const { live, window } = mount();
    store.actions.edit("a", "sent"); // pushed at once
    const [inFlight] = store.pending();
    assert.equal(store.cancel(inFlight.id), false);

    setOnline(window, false);
    store.actions.edit("b", "undone");
    store.actions.log("kept");
    assert.equal(store.cancel(store.pending()[1].id), true);

    live.actions()[0].respond({ ok: true });
    await nextTurn();
    setOnline(window, true);
    assert.deepEqual(
      live.actions().map(({ payload }) => payload.args),
      [["a", "sent"], ["kept"]],
    );
  });
});
