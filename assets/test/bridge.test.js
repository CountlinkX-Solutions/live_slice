import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createStore, getStore, removeStore, resetStores } from "../js/live_slice/store.js";
import { createLiveSliceHook, flushMirror, onBeforeElUpdated } from "../js/live_slice/bridge.js";
import { createMemoryStorage } from "../js/live_slice/storage.js";
import { FakeLiveView, createDom, deferred, jsonResponse, nextTurn, setOnline } from "./support/fake_live_view.js";
import { createFakeTabs } from "./support/fake_tabs.js";

beforeEach(() => resetStores());

// `actions: true` adds the `data-actions` marker that `LiveSlice.bridge/1`
// renders for a LiveView that declares server actions.
function bridgeElement(document, { store, mirror, actions = false, id = `${store}-store` } = {}) {
  const el = document.createElement("div");
  el.id = id;
  el.setAttribute("phx-hook", "LiveSlice");
  el.setAttribute("data-store", store);
  if (mirror !== undefined) {
    el.setAttribute("data-mirror", typeof mirror === "string" ? mirror : JSON.stringify(mirror));
  }
  if (actions) el.setAttribute("data-actions", "");
  document.body.appendChild(el);
  return el;
}

function mountBridge({
  store = "map",
  mirror,
  actions,
  id,
  fetch,
  allowUrl,
  window = createDom(),
  live = new FakeLiveView(),
} = {}) {
  const el = bridgeElement(window.document, { store, mirror, actions, id });
  const hook = live.mount(createLiveSliceHook({ fetch, allowUrl }), el);
  return { hook, live, window, document: window.document };
}

function mapStore(state = {}) {
  return createStore("map", {
    state: { selectedId: null, viewport: { zoom: 3 }, ...state },
    actions: {
      select: (_state, id) => ({ selectedId: id }),
      zoomTo: (state, zoom) => ({ viewport: { ...state.viewport, zoom } }),
    },
  });
}

describe("flushMirror", () => {
  test("pushes a key whose debounce is running at once, and the debounce does not push it again", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = mapStore();
    const { live } = mountBridge({ mirror: { viewport: { debounce: 300 } } });

    store.actions.zoomTo(4);
    assert.equal(flushMirror("map", "viewport"), true);
    assert.deepEqual(live.mirrored(), [{ store: "map", key: "viewport", value: { zoom: 4 } }]);

    t.mock.timers.tick(300);
    assert.equal(live.mirrored().length, 1);
  });

  test("without a key pushes every mirrored key the server does not hold, and says whether it pushed", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = mapStore();
    const { live } = mountBridge({ mirror: { viewport: { debounce: 300 }, selectedId: { debounce: 300 } } });

    assert.equal(flushMirror(store), false, "the server holds the initial values");
    store.actions.select(7);
    assert.equal(flushMirror(store), true);
    assert.deepEqual(live.mirrored(), [{ store: "map", key: "selectedId", value: 7 }]);
    assert.equal(flushMirror(store, "filters"), false, "a key that is not mirrored");
    assert.equal(flushMirror("nowhere"), false);
  });

  test("pushes nothing while disconnected: the value goes out on the reconnect", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = mapStore();
    const { live, hook } = mountBridge({ mirror: { selectedId: { debounce: 300 } } });

    hook.disconnected();
    store.actions.select(7);
    assert.equal(flushMirror(store, "selectedId"), false);
    assert.deepEqual(live.mirrored(), []);

    hook.reconnected();
    assert.deepEqual(live.mirrored(), [{ store: "map", key: "selectedId", value: 7 }]);
  });

  test("a destroyed bridge no longer pushes", () => {
    const store = mapStore();
    const { live, hook } = mountBridge({ mirror: { selectedId: { debounce: 300 } } });
    hook.destroyed();

    store.actions.select(7);
    assert.equal(flushMirror(store), false);
    assert.deepEqual(live.mirrored(), []);
  });
});

describe("mirror", () => {
  test("pushes a declared key once its debounce elapses, with the latest value", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = mapStore();
    const { live } = mountBridge({ mirror: { viewport: { debounce: 300 } } });

    store.actions.zoomTo(4);
    t.mock.timers.tick(200);
    store.actions.zoomTo(5);
    t.mock.timers.tick(299);
    assert.deepEqual(live.mirrored(), []);

    t.mock.timers.tick(1);
    assert.deepEqual(live.mirrored(), [{ store: "map", key: "viewport", value: { zoom: 5 } }]);
  });

  test("uses a fire-and-forget push so a failed push never rejects unhandled", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = mapStore();
    const { live } = mountBridge({ mirror: { selectedId: {} } });

    store.actions.select(1);
    t.mock.timers.tick(0);

    assert.equal(live.pushed[0].hasReplyCallback, true);
  });

  test("a debounce of 0 (the default) pushes on the next timer turn and coalesces synchronous changes", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = mapStore();
    const { live } = mountBridge({ mirror: { selectedId: {} } });

    store.actions.select(1);
    store.actions.select(2);
    assert.deepEqual(live.mirrored(), []);

    t.mock.timers.tick(0);
    assert.deepEqual(live.mirrored(), [{ store: "map", key: "selectedId", value: 2 }]);
  });

  test("never pushes keys that are not declared in data-mirror", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = mapStore();
    const { live } = mountBridge({ mirror: { viewport: { debounce: 10 } } });

    store.actions.select(1);
    t.mock.timers.tick(1000);

    assert.deepEqual(live.mirrored(), []);
  });

  test("debounces each key independently", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = mapStore();
    const { live } = mountBridge({ mirror: { viewport: { debounce: 300 }, selectedId: {} } });

    store.actions.zoomTo(6);
    store.actions.select(3);
    t.mock.timers.tick(0);
    assert.deepEqual(live.mirrored(), [{ store: "map", key: "selectedId", value: 3 }]);

    t.mock.timers.tick(300);
    assert.deepEqual(live.mirrored().at(-1), { store: "map", key: "viewport", value: { zoom: 6 } });
  });

  test("does not push a value that returned to what the server already has", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = mapStore({ selectedId: 1 });
    const { live } = mountBridge({ mirror: { selectedId: { debounce: 50 } } });

    store.actions.select(2);
    store.actions.select(1);
    t.mock.timers.tick(50);

    assert.deepEqual(live.mirrored(), []);
  });

  test("does not push a new array whose content equals the value last pushed", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = createStore("map", { state: { viewport: null } });
    const { live } = mountBridge({ mirror: { viewport: { debounce: 300 } } });

    store.setState({ viewport: [-10, 35, 5, 44] });
    t.mock.timers.tick(300);
    store.setState({ viewport: [-10, 35, 5, 44] });
    t.mock.timers.tick(300);

    assert.deepEqual(live.mirrored(), [{ store: "map", key: "viewport", value: [-10, 35, 5, 44] }]);
  });

  test("does not push a client copy of a value the server patched", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = mapStore();
    const { live } = mountBridge({ mirror: { viewport: {} } });

    live.pushEvent("live_slice:patch", { store: "map", state: { viewport: { zoom: 2, center: [1, 2] } } });
    store.setState({ viewport: { center: [1, 2], zoom: 2 } });
    t.mock.timers.tick(1000);

    assert.deepEqual(live.mirrored(), []);
  });

  test("a value replaced by an equal copy does not restart its debounce", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = mapStore();
    const { live } = mountBridge({ mirror: { viewport: { debounce: 300 } } });

    store.setState({ viewport: { zoom: 4 } });
    t.mock.timers.tick(200);
    store.setState({ viewport: { zoom: 4 } });
    t.mock.timers.tick(100);

    assert.deepEqual(live.mirrored(), [{ store: "map", key: "viewport", value: { zoom: 4 } }]);
  });

  test("an invalid data-mirror is reported and mirrors nothing, while patches still apply", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const store = mapStore();
    const { live } = mountBridge({ mirror: "{not json" });

    store.actions.select(1);
    t.mock.timers.tick(0);
    live.pushEvent("live_slice:patch", { store: "map", state: { selectedId: 9 } });

    assert.deepEqual(live.mirrored(), []);
    assert.equal(errors.length, 1);
    assert.equal(store.getState().selectedId, 9);
  });
});

