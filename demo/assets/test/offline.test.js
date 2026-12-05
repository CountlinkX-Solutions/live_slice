import { test, beforeEach, afterEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createLiveSliceHook, createMemoryStorage, resetStores } from "live_slice";
import { createOfflineMount } from "live_slice/offline";
import { SERVICE_WORKER_URL, setupServiceWorker } from "../js/offline.js";
import { createTasksStore } from "../js/tasks_store.js";
import { TaskFormHook, TaskListHook, TaskStatusHook } from "../js/tasks_hooks.js";
import { createMapStore, toFeatureCollection } from "../js/map_store.js";
import { createClientTableHook } from "../js/client_table.js";
import { createDom } from "./support/hooks.js";

beforeEach(() => resetStores());

describe("setupServiceWorker", () => {
  const page = (meta) =>
    createDom(`${meta}
      <div id="sw-update" hidden><button type="button" data-action="activate-update">Reload</button></div>`).document;

  const setup = (document) => {
    const calls = [];
    const reloads = [];
    setupServiceWorker({
      document,
      register: async (options) => (calls.push(options), null),
      reload: () => reloads.push(true),
    });
    return { calls, reloads };
  };

  test("registers the worker when the server's flag is on, and asks to remove it otherwise", () => {
    const on = setup(page(`<meta name="service-worker" content="enabled">`));
    const off = setup(page(`<meta name="service-worker" content="disabled">`));
    const missing = setup(page(""));

    assert.deepEqual(
      [on, off, missing].map(({ calls }) => [calls[0].url, calls[0].enabled]),
      [
        [SERVICE_WORKER_URL, true],
        [SERVICE_WORKER_URL, false],
        [SERVICE_WORKER_URL, false],
      ],
    );
  });

  test("a waiting update shows the notice, whose button lets it take over; the new worker reloads the page", () => {
    const document = page(`<meta name="service-worker" content="enabled">`);
    const { calls, reloads } = setup(document);
    const notice = document.getElementById("sw-update");
    let activated = 0;

    calls[0].onUpdateReady(() => activated++);
    assert.equal(notice.hidden, false);
    notice.querySelector("button").click();
    assert.equal(activated, 1);

    calls[0].onControllerChange();
    assert.deepEqual(reloads, [true]);
  });

  test("a failed registration is reported, not thrown", async (t) => {
    const warnings = [];
    t.mock.method(console, "warn", (...args) => warnings.push(args));

    const result = await setupServiceWorker({
      document: page(`<meta name="service-worker" content="enabled">`),
      register: async () => {
        throw new TypeError("script 404");
      },
    });

    assert.equal(result, null);
    assert.equal(warnings.length, 1);
  });
});

describe("/tasks after an offline cold start", () => {
  // The dead render of /tasks, as the service worker kept it.
  const TASKS_PAGE = `<div id="phx-main" data-phx-main data-phx-session="token">
    <div id="tasks-store" phx-hook="LiveSlice" data-store="tasks" data-actions></div>
    <form id="task-form" phx-hook="TaskForm"><fieldset disabled><input name="title" /><button type="submit">Add</button></fieldset></form>
    <div id="task-status" phx-hook="TaskStatus">
      <span data-status="connection" data-state="connecting">Connecting…</span>
      <span data-status="saving"></span>
      <button type="button" data-action="toggle-offline" disabled>Simulate offline</button>
      <p data-status="rejection" hidden></p>
    </div>
    <ul id="task-list" phx-hook="TaskList"><li>Loading…</li></ul>
  </div>`;

  let offline;
  afterEach(() => offline?.stop());

  // LiveView's hook instances once the LiveView joined: server action pushes
  // wait for `respond`.
  function join(window, hooks) {
    const pushes = [];
    for (const id of ["tasks-store", "task-form", "task-status", "task-list"]) {
      const el = window.document.getElementById(id);
      const instance = {
        el,
        liveSocket: { connect() {}, disconnect() {} },
        pushEvent(event, payload, onReply) {
          if (onReply) return;
          return new Promise((resolve) => pushes.push({ event, payload, respond: resolve }));
        },
        handleEvent: (event, callback) => ({ event, callback }),
        removeHandleEvent() {},
        ...hooks[el.getAttribute("phx-hook")],
      };
      instance.mounted();
    }
    window.dispatchEvent(new window.CustomEvent("phx:page-loading-stop", { detail: { kind: "initial" } }));
    return pushes;
  }

  const view = (document) => ({
    connection: document.querySelector(`[data-status="connection"]`).textContent,
    saving: document.querySelector(`[data-status="saving"]`).textContent,
    formEnabled: !document.querySelector("#task-form fieldset").disabled,
    items: [...document.querySelectorAll("#task-list [data-task-id]")].map(
      (li) =>
        `${li.querySelector("[data-task-title]").textContent}${li.querySelector("[data-task-toggle]").checked ? " (done)" : ""}` +
        `${li.querySelector("[data-task-pending]") ? " *" : ""}`,
    ),
  });

  const submit = (window, title) => {
    const form = window.document.getElementById("task-form");
    form.elements.title.value = title;
    form.dispatchEvent(new window.Event("submit", { cancelable: true }));
  };

  test("draws the saved list, queues changes, and hands over to LiveView, which sends them once, in order", async () => {
    const storage = createMemoryStorage();
    await storage.set("tasks", {
      version: 1,
      state: { tasks: [{ id: "t1", title: "Buy tea", done: false }] },
      pending: [{ id: "m1", action: "toggleTask", args: ["t1", true], attempts: 0 }],
    });
    const store = createTasksStore({ storage });
    const window = createDom(TASKS_PAGE);
    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => false });
    const hooks = { LiveSlice: createLiveSliceHook(), TaskForm: TaskFormHook, TaskList: TaskListHook, TaskStatus: TaskStatusHook };
    offline = createOfflineMount({ hooks, document: window.document });

    offline.start({ getSocket: () => ({ onError: () => "1", off() {} }) });
    await store.ready;
    submit(window, "Call Ana");

    assert.deepEqual(view(window.document), {
      connection: "Offline: changes wait in this browser",
      saving: "Saving 2 changes…",
      formEnabled: true,
      items: ["Buy tea (done) *", "Call Ana *"],
    });
    assert.equal(window.document.documentElement.hasAttribute("data-live-slice-offline"), true);

    // The server is back and the LiveView joins.
    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => true });
    const pushes = join(window, offline.hooks);
    await new Promise((resolve) => setTimeout(resolve, 0));
    pushes[0].respond({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.deepEqual(
      pushes.map(({ payload }) => [payload.action, payload.args.at(-1), payload.attempt]),
      [
        ["toggle_task", true, 1],
        ["add_task", "Call Ana", 1],
      ],
    );
    assert.equal(view(window.document).connection, "Online");
    assert.equal(window.document.documentElement.hasAttribute("data-live-slice-offline"), false);

    // Only LiveView's form hook handles a submit now.
    submit(window, "Water the plants");
    assert.equal(store.pending().length, 2);
  });
});

