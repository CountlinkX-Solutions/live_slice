// Conflicts that wait for a person: an `onConflict` of "park", or a resolver
// that returns "park" or a promise, keeps the conflicting call parked until
// resolveConflict(id, "mine" | "theirs").
import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createStore, resetStores } from "../js/live_slice/store.js";
import { createLiveSliceHook } from "../js/live_slice/bridge.js";
import { createMemoryStorage } from "../js/live_slice/storage.js";
import { FakeLiveView, createDom, deferred, nextTurn } from "./support/fake_live_view.js";
import { createFakeTabs } from "./support/fake_tabs.js";

beforeEach(() => resetStores());

// Notes by id with a version each. `edit` changes one note (its record);
// `log` declares none.
function notesStore(options = {}, create = createStore) {
  const { onConflict = "park", ...rest } = options;
  return create("notes", {
    state: { notes: { a: "one", b: "two" }, versions: { a: 1, b: 1 }, log: [] },
    actions: {
      edit: {
        apply: (state, id, text) => ({ notes: { ...state.notes, [id]: text } }),
        server: "edit",
        base: (state, id) => state.versions[id] ?? null,
        record: (id) => ["note", id],
        onConflict,
      },
      log: { apply: (state, line) => ({ log: [...state.log, line] }), server: "log" },
    },
    ...rest,
  });
}

const theirs = { notes: { a: "theirs", b: "two" }, versions: { a: 2, b: 1 } };

const outcomeOf = (promise) => {
  const outcome = { value: "pending" };
  promise.then(
    () => (outcome.value = "resolved"),
    (reason) => (outcome.value = reason),
  );
  return outcome;
};

// Calls edit("a", text), pushes it once and answers it with a conflict.
function conflictOnA(store, text = "mine") {
  const outcome = outcomeOf(store.actions.edit("a", text));
  const { id } = store.pending().at(-1);
  store.recordAttempt(id);
  store.conflict(id, theirs, "stale");
  return { id, outcome };
}

