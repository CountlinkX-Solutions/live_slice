import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createStore, getStore, resetStores } from "../js/live_slice/store.js";

beforeEach(() => resetStores());

describe("createStore", () => {
  test("exposes its name and initial state", () => {
    const store = createStore("map", { state: { selectedId: null, layers: [] } });

    assert.equal(store.name, "map");
    assert.deepEqual(store.getState(), { selectedId: null, layers: [] });
  });

  test("setState shallow-merges a partial state", () => {
    const store = createStore("map", { state: { selectedId: null, zoom: 3 } });

    store.setState({ selectedId: 7 });

    assert.deepEqual(store.getState(), { selectedId: 7, zoom: 3 });
  });

  test("setState replaces the state object instead of mutating it", () => {
    const store = createStore("map", { state: { selectedId: null } });
    const before = store.getState();

    store.setState({ selectedId: 1 });

    assert.notEqual(store.getState(), before);
    assert.equal(before.selectedId, null);
  });

  test("does not mutate the initial state object it was given", () => {
    const initial = { selectedId: null };
    const store = createStore("map", { state: initial });

    store.setState({ selectedId: 2 });

    assert.equal(initial.selectedId, null);
  });

  test("defaults to an empty state and no actions", () => {
    const store = createStore("empty");

    assert.deepEqual(store.getState(), {});
    assert.deepEqual(Object.keys(store.actions), []);
  });

  test("getInitialState keeps returning the state the store was created with", () => {
    const store = createStore("map", { state: { selectedId: null, zoom: 3 } });

    store.setState({ selectedId: 7 });

    assert.deepEqual(store.getInitialState(), { selectedId: null, zoom: 3 });
    assert.deepEqual(store.getState(), { selectedId: 7, zoom: 3 });
  });
});

describe("actions", () => {
  test("an action receives the current state and its arguments and merges the result", () => {
    const store = createStore("map", {
      state: { selectedId: null, zoom: 3 },
      actions: {
        select: (_state, id) => ({ selectedId: id }),
        zoomBy: (state, delta) => ({ zoom: state.zoom + delta }),
      },
    });

    store.actions.select(1);
    store.actions.zoomBy(2);

    assert.deepEqual(store.getState(), { selectedId: 1, zoom: 5 });
  });

  test("an action returning undefined leaves the state unchanged and notifies nobody", () => {
    const store = createStore("map", {
      state: { selectedId: 1 },
      actions: { noop: () => undefined },
    });
    const calls = [];
    store.subscribe((next) => calls.push(next));
    const before = store.getState();

    store.actions.noop();

    assert.equal(store.getState(), before);
    assert.deepEqual(calls, []);
  });
});