describe("/map-client after an offline cold start", () => {
  // The dead render of the client table, as the service worker kept it.
  const MAP_CLIENT_PAGE = `<div id="phx-main" data-phx-main data-phx-session="token">
    <section id="client-table" phx-hook="ClientFeatureTable" phx-update="ignore">
      <p data-role="summary">Waiting for the map viewport.</p>
      <p data-role="timing"></p>
      <table><tbody data-role="rows"></tbody></table>
    </section>
  </div>`;

  // A tile as the chunk cache gives it back: typed-array columns.
  const tile = {
    count: 3,
    columns: {
      id: new Uint32Array([1, 2, 3]),
      lon: new Float32Array([1, 2, 30]),
      lat: new Float32Array([41, 42, 43]),
      category: ["sensor", "camera", "sensor"],
      city: ["Paris", "Paris", "Paris"],
      value: new Uint32Array([5, 6, 7]),
    },
  };

  let offline;
  afterEach(() => offline?.stop());

  test("the table hook draws the stored tiles without a server, then hands over to LiveView's instance", (t) => {
    const store = createMapStore();
    // What the map hook and its loader put in the store from the tile cache.
    store.setState({
      viewport: [0, 40, 10, 50],
      features: toFeatureCollection([tile]),
      featureTiles: { keys: ["3/4/2"], values: [tile] },
    });
    const window = createDom(MAP_CLIENT_PAGE);
    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => false });
    const ClientFeatureTable = createClientTableHook({ schedule: (run) => run() });
    offline = createOfflineMount({ hooks: { ClientFeatureTable }, document: window.document });

    offline.start({ getSocket: () => ({ onError: () => "1", off() {} }) });

    const el = window.document.getElementById("client-table");
    const rowIds = () => [...el.querySelectorAll("tr[data-feature-id]")].map((tr) => tr.dataset.featureId);
    assert.deepEqual(rowIds(), ["1", "2"]);
    store.actions.toggleLayer("camera");
    assert.deepEqual(rowIds(), ["1"]);

    // The server is back: LiveView mounts its own instance on the same element.
    const instance = { el, pushEvent() {}, handleEvent() {}, removeHandleEvent() {}, ...offline.hooks.ClientFeatureTable };
    instance.mounted();
    window.dispatchEvent(new window.CustomEvent("phx:page-loading-stop", { detail: { kind: "initial" } }));

    assert.deepEqual(rowIds(), ["1"]);
    const selections = t.mock.method(store.actions, "select");
    el.querySelector("tr[data-feature-id='1'] td").click();
    assert.equal(store.getState().selectedId, 1);
    assert.equal(selections.mock.callCount(), 1, "one click listener: the offline instance was destroyed");
  });
});