describe("mirror on mount", () => {
  test("does not push anything while the store still holds its initial state", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    mapStore();
    const { live } = mountBridge({ mirror: { selectedId: {}, viewport: { debounce: 300 } } });

    t.mock.timers.tick(1000);

    assert.deepEqual(live.mirrored(), []);
  });

  test("pushes at once the mirrored keys whose value differs from the store's initial state", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    // The store outlives a live navigation, so a new LiveView can mount on top of changed state.
    const store = mapStore();
    store.actions.select(7);
    store.actions.zoomTo(9);
    const { live } = mountBridge({ mirror: { selectedId: { debounce: 300 } } });

    assert.deepEqual(live.mirrored(), [{ store: "map", key: "selectedId", value: 7 }]);

    t.mock.timers.tick(1000);
    assert.equal(live.mirrored().length, 1);
  });

  test("does not push a key that holds a copy of its initial value", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = mapStore();
    store.setState({ viewport: { zoom: 3 } });
    const { live } = mountBridge({ mirror: { viewport: {} } });

    t.mock.timers.tick(1000);

    assert.deepEqual(live.mirrored(), []);
  });
});

describe("reconnected", () => {
  test("re-pushes every mirrored key at once, including values the server was believed to hold", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    mapStore();
    const { live, hook } = mountBridge({ mirror: { selectedId: {}, viewport: { debounce: 300 } } });
    live.pushEvent("live_slice:patch", { store: "map", state: { selectedId: 5 } });

    hook.reconnected();

    assert.deepEqual(live.mirrored(), [
      { store: "map", key: "selectedId", value: 5 },
      { store: "map", key: "viewport", value: { zoom: 3 } },
    ]);
  });

  test("replaces a pending debounced push, so the latest value is sent once", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = mapStore();
    const { live, hook } = mountBridge({ mirror: { viewport: { debounce: 300 } } });

    store.actions.zoomTo(4);
    hook.reconnected();
    t.mock.timers.tick(1000);

    assert.deepEqual(live.mirrored(), [{ store: "map", key: "viewport", value: { zoom: 4 } }]);
  });

  test("keeps the echo guard: a value re-pushed on reconnect is not pushed again", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = mapStore();
    const { live, hook } = mountBridge({ mirror: { selectedId: {} } });

    hook.reconnected();
    store.actions.select(2);
    store.actions.select(null);
    t.mock.timers.tick(0);

    assert.deepEqual(live.mirrored(), [{ store: "map", key: "selectedId", value: null }]);
  });

  test("is harmless on a bridge whose store was unknown or that was destroyed", (t) => {
    t.mock.method(console, "error", () => {});
    const { hook: unknown } = mountBridge({ store: "missing" });
    mapStore();
    const { hook: destroyed, live } = mountBridge({ mirror: { selectedId: {} } });
    destroyed.destroyed();

    assert.doesNotThrow(() => unknown.reconnected());
    assert.doesNotThrow(() => destroyed.reconnected());
    assert.deepEqual(live.mirrored(), []);
  });
});

describe("patch", () => {
  test("merges the patched state into the matching store", () => {
    const store = mapStore();
    const { live } = mountBridge();

    live.pushEvent("live_slice:patch", { store: "map", state: { selectedId: 7 } });

    assert.deepEqual(store.getState(), { selectedId: 7, viewport: { zoom: 3 } });
  });

  test("ignores a patch addressed to another store, since push_event reaches every hook", () => {
    const map = mapStore();
    const table = createStore("table", { state: { page: 1 } });
    const window = createDom();
    const live = new FakeLiveView();
    mountBridge({ store: "map", window, live });
    mountBridge({ store: "table", window, live });

    live.pushEvent("live_slice:patch", { store: "table", state: { page: 2 } });

    assert.equal(table.getState().page, 2);
    assert.deepEqual(map.getState(), { selectedId: null, viewport: { zoom: 3 } });
  });

  test("does not echo a patched value of a mirrored key back to the server", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    mapStore();
    const { live } = mountBridge({ mirror: { selectedId: {} } });

    live.pushEvent("live_slice:patch", { store: "map", state: { selectedId: 5 } });
    t.mock.timers.tick(1000);

    assert.deepEqual(live.mirrored(), []);
  });

  test("a pending client change overwritten by a patch is not pushed", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = mapStore();
    const { live } = mountBridge({ mirror: { viewport: { debounce: 300 } } });

    store.actions.zoomTo(8);
    live.pushEvent("live_slice:patch", { store: "map", state: { viewport: { zoom: 2 } } });
    t.mock.timers.tick(1000);

    assert.deepEqual(live.mirrored(), []);
    assert.deepEqual(store.getState().viewport, { zoom: 2 });
  });

  test("a client change made by a listener reacting to a patch is still mirrored", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = mapStore();
    store.subscribe(
      (state) => state.selectedId,
      () => store.actions.zoomTo(12),
    );
    const { live } = mountBridge({ mirror: { selectedId: {}, viewport: {} } });

    live.pushEvent("live_slice:patch", { store: "map", state: { selectedId: 4 } });
    t.mock.timers.tick(0);

    assert.deepEqual(live.mirrored(), [{ store: "map", key: "viewport", value: { zoom: 12 } }]);
  });

  test("ignores a malformed patch payload", () => {
    const store = mapStore();
    const { live } = mountBridge();

    assert.doesNotThrow(() => live.pushEvent("live_slice:patch", { store: "map", state: null }));
    assert.doesNotThrow(() => live.pushEvent("live_slice:patch", undefined));
    assert.equal(store.getState().selectedId, null);
  });
});