describe("subscribe(selector, listener)", () => {
  test("calls the listener synchronously with next and previous selected values", () => {
    const store = createStore("map", {
      state: { selectedId: null },
      actions: { select: (_state, id) => ({ selectedId: id }) },
    });
    const calls = [];
    store.subscribe(
      (state) => state.selectedId,
      (next, prev) => calls.push([next, prev]),
    );

    store.actions.select(4);

    assert.deepEqual(calls, [[4, null]]);
  });

  test("does not call the listener when the selected value is unchanged", () => {
    const store = createStore("map", { state: { selectedId: 1, zoom: 3 } });
    const calls = [];
    store.subscribe(
      (state) => state.selectedId,
      (next) => calls.push(next),
    );

    store.setState({ zoom: 4 });
    store.setState({ selectedId: 1 });

    assert.deepEqual(calls, []);
  });

  test("uses Object.is by default, so NaN is equal to NaN and +0 differs from -0", () => {
    const store = createStore("map", { state: { value: NaN } });
    const calls = [];
    store.subscribe(
      (state) => state.value,
      (next) => calls.push(next),
    );

    store.setState({ value: NaN });
    store.setState({ value: 0 });
    store.setState({ value: -0 });

    assert.equal(calls.length, 2);
    assert.ok(Object.is(calls[0], 0));
    assert.ok(Object.is(calls[1], -0));
  });

  test("accepts a custom equals function", () => {
    const store = createStore("map", { state: { viewport: { lng: 0, lat: 0 } } });
    const calls = [];
    const sameViewport = (a, b) => a.lng === b.lng && a.lat === b.lat;
    store.subscribe(
      (state) => state.viewport,
      (next) => calls.push(next),
      { equals: sameViewport },
    );

    store.setState({ viewport: { lng: 0, lat: 0 } });
    store.setState({ viewport: { lng: 1, lat: 0 } });

    assert.deepEqual(calls, [{ lng: 1, lat: 0 }]);
  });

  test("returns an unsubscribe function", () => {
    const store = createStore("map", { state: { selectedId: null } });
    const calls = [];
    const unsubscribe = store.subscribe(
      (state) => state.selectedId,
      (next) => calls.push(next),
    );

    store.setState({ selectedId: 1 });
    unsubscribe();
    store.setState({ selectedId: 2 });

    assert.deepEqual(calls, [1]);
  });

  test("unsubscribing twice is harmless", () => {
    const store = createStore("map", { state: { selectedId: null } });
    const unsubscribe = store.subscribe(
      (state) => state.selectedId,
      () => {},
    );

    unsubscribe();
    assert.doesNotThrow(() => unsubscribe());
  });

  test("every subscriber sees the change from one action", () => {
    const store = createStore("map", {
      state: { selectedId: null },
      actions: { select: (_state, id) => ({ selectedId: id }) },
    });
    const seen = [];
    store.subscribe(
      (state) => state.selectedId,
      (next) => seen.push(["table", next]),
    );
    store.subscribe(
      (state) => state.selectedId,
      (next) => seen.push(["detail", next]),
    );

    store.actions.select(9);

    assert.deepEqual(seen, [
      ["table", 9],
      ["detail", 9],
    ]);
  });
});

describe("subscribe(listener)", () => {
  test("with one argument subscribes to the whole state", () => {
    const store = createStore("map", { state: { selectedId: null, zoom: 3 } });
    const calls = [];
    store.subscribe((next, prev) => calls.push([next, prev]));

    store.setState({ zoom: 4 });

    assert.deepEqual(calls, [[{ selectedId: null, zoom: 4 }, { selectedId: null, zoom: 3 }]]);
  });
});

describe("listener isolation", () => {
  test("a throwing listener does not prevent the other listeners from running", (t) => {
    const reported = [];
    t.mock.method(console, "error", (...args) => reported.push(args));
    const store = createStore("map", { state: { selectedId: null } });
    const calls = [];
    store.subscribe(
      (state) => state.selectedId,
      () => {
        throw new Error("boom");
      },
    );
    store.subscribe(
      (state) => state.selectedId,
      (next) => calls.push(next),
    );

    assert.doesNotThrow(() => store.setState({ selectedId: 1 }));

    assert.deepEqual(calls, [1]);
    assert.equal(reported.length, 1);
  });

  test("a subscriber removed by an earlier listener during dispatch is skipped; the rest still run", () => {
    const store = createStore("map", { state: { selectedId: null } });
    const calls = [];
    let unsubscribeSecond = () => {};
    store.subscribe(
      (state) => state.selectedId,
      () => unsubscribeSecond(),
    );
    unsubscribeSecond = store.subscribe(
      (state) => state.selectedId,
      (next) => calls.push(["second", next]),
    );
    store.subscribe(
      (state) => state.selectedId,
      (next) => calls.push(["third", next]),
    );

    store.setState({ selectedId: 1 });
    store.setState({ selectedId: 2 });

    assert.deepEqual(calls, [
      ["third", 1],
      ["third", 2],
    ]);
  });
});

describe("re-entrant updates", () => {
  test("a listener that sets state leaves every subscriber on the final value", () => {
    const store = createStore("map", { state: { selectedId: null, hoverId: null } });
    const seen = [];
    store.subscribe(
      (state) => state.selectedId,
      (next) => {
        if (next === 1) store.setState({ selectedId: 2 });
      },
    );
    store.subscribe(
      (state) => state.selectedId,
      (next, prev) => seen.push([next, prev]),
    );

    store.setState({ selectedId: 1 });

    assert.equal(store.getState().selectedId, 2);
    assert.deepEqual(seen.at(-1)[0], 2);
    assert.deepEqual(seen, [[2, null]]);
  });
});

