// The confirmed state as a public read: getConfirmedState(), getConfirmed(key),
// subscribeConfirmed, and `reducers` that fold a server-written key into
// another key of the confirmed state, so a rollback keeps what the server sent.
import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createStore, resetStores } from "../js/live_slice/store.js";

beforeEach(() => resetStores());

// The pattern of an application that receives each server change on a delta
// key (`latestChanges`, patched by the server) and folds it into `changes`,
// while its own actions write `changes` optimistically.
const foldChanges = (changes, latest) => {
  if (!latest) return changes;
  let next = changes;
  for (const [id, change] of Object.entries(latest)) {
    if ((next[id]?.version ?? -1) > change.version) continue;
    if (next === changes) next = { ...changes };
    next[id] = change;
  }
  return next;
};

const inspect = {
  apply: (state, id) => ({ changes: { ...state.changes, [id]: { status: "ok", version: 2 } } }),
  server: "inspect",
};

describe("getConfirmedState and getConfirmed", () => {
  test("read what the server confirmed, without the pending actions applied", () => {
    const store = createStore("assets", { state: { changes: {}, filter: "all" }, actions: { inspect } });

    store.actions.inspect("a");

    assert.deepEqual(store.getState().changes, { a: { status: "ok", version: 2 } });
    assert.deepEqual(store.getConfirmedState(), { changes: {}, filter: "all" });
    assert.deepEqual(store.getConfirmed("changes"), {});
    assert.equal(store.getConfirmed("filter"), "all");
    assert.equal(store.getConfirmed("missing"), undefined);

    store.confirm(store.pending()[0].id);
    assert.deepEqual(store.getConfirmed("changes"), { a: { status: "ok", version: 2 } });
    assert.equal(store.getConfirmedState(), store.getState());
  });
});

describe("subscribeConfirmed", () => {
  test("is called for confirmed changes only, not for optimistic ones", () => {
    const store = createStore("assets", { state: { changes: {}, filter: "all" }, actions: { inspect } });
    const confirmed = [];
    const visible = [];
    store.subscribeConfirmed((state) => state.changes, (next, previous) => confirmed.push([next, previous]));
    store.subscribe((state) => state.changes, (next) => visible.push(next));

    store.actions.inspect("a");
    assert.equal(confirmed.length, 0);
    assert.equal(visible.length, 1);

    // A server patch of the key: confirmed, while the pending action stays on top.
    store.setState({ changes: { b: { status: "pending", version: 1 } } });
    assert.deepEqual(confirmed, [[{ b: { status: "pending", version: 1 } }, {}]]);

    store.confirm(store.pending()[0].id);
    assert.equal(confirmed.length, 2);
    assert.deepEqual(confirmed[1][0], { b: { status: "pending", version: 1 }, a: { status: "ok", version: 2 } });
  });

  test("subscribeConfirmed(listener) receives the whole confirmed state; the unsubscribe is idempotent", () => {
    const store = createStore("assets", { state: { filter: "all" } });
    const seen = [];
    const unsubscribe = store.subscribeConfirmed((state) => seen.push(state.filter));

    store.setState({ filter: "open" });
    unsubscribe();
    unsubscribe();
    store.setState({ filter: "done" });

    assert.deepEqual(seen, ["open"]);
    assert.throws(() => store.subscribeConfirmed("nope"), TypeError);
  });

  test("a rollback that leaves the confirmed state as it was calls nobody", () => {
    const store = createStore("assets", { state: { changes: {} }, actions: { inspect } });
    const confirmed = [];
    store.subscribeConfirmed((state) => state.changes, (next) => confirmed.push(next));

    store.actions.inspect("a");
    store.reject(store.pending()[0].id, "refused");

    assert.deepEqual(confirmed, []);
  });
});

