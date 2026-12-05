// Plain LiveView hooks of the /tasks page. The list is drawn here from the
// `tasks` store rather than rendered by the LiveView: tasks added offline or
// still waiting for the server exist only in the browser, and the store is
// the one place that has them all. Each hook's element is under
// phx-update="ignore", so LiveView never overwrites what the hook drew.
//
// The three hooks only use the store and their own elements, so app.js lists
// them for the offline mount of live_slice/offline: on a page served by the
// service worker without a server, they run before (or without) the join,
// with `this.offline` set, and LiveView's own instances replace them once the
// LiveView joins.
import { getStore } from "live_slice";
import { describeConflict, describeRejection, failedTaskCalls, newTaskId, pendingTaskIds } from "./tasks_store.js";

const TITLE_FIELD = "[data-task-title-input]";

// Draws the tasks of `store` into `el`, marking those with an unsaved change,
// and those with a change the server never answered as not sent.
// Until the saved list was read, an empty list keeps the server's
// placeholder rather than claiming there are no tasks. `editing`
// (`{id, draft}`) draws a field holding `draft` in place of that task's
// title; a redraw moves the field's focus and selection to the new field.
export function renderTaskList(el, store, editing = null) {
  const document = el.ownerDocument;
  const { tasks } = store.getState();

  if (tasks.length === 0) {
    if (!store.hydrated) return;
    el.replaceChildren(
      element(document, "li", {
        className: "px-4 py-3 text-sm text-base-content/65",
        textContent: "No tasks yet. Add one above.",
      }),
    );
    return;
  }

  const active = document.activeElement;
  const focused = el.contains(active) && active.matches(TITLE_FIELD);
  const selection = focused ? [active.selectionStart, active.selectionEnd] : null;
  const pending = pendingTaskIds(store);
  const failed = failedTaskCalls(store);
  const draftOf = (task) => (editing?.id === task.id ? editing.draft : null);
  const mark = (task) => (failed.has(task.id) ? "failed" : pending.has(task.id) ? "pending" : null);
  el.replaceChildren(...tasks.map((task) => taskItem(document, task, mark(task), draftOf(task))));

  const field = el.querySelector(TITLE_FIELD);
  if (selection && field) {
    field.focus();
    field.setSelectionRange(...selection);
  }
}

