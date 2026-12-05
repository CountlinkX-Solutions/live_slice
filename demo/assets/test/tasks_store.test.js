import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createMemoryStorage, resetStores } from "live_slice";
import {
  createTasksStore,
  describeConflict,
  describeRejection,
  failedTaskCalls,
  newTaskId,
  pendingTaskIds,
} from "../js/tasks_store.js";

beforeEach(() => resetStores());

const tea = { id: "t1", title: "Buy tea", done: false };

describe("createTasksStore", () => {
  test("starts with no tasks and persists the list", async () => {
    const storage = createMemoryStorage();
    await storage.set("tasks", { version: 1, state: { tasks: [tea] } });

    const store = createTasksStore({ storage });
    assert.deepEqual(store.getState(), { tasks: [] });

    await store.ready;
    assert.deepEqual(store.getState().tasks, [tea]);
  });

  test("addTask appends a trimmed task at once and sends add_task", () => {
    const store = createTasksStore({ storage: createMemoryStorage() });

    store.actions.addTask("t1", "  Buy tea ");

    assert.deepEqual(store.getState().tasks, [tea]);
    assert.deepEqual(store.pending()[0], {
      id: store.pending()[0].id,
      action: "addTask",
      server: "add_task",
      args: ["t1", "  Buy tea "],
      record: ["task", "t1"],
      at: store.pending()[0].at,
    });
  });

  test("addTask leaves a task id that is already listed alone, so a replay adds nothing twice", () => {
    const store = createTasksStore({ storage: createMemoryStorage() });
    store.setState({ tasks: [tea] });

    store.actions.addTask("t1", "Buy tea");

    assert.deepEqual(store.getState().tasks, [tea]);
  });

  test("toggleTask sets the done flag to the given value and sends toggle_task", () => {
    const store = createTasksStore({ storage: createMemoryStorage() });
    store.setState({ tasks: [tea] });

    store.actions.toggleTask("t1", true);
    store.actions.toggleTask("t1", true);
    store.actions.toggleTask("missing", false);

    assert.deepEqual(store.getState().tasks, [{ ...tea, done: true }]);
    assert.deepEqual(
      store.pending().map(({ server, args }) => [server, args]),
      [
        ["toggle_task", ["t1", true]],
        ["toggle_task", ["t1", true]],
        ["toggle_task", ["missing", false]],
      ],
    );
  });

  test("removeTask removes the task and sends remove_task", () => {
    const store = createTasksStore({ storage: createMemoryStorage() });
    store.setState({ tasks: [tea, { id: "t2", title: "Call Ana", done: true }] });

    store.actions.removeTask("t1");

    assert.deepEqual(
      store.getState().tasks.map(({ id }) => id),
      ["t2"],
    );
    assert.equal(store.pending()[0].server, "remove_task");
  });
});

