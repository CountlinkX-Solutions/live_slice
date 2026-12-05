// The connection of a store's bridges and the time the store last received
// server data: store.connection, store.serverAt, onConnection and the
// optional connectionKeys, and "detached" for a store no bridge of the page
// will connect.
import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createStore, removeStore, resetStores } from "../js/live_slice/store.js";
import { createLiveSliceHook } from "../js/live_slice/bridge.js";
import { FakeLiveView, createDom, jsonResponse, nextTurn, setOnline } from "./support/fake_live_view.js";

beforeEach(() => resetStores());

// The element `LiveSlice.bridge/1` renders for the catalog store (or `store`).
function bridgeElement(window, { id = "catalog-store", actions = true, store = "catalog" } = {}) {
  const el = window.document.createElement("div");
  el.id = id;
  el.setAttribute("phx-hook", "LiveSlice");
  el.setAttribute("data-store", store);
  if (actions) el.setAttribute("data-actions", "");
  window.document.body.appendChild(el);
  return el;
}

function mount(window, { id = "catalog-store", offline = false, actions = true, fetch, el } = {}) {
  const element = el ?? bridgeElement(window, { id, actions });
  const live = new FakeLiveView();
  const hook = live.mount({ ...createLiveSliceHook({ fetch }), offline }, element);
  return { live, hook, el: element };
}

// The page's document, as the store sees it when it is created.
function usePage(t, window) {
  globalThis.document = window.document;
  t.after(() => delete globalThis.document);
}

// LiveView dispatches it on the window once it loaded a page: after the main
// LiveView's join patch was applied and its hooks mounted ("initial"), and,
// for a live navigation, before that too ("redirect").
function pageLoaded(window, kind = "initial") {
  window.dispatchEvent(new window.CustomEvent("phx:page-loading-stop", { detail: { kind, to: window.location.href } }));
}

// LiveView dispatches it on the window when it starts loading a page: a live
// navigation ("redirect", then "initial" for the next page's join) or a live
// patch ("patch").
function pageLoading(window, kind) {
  window.dispatchEvent(new window.CustomEvent("phx:page-loading-start", { detail: { kind, to: window.location.href } }));
}

// The end of a LiveView render (a join patch, a live patch, a render after an
// event): LiveView 1.2 dispatches `phx:update` on the document once the
// render's elements are in the page, then mounts the hooks of the elements it
// added, in page order (`perform` in dom_patch.ts).
function patched(window) {
  window.document.dispatchEvent(new window.CustomEvent("phx:update", { bubbles: true }));
}

// An element with another hook of the page, placed before the bridge.
function boardElement(window) {
  const el = window.document.createElement("div");
  el.id = "board";
  el.setAttribute("phx-hook", "Board");
  window.document.body.appendChild(el);
  return el;
}

// Mounts a hook on `el` that notes the store's status when it mounts.
function mountReader(live, el, store, read) {
  live.mount({ mounted: () => read.push(store.connection) }, el);
}

const catalog = (options = {}) =>
  createStore("catalog", {
    state: { selected: null, products: [] },
    actions: { save: { apply: () => undefined, server: "save" } },
    ...options,
  });

