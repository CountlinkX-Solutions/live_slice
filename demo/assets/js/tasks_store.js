// The `tasks` store of the /tasks page (see DemoWeb.TasksLive). Every action
// is a server action: it changes the list at once, waits in the store's
// offline queue while there is no connection, and is confirmed or rolled back
// by the server. The list and the queue are persisted, so both survive a
// reload; the server's list wins whenever it answers.
//
// Every task the server saved has a version. A rename or a tick is based on
// the version of the task as the server last confirmed it (`base`), so the
// server answers one made on a task that another tab changed since with a
// conflict and its current list. A conflicting rename is shown to the user
// (see describeConflict); a conflicting tick is sent again on the new version,
// since "done" means the same on top of the other change.
//
// Every action also declares the task it changes (`record`, ["task", id]), so
// the store knows which queued calls concern the same task: a second rename
// queued behind a first one whose reply was lost does not conflict with the
// first, while a rename of another task at the same version still does. The
// store compares records across all its actions, so a record names its kind
// as well as its id, and the task whose version `base` reads.
import { createStore } from "live_slice";

const REASONS = {
  blank_title: "the title is empty",
  title_too_long: "the title is too long",
  duplicate_title: "a task with this title already exists",
  duplicate_id: "the task already exists",
  not_found: "the task no longer exists",
  invalid_arguments: "the server did not understand the change",
  push_failed: "the server did not answer after several attempts",
  conflict: "someone else changed this task first",
};

const has = (tasks, id) => tasks.some((task) => task.id === id);
const findTask = (tasks, id) => tasks.find((task) => task.id === id);
// The version of a task in the confirmed state, null for a task the server
// has not confirmed yet (it then skips the check).
const versionOf = (state, id) => findTask(state.tasks, id)?.version ?? null;
const quoted = (title) => `"${String(title).trim()}"`;
// The task an action changes: every action takes the task id first.
const taskRecord = (id) => ["task", id];

export function createTasksStore({ storage } = {}) {
  return createStore("tasks", {
    state: { tasks: [] },
    actions: {
      // Every apply is replayed whenever the list under it changes, so each
      // one is written to be harmless when replayed: the task id comes from
      // the caller, and toggleTask sets a value instead of flipping it.
      addTask: {
        apply: (state, id, title) =>
          has(state.tasks, id) ? undefined : { tasks: [...state.tasks, { id, title: title.trim(), done: false }] },
        server: "add_task",
        record: taskRecord,
      },
      renameTask: {
        apply: (state, id, title) =>
          has(state.tasks, id)
            ? { tasks: state.tasks.map((task) => (task.id === id ? { ...task, title: title.trim() } : task)) }
            : undefined,
        server: "rename_task",
        base: versionOf,
        record: taskRecord,
      },
      toggleTask: {
        apply: (state, id, done) =>
          has(state.tasks, id)
            ? { tasks: state.tasks.map((task) => (task.id === id ? { ...task, done } : task)) }
            : undefined,
        server: "toggle_task",
        base: versionOf,
        record: taskRecord,
        // Sent again on the server's version of the task, while it exists.
        onConflict: ({ args, state }) => (has(state.tasks, args[0]) ? { args } : null),
      },
      removeTask: {
        apply: (state, id) => (has(state.tasks, id) ? { tasks: state.tasks.filter((task) => task.id !== id) } : undefined),
        server: "remove_task",
        record: taskRecord,
      },
    },
    persist: { keys: ["tasks"], version: 1, ...(storage ? { storage } : {}) },
  });
}

// Task ids are made in the browser, since a task added offline needs one
// before the server has seen it. crypto.randomUUID only exists in secure
// contexts (https or localhost).
export function newTaskId() {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

// The ids of the tasks that a pending action touches: every action takes the
// task id as its first argument.
export function pendingTaskIds(store) {
  return new Set(store.pending().map(({ args }) => args[0]));
}

// The calls the server never answered, by the task they change: after its
// last attempt, the store keeps such a call as failed (live_slice's
// `keepFailed`, true by default), applied and holding back the later calls of
// the same task, until the user retries or discards it.
export function failedTaskCalls(store) {
  const failed = new Map();
  for (const { id, args, failed: isFailed } of store.pending()) {
    if (isFailed) failed.set(args[0], [...(failed.get(args[0]) ?? []), id]);
  }
  return failed;
}

// A sentence for a conflict, as reported by onConflict: what the server holds
// now, or that the change was sent again on top of it.
export function describeConflict({ action, args, state, resubmittedAs }) {
  const tasks = Array.isArray(state?.tasks) ? state.tasks : null;
  const task = tasks && findTask(tasks, args[0]);
  if (tasks && !task) return "Not saved: someone else removed this task.";
  if (resubmittedAs) {
    const which = task ? quoted(task.title) : "This task";
    return `${which} was changed elsewhere first; your change was applied again on top of it.`;
  }

  const what = action === "renameTask" ? `Not renamed to ${quoted(args[1])}` : "Not saved";
  const now = task ? ` It is now ${quoted(task.title)}.` : "";
  return `${what}: someone else changed this task first.${now}`;
}

// A sentence for a rejected action, as reported by onRejected.
export function describeRejection({ action, args, reason }) {
  const what =
    action === "addTask"
      ? `"${String(args[1]).trim()}"`
      : action === "renameTask"
        ? `renaming a task to "${String(args[1]).trim()}"`
        : action === "removeTask"
          ? "removing a task"
          : "changing a task";
  const why = REASONS[reason] ?? (typeof reason === "string" ? reason : JSON.stringify(reason));
  return `Not saved: ${what} (${why}).`;
}