describe("conflicts", () => {
  const saved = { id: "t1", title: "Buy tea", done: false, version: 1 };
  const serverList = (changes) => ({ tasks: [{ ...saved, ...changes }] });

  test("renameTask renames at once and is based on the task's confirmed version", () => {
    const store = createTasksStore({ storage: createMemoryStorage() });
    store.setState({ tasks: [saved] });

    store.actions.toggleTask("t1", true);
    store.actions.renameTask("t1", "  Buy green tea ");

    assert.deepEqual(store.getState().tasks, [{ ...saved, title: "Buy green tea", done: true }]);
    assert.deepEqual(
      store.pending().map(({ server, args, base }) => [server, args, base]),
      [
        ["toggle_task", ["t1", true], 1],
        ["rename_task", ["t1", "  Buy green tea "], 1],
      ],
    );
  });

  test("a task not saved yet has no version; its rename is based on the one the add brings", () => {
    const store = createTasksStore({ storage: createMemoryStorage() });

    store.actions.addTask("t1", "Buy tea");
    store.actions.renameTask("t1", "Buy green tea");
    assert.equal(store.pending()[1].base, null);

    store.confirm(store.pending()[0].id, serverList({}));
    assert.deepEqual(store.pending()[0].base, 1);
  });

  test("two quick renames do not conflict with each other", () => {
    const store = createTasksStore({ storage: createMemoryStorage() });
    store.setState({ tasks: [saved] });
    store.actions.renameTask("t1", "Buy green tea");
    store.actions.renameTask("t1", "Buy black tea");

    store.confirm(store.pending()[0].id, serverList({ title: "Buy green tea", version: 2 }));

    assert.equal(store.pending()[0].base, 2);
  });

  // Records are compared across every action of the store, so each names its kind as well as its id.
  test("every action declares the task it changes, so the library knows which calls concern one task", () => {
    const store = createTasksStore({ storage: createMemoryStorage() });
    store.setState({ tasks: [saved] });

    store.actions.addTask("t2", "Buy milk");
    store.actions.renameTask("t1", "Buy green tea");
    store.actions.toggleTask("t1", true);
    store.actions.removeTask("t2");

    assert.deepEqual(
      store.pending().map(({ record }) => record),
      [
        ["task", "t2"],
        ["task", "t1"],
        ["task", "t1"],
        ["task", "t2"],
      ],
    );
  });

  test("after a lost reply and the reconnect's mount patch, the second rename of a task does not conflict", () => {
    const store = createTasksStore({ storage: createMemoryStorage() });
    store.setState({ tasks: [saved] });
    store.actions.renameTask("t1", "Buy green tea");
    store.actions.toggleTask("t1", true);
    const [first] = store.pending();
    // Pushed and applied by the server (version 2), but the reply is lost.
    store.recordAttempt(first.id);

    // The new LiveView's mount patch already holds the rename; the resend is answered ok.
    store.setState(serverList({ title: "Buy green tea", version: 2 }));
    store.confirm(first.id, serverList({ title: "Buy green tea", version: 2 }));

    assert.equal(store.pending()[0].base, 2);
  });

  test("after a lost reply, a rename of another task at the same version still conflicts with a change from elsewhere", () => {
    const store = createTasksStore({ storage: createMemoryStorage() });
    const milk = { id: "t2", title: "Buy milk", done: false, version: 1 };
    store.setState({ tasks: [saved, milk] });
    store.actions.renameTask("t1", "Buy green tea");
    store.actions.renameTask("t2", "Buy oat milk");
    const [first] = store.pending();
    store.recordAttempt(first.id);

    // Someone else renamed t2 meanwhile: the mount patch holds both changes.
    const mount = {
      tasks: [
        { ...saved, title: "Buy green tea", version: 2 },
        { ...milk, title: "Buy soy milk", version: 2 },
      ],
    };
    store.setState(mount);
    store.confirm(first.id, mount);

    assert.equal(store.pending()[0].base, 1);
  });

  test("a conflicting rename is not retried: the server's title shows", async () => {
    const store = createTasksStore({ storage: createMemoryStorage() });
    store.setState({ tasks: [saved] });
    const promise = store.actions.renameTask("t1", "Buy green tea");

    store.conflict(store.pending()[0].id, serverList({ title: "Buy black tea", version: 2 }));

    assert.deepEqual(store.pending(), []);
    assert.equal(store.getState().tasks[0].title, "Buy black tea");
    await assert.rejects(promise, (error) => error.conflict === true);
  });

  test("a conflicting toggle is sent again on the server's version while the task exists", async () => {
    const store = createTasksStore({ storage: createMemoryStorage() });
    store.setState({ tasks: [saved] });
    const promise = store.actions.toggleTask("t1", true);

    store.conflict(store.pending()[0].id, serverList({ title: "Buy black tea", version: 2 }));

    assert.deepEqual(
      store.pending().map(({ server, args, base }) => [server, args, base]),
      [["toggle_task", ["t1", true], 2]],
    );
    assert.deepEqual(store.getState().tasks, [{ ...saved, title: "Buy black tea", version: 2, done: true }]);

    store.confirm(store.pending()[0].id, serverList({ title: "Buy black tea", version: 3, done: true }));
    assert.equal(await promise, undefined);
  });

  test("a conflicting toggle of a task that is gone gives up", async () => {
    const store = createTasksStore({ storage: createMemoryStorage() });
    store.setState({ tasks: [saved] });
    const promise = store.actions.toggleTask("t1", true);

    store.conflict(store.pending()[0].id, { tasks: [] });

    assert.deepEqual(store.pending(), []);
    await assert.rejects(promise, (error) => error.conflict === true);
  });
});

