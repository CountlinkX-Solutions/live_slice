// Invalidation: a conditional fetch with the ETag the server gave, and
// parameters the client adds from the store's state, fetched again when they
// change.
import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createStore, resetStores } from "../js/live_slice/store.js";
import { createLiveSliceHook, defineInvalidation } from "../js/live_slice/bridge.js";
import { FakeLiveView, createDom, deferred } from "./support/fake_live_view.js";

beforeEach(() => resetStores());

const turns = async (count = 5) => {
  for (let i = 0; i < count; i++) await new Promise((resolve) => setImmediate(resolve));
};

// A fetch Response stand-in with headers.
const response = (body, { status = 200, etag } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => (name.toLowerCase() === "etag" ? (etag ?? null) : null) },
  json: async () => body,
});

function mount(fetch, options = {}) {
  const window = createDom();
  const el = window.document.createElement("div");
  el.id = "tasks-store";
  el.setAttribute("data-store", "tasks");
  window.document.body.appendChild(el);
  const live = new FakeLiveView();
  live.mount(createLiveSliceHook({ fetch, ...options }), el);
  return live;
}

const invalidate = (live, url = "/tasks.json") =>
  Promise.all(live.pushEvent("live_slice:invalidate", { store: "tasks", key: "items", url }));

describe("conditional fetch", () => {
  test("sends the ETag of the value it holds, and keeps that value on 304", async () => {
    const store = createStore("tasks", { state: { items: [] } });
    const requests = [];
    const replies = [response([{ id: 1 }], { etag: '"v1"' }), response(null, { status: 304 })];
    const live = mount(async (url, options) => {
      requests.push({ url, ifNoneMatch: options.headers["if-none-match"] });
      return replies.shift();
    });

    await invalidate(live);
    const first = store.getState().items;
    await invalidate(live);

    assert.deepEqual(requests, [
      { url: "/tasks.json", ifNoneMatch: undefined },
      { url: "/tasks.json", ifNoneMatch: '"v1"' },
    ]);
    assert.equal(store.getState().items, first);
    assert.deepEqual(first, [{ id: 1 }]);
  });

  test("does not send it once the key holds something else, or for another URL", async () => {
    const store = createStore("tasks", { state: { items: [] } });
    const requests = [];
    const live = mount(async (url, options) => {
      requests.push(options.headers["if-none-match"]);
      return response([{ id: requests.length }], { etag: `"v${requests.length}"` });
    });

    await invalidate(live);
    store.setState({ items: [{ id: "patched" }] });
    await invalidate(live);
    await invalidate(live, "/tasks.json?page=2");

    assert.deepEqual(requests, [undefined, undefined, undefined]);
  });
});

describe("conditional fetch: origins and odd answers", () => {
  const DATA = "https://data.example/tasks.json";

  test("a cross-origin URL gets no If-None-Match by default, so it needs no CORS preflight", async () => {
    const store = createStore("tasks", { state: { items: [] } });
    const sent = [];
    const live = mount(
      async (url, options) => (sent.push(options.headers["if-none-match"] ?? null), response([{ v: sent.length }], { etag: '"e"' })),
      { allowUrl: (url) => url.origin === "https://data.example" },
    );

    await invalidate(live, DATA);
    await invalidate(live, DATA);
    assert.deepEqual(sent, [null, null]);
    assert.deepEqual(store.getState().items, [{ v: 2 }]);
  });

  test("conditional(url) opts a cross-origin URL in", async () => {
    createStore("tasks", { state: { items: [] } });
    const sent = [];
    const seen = [];
    const live = mount(async (url, options) => (sent.push(options.headers["if-none-match"] ?? null), response([1], { etag: '"e"' })), {
      allowUrl: () => true,
      conditional: (url) => (seen.push(url.href), url.origin === "https://data.example"),
    });

    await invalidate(live, DATA);
    await invalidate(live, DATA);
    assert.deepEqual(sent, [null, '"e"']);
    assert.ok(seen.includes(DATA));
  });

  test("a 304 to a request that sent no If-None-Match is reported and changes nothing", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args.join(" ")));
    const store = createStore("tasks", { state: { items: "initial" } });
    const before = store.serverAt;
    const live = mount(async () => response(null, { status: 304 }));

    await invalidate(live);
    assert.equal(store.getState().items, "initial");
    assert.equal(store.serverAt, before);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /304/);
  });
});