describe("store.connection", () => {
  test("without a page to look at (Node, a worker), is \"connecting\" until a bridge mounts, then \"connected\"", () => {
    const store = catalog();
    assert.equal(store.connection, "connecting");
    assert.equal(store.serverAt, null);

    mount(createDom());
    assert.equal(store.connection, "connected");
  });

  test("follows the LiveView: \"reconnecting\" after a disconnect, \"connected\" after the reconnect", () => {
    const store = catalog();
    const seen = [];
    store.onConnection(({ status }) => seen.push(status));
    const { hook } = mount(createDom());

    hook.disconnected();
    assert.equal(store.connection, "reconnecting");
    hook.reconnected();
    assert.equal(store.connection, "connected");
    assert.deepEqual(seen, ["connected", "reconnecting", "connected"]);
  });

  test("follows the browser: \"offline\", and \"connected\" again after a short loss that left the socket open", () => {
    const store = catalog();
    const window = createDom();
    mount(window);

    setOnline(window, false);
    assert.equal(store.connection, "offline");
    // No disconnected() or reconnected() callback: the socket stayed open.
    setOnline(window, true);
    assert.equal(store.connection, "connected");
  });

  test("offline wins over a disconnect; back online without the LiveView it is \"reconnecting\"", () => {
    const store = catalog();
    const window = createDom();
    const { hook } = mount(window);

    hook.disconnected();
    setOnline(window, false);
    assert.equal(store.connection, "offline");
    setOnline(window, true);
    assert.equal(store.connection, "reconnecting");
  });

  test("a bridge mounted offline, before its LiveView joined, is \"connecting\", or \"offline\" without a network", () => {
    const store = catalog();
    const window = createDom();
    setOnline(window, false);
    mount(window, { offline: true });
    assert.equal(store.connection, "offline");

    setOnline(window, true);
    assert.equal(store.connection, "connecting");
  });

  test("is the best of the store's bridges, and \"connecting\" again once none is mounted", () => {
    const store = catalog();
    const window = createDom();
    const first = mount(window, { id: "first" });
    const second = mount(window, { id: "second", actions: false });

    first.hook.disconnected();
    assert.equal(store.connection, "connected");
    second.hook.destroyed();
    assert.equal(store.connection, "reconnecting");
    first.hook.destroyed();
    assert.equal(store.connection, "connecting");
  });

  test("a bridge of a removed store no longer reports to the store created again under the name", async () => {
    catalog();
    const window = createDom();
    const { hook } = mount(window);
    await removeStore("catalog");
    const store = catalog();

    hook.disconnected();
    assert.equal(store.connection, "connecting");
  });
});

