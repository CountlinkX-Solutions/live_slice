import { test, afterEach, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createOfflineMount } from "../js/live_slice/offline.js";
import { createStore, resetStores } from "../js/live_slice/store.js";
import { createLiveSliceHook } from "../js/live_slice/bridge.js";
import { createMemoryStorage } from "../js/live_slice/storage.js";
import { FakeLiveView, createDom, nextTurn, setOnline } from "./support/fake_live_view.js";

beforeEach(() => resetStores());

// Every offline mount a test made, stopped afterwards so no timer outlives it.
const mounts = [];
afterEach(() => {
  for (const mount of mounts.splice(0)) mount.stop();
});

// A page rendered by a LiveView (`data-phx-session` marks its container) with
// three hooked elements; `Clock` is not offline-safe and is not listed.
const PAGE = `<div id="phx-main" data-phx-main data-phx-session="token">
  <div id="tasks-store" phx-hook="LiveSlice" data-store="tasks" data-actions></div>
  <ul id="list" phx-hook="List"></ul>
  <p id="clock" phx-hook="Clock"></p>
  <p id="note" data-phx-hook="Note"></p>
</div>`;

// The LiveSocket parts the offline mount uses: getSocket().onError and off,
// js() and execJS, all public.
function fakeLiveSocket() {
  const errors = new Map();
  let ref = 0;
  const socket = {
    onError(callback) {
      errors.set(String(++ref), callback);
      return String(ref);
    },
    off(refs) {
      for (const r of refs) errors.delete(r);
    },
    fail() {
      for (const callback of [...errors.values()]) callback(new Error("connection refused"));
    },
    listeners: () => errors.size,
  };
  const executed = [];
  return {
    socket,
    executed,
    getSocket: () => socket,
    js: () => ({ show: (el) => executed.push(["show", el.id]) }),
    execJS: (el, encoded) => executed.push(["exec", el.id, encoded]),
  };
}

// A hook that records what happens to each of its instances in `log`.
function recordingHook(name, log) {
  return {
    mounted() {
      log.push(`${name} mounted ${this.offline ? "offline" : "live"} #${this.el.id}`);
    },
    destroyed() {
      log.push(`${name} destroyed ${this.offline ? "offline" : "live"} #${this.el.id}`);
    },
  };
}

// `LiveSlice` and `Clock` are not listed by default: `exclude` keeps the
// offline mount from reporting them (see "unlisted hooks").
function setup({ body = PAGE, online = true, timeout = 3000, hooks, onChange, exclude = ["LiveSlice", "Clock"], mountAll } = {}) {
  const window = createDom(body);
  setOnline(window, online);
  const log = [];
  const definitions = hooks ?? { List: recordingHook("List", log), Note: recordingHook("Note", log) };
  const offline = createOfflineMount({ hooks: definitions, timeout, onChange, exclude, mountAll, document: window.document });
  mounts.push(offline);
  const liveSocket = fakeLiveSocket();
  return { window, document: window.document, log, offline, liveSocket };
}

// What LiveView does once the main LiveView joined: it mounts the hooks of
// its elements, then dispatches phx:page-loading-stop with kind "initial".
function join({ window, offline, live = new FakeLiveView() }, ids = ["list", "note"]) {
  const mounted = ids.map((id) => {
    const el = window.document.getElementById(id);
    const name = el.getAttribute("phx-hook") ?? el.getAttribute("data-phx-hook");
    return live.mount(offline.hooks[name], el);
  });
  window.dispatchEvent(new window.CustomEvent("phx:page-loading-stop", { detail: { kind: "initial", to: "/" } }));
  return mounted;
}

const offlineAttribute = (document) => document.documentElement.hasAttribute("data-live-slice-offline");