describe("a parked conflict", () => {
  test("stays in the queue, rolled back, with the server's reason and state; its promise waits", async () => {
    const store = notesStore();
    const conflicts = [];
    const settled = [];
    const rejected = [];
    store.onConflict((event) => conflicts.push(event));
    store.onSettled((event) => settled.push(event));
    store.onRejected((event) => rejected.push(event));

    const { id, outcome } = conflictOnA(store);
    await nextTurn();

    const parked = { reason: "stale", state: theirs };
    const { at } = store.pending()[0];
    assert.deepEqual(store.pending(), [
      { id, action: "edit", server: "edit", args: ["a", "mine"], base: 1, record: ["note", "a"], at, parked },
    ]);
    // Not applied: the server's value shows.
    assert.equal(store.getState().notes.a, "theirs");
    assert.equal(outcome.value, "pending");
    assert.equal(conflicts.length, 1);
    assert.deepEqual(conflicts[0].parked, parked);
    assert.equal(conflicts[0].conflict, true);
    assert.equal(conflicts[0].resubmittedAs, undefined);
    assert.deepEqual(settled, []);
    assert.deepEqual(rejected, []);
    // Pushed already: neither cancelled nor resolved twice by a late reply.
    assert.equal(store.cancel(id), false);
    assert.equal(store.conflict(id, theirs), false);
  });

  test("blocks later calls of the same record or without a record, not those of other records", () => {
    const store = notesStore();
    conflictOnA(store);
    store.actions.edit("a", "again");
    store.actions.edit("b", "other");
    store.actions.log("no record");

    assert.deepEqual(
      store.pending().map(({ args, parked, blocked = false }) => [args.at(-1), Boolean(parked), blocked]),
      [
        ["mine", true, false],
        ["again", false, true],
        ["other", false, false],
        ["no record", false, true],
      ],
    );
  });

  test("resolveConflict(id, \"mine\") sends it again with a new id and a fresh base; the promise follows", async () => {
    const store = notesStore();
    const settled = [];
    store.onSettled(({ id, status, resubmittedAs }) => settled.push([id, status, resubmittedAs]));
    const outcome = outcomeOf(store.actions.edit("a", "mine"));
    // A later edit of the same note, made on the old version, follows the choice.
    store.actions.edit("a", "then this");
    const [{ id }] = store.pending();
    store.recordAttempt(id);
    store.conflict(id, theirs, "stale");
    assert.deepEqual(
      store.pending().map(({ base, blocked }) => [base, blocked]),
      [
        [1, undefined],
        [1, true],
      ],
    );

    assert.equal(store.resolveConflict(id, "mine"), true);

    const [resubmitted, later] = store.pending();
    assert.notEqual(resubmitted.id, id);
    assert.deepEqual(resubmitted.args, ["a", "mine"]);
    assert.equal(resubmitted.base, 2);
    assert.equal(resubmitted.parked, undefined);
    assert.equal(later.base, 2);
    assert.equal(later.blocked, undefined);
    assert.equal(store.getState().notes.a, "then this");
    assert.deepEqual(settled, [[id, "resubmitted", resubmitted.id]]);

    store.confirm(resubmitted.id, { versions: { a: 3, b: 1 } });
    await nextTurn();
    assert.equal(outcome.value, "resolved");
    assert.equal(store.pending()[0].base, 3);
    assert.equal(store.resolveConflict(id, "mine"), false);
  });

  test("\"mine\" may carry other arguments, such as a merge of both versions", () => {
    const store = notesStore();
    const { id } = conflictOnA(store);

    store.resolveConflict(id, "mine", { args: ["a", "mine and theirs"] });

    assert.deepEqual(store.pending()[0].args, ["a", "mine and theirs"]);
    assert.equal(store.getState().notes.a, "mine and theirs");
  });

  test("resolveConflict(id, \"theirs\") rejects the call as a conflict, keeping what arrived since", async () => {
    const store = notesStore();
    const rejected = [];
    store.onRejected(({ id, reason, conflict, state }) => rejected.push({ id, reason, conflict, state }));
    const { id, outcome } = conflictOnA(store);
    store.setState({ notes: { a: "newer", b: "two" } });

    assert.equal(store.resolveConflict(id, "theirs"), true);
    await nextTurn();

    assert.deepEqual(outcome.value, { conflict: true, reason: "stale", state: theirs });
    assert.deepEqual(rejected, [{ id, reason: "stale", conflict: true, state: theirs }]);
    assert.equal(store.getState().notes.a, "newer");
    assert.deepEqual(store.pending(), []);
  });

  test("resolveConflict refuses an id that is not parked and an unknown choice", () => {
    const store = notesStore();
    store.actions.edit("b", "queued");
    const { id } = conflictOnA(store);

    assert.equal(store.resolveConflict(store.pending()[0].id, "mine"), false);
    assert.equal(store.resolveConflict("unknown", "theirs"), false);
    assert.throws(() => store.resolveConflict(id, "both"), TypeError);
    assert.throws(() => store.resolveConflict(id, "mine", { args: "a" }), TypeError);
  });

  test("a resolver may return \"park\" for some conflicts and resubmit others", () => {
    const store = notesStore({ onConflict: ({ reason, args }) => (reason === "stale" ? "park" : { args }) });
    const { id } = conflictOnA(store);
    assert.ok(store.pending()[0].parked);

    store.resolveConflict(id, "mine");
    const resubmitted = store.pending()[0];
    store.recordAttempt(resubmitted.id);
    store.conflict(resubmitted.id, theirs, "busy");
    assert.equal(store.pending()[0].parked, undefined);
    assert.notEqual(store.pending()[0].id, resubmitted.id);
  });

  test("an asynchronous resolver parks the call until its promise settles", async () => {
    const answers = [deferred(), deferred(), deferred()];
    let asked = 0;
    const store = notesStore({ onConflict: () => answers[asked++].promise });

    const first = conflictOnA(store, "first");
    assert.ok(store.pending()[0].parked);
    answers[0].resolve({ args: ["a", "first, merged"] });
    await nextTurn();
    assert.deepEqual(store.pending()[0].args, ["a", "first, merged"]);
    assert.equal(store.pending()[0].parked, undefined);
    store.confirm(store.pending()[0].id);
    await nextTurn();
    assert.equal(first.outcome.value, "resolved");

    const second = conflictOnA(store, "second");
    answers[1].resolve(null);
    await nextTurn();
    assert.equal(second.outcome.value.conflict, true);

    const errors = [];
    const original = console.error;
    console.error = (...args) => errors.push(args[0]);
    try {
      const third = conflictOnA(store, "third");
      answers[2].reject(new Error("dialog closed"));
      await nextTurn();
      await nextTurn();
      assert.equal(third.outcome.value.conflict, true);
      assert.equal(errors.length, 1);
    } finally {
      console.error = original;
    }
  });

  test("an asynchronous answer that is neither { args } nor null keeps theirs, as a synchronous one does", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args[0]));
    const answer = deferred();
    const store = notesStore({ onConflict: () => answer.promise });
    const { outcome } = conflictOnA(store);

    answer.resolve({ keep: "mine" });
    await nextTurn();

    assert.equal(outcome.value.conflict, true);
    assert.deepEqual(store.pending(), []);
    assert.equal(errors.length, 1);
  });

  test("the resolver's answer is ignored once the call was resolved by hand", async () => {
    const answer = deferred();
    const store = notesStore({ onConflict: () => answer.promise });
    const { id } = conflictOnA(store);

    store.resolveConflict(id, "theirs");
    answer.resolve({ args: ["a", "late"] });
    await nextTurn();
    assert.deepEqual(store.pending(), []);
  });

  test("synchronous resolvers work as before", () => {
    const store = notesStore({ onConflict: ({ args }) => ({ args }) });
    conflictOnA(store);
    assert.equal(store.pending()[0].parked, undefined);
    assert.equal(store.pending()[0].base, 2);
  });
});

