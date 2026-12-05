import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createMemoryStorage, resetStores } from "live_slice";
import { createTasksStore } from "../js/tasks_store.js";
import { TaskFormHook, TaskListHook, TaskStatusHook } from "../js/tasks_hooks.js";
import { createDom, mountHook } from "./support/hooks.js";

beforeEach(() => resetStores());

const tasks = [
  { id: "t1", title: "Buy tea", done: false },
  { id: "t2", title: "Call Ana", done: true },
];

const newStore = () => createTasksStore({ storage: createMemoryStorage() });

// What the bridge does to a call that got no reply after every attempt: the
// store keeps it as failed.
function failCall(store, id) {
  while (!store.exhausted(id)) store.recordAttempt(id);
  store.pushFailed(id);
}

describe("TaskListHook", () => {
  const mountList = () => {
    const { document } = createDom(`<ul id="task-list"><li>Loading…</li></ul>`);
    const el = document.getElementById("task-list");
    return { hook: mountHook(TaskListHook, el), el, document };
  };
  const items = (el) =>
    [...el.querySelectorAll("[data-task-id]")].map((item) => ({
      id: item.dataset.taskId,
      title: item.querySelector("[data-task-title]").textContent,
      done: item.querySelector("[data-task-toggle]").checked,
      pending: item.querySelector("[data-task-pending]") !== null,
    }));

  test("draws the tasks of the store, without pushing events", () => {
    const store = newStore();
    store.setState({ tasks });
    const { el, hook } = mountList();

    assert.deepEqual(items(el), [
      { id: "t1", title: "Buy tea", done: false, pending: false },
      { id: "t2", title: "Call Ana", done: true, pending: false },
    ]);
    assert.deepEqual(hook.pushed, []);
  });

  test("says so when there are no tasks, once the saved list was read", async () => {
    await newStore().ready;
    const { el } = mountList();

    assert.match(el.textContent, /No tasks yet/);
  });

  test("redraws on every change and marks tasks with an unsaved change until it is settled", () => {
    const store = newStore();
    const { el } = mountList();

    store.actions.addTask("t3", "Water the plants");
    assert.deepEqual(items(el), [{ id: "t3", title: "Water the plants", done: false, pending: true }]);

    store.confirm(store.pending()[0].id);
    assert.deepEqual(items(el), [{ id: "t3", title: "Water the plants", done: false, pending: false }]);
  });

  test("ticking a checkbox and clicking remove call the store actions", () => {
    const store = newStore();
    store.setState({ tasks });
    const { el, document } = mountList();

    const toggle = el.querySelector(`[data-task-id="t1"] [data-task-toggle]`);
    toggle.checked = true;
    toggle.dispatchEvent(new document.defaultView.Event("change", { bubbles: true }));
    el.querySelector(`[data-task-id="t2"] [data-task-remove]`).click();

    assert.deepEqual(
      store.pending().map(({ server, args }) => [server, args]),
      [
        ["toggle_task", ["t1", true]],
        ["remove_task", ["t2"]],
      ],
    );
    assert.deepEqual(items(el), [{ id: "t1", title: "Buy tea", done: true, pending: true }]);
  });

  test("marks a task whose change was never answered as not sent, with Retry and Discard", (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const store = newStore();
    store.setState({ tasks });
    const { el } = mountList();
    const item = () => el.querySelector(`[data-task-id="t1"]`);
    store.actions.renameTask("t1", "Buy green tea");
    const [{ id }] = store.pending();

    failCall(store, id);
    assert.equal(item().querySelector("[data-task-failed]").textContent, "not sent");
    assert.equal(item().querySelector("[data-task-pending]"), null);
    // The hooks listen to onFailed: the library has nothing to warn about.
    assert.equal(warn.mock.callCount(), 0);

    item().querySelector("[data-task-retry]").click();
    assert.equal(store.pending()[0].failed, undefined);
    assert.equal(item().querySelector("[data-task-failed]"), null);
    assert.notEqual(item().querySelector("[data-task-pending]"), null);

    failCall(store, id);
    item().querySelector("[data-task-discard]").click();
    assert.deepEqual(store.pending(), []);
    assert.equal(item().querySelector("[data-task-title]").textContent, "Buy tea");
    assert.equal(item().querySelector("[data-task-failed]"), null);
  });

  test("renders titles as text, never as markup", () => {
    const store = newStore();
    store.setState({ tasks: [{ id: "t1", title: `<img src=x onerror="alert(1)">`, done: false }] });
    const { el } = mountList();

    assert.equal(el.querySelector("img"), null);
    assert.match(el.textContent, /<img src=x/);
  });

  test("stops drawing once destroyed", async () => {
    const store = newStore();
    await store.ready;
    const { el, hook } = mountList();

    hook.destroyed();
    store.setState({ tasks });

    assert.match(el.textContent, /No tasks yet/);
  });

  test("keeps the server's placeholder until the persisted list is restored, then draws it", async () => {
    const storage = createMemoryStorage();
    await storage.set("tasks", { version: 1, state: { tasks }, pending: [] });
    const store = createTasksStore({ storage });
    const { el } = mountList();

    assert.equal(el.textContent, "Loading…");
    await store.ready;
    assert.deepEqual(
      items(el).map(({ title }) => title),
      ["Buy tea", "Call Ana"],
    );
  });

  describe("renaming", () => {
    const field = (el) => el.querySelector("[data-task-title-input]");
    const startRename = (el, id = "t1") => el.querySelector(`[data-task-id="${id}"] [data-task-rename]`).click();
    const type = (el, document, value) => {
      field(el).value = value;
      field(el).dispatchEvent(new document.defaultView.Event("input", { bubbles: true }));
    };
    const press = (el, document, key) =>
      field(el).dispatchEvent(new document.defaultView.KeyboardEvent("keydown", { key, bubbles: true }));

    test("Rename turns the title into a focused field; Enter renames the task", () => {
      const store = newStore();
      store.setState({ tasks });
      const { el, document } = mountList();

      startRename(el);
      assert.equal(field(el).value, "Buy tea");
      assert.equal(document.activeElement, field(el));

      type(el, document, "Buy green tea");
      press(el, document, "Enter");

      assert.equal(field(el), null);
      assert.deepEqual(
        store.pending().map(({ server, args }) => [server, args]),
        [["rename_task", ["t1", "Buy green tea"]]],
      );
      assert.deepEqual(items(el)[0], { id: "t1", title: "Buy green tea", done: false, pending: true });
    });

    test("Escape and Cancel leave the title as it was", () => {
      const store = newStore();
      store.setState({ tasks });
      const { el, document } = mountList();

      startRename(el);
      type(el, document, "Buy green tea");
      press(el, document, "Escape");
      startRename(el, "t2");
      el.querySelector("[data-task-cancel]").click();

      assert.equal(field(el), null);
      assert.deepEqual(store.pending(), []);
      assert.deepEqual(
        items(el).map(({ title }) => title),
        ["Buy tea", "Call Ana"],
      );
    });

    test("Save renames like Enter, and an unchanged or blank title renames nothing", () => {
      const store = newStore();
      store.setState({ tasks });
      const { el, document } = mountList();

      startRename(el);
      type(el, document, "  ");
      press(el, document, "Enter");
      startRename(el);
      press(el, document, "Enter");
      startRename(el);
      type(el, document, "Buy green tea");
      el.querySelector("[data-task-save]").click();

      assert.deepEqual(
        store.pending().map(({ args }) => args),
        [["t1", "Buy green tea"]],
      );
    });

    test("the field keeps its draft and the focus while the list redraws", () => {
      const store = newStore();
      store.setState({ tasks });
      const { el, document } = mountList();
      startRename(el);
      type(el, document, "Buy gr");

      store.setState({ tasks: [...tasks, { id: "t3", title: "Water the plants", done: false }] });

      assert.equal(field(el).value, "Buy gr");
      assert.equal(document.activeElement, field(el));
      assert.equal(el.querySelectorAll("[data-task-id]").length, 3);
    });

    test("the field goes away when the task does", () => {
      const store = newStore();
      store.setState({ tasks });
      const { el } = mountList();
      startRename(el);

      store.setState({ tasks: [tasks[1]] });
      store.setState({ tasks });

      assert.equal(field(el), null);
    });
  });

  test("destroyed before the list is restored, draws nothing", async () => {
    const store = createTasksStore({ storage: createMemoryStorage() });
    const { el, hook } = mountList();

    hook.destroyed();
    await store.ready;

    assert.equal(el.textContent, "Loading…");
  });
});