describe("createOfflineMount", () => {
  test("validates its options", () => {
    assert.throws(() => createOfflineMount({}), /hooks/);
    assert.throws(() => createOfflineMount({ hooks: { Map: class {} } }), /object/);
    assert.throws(() => createOfflineMount({ hooks: {}, timeout: -5 }), /timeout/);
    assert.throws(() => createOfflineMount({ hooks: {}, exclude: "Clock" }), /exclude/);
    assert.throws(() => createOfflineMount({ hooks: {}, exclude: [42] }), /exclude/);
  });

  test("hooks keeps every callback and runs the original mounted with LiveView's instance", () => {
    const calls = [];
    const definition = {
      mounted() {
        calls.push(["mounted", this.el.id]);
      },
      updated() {},
      custom: 42,
    };
    const { offline, document } = setup({ hooks: { List: definition } });

    const wrapped = offline.hooks.List;
    wrapped.mounted.call({ el: document.getElementById("list") });

    assert.equal(wrapped.updated, definition.updated);
    assert.equal(wrapped.custom, 42);
    assert.deepEqual(calls, [["mounted", "list"]]);
  });
});

describe("when the offline hooks mount", () => {
  test("at once when the browser is offline: the listed hooks, in document order, and the root is marked", () => {
    const changes = [];
    const { offline, liveSocket, log, document } = setup({ online: false, onChange: (active) => changes.push(active) });

    offline.start(liveSocket);

    assert.deepEqual(log, ["List mounted offline #list", "Note mounted offline #note"]);
    assert.equal(offline.active, true);
    assert.equal(offlineAttribute(document), true);
    assert.deepEqual(changes, [true]);
  });

  test("after `timeout` ms without a join, not before", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { offline, liveSocket, log } = setup({ timeout: 2000 });

    offline.start(liveSocket);
    t.mock.timers.tick(1999);
    assert.deepEqual(log, []);
    t.mock.timers.tick(1);
    assert.equal(log.length, 2);
  });

  test("as soon as the socket reports an error, or the browser goes offline, before the join", () => {
    const first = setup();
    first.offline.start(first.liveSocket);
    first.liveSocket.socket.fail();
    assert.equal(first.log.length, 2);

    resetStores();
    const second = setup();
    second.offline.start(second.liveSocket);
    setOnline(second.window, false);
    assert.equal(second.log.length, 2);
  });

  test("never once the LiveView joined, and the watchers are gone", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const context = setup();
    const { offline, liveSocket, log, window } = context;
    offline.start(liveSocket);

    join(context);
    t.mock.timers.tick(5000);
    liveSocket.socket.fail();
    setOnline(window, false);

    assert.deepEqual(log, ["List mounted live #list", "Note mounted live #note"]);
    assert.equal(liveSocket.socket.listeners(), 0);
    assert.equal(offline.active, false);
  });

  test("not on a page without a LiveView", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { offline, liveSocket, log, document } = setup({ body: `<ul id="list" phx-hook="List"></ul>`, online: false });

    offline.start(liveSocket);
    t.mock.timers.tick(5000);

    assert.deepEqual(log, []);
    assert.equal(offlineAttribute(document), false);
  });

  test("not on an element whose hook LiveView already mounted", () => {
    const { offline, liveSocket, log, window } = setup();
    new FakeLiveView().mount(offline.hooks.Note, window.document.getElementById("note"));

    offline.start(liveSocket);
    liveSocket.socket.fail();

    assert.deepEqual(log, ["Note mounted live #note", "List mounted offline #list"]);
  });

  test("a hook that throws on mount is reported and the others still mount", (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const log = [];
    const { offline, liveSocket } = setup({
      online: false,
      hooks: {
        List: {
          mounted() {
            throw new Error("boom");
          },
        },
        Note: recordingHook("Note", log),
      },
    });

    offline.start(liveSocket);

    assert.equal(errors.length, 1);
    assert.deepEqual(log, ["Note mounted offline #note"]);
  });
});