describe("invalidate", () => {
  test("fetches the URL and stores the parsed JSON under the key", async () => {
    const store = createStore("map", { state: { features: [] } });
    const requested = [];
    const fetch = async (url, options) => {
      requested.push({ url, accept: options.headers.accept });
      return jsonResponse([{ id: 1 }]);
    };
    const { live } = mountBridge({ fetch });

    await Promise.all(
      live.pushEvent("live_slice:invalidate", { store: "map", key: "features", url: "/features?v=2" }),
    );

    assert.deepEqual(requested, [{ url: "/features?v=2", accept: "application/json" }]);
    assert.deepEqual(store.getState().features, [{ id: 1 }]);
  });

  test("ignores an invalidate addressed to another store", async () => {
    createStore("map", { state: { features: [] } });
    let calls = 0;
    const { live } = mountBridge({ fetch: async () => (calls++, jsonResponse([])) });

    await Promise.all(live.pushEvent("live_slice:invalidate", { store: "other", key: "features", url: "/x" }));

    assert.equal(calls, 0);
  });

  test("discards an older response when a newer invalidate for the same key arrived, and aborts it", async () => {
    const store = createStore("map", { state: { features: [] } });
    const responses = { "/v1": deferred(), "/v2": deferred() };
    const signals = {};
    const fetch = (url, { signal }) => {
      signals[url] = signal;
      return responses[url].promise;
    };
    const { live } = mountBridge({ fetch });

    const [first] = live.pushEvent("live_slice:invalidate", { store: "map", key: "features", url: "/v1" });
    const [second] = live.pushEvent("live_slice:invalidate", { store: "map", key: "features", url: "/v2" });
    responses["/v2"].resolve(jsonResponse(["new"]));
    await second;
    responses["/v1"].resolve(jsonResponse(["old"]));
    await first;

    assert.deepEqual(store.getState().features, ["new"]);
    assert.equal(signals["/v1"].aborted, true);
    assert.equal(signals["/v2"].aborted, false);
  });

  test("a failed fetch sets nothing and is reported through console.error", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const store = createStore("map", { state: { features: ["kept"] } });
    const fetch = async () => {
      throw new TypeError("network down");
    };
    const { live } = mountBridge({ fetch });

    await assert.doesNotReject(
      Promise.all(live.pushEvent("live_slice:invalidate", { store: "map", key: "features", url: "/f" })),
    );

    assert.deepEqual(store.getState().features, ["kept"]);
    assert.equal(errors.length, 1);
  });

  test("a non-2xx response sets nothing and is reported", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const store = createStore("map", { state: { features: ["kept"] } });
    const { live } = mountBridge({ fetch: async () => jsonResponse({ error: "nope" }, { status: 500 }) });

    await Promise.all(live.pushEvent("live_slice:invalidate", { store: "map", key: "features", url: "/f" }));

    assert.deepEqual(store.getState().features, ["kept"]);
    assert.equal(errors.length, 1);
  });

  test("data loaded for a mirrored key is not echoed back to the server", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    createStore("map", { state: { features: [] } });
    const { live } = mountBridge({ mirror: { features: {} }, fetch: async () => jsonResponse([1, 2]) });

    await Promise.all(live.pushEvent("live_slice:invalidate", { store: "map", key: "features", url: "/f" }));
    t.mock.timers.tick(1000);

    assert.deepEqual(live.mirrored(), []);
  });

  test("a response that arrives after the hook was destroyed is ignored", async () => {
    const store = createStore("map", { state: { features: [] } });
    const response = deferred();
    const { live, hook } = mountBridge({ fetch: () => response.promise });

    const [pending] = live.pushEvent("live_slice:invalidate", { store: "map", key: "features", url: "/f" });
    hook.destroyed();
    response.resolve(jsonResponse(["late"]));
    await pending;

    assert.deepEqual(store.getState().features, []);
  });

  describe("allowed URLs", () => {
    const invalidate = (live, url) =>
      Promise.all(live.pushEvent("live_slice:invalidate", { store: "map", key: "features", url }));

    test("fetches http(s) URLs of the page's origin, relative or absolute", async () => {
      createStore("map", { state: { features: [] } });
      const requested = [];
      const { live } = mountBridge({ fetch: async (url) => (requested.push(url), jsonResponse([])) });

      await invalidate(live, "/api/features");
      await invalidate(live, "features?page=2");
      await invalidate(live, "https://app.example/api/features");

      assert.deepEqual(requested, ["/api/features", "features?page=2", "https://app.example/api/features"]);
    });

    test("refuses other origins and schemes by default, reports them and changes nothing", async (t) => {
      const errors = [];
      t.mock.method(console, "error", (...args) => errors.push(args.join(" ")));
      const store = createStore("map", { state: { features: ["kept"] } });
      const requested = [];
      const { live } = mountBridge({ fetch: async (url) => (requested.push(url), jsonResponse(["changed"])) });

      for (const url of [
        "https://evil.example/data.json",
        "//evil.example/data.json",
        "http://app.example/api/features",
        "data:application/json,[1]",
        "javascript:alert(1)",
        "http://[::1",
      ]) {
        await invalidate(live, url);
      }

      assert.deepEqual(requested, []);
      assert.deepEqual(store.getState().features, ["kept"]);
      assert.equal(errors.length, 6);
      assert.match(errors[0], /evil\.example/);
    });

    test("allowUrl must be a function", () => {
      assert.throws(() => createLiveSliceHook({ allowUrl: ["https://tiles.example"] }), TypeError);
    });

    test("fetches another URL when allowUrl accepts it; allowUrl gets the resolved URL", async (t) => {
      const errors = [];
      t.mock.method(console, "error", (...args) => errors.push(args.join(" ")));
      const store = createStore("map", { state: { features: [] } });
      const seen = [];
      const allowUrl = (url) => {
        seen.push(url.href);
        return url.origin === "https://tiles.example";
      };
      const requested = [];
      const { live } = mountBridge({ allowUrl, fetch: async (url) => (requested.push(url), jsonResponse([1])) });

      await invalidate(live, "/same-origin");
      await invalidate(live, "https://tiles.example/features.json");
      await invalidate(live, "https://other.example/features.json");

      assert.deepEqual(seen, ["https://tiles.example/features.json", "https://other.example/features.json"]);
      assert.deepEqual(requested, ["/same-origin", "https://tiles.example/features.json"]);
      assert.deepEqual(store.getState().features, [1]);
      assert.equal(errors.length, 1);
    });
  });
});