export const TaskListHook = {
  mounted() {
    const store = getStore("tasks");
    const findTask = (id) => store.getState().tasks.find((task) => task.id === id);
    // The task being renamed, as `{id, draft}`, or null.
    let editing = null;
    const render = () => {
      if (editing && !findTask(editing.id)) editing = null;
      renderTaskList(this.el, store, editing);
    };
    const taskId = (target) => target.closest?.("[data-task-id]")?.dataset.taskId;

    const startRename = (id) => {
      editing = { id, draft: findTask(id).title };
      render();
      const field = this.el.querySelector(TITLE_FIELD);
      field?.focus();
      field?.select();
    };
    // Renames the task when asked to and the title is a new one that is not blank.
    const finishRename = (save) => {
      const { id, draft } = editing;
      const title = draft.trim();
      editing = null;
      render();
      if (save && title !== "" && title !== findTask(id)?.title) store.actions.renameTask(id, title);
    };

    this.onChange = (event) => {
      const id = taskId(event.target);
      if (id && event.target.matches("[data-task-toggle]")) store.actions.toggleTask(id, event.target.checked);
    };
    // The failed calls of a task are sent again with their own ids, in call
    // order, or rolled back, the newest first.
    const retryTask = (id) => (failedTaskCalls(store).get(id) ?? []).forEach((call) => store.retry(call));
    const discardTask = (id) => [...(failedTaskCalls(store).get(id) ?? [])].reverse().forEach((call) => store.discard(call));
    this.onClick = (event) => {
      const id = taskId(event.target);
      if (!id) return;
      if (event.target.closest("[data-task-retry]")) retryTask(id);
      else if (event.target.closest("[data-task-discard]")) discardTask(id);
      else if (event.target.closest("[data-task-remove]")) store.actions.removeTask(id);
      else if (event.target.closest("[data-task-rename]")) startRename(id);
      else if (editing && event.target.closest("[data-task-save], [data-task-cancel]")) {
        finishRename(event.target.closest("[data-task-save]") !== null);
      }
    };
    this.onInput = (event) => {
      if (editing && event.target.matches(TITLE_FIELD)) editing.draft = event.target.value;
    };
    this.onKeydown = (event) => {
      if (!editing || !event.target.matches(TITLE_FIELD)) return;
      if (event.key === "Enter" || event.key === "Escape") {
        event.preventDefault();
        finishRename(event.key === "Enter");
      }
    };
    this.listeners = { change: this.onChange, click: this.onClick, input: this.onInput, keydown: this.onKeydown };
    for (const [type, listener] of Object.entries(this.listeners)) this.el.addEventListener(type, listener);

    // The pending marks change when an action is queued, settled, failed or
    // retried, even if the list itself does not (a confirmed action changes
    // nothing visible).
    this.unsubscribers = [
      store.subscribe((state) => state.tasks, render),
      store.onPending(render),
      store.onSettled(render),
      store.onFailed(render),
      store.onRetry(render),
    ];
    // Restoring an empty list changes no state, so nothing else redraws then.
    store.ready.then(() => this.unsubscribers && render());
    render();
  },
  destroyed() {
    for (const [type, listener] of Object.entries(this.listeners ?? {})) this.el.removeEventListener(type, listener);
    for (const unsubscribe of this.unsubscribers ?? []) unsubscribe();
    this.unsubscribers = null;
  },
};

// Adds a task on submit. The form is disabled until this hook mounts, since
// before that a submit would reload the page.
export const TaskFormHook = {
  mounted() {
    const store = getStore("tasks");
    this.el.querySelector("fieldset")?.removeAttribute("disabled");

    this.onSubmit = (event) => {
      event.preventDefault();
      const input = this.el.elements.title;
      const title = input.value.trim();
      if (title === "") return;

      store.actions.addTask(newTaskId(), title);
      input.value = "";
    };
    this.el.addEventListener("submit", this.onSubmit);
  },
  destroyed() {
    this.el.removeEventListener("submit", this.onSubmit);
  },
};

// Shows the connection, how many changes are not saved yet, the last
// rejection and the last conflict, and offers to disconnect the LiveSocket to
// try the page offline.
export const TaskStatusHook = {
  mounted() {
    const store = getStore("tasks");
    const part = (name) => this.el.querySelector(`[data-status="${name}"]`);
    const button = this.el.querySelector("[data-action=toggle-offline]");

    // A change the server never answered waits for the user (Retry or
    // Discard in the list): counted apart from those being saved.
    this.renderSaving = () => {
      const calls = store.pending();
      const failed = calls.filter((call) => call.failed).length;
      const saving = calls.length - failed;
      const changes = (count) => `${count} ${count === 1 ? "change" : "changes"}`;
      const parts = [];
      if (saving > 0) parts.push(`Saving ${changes(saving)}…`);
      if (failed > 0) parts.push(`${changes(failed)} not sent: retry or discard ${failed === 1 ? "it" : "them"} in the list`);
      part("saving").textContent = parts.length === 0 ? "Saved" : parts.join(" · ");
    };
    // LiveView mounts a hook on a joined LiveView; disconnected() and
    // reconnected() report the changes after that. An instance of the offline
    // mount (`this.offline`) runs before the join, without a LiveSocket to
    // disconnect.
    this.renderConnection = (online) => {
      const connection = part("connection");
      connection.dataset.state = online ? "online" : "offline";
      connection.textContent = online ? "Online" : "Offline: changes wait in this browser";
    };
    const show = (name, text) => {
      const message = part(name);
      if (!message) return;
      message.textContent = text;
      message.hidden = false;
    };
    // A conflict has its own notice, with what the server holds now.
    const showRejection = (rejection) => {
      if (!rejection.conflict) show("rejection", describeRejection(rejection));
    };
    const showConflict = (conflict) => show("conflict", describeConflict(conflict));

    // liveSocket.disconnect() closes the socket like a lost network would,
    // except that it does not reconnect until connect() is called.
    this.simulatingOffline = false;
    this.onToggle = () => {
      this.simulatingOffline = !this.simulatingOffline;
      if (this.simulatingOffline) this.liveSocket.disconnect();
      else this.liveSocket.connect();
      button.textContent = this.simulatingOffline ? "Reconnect" : "Simulate offline";
    };
    button.addEventListener("click", this.onToggle);
    button.disabled = this.offline === true;

    this.unsubscribers = [
      store.onPending(this.renderSaving),
      store.onSettled(this.renderSaving),
      store.onFailed(this.renderSaving),
      store.onRetry(this.renderSaving),
      store.onRejected(showRejection),
      store.onConflict(showConflict),
      () => button.removeEventListener("click", this.onToggle),
    ];
    this.renderConnection(this.offline !== true);
    this.renderSaving();
  },
  disconnected() {
    this.renderConnection?.(false);
  },
  reconnected() {
    this.renderConnection?.(true);
  },
  destroyed() {
    for (const unsubscribe of this.unsubscribers ?? []) unsubscribe();
  },
};

