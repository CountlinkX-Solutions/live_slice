// A page whose bridges for a store do not send its server actions (none has
// data-actions) cannot drain the store's queue: the bridge says so, once.
import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createStore, resetStores } from "../js/live_slice/store.js";
import { createLiveSliceHook } from "../js/live_slice/bridge.js";
import { FakeLiveView, createDom } from "./support/fake_live_view.js";

beforeEach(() => resetStores());

const later = () => new Promise((resolve) => setTimeout(resolve, 5));

function page({ actions = false, store = "tasks" } = {}) {
  const window = createDom();
  globalThis.document = window.document;
  const el = window.document.createElement("div");
  el.id = `${store}-${actions ? "sender" : "reader"}`;
  el.setAttribute("data-store", store);
  if (actions) el.setAttribute("data-actions", "");
  window.document.body.appendChild(el);
  const live = new FakeLiveView();
  return { hook: live.mount(createLiveSliceHook(), el), live };
}

const tasks = () =>
  createStore("tasks", {
    state: { tasks: [] },
    actions: { add: { apply: (state, title) => ({ tasks: [...state.tasks, title] }), server: "add_task" } },
  });

describe("a queue no bridge of the page sends", () => {
  test("is reported once, with how many actions wait", async (t) => {
    const warnings = t.mock.method(console, "warn", () => {});
    const store = tasks();
    store.actions.add("Tea");
    page();
    await later();

    assert.equal(warnings.mock.callCount(), 1);
    const message = String(warnings.mock.calls[0].arguments[0]);
    assert.match(message, /"tasks"/);
    assert.match(message, /1 queued server action/);
    assert.match(message, /data-actions/);

    store.actions.add("Milk");
    await later();
    assert.equal(warnings.mock.callCount(), 1);
  });

  test("a call made later on such a page is reported too", async (t) => {
    const warnings = t.mock.method(console, "warn", () => {});
    const store = tasks();
    page();
    await later();
    assert.equal(warnings.mock.callCount(), 0);

    store.actions.add("Tea");
    await later();
    assert.equal(warnings.mock.callCount(), 1);
  });

  test("nothing is said when a bridge of the page sends them", async (t) => {
    const warnings = t.mock.method(console, "warn", () => {});
    const store = tasks();
    store.actions.add("Tea");
    page();
    page({ actions: true });
    await later();
    assert.equal(warnings.mock.callCount(), 0);
  });
});