describe("server actions", () => {
  const cartStore = () =>
    createStore("cart", {
      state: { items: [], note: "" },
      actions: {
        addItem: { apply: (state, sku) => ({ items: [...state.items, sku] }), server: "add_item" },
      },
    });

  const settled = (promise) => {
    const outcome = { done: false };
    promise.then(
      (value) => Object.assign(outcome, { done: true, value }),
      (reason) => Object.assign(outcome, { done: true, reason }),
    );
    return outcome;
  };

  test("pushes each new pending mutation as live_slice:action and waits for the reply", () => {
    const cart = cartStore();
    const { live } = mountBridge({ store: "cart", actions: true });

    cart.actions.addItem("tea");
    const [{ id }] = cart.pending();

    assert.deepEqual(
      live.actions().map(({ payload, hasReplyCallback }) => [payload, hasReplyCallback]),
      [[{ store: "cart", action: "add_item", args: ["tea"], id, attempt: 1 }, false]],
    );
  });

  test("confirms the mutation when the server replies ok", async () => {
    const cart = cartStore();
    const { live } = mountBridge({ store: "cart", actions: true });
    const outcome = settled(cart.actions.addItem("tea"));

    live.actions()[0].respond({ ok: true });
    await nextTurn();

    assert.deepEqual(outcome, { done: true, value: undefined });
    assert.deepEqual(cart.pending(), []);
    assert.deepEqual(cart.getState().items, ["tea"]);
  });

  test("applies the state the server replies with, which wins over the optimistic one", async () => {
    const cart = cartStore();
    const { live } = mountBridge({ store: "cart", actions: true });
    cart.actions.addItem("tea");

    live.actions()[0].respond({ ok: true, state: { items: ["tea", "sample"] } });
    await nextTurn();

    assert.deepEqual(cart.getState().items, ["tea", "sample"]);
  });

  test("rolls the mutation back when the server replies ok: false", async () => {
    const cart = cartStore();
    const { live } = mountBridge({ store: "cart", actions: true });
    const outcome = settled(cart.actions.addItem("tea"));

    live.actions()[0].respond({ ok: false, reason: "out_of_stock" });
    await nextTurn();

    assert.deepEqual(outcome, { done: true, reason: "out_of_stock" });
    assert.deepEqual(cart.getState().items, []);
  });

  test("an unexpected reply rejects the mutation and is reported", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const cart = cartStore();
    const { live } = mountBridge({ store: "cart", actions: true });
    const outcome = settled(cart.actions.addItem("tea"));

    live.actions()[0].respond(undefined);
    await nextTurn();

    assert.deepEqual(outcome, { done: true, reason: "invalid_reply" });
    assert.equal(errors.length, 1);
  });

  test("a failed push leaves the mutation pending and its promise unsettled", async () => {
    const cart = cartStore();
    const { live } = mountBridge({ store: "cart", actions: true });
    const outcome = settled(cart.actions.addItem("tea"));

    live.actions()[0].fail(new Error("unable to push hook event. LiveView not connected"));
    await nextTurn();

    assert.equal(outcome.done, false);
    assert.equal(cart.pending().length, 1);
    assert.deepEqual(cart.getState().items, ["tea"]);
  });

  test("pushes the mutations already pending when the bridge mounts, in order, one at a time", async () => {
    const cart = cartStore();
    cart.actions.addItem("tea");
    cart.actions.addItem("milk");

    const { live } = mountBridge({ store: "cart", actions: true });
    assert.deepEqual(
      live.actions().map(({ payload }) => payload.args),
      [["tea"]],
    );

    live.actions()[0].respond({ ok: true });
    await nextTurn();
    assert.deepEqual(
      live.actions().map(({ payload }) => payload.args),
      [["tea"], ["milk"]],
    );
  });

  test("a patch applies to the confirmed state, and pending mutations stay applied on top", async () => {
    const cart = cartStore();
    const { live } = mountBridge({ store: "cart", actions: true });
    cart.actions.addItem("tea");

    live.pushEvent("live_slice:patch", { store: "cart", state: { items: ["milk"] } });
    assert.deepEqual(cart.getState().items, ["milk", "tea"]);

    live.actions()[0].respond({ ok: false, reason: "out_of_stock" });
    await nextTurn();
    assert.deepEqual(cart.getState().items, ["milk"]);
  });

  test("invalidated data applies to the confirmed state, and pending mutations stay applied on top", async () => {
    const cart = cartStore();
    const { live } = mountBridge({ store: "cart", actions: true, fetch: async () => jsonResponse(["milk"]) });
    cart.actions.addItem("tea");

    await Promise.all(live.pushEvent("live_slice:invalidate", { store: "cart", key: "items", url: "/cart" }));

    assert.deepEqual(cart.getState().items, ["milk", "tea"]);
  });

  test("a server state confirmed for a mirrored key is not echoed back", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const cart = cartStore();
    const { live } = mountBridge({ store: "cart", actions: true, mirror: { note: {} } });
    cart.actions.addItem("tea");

    live.actions()[0].respond({ ok: true, state: { note: "1 item" } });
    await nextTurn();
    t.mock.timers.tick(1000);

    assert.equal(cart.getState().note, "1 item");
    assert.deepEqual(live.mirrored(), []);
  });

  test("a bridge without data-actions never sends server actions, so it cannot refuse them", async () => {
    const cart = cartStore();
    const window = createDom();
    const sender = mountBridge({ store: "cart", actions: true, id: "a", window });
    const bindingsOnly = mountBridge({ store: "cart", id: "b", window });
    const settledEvents = [];
    cart.onSettled(({ status, reason }) => settledEvents.push([status, reason]));

    cart.actions.addItem("tea");
    const [{ id }] = cart.pending();

    assert.equal(bindingsOnly.live.actions().length, 0);
    assert.equal(sender.live.actions().length, 1);
    assert.equal(cart.attempts(id), 1);

    sender.live.actions()[0].respond({ ok: true });
    await nextTurn();
    assert.deepEqual(settledEvents, [["confirmed", undefined]]);
    assert.deepEqual(cart.getState().items, ["tea"]);
  });

  test("a second bridge sending the same store's actions on one page reports it and waits for the first", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args.join(" ")));
    const cart = cartStore();
    const window = createDom();
    const first = mountBridge({ store: "cart", actions: true, id: "first", window });
    const second = mountBridge({ store: "cart", actions: true, id: "second", window });

    cart.actions.addItem("tea");

    assert.equal(first.live.actions().length, 1);
    assert.equal(second.live.actions().length, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /#second/);
    assert.match(errors[0], /#first/);

    first.hook.destroyed();
    assert.deepEqual(
      second.live.actions().map(({ payload }) => [payload.args[0], payload.attempt]),
      [["tea", 2]],
    );
  });

  test("stops pushing new mutations once destroyed, but still settles replies already on the way", async () => {
    const cart = cartStore();
    const { live, hook } = mountBridge({ store: "cart", actions: true });
    cart.actions.addItem("tea");

    hook.destroyed();
    cart.actions.addItem("milk");
    live.actions()[0].respond({ ok: true });
    await nextTurn();

    assert.equal(live.actions().length, 1);
    assert.deepEqual(
      cart.pending().map(({ args }) => args),
      [["milk"]],
    );
  });
});