describe("unlisted hooks", () => {
  const PAGE_WITH_CHART = PAGE.replace("</div>", `<div id="chart-a" phx-hook="Chart"></div><div id="chart-b" phx-hook="Chart"></div></div>`);

  test("a hooked element whose hook is not listed is reported with console.warn, once per hook name", (t) => {
    const warnings = [];
    t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
    const { offline, liveSocket, log } = setup({ body: PAGE_WITH_CHART, online: false, exclude: [] });

    offline.start(liveSocket);

    assert.deepEqual(log, ["List mounted offline #list", "Note mounted offline #note"]);
    assert.equal(warnings.length, 3);
    for (const [name, id] of [["LiveSlice", "tasks-store"], ["Clock", "clock"], ["Chart", "chart-a"]]) {
      const warning = warnings.find((text) => text.includes(`"${name}"`));
      assert.ok(warning, `no warning for ${name}`);
      assert.match(warning, new RegExp(`#${id}`));
    }
  });

  test("LiveView's own hooks (Phoenix.*) are never reported", (t) => {
    const warnings = [];
    t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
    const body = PAGE.replace(
      "</div>",
      `<input id="upload" type="file" data-phx-hook="Phoenix.LiveFileUpload" /><div id="wrap" phx-hook="Phoenix.FocusWrap"></div></div>`,
    );
    const { offline, liveSocket } = setup({ body, online: false });

    offline.start(liveSocket);

    assert.deepEqual(warnings, []);
  });

  test("hooks named in exclude are neither mounted nor reported", (t) => {
    const warnings = [];
    t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
    const log = [];
    const { offline, liveSocket } = setup({
      body: PAGE_WITH_CHART,
      online: false,
      exclude: ["LiveSlice", "Clock", "Chart", "Note"],
      hooks: { List: recordingHook("List", log), Note: recordingHook("Note", log) },
    });

    offline.start(liveSocket);

    assert.deepEqual(log, ["List mounted offline #list"]);
    assert.deepEqual(warnings, []);
  });

  test("mountAll takes every hook of the page: object hooks mount offline, hook classes are left to LiveView", (t) => {
    const warnings = [];
    t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
    const log = [];
    class Clock {}
    const everyHook = { List: recordingHook("List", log), Note: recordingHook("Note", log), Clock };
    const { offline, liveSocket } = setup({ online: false, hooks: everyHook, mountAll: true, exclude: ["LiveSlice"] });

    offline.start(liveSocket);

    assert.equal(offline.hooks.Clock, Clock);
    assert.deepEqual(Object.keys(offline.hooks).sort(), ["Clock", "List", "Note"]);
    assert.deepEqual(log, ["List mounted offline #list", "Note mounted offline #note"]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /"Clock".*#clock.*class/);
  });
});

describe("the offline instance", () => {
  const mountOne = (definition) => {
    let instance;
    const { offline, liveSocket } = setup({
      online: false,
      hooks: {
        List: {
          ...definition,
          mounted() {
            instance = this;
          },
        },
      },
    });
    offline.start(liveSocket);
    return { instance, liveSocket };
  };

  test("has el, liveSocket and offline: true, and keeps the hook's own properties", () => {
    const { instance, liveSocket } = mountOne({ label: "tasks" });

    assert.equal(instance.el.id, "list");
    assert.equal(instance.liveSocket, liveSocket);
    assert.equal(instance.offline, true);
    assert.equal(instance.label, "tasks");
  });

  test("pushEvent and pushEventTo reject with an offline error, or ignore a push with a reply callback", async () => {
    const { instance } = mountOne();
    let replied = false;

    await assert.rejects(instance.pushEvent("save", {}), /offline.*"save"/);
    await assert.rejects(instance.pushEventTo("#x", "save", {}), /offline/);
    assert.equal(
      instance.pushEvent("save", {}, () => (replied = true)),
      undefined,
    );
    assert.equal(
      instance.pushEventTo("#x", "save", {}, () => (replied = true)),
      undefined,
    );
    await nextTurn();
    assert.equal(replied, false);
    assert.throws(() => instance.upload("avatar", []), /offline/);
  });

  test("handleEvent registers nothing, and js() uses the LiveSocket's public commands", () => {
    const { instance, liveSocket } = mountOne();

    const ref = instance.handleEvent("refresh", () => assert.fail("no server events offline"));
    instance.removeHandleEvent(ref);
    instance.js().show(instance.el);
    instance.js().exec("[[\"show\",{}]]");

    assert.deepEqual(liveSocket.executed, [
      ["show", "list"],
      ["exec", "list", "[[\"show\",{}]]"],
    ]);
  });
});

describe("handover", () => {
  test("LiveView's mount of a hook first destroys the offline instance on that element", () => {
    const context = setup({ online: false });
    context.offline.start(context.liveSocket);

    join(context, ["list"]);

    assert.deepEqual(context.log, [
      "List mounted offline #list",
      "Note mounted offline #note",
      "List destroyed offline #list",
      "List mounted live #list",
      // the join swept the rest
      "Note destroyed offline #note",
    ]);
  });

  test("the join destroys the remaining offline instances, last first, and clears the offline state", () => {
    const changes = [];
    const context = setup({ online: false, onChange: (active) => changes.push(active) });
    context.offline.start(context.liveSocket);

    join(context, []);

    assert.deepEqual(context.log.slice(2), ["Note destroyed offline #note", "List destroyed offline #list"]);
    assert.equal(context.offline.active, false);
    assert.equal(offlineAttribute(context.document), false);
    assert.deepEqual(changes, [true, false]);
  });

  test("a live instance destroyed later is never followed by an offline one", () => {
    const context = setup();
    context.offline.start(context.liveSocket);
    const [list] = join(context, ["list"]);

    list.destroyed();
    context.liveSocket.socket.fail();

    assert.deepEqual(context.log, ["List mounted live #list", "List destroyed live #list"]);
  });

  test("stop() destroys the offline instances and stops watching", () => {
    const context = setup({ online: false });
    context.offline.start(context.liveSocket);

    context.offline.stop();
    context.liveSocket.socket.fail();

    assert.deepEqual(context.log.slice(2), ["Note destroyed offline #note", "List destroyed offline #list"]);
    assert.equal(offlineAttribute(context.document), false);
  });
});

describe("with the LiveSlice bridge", () => {
  test("offline, the queue holds with no attempt counted; after the join, the bridge sends it from attempt 1", async () => {
    const storage = createMemoryStorage();
    await storage.set("tasks", {
      version: 1,
      state: { tasks: ["tea"] },
      pending: [{ id: "m1", action: "add", args: ["milk"], attempts: 0 }],
    });
    const store = createStore("tasks", {
      state: { tasks: [] },
      actions: { add: { apply: (state, title) => ({ tasks: [...state.tasks, title] }), server: "add" } },
      persist: { keys: ["tasks"], storage },
    });
    const context = setup({ online: false, hooks: { LiveSlice: createLiveSliceHook() } });
    context.offline.start(context.liveSocket);

    await store.ready;
    store.actions.add("bread");
    await nextTurn();
    assert.deepEqual(store.getState().tasks, ["tea", "milk", "bread"]);
    assert.equal(store.attempts("m1"), 0);

    setOnline(context.window, true);
    const live = new FakeLiveView();
    join({ ...context, live }, ["tasks-store"]);
    await nextTurn();

    assert.deepEqual(
      live.actions().map(({ payload }) => [payload.args[0], payload.attempt]),
      [["milk", 1]],
    );
  });

  // A kept page whose session token is stale makes LiveView answer the join
  // with "stale", and the client reloads the page (onJoinError in view.ts).
  test("actions queued offline survive that reload and are sent once each, in order, after the join", async () => {
    const storage = createMemoryStorage();
    const tasksStore = () =>
      createStore("tasks", {
        state: { tasks: [] },
        actions: { add: { apply: (state, title) => ({ tasks: [...state.tasks, title] }), server: "add" } },
        persist: { keys: ["tasks"], storage },
      });

    // The page served by the worker, offline.
    const before = tasksStore();
    const first = setup({ online: false, hooks: { LiveSlice: createLiveSliceHook() } });
    first.offline.start(first.liveSocket);
    await before.ready;
    before.actions.add("milk");
    before.actions.add("bread");
    await before.flush(); // what pagehide does on the reload

    // The reloaded page, with the server back.
    await resetStores();
    const after = tasksStore();
    const second = setup({ hooks: { LiveSlice: createLiveSliceHook() } });
    second.offline.start(second.liveSocket);
    await after.ready;
    const live = new FakeLiveView();
    join({ ...second, live }, ["tasks-store"]);
    await nextTurn();
    live.actions()[0].respond({ ok: true });
    await nextTurn();

    assert.deepEqual(
      live.actions().map(({ payload }) => [payload.args[0], payload.attempt]),
      [
        ["milk", 1],
        ["bread", 1],
      ],
    );
  });
});