// One task: its title, or a field holding `draft` while it is renamed.
function taskItem(document, task, mark, draft) {
  const item = element(document, "li", { className: "flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2" });
  item.dataset.taskId = task.id;

  const toggle = element(document, "input", { type: "checkbox", className: "checkbox checkbox-sm", checked: task.done });
  toggle.dataset.taskToggle = "";
  toggle.setAttribute("aria-label", `Done: ${task.title}`);
  item.append(toggle);

  if (draft === null) {
    const title = element(document, "span", {
      className: task.done ? "min-w-0 flex-1 break-words text-sm line-through text-base-content/65" : "min-w-0 flex-1 break-words text-sm",
      textContent: task.title,
    });
    title.dataset.taskTitle = "";
    item.append(title);
  } else {
    const field = element(document, "input", { type: "text", className: "input input-sm min-w-0 flex-1", value: draft });
    field.dataset.taskTitleInput = "";
    field.setAttribute("aria-label", `New title for ${task.title}`);
    item.append(field);
  }

  if (mark === "pending") {
    const badge = element(document, "span", { className: "badge badge-soft badge-info badge-sm", textContent: "not saved yet" });
    badge.dataset.taskPending = "";
    item.append(badge);
  } else if (mark === "failed") {
    const badge = element(document, "span", { className: "badge badge-soft badge-warning badge-sm", textContent: "not sent" });
    badge.dataset.taskFailed = "";
    item.append(badge);
  }

  const failedButtons =
    mark === "failed"
      ? [
          ["taskRetry", "Retry", `Send the change of ${task.title} again`],
          ["taskDiscard", "Discard", `Undo the change of ${task.title}`],
        ]
      : [];
  const buttons =
    draft === null
      ? [
          ...failedButtons,
          ["taskRename", "Rename", `Rename ${task.title}`],
          ["taskRemove", "Remove", `Remove ${task.title}`],
        ]
      : [
          ["taskSave", "Save", `Save the new title of ${task.title}`],
          ["taskCancel", "Cancel", `Keep the title ${task.title}`],
        ];
  for (const [data, text, label] of buttons) {
    const button = element(document, "button", { type: "button", className: "btn btn-ghost btn-sm px-2.5 font-normal" });
    button.textContent = text;
    button.dataset[data] = "";
    button.setAttribute("aria-label", label);
    item.append(button);
  }
  return item;
}

function element(document, tag, properties) {
  return Object.assign(document.createElement(tag), properties);
}