describe("offline queue", () => {
  const todoStore = (options = {}) =>
    createStore("todos", {
      state: { todos: [], filter: "all" },
      actions: {
        add: { apply: (state, title) => ({ todos: [...state.todos, title] }), server: "add" },
        setFilter: (_state, filter) => ({ filter }),
      },
      ...options,
    });

  const mountTodos = (options) => mountBridge({ store: "todos", actions: true, ...options });
  const sent = (live) => live.actions().map(({ payload }) => payload.args[0]);
  const lastPush = (live) => live.actions().at(-1);
  const LOST = new Error("unable to push hook event. LiveView not connected");

  test("holds actions while disconnected and sends them in order after reconnecting, one at a time", async () => {
    const store = todoStore();
    const { live, hook } = mountTodos();

    hook.disconnected();
    store.actions.add("tea");
    store.actions.add("milk");
    assert.deepEqual(sent(live), []);
    assert.deepEqual(store.getState().todos, ["tea", "milk"]);

    hook.reconnected();
    assert.deepEqual(sent(live), ["tea"]);

    lastPush(live).respond({ ok: true });
    await nextTurn();
    assert.deepEqual(sent(live), ["tea", "milk"]);

    lastPush(live).respond({ ok: true });
    await nextTurn();
    assert.deepEqual(store.pending(), []);
    assert.equal(live.actions().length, 2);
  });

  test("actions called while the queue drains join its end", async () => {
    const store = todoStore();
    const { live } = mountTodos();

    store.actions.add("tea");
    store.actions.add("milk");
    lastPush(live).respond({ ok: true });
    store.actions.add("bread");
    await nextTurn();
    lastPush(live).respond({ ok: true });
    await nextTurn();

    assert.deepEqual(sent(live), ["tea", "milk", "bread"]);
  });

  test("a failed push keeps the mutation pending and stops the queue until the next reconnect", async () => {
    const store = todoStore();
    const { live, hook } = mountTodos();
    store.actions.add("tea");
    const [{ id }] = store.pending();

    lastPush(live).fail(LOST);
    await nextTurn();
    store.actions.add("milk");
    assert.deepEqual(sent(live), ["tea"]);

    hook.disconnected();
    hook.reconnected();
    assert.deepEqual(
      live.actions().map(({ payload }) => [payload.args[0], payload.id, payload.attempt]),
      [
        ["tea", id, 1],
        ["tea", id, 2],
      ],
    );
  });

  test("a disconnect while waiting for a reply counts as a failed attempt; the abandoned push is ignored", async () => {
    const store = todoStore();
    const { live, hook } = mountTodos();
    store.actions.add("tea");
    const abandoned = lastPush(live);

    hook.disconnected();
    hook.reconnected();
    abandoned.fail(new Error("push timeout"));
    await nextTurn();

    assert.deepEqual(
      live.actions().map(({ payload }) => payload.attempt),
      [1, 2],
    );
    lastPush(live).respond({ ok: true });
    await nextTurn();
    assert.deepEqual(store.pending(), []);
  });

  test("a late reply to an abandoned push still settles its mutation, and the retry's reply is ignored", async () => {
    const store = todoStore();
    const { live, hook } = mountTodos();
    store.actions.add("tea");
    store.actions.add("milk");
    const abandoned = lastPush(live);

    hook.disconnected();
    hook.reconnected();
    const retry = lastPush(live);
    abandoned.respond({ ok: true });
    await nextTurn();
    assert.deepEqual(sent(live), ["tea", "tea"]);

    retry.respond({ ok: true });
    await nextTurn();
    assert.deepEqual(sent(live), ["tea", "tea", "milk"]);
  });

  test("with keepFailed: false, after maxAttempts failed pushes the mutation is rejected with push_failed and the rest goes on", async () => {
    const store = todoStore({ keepFailed: false });
    const rejected = [];
    store.onRejected(({ args, reason }) => rejected.push([args[0], reason]));
    const { live, hook } = mountTodos();
    const outcome = store.actions.add("tea"); // attempt 1
    store.actions.add("milk");

    hook.disconnected(); // attempt 1 failed
    hook.reconnected(); // attempt 2
    hook.disconnected();
    hook.reconnected(); // attempt 3
    assert.deepEqual(rejected, []);

    hook.disconnected(); // attempt 3 failed: no attempt left
    assert.deepEqual(rejected, [["tea", "push_failed"]]);
    await assert.rejects(outcome, (reason) => reason === "push_failed");
    assert.deepEqual(store.getState().todos, ["milk"]);

    hook.reconnected();
    assert.deepEqual(sent(live), ["tea", "tea", "tea", "milk"]);
  });

  test("maxAttempts is set per store", async () => {
    const store = todoStore({ maxAttempts: 1, keepFailed: false });
    const { live } = mountTodos();
    const outcome = store.actions.add("tea");

    lastPush(live).fail(LOST);

    await assert.rejects(outcome, (reason) => reason === "push_failed");
    assert.deepEqual(store.pending(), []);
  });

  test("a server rejection rolls back only that mutation and the queue goes on", async () => {
    const store = todoStore();
    const { live, hook } = mountTodos();
    hook.disconnected();
    store.actions.add("tea");
    store.actions.add("tea");
    store.actions.add("milk");

    hook.reconnected();
    lastPush(live).respond({ ok: true });
    await nextTurn();
    lastPush(live).respond({ ok: false, reason: "duplicate" });
    await nextTurn();

    assert.deepEqual(store.getState().todos, ["tea", "milk"]);
    assert.deepEqual(sent(live), ["tea", "tea", "milk"]);
  });

  test("on reconnect, mirrored keys are pushed before the queued actions", () => {
    const store = todoStore();
    const { live, hook } = mountTodos({ mirror: { filter: { debounce: 300 } } });

    hook.disconnected();
    store.actions.setFilter("done");
    store.actions.add("tea");
    hook.reconnected();

    assert.deepEqual(
      live.pushed.map(({ event }) => event),
      ["live_slice:mirror", "live_slice:action"],
    );
  });

  test("mirror pushes are skipped while disconnected", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = todoStore();
    const { live, hook } = mountTodos({ mirror: { filter: {} } });

    hook.disconnected();
    store.actions.setFilter("done");
    t.mock.timers.tick(0);
    assert.deepEqual(live.mirrored(), []);

    hook.reconnected();
    assert.deepEqual(live.mirrored(), [{ store: "todos", key: "filter", value: "done" }]);
  });

  test("after a reload, persisted mutations are sent with the same ids and the next attempt number", async () => {
    const storage = createMemoryStorage();
    await storage.set("todos", {
      version: 1,
      state: { todos: [] },
      pending: [{ id: "m1", action: "add", args: ["tea"], attempts: 1 }],
    });
    const store = todoStore({ persist: { keys: ["todos"], storage } });
    const { live } = mountTodos();

    await store.ready;
    await nextTurn();

    assert.deepEqual(
      live.actions().map(({ payload }) => payload),
      [{ store: "todos", action: "add", args: ["tea"], id: "m1", attempt: 2 }],
    );
  });

  test("with keepFailed: false, a persisted mutation that used up its attempts is rejected instead of being sent again", async () => {
    const storage = createMemoryStorage();
    await storage.set("todos", {
      version: 1,
      state: { todos: [] },
      pending: [
        { id: "m1", action: "add", args: ["tea"], attempts: 3 },
        { id: "m2", action: "add", args: ["milk"], attempts: 0 },
      ],
    });
    const store = todoStore({ keepFailed: false, persist: { keys: ["todos"], storage } });
    const settled = [];
    store.onSettled(({ id, status, reason }) => settled.push([id, status, reason]));
    const { live } = mountTodos();

    await store.ready;
    await nextTurn();

    assert.deepEqual(settled, [["m1", "rejected", "push_failed"]]);
    assert.deepEqual(
      live.actions().map(({ payload }) => payload.id),
      ["m2"],
    );
  });

  test("sends nothing while the browser reports being offline, and goes on once it is back online", async () => {
    const store = todoStore();
    const window = createDom();
    setOnline(window, false);
    const { live } = mountTodos({ window });

    store.actions.add("tea");
    store.actions.add("milk");
    assert.deepEqual(sent(live), []);

    setOnline(window, true);
    assert.deepEqual(sent(live), ["tea"]);
    assert.equal(lastPush(live).payload.attempt, 1);
  });

  test("going back online sends nothing while the LiveView is disconnected; the reconnect does", async () => {
    const store = todoStore();
    const window = createDom();
    const { live, hook } = mountTodos({ window });
    setOnline(window, false);
    hook.disconnected();
    store.actions.add("tea");

    setOnline(window, true);
    assert.deepEqual(sent(live), []);

    hook.reconnected();
    assert.deepEqual(sent(live), ["tea"]);
  });

  test("a reconnect while the browser is offline sends nothing yet", async () => {
    const store = todoStore();
    const window = createDom();
    const { live, hook } = mountTodos({ window });
    hook.disconnected();
    store.actions.add("tea");
    setOnline(window, false);

    hook.reconnected();
    assert.deepEqual(sent(live), []);

    setOnline(window, true);
    assert.deepEqual(sent(live), ["tea"]);
  });

  test("mirror pushes wait while the browser is offline and go out once it is back online", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = todoStore();
    const window = createDom();
    const { live } = mountTodos({ window, mirror: { filter: {} } });
    setOnline(window, false);

    store.actions.setFilter("done");
    t.mock.timers.tick(0);
    assert.deepEqual(live.mirrored(), []);

    setOnline(window, true);
    assert.deepEqual(live.mirrored(), [{ store: "todos", key: "filter", value: "done" }]);
  });

  test("after a reconnect while offline, every mirrored key goes out once back online, then the actions", () => {
    const store = todoStore();
    const window = createDom();
    const { live, hook } = mountTodos({ window, mirror: { filter: {} } });
    hook.disconnected();
    store.actions.add("tea");
    setOnline(window, false);
    hook.reconnected();
    assert.deepEqual(live.pushed, []);

    setOnline(window, true);
    assert.deepEqual(
      live.pushed.map(({ event, payload }) => [event, payload.key ?? payload.args[0]]),
      [
        ["live_slice:mirror", "filter"],
        ["live_slice:action", "tea"],
      ],
    );
  });

  test("a destroyed bridge ignores the online event", async () => {
    const store = todoStore();
    const window = createDom();
    setOnline(window, false);
    const { live, hook } = mountTodos({ window });
    store.actions.add("tea");

    hook.destroyed();
    setOnline(window, true);

    assert.deepEqual(sent(live), []);
  });

  test("a destroyed bridge stops the queue", async () => {
    const store = todoStore();
    const { live, hook } = mountTodos();
    hook.disconnected();
    store.actions.add("tea");

    hook.destroyed();
    hook.reconnected();

    assert.deepEqual(live.actions(), []);
    assert.equal(store.pending().length, 1);
  });
});