describe("describeConflict", () => {
  const state = { tasks: [{ id: "t1", title: "Buy black tea", done: true, version: 2 }] };

  test("shows the server's title for a rename that was not saved", () => {
    assert.equal(
      describeConflict({ action: "renameTask", args: ["t1", "Buy green tea"], state }),
      `Not renamed to "Buy green tea": someone else changed this task first. It is now "Buy black tea".`,
    );
  });

  test("says that a change was applied again on top of the other one", () => {
    assert.equal(
      describeConflict({ action: "toggleTask", args: ["t1", true], state, resubmittedAs: "m2" }),
      `"Buy black tea" was changed elsewhere first; your change was applied again on top of it.`,
    );
  });

  test("says when the task no longer exists", () => {
    assert.equal(
      describeConflict({ action: "toggleTask", args: ["t1", true], state: { tasks: [] } }),
      "Not saved: someone else removed this task.",
    );
    assert.equal(
      describeConflict({ action: "renameTask", args: ["t1", "Tea"], state: null }),
      `Not renamed to "Tea": someone else changed this task first.`,
    );
  });
});

test("newTaskId returns a new string each time, with or without crypto.randomUUID", (t) => {
  assert.notEqual(newTaskId(), newTaskId());

  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  t.after(() => Object.defineProperty(globalThis, "crypto", descriptor));
  Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true });

  const [a, b] = [newTaskId(), newTaskId()];
  assert.equal(typeof a, "string");
  assert.notEqual(a, b);
});

test("pendingTaskIds lists the tasks that a pending action touches", () => {
  const store = createTasksStore({ storage: createMemoryStorage() });
  store.setState({ tasks: [tea, { id: "t2", title: "Call Ana", done: false }] });

  store.actions.toggleTask("t2", true);
  store.actions.addTask("t3", "Water the plants");

  assert.deepEqual([...pendingTaskIds(store)].sort(), ["t2", "t3"]);
});

test("a change the server never answered is kept as failed, and failedTaskCalls lists it by task", () => {
  const store = createTasksStore({ storage: createMemoryStorage() });
  store.setState({ tasks: [tea, { id: "t2", title: "Call Ana", done: false }] });
  store.actions.toggleTask("t1", true);
  store.actions.renameTask("t1", "Buy green tea");
  store.actions.toggleTask("t2", true);
  const [first, second, other] = store.pending();

  for (const { id } of [first, other]) {
    while (!store.exhausted(id)) store.recordAttempt(id);
    store.pushFailed(id);
  }

  assert.equal(store.keepFailed, true);
  assert.deepEqual([...failedTaskCalls(store)], [
    ["t1", [first.id]],
    ["t2", [other.id]],
  ]);
  // The rename of the same task waits behind the failed tick.
  assert.equal(store.pending().find(({ id }) => id === second.id).blocked, true);
  assert.deepEqual(store.getState().tasks.map(({ title, done }) => [title, done]), [
    ["Buy green tea", true],
    ["Call Ana", true],
  ]);
});

describe("describeRejection", () => {
  test("names the task and explains the server's reason", () => {
    assert.equal(
      describeRejection({ action: "addTask", args: ["t1", "Buy tea"], reason: "duplicate_title" }),
      `Not saved: "Buy tea" (a task with this title already exists).`,
    );
    assert.equal(
      describeRejection({ action: "toggleTask", args: ["t1", true], reason: "not_found" }),
      "Not saved: changing a task (the task no longer exists).",
    );
    assert.equal(
      describeRejection({ action: "removeTask", args: ["t1"], reason: "push_failed" }),
      "Not saved: removing a task (the server did not answer after several attempts).",
    );
  });

  test("shows an unknown reason as it came", () => {
    assert.equal(
      describeRejection({ action: "addTask", args: ["t1", "Tea"], reason: { code: "nope" } }),
      `Not saved: "Tea" ({"code":"nope"}).`,
    );
  });
});