function cartStore(actions = {}) {
  return createStore("cart", {
    state: { items: [], note: "" },
    actions: {
      addItem: { apply: (state, sku) => ({ items: [...state.items, sku] }), server: "add_item" },
      setNote: (_state, note) => ({ note }),
      ...actions,
    },
  });
}

const idOf = (store, index = 0) => store.pending()[index].id;
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

// Records the settlement of a promise without awaiting it.
function track(promise) {
  const outcome = { settled: false };
  promise.then(
    (value) => Object.assign(outcome, { settled: true, value }),
    (reason) => Object.assign(outcome, { settled: true, reason }),
  );
  return outcome;
}

describe("server actions", () => {
  test("apply optimistically and synchronously, notifying subscribers", () => {
    const cart = cartStore();
    const seen = [];
    cart.subscribe(
      (state) => state.items,
      (next) => seen.push(next),
    );

    cart.actions.addItem("tea");

    assert.deepEqual(cart.getState().items, ["tea"]);
    assert.deepEqual(seen, [["tea"]]);
  });

  test("record each call as a pending mutation of plain data with a unique id", () => {
    const cart = cartStore();

    cart.actions.addItem("tea");
    cart.actions.addItem("milk");
    const [first, second] = cart.pending();

    assert.deepEqual(cart.pending(), [
      { id: first.id, action: "addItem", server: "add_item", args: ["tea"], at: first.at },
      { id: second.id, action: "addItem", server: "add_item", args: ["milk"], at: second.at },
    ]);
    assert.ok(Number.isInteger(first.at) && first.at <= second.at);
    assert.equal(typeof first.id, "string");
    assert.notEqual(first.id, "");
    assert.notEqual(first.id, second.id);
    assert.deepEqual(JSON.parse(JSON.stringify(cart.pending())), cart.pending());
  });

  test("pending() returns copies that do not change the store", () => {
    const cart = cartStore();
    cart.actions.addItem("tea");

    const listed = cart.pending();
    listed[0].args.push("milk");
    listed.pop();

    assert.deepEqual(cart.pending()[0].args, ["tea"]);
  });

  test("return a promise that stays pending while no transport settles the mutation", async () => {
    const cart = cartStore();

    const outcome = track(cart.actions.addItem("tea"));
    await nextTurn();

    assert.equal(outcome.settled, false);
    assert.equal(cart.pending().length, 1);
  });

  test("onPending tells listeners about each new mutation once it is applied", () => {
    const cart = cartStore();
    const seen = [];
    const unsubscribe = cart.onPending((mutation) => seen.push([mutation, cart.getState().items]));

    cart.actions.addItem("tea");
    const [{ id, at }] = cart.pending();
    unsubscribe();
    cart.actions.addItem("milk");

    assert.deepEqual(seen, [[{ id, action: "addItem", server: "add_item", args: ["tea"], at }, ["tea"]]]);
  });

  test("an action without apply changes nothing until the server answers", () => {
    const cart = cartStore({ checkout: { server: "checkout" } });
    const calls = [];
    cart.subscribe((next) => calls.push(next));

    cart.actions.checkout();

    assert.deepEqual(calls, []);
    assert.deepEqual(cart.pending()[0].server, "checkout");
  });

  test("an apply that throws on the call throws to the caller and records nothing", () => {
    const cart = cartStore({
      broken: {
        apply: () => {
          throw new Error("bad apply");
        },
        server: "broken",
      },
    });

    assert.throws(() => cart.actions.broken(), /bad apply/);
    assert.deepEqual(cart.pending(), []);
    assert.deepEqual(cart.getState().items, []);
  });

  test("invalid action definitions throw when the store is created", () => {
    for (const action of [42, null, { server: "" }, { server: 1 }, { apply: () => {} }, { apply: 1, server: "x" }]) {
      resetStores();
      assert.throws(() => createStore("cart", { actions: { bad: action } }), TypeError);
    }
  });
});