describe("conflicts", () => {
  const versionOf = (state, id) => state.tasks.find((task) => task.id === id)?.version ?? null;
  const serverTasks = (title, version) => ({ tasks: [{ id: "a", title, version }] });
  const taskStore = ({ onConflict, record, tasks = [{ id: "a", title: "Tea", version: 1 }] } = {}) =>
    createStore("tasks", {
      state: { tasks, note: "" },
      actions: {
        rename: {
          apply: (state, id, title) => ({
            tasks: state.tasks.map((task) => (task.id === id ? { ...task, title } : task)),
          }),
          server: "rename",
          base: (state, id) => versionOf(state, id),
          record,
          onConflict,
        },
        add: { apply: (state, id, title) => ({ tasks: [...state.tasks, { id, title }] }), server: "add" },
      },
    });
  const mountTasks = (options) => mountBridge({ store: "tasks", actions: true, ...options });
  const lastPush = (live) => live.actions().at(-1);
  const pushed = (live) => live.actions().map(({ payload: { args, base, attempt } }) => [args[1], base, attempt]);

  test("sends the base of an action that declares one with the action", () => {
    const store = taskStore();
    const { live } = mountTasks();

    store.actions.rename("a", "Green tea");
    const [{ id }] = store.pending();

    assert.deepEqual(lastPush(live).payload, {
      store: "tasks",
      action: "rename",
      args: ["a", "Green tea"],
      id,
      attempt: 1,
      base: 1,
    });
  });

  test("a conflict reply rolls the mutation back, applies the server's state and lets the queue go on", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = taskStore();
    const { live } = mountTasks({ mirror: { note: {} } });
    const promise = store.actions.rename("a", "Green tea");
    store.actions.add("b", "Milk");

    const state = { ...serverTasks("Black tea", 2), note: "x" };
    lastPush(live).respond({ ok: false, conflict: true, reason: "stale", state });
    await nextTurn();
    t.mock.timers.tick(0);

    await assert.rejects(promise, (error) => error.conflict === true && error.reason === "stale");
    assert.deepEqual(
      store.getState().tasks.map(({ title }) => title),
      ["Black tea", "Milk"],
    );
    assert.deepEqual(
      live.actions().map(({ payload }) => payload.action),
      ["rename", "add"],
    );
    // Server values are not echoed back through the mirror.
    assert.deepEqual(live.mirrored(), []);
  });

  test("a resubmission goes out next, with a new id, the new base and attempt 1", async () => {
    const store = taskStore({ onConflict: ({ args }) => ({ args }) });
    const { live } = mountTasks();
    store.actions.rename("a", "Green tea");
    const first = lastPush(live).payload;

    lastPush(live).respond({ ok: false, conflict: true, state: serverTasks("Black tea", 2) });
    await nextTurn();

    const second = lastPush(live).payload;
    assert.notEqual(second.id, first.id);
    assert.deepEqual(pushed(live), [
      ["Green tea", 1, 1],
      ["Green tea", 2, 1],
    ]);
  });

  test("the second of two quick edits goes out with the base the first one's reply moved to", async () => {
    const store = taskStore();
    const { live } = mountTasks();
    store.actions.rename("a", "Green tea");
    store.actions.rename("a", "Black tea");

    lastPush(live).respond({ ok: true, state: serverTasks("Green tea", 2) });
    await nextTurn();

    assert.deepEqual(pushed(live), [
      ["Green tea", 1, 1],
      ["Black tea", 2, 1],
    ]);
  });

  test("after a lost reply and the reconnect's mount patch, the second edit goes out on the first's version", async () => {
    const store = taskStore({ record: (id) => id });
    const { live, hook } = mountTasks();
    store.actions.rename("a", "Green tea");
    store.actions.rename("a", "Black tea");
    const abandoned = lastPush(live);

    // The server applies the first rename (version 2); the connection drops before the reply.
    hook.disconnected();
    abandoned.fail(new Error("push timeout"));
    hook.reconnected();
    // The new LiveView's mount patches what the server holds, the first rename included.
    live.pushEvent("live_slice:patch", { store: "tasks", state: serverTasks("Green tea", 2) });
    // The server knows the resent call's id and answers it as the first time.
    lastPush(live).respond({ ok: true, state: serverTasks("Green tea", 2) });
    await nextTurn();

    assert.deepEqual(pushed(live), [
      ["Green tea", 1, 1],
      ["Green tea", 1, 2],
      ["Black tea", 2, 1],
    ]);
  });

  test("after a lost reply, an edit of another task at the same version goes out on its own version", async () => {
    const tasks = [
      { id: "a", title: "Tea", version: 1 },
      { id: "b", title: "Milk", version: 1 },
    ];
    const store = taskStore({ record: (id) => id, tasks });
    const { live, hook } = mountTasks();
    store.actions.rename("a", "Green tea");
    store.actions.rename("b", "Oat milk");
    const abandoned = lastPush(live);

    hook.disconnected();
    abandoned.fail(new Error("push timeout"));
    hook.reconnected();
    // The mount patch holds the first rename, and another user's rename of task b.
    const server = {
      tasks: [
        { id: "a", title: "Green tea", version: 2 },
        { id: "b", title: "Soy milk", version: 2 },
      ],
    };
    live.pushEvent("live_slice:patch", { store: "tasks", state: server });
    lastPush(live).respond({ ok: true, state: server });
    await nextTurn();

    // On version 1, so the server answers it with a conflict instead of overwriting the other rename.
    assert.deepEqual(pushed(live), [
      ["Green tea", 1, 1],
      ["Green tea", 1, 2],
      ["Oat milk", 1, 1],
    ]);
    // The record stays on the client.
    assert.equal(Object.hasOwn(lastPush(live).payload, "record"), false);
  });

  test("a resend keeps the base it was first sent with, also when the version moved meanwhile", () => {
    const store = taskStore();
    const { live, hook } = mountTasks();
    store.actions.rename("a", "Green tea");

    hook.disconnected();
    // The rejoined LiveView sends the record as it holds it now, before the reconnect.
    live.pushEvent("live_slice:patch", { store: "tasks", state: serverTasks("Green tea", 2) });
    hook.reconnected();

    assert.deepEqual(pushed(live), [
      ["Green tea", 1, 1],
      ["Green tea", 1, 2],
    ]);
  });
});