describe("client parameters", () => {
  test("params(state) narrows the request, and a change of them fetches again, debounced, the last one winning", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = createStore("tasks", { state: { items: [], filter: "open", page: 1 } });
    const stop = defineInvalidation(store, "items", {
      params: (state) => ({ status: state.filter, page: state.page, none: null }),
      debounce: 100,
    });
    const urls = [];
    const pending = [];
    const live = mount((url, { signal }) => {
      urls.push(url);
      const reply = deferred();
      pending.push({ url, reply, signal });
      return reply.promise;
    });

    const first = invalidate(live, "/tasks.json?team=7");
    await turns();
    assert.deepEqual(urls, ["https://app.example/tasks.json?team=7&status=open&page=1"]);
    pending[0].reply.resolve(response([{ id: "open" }]));
    await first;
    assert.deepEqual(store.getState().items, [{ id: "open" }]);

    store.setState({ filter: "done" });
    t.mock.timers.tick(50);
    store.setState({ page: 2 });
    t.mock.timers.tick(99);
    await turns();
    assert.equal(urls.length, 1, "debounced");
    t.mock.timers.tick(1);
    await turns();
    assert.deepEqual(urls.slice(1), ["https://app.example/tasks.json?team=7&status=done&page=2"]);

    // A change while that fetch runs aborts it: the last one wins.
    store.setState({ page: 3 });
    t.mock.timers.tick(100);
    await turns();
    assert.equal(pending[1].signal.aborted, true);
    pending[1].reply.resolve(response([{ id: "stale" }]));
    pending[2].reply.resolve(response([{ id: "page 3" }]));
    await turns();
    assert.deepEqual(store.getState().items, [{ id: "page 3" }]);

    // A state change that leaves the parameters as they were fetches nothing.
    store.setState({ unrelated: true });
    t.mock.timers.tick(200);
    await turns();
    assert.equal(urls.length, 3);
    stop();
    store.setState({ page: 4 });
    t.mock.timers.tick(200);
    await turns();
    assert.equal(urls.length, 3);
  });

  test("only a change of the parameters restarts the debounce, not every change of the store", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = createStore("tasks", { state: { items: [], filter: "open", clock: 0 } });
    defineInvalidation(store, "items", { params: (state) => ({ status: state.filter }), debounce: 200 });
    const urls = [];
    const live = mount(async (url) => (urls.push(url), response([])));
    await invalidate(live);

    store.setState({ filter: "done" });
    for (let i = 1; i <= 20; i++) {
      t.mock.timers.tick(100);
      store.setState({ clock: i });
    }
    await turns();
    assert.equal(urls.length, 2);
    assert.match(urls[1], /status=done/);
  });

  test("nothing is fetched for parameters before the server invalidated the key once", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = createStore("tasks", { state: { items: [], filter: "open" } });
    defineInvalidation(store, "items", { params: (state) => ({ status: state.filter }) });
    let calls = 0;
    mount(async () => (calls++, response([])));
    store.setState({ filter: "done" });
    t.mock.timers.tick(1000);
    await turns();
    assert.equal(calls, 0);
  });

  test("checks its options", () => {
    const store = createStore("tasks", { state: {} });
    assert.throws(() => defineInvalidation(store, "items", { params: 1 }), TypeError);
    assert.throws(() => defineInvalidation(store, "items", { params: () => ({}), debounce: -1 }), TypeError);
    assert.throws(() => defineInvalidation(store, "", {}), TypeError);
  });
});