describe("confirm", () => {
  test("resolves the promise, keeps the visible state and notifies nobody", async () => {
    const cart = cartStore();
    const promise = cart.actions.addItem("tea");
    const calls = [];
    cart.subscribe(
      (state) => state.items,
      (next) => calls.push(next),
    );
    cart.subscribe((next) => calls.push(next));
    const before = cart.getState();

    assert.equal(cart.confirm(idOf(cart)), true);

    assert.equal(await promise, undefined);
    assert.equal(cart.getState(), before);
    assert.deepEqual(calls, []);
    assert.deepEqual(cart.pending(), []);
  });

  test("folds the mutation into the confirmed state", () => {
    const cart = cartStore();
    cart.actions.addItem("tea");

    cart.confirm(idOf(cart));
    cart.setState({ note: "gift" });

    assert.deepEqual(cart.getState(), { items: ["tea"], note: "gift" });
    assert.deepEqual(cart.getInitialState(), { items: [], note: "" });
  });

  test("applies the server state on top of the folded mutation, so the server wins", () => {
    const cart = cartStore();
    cart.actions.addItem("tea");

    cart.confirm(idOf(cart), { items: ["tea", "sample"], total: 3 });

    assert.deepEqual(cart.getState(), { items: ["tea", "sample"], note: "", total: 3 });
  });

  test("a server state equal to the visible one notifies nobody", () => {
    const cart = cartStore();
    cart.actions.addItem("tea");
    const calls = [];
    cart.subscribe(
      (state) => state.items,
      (next) => calls.push(next),
    );

    cart.confirm(idOf(cart), { items: ["tea"] });

    assert.deepEqual(calls, []);
  });

  test("a mutation confirmed out of order joins the confirmed state, and older pending ones replay on it", () => {
    const cart = cartStore();
    cart.actions.addItem("tea");
    cart.actions.addItem("milk");

    cart.confirm(idOf(cart, 1));
    assert.deepEqual(cart.getState().items, ["milk", "tea"]);

    cart.reject(idOf(cart), "out_of_stock");
    assert.deepEqual(cart.getState().items, ["milk"]);
  });

  test("ignores an unknown or already settled id", () => {
    const cart = cartStore();
    cart.actions.addItem("tea");
    const id = idOf(cart);
    cart.confirm(id);
    const before = cart.getState();

    assert.equal(cart.confirm(id), false);
    assert.equal(cart.confirm("unknown"), false);
    assert.equal(cart.reject(id, "late"), false);
    assert.equal(cart.getState(), before);
  });
});