describe("detached", () => {
  test("a store created on a page that holds no bridge element for it is \"detached\", status key included", (t) => {
    const window = createDom();
    usePage(t, window);
    const store = catalog({ connectionKeys: { status: "connection" } });
    const seen = [];
    store.onConnection(({ status }) => seen.push(status));

    assert.equal(store.connection, "detached");
    assert.equal(store.getState().connection, "detached");
    assert.equal(store.getInitialState().connection, "detached");

    // A render adds the bridge later: it connects as usual.
    mount(window);
    assert.equal(store.connection, "connected");
    assert.deepEqual(seen, ["connected"]);
  });

  test("a store created on a page that holds its bridge element is \"connecting\" until it mounts, never \"detached\"", (t) => {
    const window = createDom();
    const el = bridgeElement(window);
    usePage(t, window);
    const store = catalog({ connectionKeys: { status: "connection" } });
    const seen = [];
    store.onConnection(({ status }) => seen.push(status));

    assert.equal(store.connection, "connecting");
    assert.equal(store.getState().connection, "connecting");
    // The main LiveView's join patch keeps the element, then its hooks mount.
    patched(window);
    mount(window, { el });
    pageLoaded(window);
    assert.deepEqual(seen, ["connected"]);
  });

  test("a bridge element the LiveView's join did not keep: \"detached\" once LiveView loaded the page", (t) => {
    const window = createDom();
    const el = bridgeElement(window);
    usePage(t, window);
    const store = catalog();
    assert.equal(store.connection, "connecting");

    // The connected render leaves the bridge out: its hook never mounts.
    el.remove();
    pageLoaded(window);
    assert.equal(store.connection, "detached");
  });

  test("a store created while the document still loads is \"connecting\", and \"detached\" once it is parsed without one", (t) => {
    const loaded = [];
    const document = Object.assign(createDom().document, {});
    Object.defineProperty(document, "readyState", { configurable: true, get: () => "loading" });
    const addEventListener = document.addEventListener.bind(document);
    document.addEventListener = (type, listener, options) => {
      if (type === "DOMContentLoaded") loaded.push(listener);
      else addEventListener(type, listener, options);
    };
    globalThis.document = document;
    t.after(() => delete globalThis.document);
    const store = catalog();
    const seen = [];
    store.onConnection(({ status }) => seen.push(status));

    assert.equal(store.connection, "connecting");
    for (const listener of loaded) listener();
    assert.equal(store.connection, "detached");
    assert.deepEqual(seen, ["detached"]);
  });

  test("a bridge whose element a render removed leaves the store \"detached\", unless another one waits to mount", (t) => {
    const window = createDom();
    usePage(t, window);
    const store = catalog();
    const first = mount(window, { id: "first" });
    const second = mount(window, { id: "second", actions: false });
    const waiting = bridgeElement(window, { id: "third", actions: false });

    first.el.remove();
    first.hook.destroyed();
    assert.equal(store.connection, "connected");
    second.el.remove();
    second.hook.destroyed();
    assert.equal(store.connection, "connecting");

    mount(window, { el: waiting }).hook.destroyed();
    assert.equal(store.connection, "connecting");
    waiting.remove();
    const last = mount(window, { id: "fourth" });
    last.el.remove();
    last.hook.destroyed();
    assert.equal(store.connection, "detached");
  });

  test("a live navigation to a page without the bridge: \"connecting\" while LiveView loads it, then \"detached\"", (t) => {
    const window = createDom();
    usePage(t, window);
    const store = catalog({ connectionKeys: { status: "connection" } });
    const seen = [];
    store.onConnection(({ status }) => seen.push(status));
    const { hook, el } = mount(window);

    // LiveView destroys the hooks of the page it leaves while that page is still shown.
    hook.destroyed();
    assert.equal(store.connection, "connecting");
    el.remove();
    pageLoaded(window, "redirect");
    assert.equal(store.connection, "connecting");
    pageLoaded(window);
    assert.equal(store.connection, "detached");
    assert.equal(store.getState().connection, "detached");
    assert.deepEqual(seen, ["connected", "connecting", "detached"]);
  });

  test("a live navigation between two pages with the bridge never shows \"detached\"", (t) => {
    const window = createDom();
    usePage(t, window);
    const store = catalog();
    const seen = [];
    store.onConnection(({ status }) => seen.push(status));
    const leaving = mount(window);

    leaving.hook.destroyed();
    leaving.el.remove();
    pageLoaded(window, "redirect");
    mount(window);
    pageLoaded(window);

    assert.deepEqual(seen, ["connected", "connecting", "connected"]);
  });

  test("a live navigation from a page without the bridge to one with it: hooks before the bridge read \"connecting\"", (t) => {
    const window = createDom();
    usePage(t, window);
    const store = catalog({ connectionKeys: { status: "connection" } });
    const seen = [];
    store.onConnection(({ status }) => seen.push(status));
    assert.equal(store.connection, "detached");

    // LiveView 1.2: the navigation starts, the next page's LiveView joins, and
    // on its join reply the old page leaves before the join patch comes in.
    pageLoading(window, "redirect");
    pageLoading(window, "initial");
    assert.equal(store.connection, "detached");
    pageLoaded(window, "redirect");
    // The join patch puts the next page in, a board before the bridge; then
    // LiveView mounts their hooks in that order.
    const board = boardElement(window);
    const el = bridgeElement(window);
    patched(window);
    const read = [];
    const live = new FakeLiveView();
    mountReader(live, board, store, read);
    mount(window, { el });
    pageLoaded(window);

    assert.deepEqual(read, ["connecting"]);
    assert.equal(store.getState().connection, "connected");
    assert.deepEqual(seen, ["connecting", "connected"]);
  });

  test("a render that adds the bridge of a \"detached\" store (a live patch, an event) makes it \"connecting\" before its hooks mount", (t) => {
    const window = createDom();
    usePage(t, window);
    const store = catalog();
    const seen = [];
    store.onConnection(({ status }) => seen.push(status));

    pageLoading(window, "patch");
    const board = boardElement(window);
    const el = bridgeElement(window);
    patched(window);
    const read = [];
    mountReader(new FakeLiveView(), board, store, read);
    mount(window, { el });
    pageLoaded(window, "patch");

    assert.deepEqual(read, ["connecting"]);
    assert.deepEqual(seen, ["connecting", "connected"]);
  });

  test("a bridge element a render added that never mounted: \"detached\" again once LiveView loaded a page without it", (t) => {
    const window = createDom();
    usePage(t, window);
    const store = catalog();
    const seen = [];
    store.onConnection(({ status }) => seen.push(status));

    const el = bridgeElement(window);
    patched(window);
    assert.equal(store.connection, "connecting");
    // A later render drops it before its hook mounted.
    el.remove();
    patched(window);
    pageLoaded(window, "patch");
    assert.equal(store.connection, "connecting");
    pageLoaded(window);
    assert.equal(store.connection, "detached");
    assert.deepEqual(seen, ["connecting", "detached"]);
  });

  test("navigations and renders that bring no bridge of the store leave it \"detached\", nothing in between", (t) => {
    const window = createDom();
    usePage(t, window);
    const store = catalog({ connectionKeys: { status: "connection" } });
    const other = createStore("other", { state: {} });
    const seen = [];
    store.onConnection(({ status }) => seen.push(status));

    // A live navigation to a page with only another store's bridge.
    pageLoading(window, "redirect");
    pageLoading(window, "initial");
    pageLoaded(window, "redirect");
    const board = boardElement(window);
    const otherEl = bridgeElement(window, { id: "other-store", store: "other" });
    patched(window);
    const read = [];
    const live = new FakeLiveView();
    mountReader(live, board, store, read);
    live.mount(createLiveSliceHook(), otherEl);
    pageLoaded(window);
    // A live patch and a render after an event.
    pageLoading(window, "patch");
    patched(window);
    pageLoaded(window, "patch");
    patched(window);

    assert.deepEqual(read, ["detached"]);
    assert.equal(store.connection, "detached");
    assert.equal(other.connection, "connected");
    assert.deepEqual(seen, []);
  });

  test("a store a transport of its own reported \"detached\" turns \"connecting\" too when a render adds its bridge", (t) => {
    const window = createDom();
    const first = bridgeElement(window);
    usePage(t, window);
    const store = catalog();
    first.remove();
    store.setConnection("detached");

    bridgeElement(window, { id: "later" });
    patched(window);
    assert.equal(store.connection, "connecting");
  });

  test("a store removed meanwhile is left alone; a transport may report \"detached\" itself", async (t) => {
    const window = createDom();
    usePage(t, window);
    const removed = catalog();
    const { hook, el } = mount(window);
    hook.destroyed();
    el.remove();
    await removeStore("catalog");
    pageLoaded(window);
    assert.equal(removed.connection, "connecting");

    const store = catalog();
    store.setConnection("connecting");
    store.setConnection("detached");
    assert.equal(store.connection, "detached");
  });
});