describe("parked conflicts across reloads and tabs", () => {
  test("are persisted with the queue: a reload restores the call parked, with its reason and state", async () => {
    const storage = createMemoryStorage();
    const persisted = () => notesStore({ persist: { keys: ["notes", "versions"], storage } });
    let store = persisted();
    await store.ready;
    const { id } = conflictOnA(store);
    store.actions.edit("b", "other");
    await store.flush();

    resetStores();
    store = persisted();
    const restored = [];
    store.onPending((event) => restored.push(event));
    await store.ready;

    assert.deepEqual(restored.map(({ id, parked }) => [id, parked]), [
      [id, { reason: "stale", state: theirs }],
      [store.pending()[1].id, undefined],
    ]);
    assert.equal(store.getState().notes.a, "theirs");
    assert.equal(store.getState().notes.b, "other");

    store.resolveConflict(id, "mine");
    assert.equal(store.getState().notes.a, "mine");
    assert.equal(store.pending()[0].base, 2);
  });

  test("parking and resolving reach the tab that made the call; its promise follows", async (t) => {
    const tabA = await import("../js/live_slice/store.js?parked=a");
    const tabB = await import("../js/live_slice/store.js?parked=b");
    t.after(() => Promise.all([tabA.resetStores(), tabB.resetStores()]));
    const storage = createMemoryStorage();
    const tabs = createFakeTabs();
    const options = { persist: { keys: ["notes"], storage, locks: tabs.locks, BroadcastChannel: tabs.BroadcastChannel } };
    const turns = async () => {
      for (let i = 0; i < 6; i++) await nextTurn();
    };

    const first = notesStore(options, tabA.createStore);
    await first.ready;
    const outcome = outcomeOf(first.actions.edit("a", "mine"));
    const [{ id }] = first.pending();
    await first.flush();
    const second = notesStore(options, tabB.createStore);
    await second.ready;

    // B sent it and got the conflict.
    second.recordAttempt(id);
    second.conflict(id, theirs, "stale");
    await turns();
    assert.deepEqual(first.pending()[0].parked, { reason: "stale", state: theirs });
    assert.equal(first.getState().notes.a, "theirs");

    // The person resolves it in A.
    first.resolveConflict(id, "mine");
    await turns();
    const [resubmitted] = second.pending();
    assert.notEqual(resubmitted.id, id);
    assert.equal(resubmitted.parked, undefined);
    assert.equal(resubmitted.base, 2);

    second.confirm(resubmitted.id);
    await turns();
    assert.equal(outcome.value, "resolved");
  });

  test("accepting theirs in one tab rejects the call in the other without merging the old state again", async (t) => {
    const tabA = await import("../js/live_slice/store.js?parked-theirs=a");
    const tabB = await import("../js/live_slice/store.js?parked-theirs=b");
    t.after(() => Promise.all([tabA.resetStores(), tabB.resetStores()]));
    const storage = createMemoryStorage();
    const tabs = createFakeTabs();
    const options = { persist: { keys: ["notes"], storage, locks: tabs.locks, BroadcastChannel: tabs.BroadcastChannel } };
    const turns = async () => {
      for (let i = 0; i < 6; i++) await nextTurn();
    };

    const first = notesStore(options, tabA.createStore);
    await first.ready;
    const outcome = outcomeOf(first.actions.edit("a", "mine"));
    const [{ id }] = first.pending();
    await first.flush();
    const second = notesStore(options, tabB.createStore);
    await second.ready;
    second.recordAttempt(id);
    second.conflict(id, theirs, "stale");
    await turns();

    first.setState({ notes: { a: "newer", b: "two" } });
    second.resolveConflict(id, "theirs");
    await turns();
    assert.equal(outcome.value.conflict, true);
    assert.equal(first.getState().notes.a, "newer");
  });
});

describe("parked conflicts with the bridge", () => {
  function mount() {
    const window = createDom();
    const el = window.document.createElement("div");
    el.id = "notes-store";
    el.setAttribute("data-store", "notes");
    el.setAttribute("data-actions", "");
    window.document.body.appendChild(el);
    const live = new FakeLiveView();
    live.mount(createLiveSliceHook(), el);
    return live;
  }

  test("a parked call and the calls it blocks wait; \"mine\" goes out with a new id and the fresh base", async () => {
    const store = notesStore();
    const live = mount();
    store.actions.edit("a", "mine");
    store.actions.edit("a", "blocked");
    store.actions.edit("b", "other");
    const [{ id }] = store.pending();

    live.actions()[0].respond({ ok: false, conflict: true, reason: "stale", state: theirs });
    await nextTurn();
    assert.deepEqual(
      live.actions().map(({ payload }) => payload.args),
      [["a", "mine"], ["b", "other"]],
    );

    live.actions()[1].respond({ ok: true });
    await nextTurn();
    assert.equal(live.actions().length, 2);

    store.resolveConflict(id, "mine");
    const sent = live.actions()[2].payload;
    assert.notEqual(sent.id, id);
    assert.deepEqual([sent.args, sent.base, sent.attempt], [["a", "mine"], 2, 1]);
  });
});