describe("reducers", () => {
  const assetStore = (options = {}) =>
    createStore("assets", {
      state: { changes: {}, latestChanges: null },
      actions: { inspect },
      reducers: { latestChanges: (confirmed, latest) => ({ changes: foldChanges(confirmed.changes, latest) }) },
      ...options,
    });

  test("fold a server-patched key into another key of the confirmed state, so a rollback keeps it", () => {
    const store = assetStore();

    // The person's change, optimistic, on the same key the server's changes fold into.
    store.actions.inspect("a");
    // Another person's change arrives as a delta key (what the bridge does with a patch).
    store.setState({ latestChanges: { b: { status: "needs_repair", version: 5 } } });

    assert.deepEqual(store.getState().changes, {
      b: { status: "needs_repair", version: 5 },
      a: { status: "ok", version: 2 },
    });
    assert.deepEqual(store.getConfirmed("changes"), { b: { status: "needs_repair", version: 5 } });

    // The server refuses the person's change: it goes, the folded change stays.
    store.reject(store.pending()[0].id, "refused");
    assert.deepEqual(store.getState().changes, { b: { status: "needs_repair", version: 5 } });
  });

  test("a fold written from a visible-state subscription, as before, keeps a refused change: the reason for reducers", () => {
    const store = createStore("assets", { state: { changes: {}, latestChanges: null }, actions: { inspect } });
    store.subscribe(
      (state) => state.latestChanges,
      (latest) => store.setState({ changes: foldChanges(store.getState().changes, latest) }),
    );

    store.actions.inspect("a");
    store.setState({ latestChanges: { b: { status: "needs_repair", version: 5 } } });
    store.reject(store.pending()[0].id, "refused");

    // The optimistic change was written into the confirmed state by the fold.
    assert.deepEqual(Object.keys(store.getState().changes).sort(), ["a", "b"]);
  });

  test("the same fold from subscribeConfirmed and getConfirmedState also survives the rollback", () => {
    const store = createStore("assets", { state: { changes: {}, latestChanges: null }, actions: { inspect } });
    store.subscribeConfirmed(
      (state) => state.latestChanges,
      (latest) => store.setState({ changes: foldChanges(store.getConfirmed("changes"), latest) }),
    );

    store.actions.inspect("a");
    store.setState({ latestChanges: { b: { status: "needs_repair", version: 5 } } });
    // The listener's write shows at once, with the pending action on top.
    assert.deepEqual(Object.keys(store.getState().changes).sort(), ["a", "b"]);
    store.reject(store.pending()[0].id, "refused");

    assert.deepEqual(Object.keys(store.getState().changes), ["b"]);
  });

  test("a confirmed listener's setState is what the visible state shows, with or without pending actions", () => {
    const store = createStore("counter", { state: { raw: 0, doubled: 0 } });
    store.subscribeConfirmed(
      (state) => state.raw,
      (raw) => store.setState({ doubled: raw * 2 }),
    );
    const seen = [];
    store.subscribe((state) => state.doubled, (doubled) => seen.push(doubled));

    store.setState({ raw: 2 });

    assert.equal(store.getState().doubled, 4);
    assert.equal(store.getConfirmed("doubled"), 4);
    assert.deepEqual(seen, [4]);
  });

  test("run on the server state of a reply and of a conflict, and notify subscribers once per write", () => {
    const store = assetStore({
      actions: {
        inspect: { ...inspect, base: (state, id) => state.changes[id]?.version ?? null, record: (id) => ["asset", id] },
      },
    });
    const notified = [];
    store.subscribe((state) => state.changes, (changes) => notified.push(Object.keys(changes).sort().join()));

    store.actions.inspect("a");
    store.confirm(store.pending()[0].id, { latestChanges: { c: { status: "ok", version: 1 } } });
    assert.deepEqual(Object.keys(store.getConfirmed("changes")).sort(), ["a", "c"]);

    store.actions.inspect("d");
    store.conflict(store.pending()[0].id, { latestChanges: { d: { status: "out_of_service", version: 9 } } });
    assert.deepEqual(store.getState().changes.d, { status: "out_of_service", version: 9 });
    assert.deepEqual(notified, ["a", "a,c", "a,c,d", "a,c,d"]);
  });

  test("a client-only action and setState go through them too; a reducer that throws is reported and skipped", (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args[0]));
    const store = createStore("feed", {
      state: { feed: [], added: null, broken: null, label: "" },
      actions: { receive: (_state, added) => ({ added }) },
      reducers: {
        added: (confirmed, added) => ({ feed: [...added, ...confirmed.feed].slice(0, 3) }),
        broken: () => {
          throw new Error("boom");
        },
      },
    });

    store.actions.receive([1, 2]);
    store.setState({ added: [3, 4] });
    store.setState({ broken: 1, label: "kept" });

    assert.deepEqual(store.getState().feed, [3, 4, 1]);
    assert.equal(store.getState().label, "kept");
    assert.equal(store.getState().broken, 1);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /reducer of "feed\.broken" threw/);
  });

  test("must be functions", () => {
    assert.throws(() => createStore("bad", { reducers: { key: "fold" } }), TypeError);
    assert.throws(() => createStore("bad", { reducers: [] }), TypeError);
  });
});