describe("reject", () => {
  test("rolls the mutation back and rejects its promise with the reason", async () => {
    const cart = cartStore();
    const promise = cart.actions.addItem("tea");

    assert.equal(cart.reject(idOf(cart), "out_of_stock"), true);

    assert.deepEqual(cart.getState().items, []);
    assert.deepEqual(cart.pending(), []);
    await assert.rejects(promise, (reason) => reason === "out_of_stock");
  });

  test("keeps later pending mutations applied, replayed on the state without it", () => {
    const cart = cartStore();
    cart.actions.addItem("tea");
    cart.actions.addItem("milk");

    cart.reject(idOf(cart), "out_of_stock");

    assert.deepEqual(cart.getState().items, ["milk"]);
    assert.deepEqual(
      cart.pending().map((mutation) => mutation.args),
      [["milk"]],
    );
  });

  test("onRejected receives the mutation and the reason", () => {
    const cart = cartStore();
    const rejected = [];
    const unsubscribe = cart.onRejected((rejection) => rejected.push([rejection, cart.getState().items]));
    cart.actions.addItem("tea");
    const id = idOf(cart);
    const { at } = cart.pending()[0];

    cart.reject(id, { code: "out_of_stock" });
    unsubscribe();
    cart.actions.addItem("milk");
    cart.reject(idOf(cart), "ignored");

    assert.deepEqual(rejected, [
      [{ id, action: "addItem", server: "add_item", args: ["tea"], at, reason: { code: "out_of_stock" } }, []],
    ]);
  });

  test("an ignored promise of a rejected action raises no unhandled rejection", async () => {
    const cart = cartStore();
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    try {
      cart.actions.addItem("tea");
      cart.reject(idOf(cart), "out_of_stock");
      await nextTurn();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    assert.deepEqual(unhandled, []);
  });
});

describe("pending mutations and the confirmed state", () => {
  test("setState writes the confirmed state, and pending mutations stay applied on top", () => {
    const cart = cartStore();
    cart.actions.addItem("tea");

    cart.setState({ items: ["milk"] });
    assert.deepEqual(cart.getState().items, ["milk", "tea"]);

    cart.reject(idOf(cart), "out_of_stock");
    assert.deepEqual(cart.getState().items, ["milk"]);
  });

  test("a client-only action sees the visible state and writes the confirmed state", () => {
    const cart = cartStore({ countItems: (state) => ({ count: state.items.length }) });
    cart.actions.addItem("tea");

    cart.actions.countItems();
    cart.reject(idOf(cart), "out_of_stock");

    assert.deepEqual(cart.getState(), { items: [], note: "", count: 1 });
  });

  test("a replay does not notify subscribers of keys whose content it left unchanged", () => {
    const cart = cartStore();
    cart.actions.addItem("tea");
    const calls = [];
    cart.subscribe(
      (state) => state.items,
      (next) => calls.push(next),
    );

    cart.actions.setNote("gift");

    assert.deepEqual(calls, []);
    assert.equal(cart.getState().note, "gift");
  });

  test("an apply that throws during a replay rejects that mutation only", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const store = createStore("stock", {
      state: { stock: 5 },
      actions: {
        take: {
          apply: (state, n) => {
            if (state.stock < n) throw new Error("not enough stock");
            return { stock: state.stock - n };
          },
          server: "take",
        },
      },
    });
    const rejected = [];
    store.onRejected((rejection) => rejected.push(rejection));
    store.actions.take(2);
    const second = store.actions.take(3);

    store.setState({ stock: 4 });

    assert.equal(store.getState().stock, 2);
    assert.deepEqual(
      store.pending().map((mutation) => mutation.args),
      [[2]],
    );
    assert.equal(rejected.length, 1);
    assert.deepEqual(rejected[0].args, [3]);
    assert.match(rejected[0].reason.message, /not enough stock/);
    await assert.rejects(second, /not enough stock/);
    assert.equal(errors.length, 1);
  });

  test("mutation ids stay unique without crypto.randomUUID", (t) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    const original = globalThis.crypto;
    t.after(() => Object.defineProperty(globalThis, "crypto", descriptor));

    for (const crypto of [{ getRandomValues: (array) => original.getRandomValues(array) }, undefined]) {
      Object.defineProperty(globalThis, "crypto", { value: crypto, configurable: true });
      resetStores();
      const cart = cartStore();

      cart.actions.addItem("tea");
      cart.actions.addItem("milk");
      const [first, second] = cart.pending().map((mutation) => mutation.id);

      assert.match(first, /^[0-9a-f-]{16,}$/);
      assert.notEqual(first, second);
    }
  });
});

describe("registry", () => {
  test("getStore returns a store created by name", () => {
    const store = createStore("map", { state: {} });

    assert.equal(getStore("map"), store);
  });

  test("getStore returns undefined for an unknown name", () => {
    assert.equal(getStore("missing"), undefined);
  });

  test("creating two stores with the same name throws", () => {
    createStore("map", { state: {} });

    assert.throws(() => createStore("map", { state: {} }), /already exists/);
  });

  test("resetStores clears the registry", () => {
    createStore("map", { state: {} });

    resetStores();

    assert.equal(getStore("map"), undefined);
    assert.doesNotThrow(() => createStore("map", { state: {} }));
  });

  test("requires a non-empty string name", () => {
    assert.throws(() => createStore("", {}), TypeError);
    assert.throws(() => createStore(undefined, {}), TypeError);
  });
});