describe("store.serverAt", () => {
  test("is the time of the last patch, invalidate, action reply or channel message", async () => {
    const store = catalog();
    const window = createDom();
    const { live } = mount(window, { fetch: async () => jsonResponse([{ id: 1 }]) });
    const times = [];
    store.onConnection(({ serverAt }) => times.push(serverAt));

    const before = Date.now();
    live.pushEvent("live_slice:patch", { store: "catalog", state: { selected: 3 } });
    assert.ok(store.serverAt >= before && store.serverAt <= Date.now());

    await Promise.all(live.pushEvent("live_slice:invalidate", { store: "catalog", key: "products", url: "/p" }));
    store.actions.save();
    live.actions()[0].respond({ ok: true });
    await nextTurn();

    assert.equal(times.length, 3);
    assert.ok(times.every((time, i) => i === 0 || time >= times[i - 1]));
    // Another store's patch is not this store's data.
    live.pushEvent("live_slice:patch", { store: "other", state: { selected: 4 } });
    assert.equal(times.length, 3);
  });
});

describe("connectionKeys", () => {
  test("writes the status and the time of the last server data into store keys an app can render", () => {
    const store = catalog({ connectionKeys: { status: "connection", serverAt: "dataAt" } });
    assert.equal(store.getState().connection, "connecting");
    assert.equal(store.getState().dataAt, null);

    const window = createDom();
    const { live } = mount(window);
    assert.equal(store.getState().connection, "connected");

    live.pushEvent("live_slice:patch", { store: "catalog", state: { selected: 3 } });
    assert.equal(store.getState().dataAt, store.serverAt);
    assert.equal(store.getState().selected, 3);

    setOnline(window, false);
    assert.equal(store.getState().connection, "offline");
  });

  test("either key may be left out; anything else throws", () => {
    const store = catalog({ connectionKeys: { status: "connection" } });
    assert.equal(Object.hasOwn(store.getState(), "serverAt"), false);

    resetStores();
    assert.throws(() => catalog({ connectionKeys: { status: "" } }), TypeError);
    assert.throws(() => catalog({ connectionKeys: "connection" }), TypeError);
    assert.throws(() => catalog().setConnection("lost"), TypeError);
  });
});
