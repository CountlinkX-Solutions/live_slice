// Plain LiveView hooks of the /notes page. They draw the shared note from the
// `notes` store and change it through the helpers of notes_store.js; the
// document merges what every tab and person does, also offline, so none of
// them waits for the server. Each element is under phx-update="ignore".
//
// The hooks only use the store and their own elements, so app.js lists them
// for the offline mount (live_slice/offline): on a page the service worker
// served without a server they show the note kept in IndexedDB and edit it.
import {
  addItem,
  counterTotal,
  editText,
  getNotes,
  increment,
  mapPosition,
  myCount,
  removeItem,
  setDone,
  textDiff,
} from "./notes_store.js";

// The shared text in a <textarea>. Each input event becomes the Yjs
// operations that turn the document's text into the field's text (the
// document's, not the store's: the store key is written only once the local
// copy has loaded, so before that it still holds the empty initial text); a
// change from elsewhere rewrites the field and moves the caret with the text
// around it.
export const NoteTextHook = {
  mounted() {
    const { store, binding } = getNotes();
    const el = this.el;

    const render = () => {
      const { note, sync } = store.getState();
      el.readOnly = sync.writable === false;
      const diff = textDiff(el.value, note.body);
      if (!diff) return;

      const focused = el.ownerDocument.activeElement === el;
      const [start, end] = [el.selectionStart, el.selectionEnd];
      el.value = note.body;
      if (focused) el.setSelectionRange(mapPosition(start, diff), mapPosition(end, diff));
    };

    this.onInput = () => {
      if (el.readOnly) return;
      editText(binding, binding.root.body.toString(), el.value);
    };
    el.addEventListener("input", this.onInput);
    el.value = store.getState().note.body;
    el.disabled = false;
    this.unsubscribers = [
      store.subscribe((state) => state.note.body, render),
      store.subscribe((state) => state.sync, render),
    ];
    render();
  },
  destroyed() {
    this.el.removeEventListener("input", this.onInput);
    for (const unsubscribe of this.unsubscribers ?? []) unsubscribe();
  },
};

// The checklist: a form that adds an item, and the items with a checkbox and
// a remove button.
export const NoteChecklistHook = {
  mounted() {
    const { store, binding } = getNotes();
    const form = this.el.querySelector("[data-item-form]");
    const list = this.el.querySelector("[data-items]");
    const document = this.el.ownerDocument;
    form.querySelector("fieldset")?.removeAttribute("disabled");

    const render = () => {
      const { items } = store.getState().note;
      if (items.length === 0) {
        const empty = element(document, "li", {
          className: "px-4 py-3 text-sm text-base-content/65",
          textContent: "No items yet. Add one above, here or from the server.",
        });
        list.replaceChildren(empty);
        return;
      }
      list.replaceChildren(...items.map((item) => itemElement(document, item)));
    };

    const itemId = (target) => target.closest?.("[data-item-id]")?.dataset.itemId;
    this.onSubmit = (event) => {
      event.preventDefault();
      addItem(binding, form.elements.text.value);
      form.elements.text.value = "";
    };
    this.onChange = (event) => {
      const id = itemId(event.target);
      if (id && event.target.matches("[data-item-done]")) setDone(binding, id, event.target.checked);
    };
    this.onClick = (event) => {
      const id = itemId(event.target);
      if (id && event.target.closest("[data-item-remove]")) removeItem(binding, id);
    };
    form.addEventListener("submit", this.onSubmit);
    list.addEventListener("change", this.onChange);
    list.addEventListener("click", this.onClick);
    this.cleanups = [
      () => form.removeEventListener("submit", this.onSubmit),
      () => list.removeEventListener("change", this.onChange),
      () => list.removeEventListener("click", this.onClick),
      store.subscribe((state) => state.note.items, render),
    ];
    render();
  },
  destroyed() {
    for (const cleanup of this.cleanups ?? []) cleanup();
  },
};