describe("persisted stores", () => {
  const storageWith = async (records) => {
    const storage = createMemoryStorage();
    for (const [name, record] of Object.entries(records)) await storage.set(name, record);
    return storage;
  };

  test("the mount-time mirror push waits for hydration and includes hydrated values", async (t) => {
    const storage = await storageWith({ map: { version: 1, state: { selectedId: 7 } } });
    const store = createStore("map", {
      state: { selectedId: null, viewport: null },
      persist: { keys: ["selectedId"], storage },
    });
    const { live } = mountBridge({ mirror: { selectedId: { debounce: 300 }, viewport: {} } });

    assert.deepEqual(live.mirrored(), []);

    await store.ready;
    await nextTurn();
    assert.deepEqual(live.mirrored(), [{ store: "map", key: "selectedId", value: 7 }]);

    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.timers.tick(1000);
    assert.equal(live.mirrored().length, 1);
  });

  test("server actions called before hydration are sent once it finished", async () => {
    const storage = await storageWith({});
    const cart = createStore("cart", {
      state: { items: [] },
      actions: { addItem: { apply: (state, sku) => ({ items: [...state.items, sku] }), server: "add_item" } },
      persist: { keys: ["items"], storage },
    });
    const { live } = mountBridge({ store: "cart", actions: true });

    cart.actions.addItem("tea");
    assert.deepEqual(live.actions(), []);

    await cart.ready;
    await nextTurn();
    assert.deepEqual(
      live.actions().map(({ payload }) => payload.args),
      [["tea"]],
    );
  });

  test("a patch that arrives before hydration finished wins over the stored value", async () => {
    const storage = await storageWith({ cart: { version: 1, state: { items: ["stored"] } } });
    const cart = createStore("cart", { state: { items: [] }, persist: { keys: ["items"], storage } });
    const { live } = mountBridge({ store: "cart", actions: true });

    live.pushEvent("live_slice:patch", { store: "cart", state: { items: ["from server"] } });
    await cart.ready;

    assert.deepEqual(cart.getState().items, ["from server"]);
  });

  test("server actions wait while another tab holds the store's queue, and go out once it is released", async () => {
    const tabs = createFakeTabs();
    let releaseOther;
    tabs.locks.request("live_slice:cart", () => new Promise((resolve) => (releaseOther = resolve)));
    const storage = createMemoryStorage();
    const cart = createStore("cart", {
      state: { items: [] },
      actions: { addItem: { apply: (state, sku) => ({ items: [...state.items, sku] }), server: "add_item" } },
      persist: { keys: ["items"], storage, ...tabs },
    });
    const { live } = mountBridge({ store: "cart", actions: true });
    await cart.ready;

    cart.actions.addItem("tea");
    for (let i = 0; i < 5; i++) await nextTurn();
    assert.deepEqual(live.actions(), []);

    releaseOther();
    for (let i = 0; i < 5; i++) await nextTurn();
    assert.deepEqual(
      live.actions().map(({ payload }) => payload.args),
      [["tea"]],
    );
  });

  test("a disconnected bridge gives the queue up, so another tab can send it", async () => {
    const tabs = createFakeTabs();
    const storage = createMemoryStorage();
    const cart = createStore("cart", {
      state: { items: [] },
      actions: { addItem: { apply: (state, sku) => ({ items: [...state.items, sku] }), server: "add_item" } },
      persist: { keys: ["items"], storage, ...tabs },
    });
    const { hook } = mountBridge({ store: "cart", actions: true });
    await cart.ready;
    for (let i = 0; i < 5; i++) await nextTurn();
    assert.equal(tabs.locks.isHeld("live_slice:cart"), true);

    hook.disconnected();
    for (let i = 0; i < 5; i++) await nextTurn();
    assert.equal(tabs.locks.isHeld("live_slice:cart"), false);

    hook.reconnected();
    for (let i = 0; i < 5; i++) await nextTurn();
    assert.equal(tabs.locks.isHeld("live_slice:cart"), true);

    hook.destroyed();
    for (let i = 0; i < 5; i++) await nextTurn();
    assert.equal(tabs.locks.isHeld("live_slice:cart"), false);
  });

  test("a bridge destroyed before hydration finished never pushes", async () => {
    const storage = await storageWith({ map: { version: 1, state: { selectedId: 7 } } });
    const store = createStore("map", { state: { selectedId: null }, persist: { keys: ["selectedId"], storage } });
    const { live, hook } = mountBridge({ mirror: { selectedId: {} } });

    hook.destroyed();
    await store.ready;
    await nextTurn();

    assert.deepEqual(live.pushed, []);
  });
});

describe("offline mount", () => {
  // An instance mounted by the offline mount of live_slice/offline, before
  // (or without) a LiveView join: it carries `offline: true`.
  const mountOffline = ({ window, live = new FakeLiveView() }) => {
    const el = bridgeElement(window.document, { store: "todos", mirror: { filter: {} }, actions: true });
    return { hook: live.mount({ ...createLiveSliceHook(), offline: true }, el), live, el };
  };

  const persistedTodos = async () => {
    const storage = createMemoryStorage();
    await storage.set("todos", {
      version: 1,
      state: { todos: ["tea"], filter: "done" },
      pending: [{ id: "m1", action: "add", args: ["milk"], attempts: 0 }],
    });
    return createStore("todos", {
      state: { todos: [], filter: "all" },
      actions: { add: { apply: (state, title) => ({ todos: [...state.todos, title] }), server: "add" } },
      persist: { keys: ["todos", "filter"], storage },
    });
  };

  test("hydrates, applies bindings and holds the queue without pushing or counting attempts", async () => {
    const store = await persistedTodos();
    const window = createDom(`<p id="done" data-store-match="todos.filter" data-store-value="done" data-store-class="on"></p>`);
    const { live, hook } = mountOffline({ window });

    await store.ready;
    await nextTurn();
    store.actions.add("bread");
    await nextTurn();

    assert.deepEqual(store.getState().todos, ["tea", "milk", "bread"]);
    assert.deepEqual(live.pushed, []);
    assert.equal(store.attempts("m1"), 0);
    assert.equal(window.document.getElementById("done").classList.contains("on"), true);
    hook.destroyed();
  });

  test("the bridge mounted after the join sends the mirror and the queue, from attempt 1", async () => {
    const store = await persistedTodos();
    const window = createDom();
    const offline = mountOffline({ window });
    await store.ready;
    offline.hook.destroyed();
    offline.el.remove();

    const { live } = mountBridge({ store: "todos", mirror: { filter: {} }, actions: true, window });
    await nextTurn();

    assert.deepEqual(live.mirrored(), [{ store: "todos", key: "filter", value: "done" }]);
    assert.deepEqual(
      live.actions().map(({ payload }) => [payload.id, payload.attempt]),
      [["m1", 1]],
    );
  });
});

describe("mount", () => {
  test("an unknown store is reported instead of throwing", (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));

    assert.doesNotThrow(() => mountBridge({ store: "missing" }));
    assert.equal(errors.length, 1);
  });

  test("destroying a bridge whose store was unknown is harmless", (t) => {
    t.mock.method(console, "error", () => {});
    const { hook } = mountBridge({ store: "missing" });

    assert.doesNotThrow(() => hook.destroyed());
  });
});