describe("TaskFormHook", () => {
  const mountForm = () => {
    const { document } = createDom(`<form id="task-form">
      <fieldset disabled><input name="title" /><button type="submit">Add</button></fieldset>
    </form>`);
    const el = document.getElementById("task-form");
    return { hook: mountHook(TaskFormHook, el), el, document };
  };
  const submit = (el, document) => el.dispatchEvent(new document.defaultView.Event("submit", { cancelable: true }));

  test("enables the form, adds the typed task and clears the input", () => {
    const store = newStore();
    const { el, document } = mountForm();
    el.elements.title.value = "  Buy tea ";

    const allowed = submit(el, document);

    assert.equal(el.querySelector("fieldset").disabled, false);
    assert.equal(allowed, false);
    assert.deepEqual(
      store.getState().tasks.map(({ title }) => title),
      ["Buy tea"],
    );
    assert.equal(el.elements.title.value, "");
  });

  test("ignores a blank title", () => {
    const store = newStore();
    const { el, document } = mountForm();
    el.elements.title.value = "   ";

    submit(el, document);

    assert.deepEqual(store.pending(), []);
  });

  test("stops handling submits once destroyed", () => {
    const store = newStore();
    const { el, document, hook } = mountForm();

    hook.destroyed();
    el.elements.title.value = "Buy tea";
    submit(el, document);

    assert.deepEqual(store.pending(), []);
  });
});