// The counter: the sum of every client's count, and this tab's own.
export const NoteCounterHook = {
  mounted() {
    const { store, binding } = getNotes();
    const button = this.el.querySelector("[data-counter-increment]");
    const render = () => {
      const { counter } = store.getState().note;
      this.el.querySelector("[data-counter-total]").textContent = String(counterTotal(counter));
      this.el.querySelector("[data-counter-mine]").textContent = String(myCount(binding, counter));
    };
    this.onClick = () => increment(binding);
    button.addEventListener("click", this.onClick);
    button.disabled = false;
    this.cleanups = [
      () => button.removeEventListener("click", this.onClick),
      store.subscribe((state) => state.note.counter, render),
    ];
    render();
  },
  destroyed() {
    for (const cleanup of this.cleanups ?? []) cleanup();
  },
};

const RESET_TEXT = "This note was deleted on the server, and every tab now edits a new, empty one.";
const DISCARDED_TEXT = " This tab dropped its copy, with any change it had not sent yet.";

const SYNC_TEXT = {
  offline: "Offline: changes are kept in this browser and merge when the connection is back",
  // The LiveView does not name this note for the page yet; it syncs once it does.
  waiting: "Waiting for the server to open this note…",
  syncing: "Syncing…",
  synced: "Synced",
};

// The sync status, a notice once the note was deleted on the server, and a
// button that disconnects the LiveSocket to try the page offline
// (liveSocket.connect() reconnects it).
export const NoteStatusHook = {
  mounted() {
    const { store } = getNotes();
    const status = this.el.querySelector("[data-sync-status]");
    const notice = this.el.querySelector("[data-reset-notice]");
    const button = this.el.querySelector("[data-action=toggle-offline]");

    const render = () => {
      const { status: state, writable } = store.getState().sync;
      status.dataset.state = state;
      status.textContent = SYNC_TEXT[state] + (writable ? "" : " (read-only)");
    };
    const renderReset = () => {
      // A page the service worker kept from before the notice existed has no element for it.
      if (notice === null) return;
      const { reset } = store.getState();
      notice.hidden = reset === null;
      notice.textContent = reset === null ? "" : RESET_TEXT + (reset.discarded ? DISCARDED_TEXT : "");
    };

    this.simulatingOffline = false;
    this.onToggle = () => {
      this.simulatingOffline = !this.simulatingOffline;
      if (this.simulatingOffline) this.liveSocket.disconnect();
      else this.liveSocket.connect();
      button.textContent = this.simulatingOffline ? "Reconnect" : "Simulate offline";
    };
    button.addEventListener("click", this.onToggle);
    // An instance of the offline mount runs without a LiveSocket to disconnect.
    button.disabled = this.offline === true;
    this.cleanups = [
      () => button.removeEventListener("click", this.onToggle),
      store.subscribe((state) => state.sync, render),
      store.subscribe((state) => state.reset, renderReset),
    ];
    render();
    renderReset();
  },
  destroyed() {
    for (const cleanup of this.cleanups ?? []) cleanup();
  },
};

function itemElement(document, item) {
  const row = element(document, "li", { className: "flex items-center gap-3 px-4 py-2" });
  row.dataset.itemId = item.id;

  const box = element(document, "input", {
    type: "checkbox",
    className: "checkbox checkbox-sm",
    checked: item.done === true,
  });
  box.dataset.itemDone = "";
  box.setAttribute("aria-label", `Done: ${item.text}`);

  const text = element(document, "span", {
    className: item.done ? "min-w-0 flex-1 break-words text-sm line-through text-base-content/65" : "min-w-0 flex-1 break-words text-sm",
    textContent: item.text,
  });
  text.dataset.itemText = "";

  const remove = element(document, "button", {
    type: "button",
    className: "btn btn-ghost btn-sm px-2.5 font-normal",
    textContent: "Remove",
  });
  remove.dataset.itemRemove = "";
  remove.setAttribute("aria-label", `Remove ${item.text}`);

  row.append(box, text, remove);
  return row;
}

function element(document, tag, properties) {
  return Object.assign(document.createElement(tag), properties);
}