describe("DOM bindings", () => {
  const rows = `<ul id="list">
    <li id="row-1" class="row" data-store-match="map.selectedId" data-store-value="1" data-store-class="bg-blue-100 font-bold"></li>
    <li id="row-2" class="row" data-store-match="map.selectedId" data-store-value="2" data-store-class="bg-blue-100 font-bold"></li>
    <li id="other" class="row" data-store-match="table.selectedId" data-store-value="1" data-store-class="picked"></li>
  </ul>`;

  const classesOf = (document, id) => [...document.getElementById(id).classList];

  test("applies the classes on mount to the matching element only", () => {
    mapStore({ selectedId: 1 });
    createStore("table", { state: { selectedId: null } });
    const { document } = mountBridge({ window: createDom(rows) });

    assert.deepEqual(classesOf(document, "row-1"), ["row", "bg-blue-100", "font-bold"]);
    assert.deepEqual(classesOf(document, "row-2"), ["row"]);
  });

  test("moves the classes when the referenced key changes", () => {
    const store = mapStore({ selectedId: 1 });
    const { document } = mountBridge({ window: createDom(rows) });

    store.actions.select(2);

    assert.deepEqual(classesOf(document, "row-1"), ["row"]);
    assert.deepEqual(classesOf(document, "row-2"), ["row", "bg-blue-100", "font-bold"]);
  });

  test("compares the stringified store value, so numbers match attribute strings", () => {
    const store = mapStore();
    const { document } = mountBridge({ window: createDom(rows) });

    store.actions.select("2");
    assert.ok(document.getElementById("row-2").classList.contains("font-bold"));
    store.actions.select(2);
    assert.ok(document.getElementById("row-2").classList.contains("font-bold"));
  });

  test("leaves bindings of other stores alone", () => {
    mapStore({ selectedId: 1 });
    const { document } = mountBridge({ window: createDom(rows) });

    assert.deepEqual(classesOf(document, "other"), ["row"]);
  });

  test("re-applies the classes after a LiveView patch rewrote the class attribute", () => {
    mapStore({ selectedId: 1 });
    const { document, window } = mountBridge({ window: createDom(rows) });

    // A LiveView patch morphs the server-rendered class back in, then dispatches phx:update.
    document.getElementById("row-1").setAttribute("class", "row");
    document.dispatchEvent(new window.CustomEvent("phx:update", { bubbles: true }));

    assert.deepEqual(classesOf(document, "row-1"), ["row", "bg-blue-100", "font-bold"]);
  });

  test("applies the classes to elements added by a patch, and honors a changed data-store-value", () => {
    const store = mapStore({ selectedId: 3 });
    const { document, window } = mountBridge({ window: createDom(rows) });

    document
      .getElementById("list")
      .insertAdjacentHTML(
        "beforeend",
        `<li id="row-3" data-store-match="map.selectedId" data-store-value="3" data-store-class="sel"></li>`,
      );
    document.getElementById("row-1").setAttribute("data-store-value", "3");
    document.dispatchEvent(new window.CustomEvent("phx:update", { bubbles: true }));

    assert.deepEqual(classesOf(document, "row-3"), ["sel"]);
    assert.ok(document.getElementById("row-1").classList.contains("font-bold"));

    store.actions.select(1);
    assert.deepEqual(classesOf(document, "row-3"), []);
  });

  test("onBeforeElUpdated puts the bound classes on the incoming element before the morph", () => {
    mapStore({ selectedId: 2 });
    const window = createDom(rows);
    const fromEl = window.document.getElementById("row-2");
    const toEl = fromEl.cloneNode();
    toEl.setAttribute("class", "row");

    onBeforeElUpdated(fromEl, toEl);

    assert.deepEqual([...toEl.classList], ["row", "bg-blue-100", "font-bold"]);
  });

  test("onBeforeElUpdated ignores unbound elements, unknown stores and non-elements", () => {
    const window = createDom(rows);
    const plain = window.document.createElement("p");
    const unknown = window.document.getElementById("other").cloneNode();
    const text = window.document.createTextNode("x");

    assert.doesNotThrow(() => onBeforeElUpdated(plain, plain));
    assert.doesNotThrow(() => onBeforeElUpdated(unknown, unknown));
    assert.doesNotThrow(() => onBeforeElUpdated(text, text));
    assert.deepEqual([...unknown.classList], ["row"]);
  });
});

describe("destroyed", () => {
  test("stops mirroring, clears pending timers and removes event handlers", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = mapStore();
    const { live, hook } = mountBridge({ mirror: { selectedId: { debounce: 100 } } });

    store.actions.select(1);
    hook.destroyed();
    t.mock.timers.tick(1000);
    store.actions.select(2);
    t.mock.timers.tick(1000);

    assert.deepEqual(live.mirrored(), []);
    assert.deepEqual(live.listeners, []);
  });

  test("stops updating DOM bindings", () => {
    const store = mapStore({ selectedId: 1 });
    const window = createDom(`<p id="p" data-store-match="map.selectedId" data-store-value="2" data-store-class="on"></p>`);
    const { hook, document } = mountBridge({ window });

    hook.destroyed();
    store.actions.select(2);
    document.dispatchEvent(new window.CustomEvent("phx:update"));

    assert.deepEqual([...document.getElementById("p").classList], []);
  });

  test("leaves the store itself registered", () => {
    const store = mapStore();
    const { hook } = mountBridge();

    hook.destroyed();

    assert.equal(getStore("map"), store);
  });
});

describe("a store removed while its bridge is mounted", () => {
  test("detaches the bridge: nothing is pushed, a scheduled push is dropped, destroying is harmless", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = mapStore();
    const { live, hook } = mountBridge({ mirror: { selectedId: { debounce: 100 } } });
    store.actions.select(1);

    removeStore("map");
    t.mock.timers.tick(1000);
    store.actions.select(2);
    t.mock.timers.tick(1000);
    hook.reconnected();
    t.mock.timers.tick(1000);

    assert.deepEqual(live.mirrored(), []);
    assert.doesNotThrow(() => hook.destroyed());
  });

  test("sends no server action of the removed store, also after a reconnect", async () => {
    const store = createStore("cart", {
      state: { items: [] },
      actions: { add: { apply: (state, sku) => ({ items: [...state.items, sku] }), server: "add_item" } },
    });
    const { live, hook } = mountBridge({ store: "cart", actions: true });
    hook.disconnected();
    store.actions.add("tea");

    removeStore("cart");
    hook.reconnected();
    await nextTurn();

    assert.deepEqual(live.actions(), []);
  });

  test("ignores patches and invalidates, for the removed store and for one created again under its name", async () => {
    const old = mapStore({ selectedId: 1 });
    const fetched = [];
    const fetch = async (url) => (fetched.push(url), jsonResponse({ ok: true }));
    const { live } = mountBridge({ fetch });

    await removeStore("map");
    const again = mapStore({ selectedId: 5 });
    live.pushEvent("live_slice:patch", { store: "map", state: { selectedId: 9 } });
    await Promise.all(live.pushEvent("live_slice:invalidate", { store: "map", key: "data", url: "/data.json" }));

    assert.equal(old.getState().selectedId, 1);
    assert.equal(again.getState().selectedId, 5);
    assert.deepEqual(fetched, []);
  });

  test("stops applying DOM bindings, so it never paints the removed store's state over a new one", async () => {
    mapStore({ selectedId: 1 });
    const window = createDom(`<p id="p" data-store-match="map.selectedId" data-store-value="1" data-store-class="on"></p>`);
    const { document } = mountBridge({ window });
    assert.deepEqual([...document.getElementById("p").classList], ["on"]);

    await removeStore("map");
    mapStore({ selectedId: 2 });
    document.getElementById("p").setAttribute("class", "");
    document.dispatchEvent(new window.CustomEvent("phx:update"));

    assert.deepEqual([...document.getElementById("p").classList], []);
  });
});