describe("TaskStatusHook", () => {
  const mountStatus = ({ offline = false } = {}) => {
    const { document } = createDom(`<div id="task-status">
      <span data-status="connection">Connecting…</span>
      <span data-status="saving">Saved</span>
      <button type="button" data-action="toggle-offline" disabled>Simulate offline</button>
      <p data-status="rejection" hidden></p>
      <p data-status="conflict" hidden></p>
    </div>`);
    const el = document.getElementById("task-status");
    const calls = [];
    const liveSocket = { disconnect: () => calls.push("disconnect"), connect: () => calls.push("connect") };
    const hook = mountHook({ ...TaskStatusHook, liveSocket, ...(offline ? { offline } : {}) }, el);
    const text = (name) => el.querySelector(`[data-status="${name}"]`).textContent;
    return { hook, el, calls, text, button: el.querySelector("[data-action=toggle-offline]") };
  };

  test("counts the unsaved changes from onPending and onSettled", () => {
    const store = newStore();
    const { text } = mountStatus();

    store.actions.addTask("t1", "Buy tea");
    store.actions.addTask("t2", "Call Ana");
    assert.equal(text("saving"), "Saving 2 changes…");

    store.confirm(store.pending()[0].id);
    assert.equal(text("saving"), "Saving 1 change…");

    store.reject(store.pending()[0].id, "duplicate_title");
    assert.equal(text("saving"), "Saved");
  });

  test("counts the changes that were never answered apart, as not sent", () => {
    const store = newStore();
    const { text } = mountStatus();
    store.actions.addTask("t1", "Buy tea");
    store.actions.addTask("t2", "Call Ana");

    failCall(store, store.pending()[0].id);
    assert.equal(text("saving"), "Saving 1 change… · 1 change not sent: retry or discard it in the list");

    failCall(store, store.pending()[1].id);
    assert.equal(text("saving"), "2 changes not sent: retry or discard them in the list");

    store.retry(store.pending()[0].id);
    assert.equal(text("saving"), "Saving 1 change… · 1 change not sent: retry or discard it in the list");
    store.discard(store.pending()[1].id);
    assert.equal(text("saving"), "Saving 1 change…");
  });

  test("shows the connection state from the hook's lifecycle callbacks", () => {
    newStore();
    const { hook, el, text } = mountStatus();
    const state = () => el.querySelector(`[data-status="connection"]`).dataset.state;

    assert.equal(text("connection"), "Online");
    hook.disconnected();
    assert.equal(text("connection"), "Offline: changes wait in this browser");
    assert.equal(state(), "offline");
    hook.reconnected();
    assert.equal(text("connection"), "Online");
    assert.equal(state(), "online");
  });

  test("shows the last rejection", () => {
    const store = newStore();
    const { el, text } = mountStatus();

    store.actions.addTask("t1", "Buy tea");
    store.reject(store.pending()[0].id, "duplicate_title");

    assert.equal(el.querySelector(`[data-status="rejection"]`).hidden, false);
    assert.equal(text("rejection"), `Not saved: "Buy tea" (a task with this title already exists).`);
  });

  test("shows a conflict with the server's title, and not as a rejection", () => {
    const store = newStore();
    store.setState({ tasks: [{ id: "t1", title: "Buy tea", done: false, version: 1 }] });
    const { el, text } = mountStatus();
    store.actions.renameTask("t1", "Buy green tea");

    store.conflict(store.pending()[0].id, { tasks: [{ id: "t1", title: "Buy black tea", done: false, version: 2 }] });

    assert.equal(el.querySelector(`[data-status="conflict"]`).hidden, false);
    assert.equal(
      text("conflict"),
      `Not renamed to "Buy green tea": someone else changed this task first. It is now "Buy black tea".`,
    );
    assert.equal(el.querySelector(`[data-status="rejection"]`).hidden, true);
    assert.equal(text("saving"), "Saved");
  });

  test("says so when a conflicting change was applied again, and still counts it as unsaved", () => {
    const store = newStore();
    store.setState({ tasks: [{ id: "t1", title: "Buy tea", done: false, version: 1 }] });
    const { text } = mountStatus();
    store.actions.toggleTask("t1", true);

    store.conflict(store.pending()[0].id, { tasks: [{ id: "t1", title: "Buy black tea", done: false, version: 2 }] });

    assert.equal(
      text("conflict"),
      `"Buy black tea" was changed elsewhere first; your change was applied again on top of it.`,
    );
    assert.equal(text("saving"), "Saving 1 change…");
  });

  test("the offline button disconnects and reconnects the LiveSocket", () => {
    newStore();
    const { button, calls } = mountStatus();

    assert.equal(button.disabled, false);
    button.click();
    assert.equal(button.textContent, "Reconnect");
    button.click();
    assert.equal(button.textContent, "Simulate offline");
    assert.deepEqual(calls, ["disconnect", "connect"]);
  });

  test("mounted offline (before the LiveView joined), says so and keeps the offline button off", () => {
    newStore();
    const { text, button, el } = mountStatus({ offline: true });

    assert.equal(text("connection"), "Offline: changes wait in this browser");
    assert.equal(el.querySelector(`[data-status="connection"]`).dataset.state, "offline");
    assert.equal(button.disabled, true);
  });

  test("stops updating once destroyed", () => {
    const store = newStore();
    const { hook, text } = mountStatus();

    hook.destroyed();
    store.actions.addTask("t1", "Buy tea");

    assert.equal(text("saving"), "Saved");
  });
});
