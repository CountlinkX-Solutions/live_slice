// `live_slice:patch` with `ops`: entries of a map key set, merged or deleted,
// items appended or prepended to a list key, on the confirmed state.
import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createStore, resetStores } from "../js/live_slice/store.js";
import { createLiveSliceHook } from "../js/live_slice/bridge.js";
import { createMemoryStorage } from "../js/live_slice/storage.js";
import { FakeLiveView, createDom, nextTurn } from "./support/fake_live_view.js";

beforeEach(() => resetStores());

function mount({ mirror } = {}) {
  const window = createDom();
  const el = window.document.createElement("div");
  el.id = "dashboard-store";
  el.setAttribute("data-store", "dashboard");
  el.setAttribute("data-actions", "");
  if (mirror) el.setAttribute("data-mirror", JSON.stringify(mirror));
  window.document.body.appendChild(el);
  const live = new FakeLiveView();
  live.mount(createLiveSliceHook(), el);
  const patch = (payload) => live.pushEvent("live_slice:patch", { store: "dashboard", ...payload });
  return { live, patch };
}

const north = { open: 3, done: 1 };
const south = { open: 0, done: 5 };

function dashboard(options = {}) {
  return createStore("dashboard", {
    state: { districts: { north, south }, feed: [3, 2, 1], team: { ana: { name: "Ana", issues: 1 } }, selected: null },
    actions: {
      close: {
        apply: (state, name) => ({ districts: { ...state.districts, [name]: { ...state.districts[name], open: 0 } } }),
        server: "close",
      },
    },
    ...options,
  });
}

describe("ops", () => {
  test("put sets entries of a map key; the other entries keep their identity", () => {
    const store = dashboard();
    const { patch } = mount();

    patch({ ops: [["put", "districts", { north: { open: 4, done: 1 }, east: { open: 1, done: 0 } }]] });

    const { districts } = store.getState();
    assert.deepEqual(districts, { north: { open: 4, done: 1 }, south, east: { open: 1, done: 0 } });
    assert.equal(districts.south, south);
  });

  test("merge merges fields into entries, and sets an entry that is missing or not an object", () => {
    const store = dashboard();
    const { patch } = mount();

    patch({ ops: [["merge", "team", { ana: { issues: 2 }, bo: { name: "Bo" } }]] });

    assert.deepEqual(store.getState().team, { ana: { name: "Ana", issues: 2 }, bo: { name: "Bo" } });
  });

  test("delete removes entries by key", () => {
    const store = dashboard();
    const { patch } = mount();

    patch({ ops: [["delete", "districts", ["north", "west"]]] });

    assert.deepEqual(store.getState().districts, { south });
  });

  test("append and prepend add items to a list key, keeping at most `limit`", () => {
    const store = dashboard({ state: { feed: [3, 2, 1], lines: ["a"] } });
    const { patch } = mount();

    patch({
      ops: [
        ["prepend", "feed", [5, 4], 4],
        ["append", "lines", ["b", "c"]],
        ["append", "missing", [1], 1],
      ],
    });

    assert.deepEqual(store.getState().feed, [5, 4, 3, 2]);
    assert.deepEqual(store.getState().lines, ["a", "b", "c"]);
    assert.deepEqual(store.getState().missing, [1]);
    patch({ ops: [["append", "lines", ["d", "e"], 2]] });
    assert.deepEqual(store.getState().lines, ["d", "e"]);
  });

  test("a key that holds no map is treated as an empty one", () => {
    const store = dashboard({ state: { districts: null } });
    const { patch } = mount();

    patch({ ops: [["put", "districts", { north }]] });

    assert.deepEqual(store.getState().districts, { north });
  });

  test("state and ops in one event: the state first, then the ops in order, in one write", () => {
    const store = dashboard();
    const { patch } = mount();
    const seen = [];
    store.subscribe((state) => seen.push(state));

    patch({
      state: { selected: "north", districts: {} },
      ops: [
        ["put", "districts", { north }],
        ["merge", "districts", { north: { open: 9 } }],
      ],
    });

    assert.equal(seen.length, 1);
    assert.equal(store.getState().selected, "north");
    assert.deepEqual(store.getState().districts, { north: { open: 9, done: 1 } });
  });

  test("apply to the confirmed state: a pending action stays applied on top, and its rollback keeps the ops", () => {
    const store = dashboard();
    const { live, patch } = mount();

    store.actions.close("north");
    patch({ ops: [["put", "districts", { north: { open: 5, done: 1 } }]] });
    assert.deepEqual(store.getState().districts.north, { open: 0, done: 1 });
    assert.deepEqual(store.getConfirmed("districts").north, { open: 5, done: 1 });

    live.actions()[0].respond({ ok: false, reason: "refused" });
    return nextTurn().then(() => {
      assert.deepEqual(store.getState().districts.north, { open: 5, done: 1 });
    });
  });

  test("a mirrored key changed by ops is not pushed back", async () => {
    const store = dashboard();
    const { live, patch } = mount({ mirror: { team: {} } });

    patch({ ops: [["merge", "team", { ana: { issues: 7 } }]] });
    await new Promise((resolve) => setTimeout(resolve, 5));

    assert.equal(store.getState().team.ana.issues, 7);
    assert.deepEqual(live.mirrored(), []);
  });

  test("a local change of a mirrored key waiting in its debounce is still pushed after ops on that key", async () => {
    const store = dashboard();
    const { live, patch } = mount({ mirror: { team: { debounce: 20 } } });

    store.setState({ team: { ...store.getState().team, bea: { name: "Bea", issues: 0 } } });
    patch({ ops: [["merge", "team", { ana: { issues: 7 } }]] });
    await new Promise((resolve) => setTimeout(resolve, 60));

    // The server held Ana only: the local Bea still has to reach it.
    assert.deepEqual(live.mirrored(), [
      {
        store: "dashboard",
        key: "team",
        value: { ana: { name: "Ana", issues: 7 }, bea: { name: "Bea", issues: 0 } },
      },
    ]);
  });

  test("go through reducers, and a persisted key is written like a patched one", async () => {
    const storage = createMemoryStorage();
    const store = dashboard({
      state: { districts: {}, total: 0 },
      reducers: { districts: (confirmed, districts) => ({ total: Object.keys(districts).length }) },
      persist: { keys: ["districts"], storage },
    });
    await store.ready;
    const { patch } = mount();

    patch({ ops: [["put", "districts", { north, south }]] });
    await store.flush();

    assert.equal(store.getState().total, 2);
    assert.deepEqual((await storage.get("dashboard")).state.districts, { north, south });
  });

  test("a malformed op is reported and skipped; the others apply", (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args[0]));
    const store = dashboard();
    const { patch } = mount();

    patch({
      ops: [
        ["replace", "districts", {}],
        ["constructor", "districts", {}],
        ["put", "districts", [1]],
        ["prepend", "feed", [9], -1],
        "put",
        ["delete", "team", ["ana"]],
      ],
    });

    assert.deepEqual(store.getState().team, {});
    assert.deepEqual(store.getState().districts, { north, south });
    assert.deepEqual(store.getState().feed, [3, 2, 1]);
    assert.equal(errors.length, 5);
  });

  test("an event for another store, or with neither state nor ops, changes nothing", () => {
    const store = dashboard();
    const { live, patch } = mount();
    const before = store.getState();

    live.pushEvent("live_slice:patch", { store: "other", ops: [["delete", "districts", ["north"]]] });
    patch({});
    patch({ ops: "nope" });

    assert.equal(store.getState(), before);
  });
});
