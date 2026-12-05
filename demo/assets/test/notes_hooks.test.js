import { test, beforeEach, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";

import { resetStores } from "live_slice";
import { addItem, createNotes, editText, recordReset } from "../js/notes_store.js";
import { NoteChecklistHook, NoteCounterHook, NoteStatusHook, NoteTextHook } from "../js/notes_hooks.js";
import { createDom, mountHook } from "./support/hooks.js";

let notes;
beforeEach(async () => {
  await resetStores();
  notes = createNotes({ persistence: null, BroadcastChannel: null });
  await notes.binding.ready;
});
afterEach(() => notes.binding.destroy());

// A change made by another client, applied as if it came from the server.
function remoteChange(change) {
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(notes.binding.doc));
  const before = Y.encodeStateVector(other);
  change(other);
  Y.applyUpdate(notes.binding.doc, Y.encodeStateAsUpdate(other, before), "remote");
}

describe("NoteTextHook", () => {
  const mountText = () => {
    const window = createDom(`<textarea id="note-body" disabled>Loading…</textarea>`);
    const el = window.document.getElementById("note-body");
    return { el, window, hook: mountHook(NoteTextHook, el) };
  };

  test("shows the shared text and enables the field", () => {
    editText(notes.binding, "", "Shared");
    const { el } = mountText();
    assert.equal(el.value, "Shared");
    assert.equal(el.disabled, false);
  });

  test("typing changes the document", () => {
    const { el, window } = mountText();
    el.value = "Typed";
    el.dispatchEvent(new window.Event("input"));
    assert.equal(notes.binding.root.body.toString(), "Typed");
  });

  test("a change from elsewhere keeps the caret where the user was typing", async () => {
    editText(notes.binding, "", "Hello world");
    const { el } = mountText();
    el.focus();
    el.setSelectionRange(8, 8); // after "Hello wo"

    remoteChange((other) => other.getText("body").insert(0, ">> "));
    await Promise.resolve();

    assert.equal(el.value, ">> Hello world");
    assert.equal(el.selectionStart, 11);
    assert.equal(el.selectionEnd, 11);
  });

  test("typing before the local copy has loaded edits the document, not an empty copy of it", async () => {
    await notes.binding.destroy();
    await resetStores();
    let finishLoading;
    const loading = new Promise((resolve) => (finishLoading = resolve));
    const persistence = {
      load: () => loading.then(() => ({ updates: [], generation: null })),
      append: async () => true,
      compact: async () => 0,
      setGeneration: async () => ({ updates: [], generation: null }),
    };
    notes = createNotes({ persistence, BroadcastChannel: null });

    const { el, window } = mountText();
    for (const typed of ["a", "ab"]) {
      el.value = typed;
      el.dispatchEvent(new window.Event("input"));
    }
    assert.equal(notes.binding.root.body.toString(), "ab");

    finishLoading();
    await notes.binding.ready;
    assert.equal(notes.store.getState().note.body, "ab");
    assert.equal(el.value, "ab");
  });

  test("is read-only when the server says so", () => {
    const { el } = mountText();
    notes.store.setState({ sync: { status: "synced", writable: false } });
    assert.equal(el.readOnly, true);
  });
});

describe("NoteChecklistHook", () => {
  const mountList = () => {
    const window = createDom(`
      <div id="note-checklist">
        <form data-item-form><fieldset disabled><input name="text" /><button>Add</button></fieldset></form>
        <ul data-items><li>Loading…</li></ul>
      </div>`);
    const el = window.document.getElementById("note-checklist");
    return { el, window, hook: mountHook(NoteChecklistHook, el) };
  };
  const shown = (el) =>
    [...el.querySelectorAll("[data-item-id]")].map((item) => ({
      text: item.querySelector("[data-item-text]").textContent,
      done: item.querySelector("[data-item-done]").checked,
    }));

  test("draws the items, and says when there are none", async () => {
    const { el } = mountList();
    assert.match(el.querySelector("[data-items]").textContent, /No items yet/);

    addItem(notes.binding, "Milk", "i1");
    assert.deepEqual(shown(el), [{ text: "Milk", done: false }]);
  });

  test("adds, ticks and removes items through the document", () => {
    const { el, window } = mountList();
    const form = el.querySelector("[data-item-form]");
    assert.equal(form.querySelector("fieldset").disabled, false);

    form.elements.text.value = "Bread";
    form.dispatchEvent(new window.Event("submit", { cancelable: true }));
    assert.equal(form.elements.text.value, "");
    assert.deepEqual(shown(el), [{ text: "Bread", done: false }]);

    const box = el.querySelector("[data-item-done]");
    box.checked = true;
    box.dispatchEvent(new window.Event("change", { bubbles: true }));
    assert.deepEqual(shown(el), [{ text: "Bread", done: true }]);

    el.querySelector("[data-item-remove]").dispatchEvent(new window.Event("click", { bubbles: true }));
    assert.deepEqual(shown(el), []);
  });

  test("redraws on a change from elsewhere", async () => {
    const { el } = mountList();
    remoteChange((other) => {
      const item = new Y.Map();
      item.set("id", "r1");
      item.set("text", "From elsewhere");
      item.set("done", false);
      other.getArray("items").push([item]);
    });
    await Promise.resolve();
    assert.deepEqual(shown(el), [{ text: "From elsewhere", done: false }]);
  });
});

describe("NoteCounterHook", () => {
  test("shows the total of every client and counts this one's clicks", async () => {
    const window = createDom(`
      <div id="note-counter">
        <span data-counter-total>0</span><span data-counter-mine>0</span>
        <button data-counter-increment disabled>+1</button>
      </div>`);
    const el = window.document.getElementById("note-counter");
    mountHook(NoteCounterHook, el);
    remoteChange((other) => other.getMap("counter").set("12345", 4));
    await Promise.resolve();

    const button = el.querySelector("[data-counter-increment]");
    assert.equal(button.disabled, false);
    button.dispatchEvent(new window.Event("click"));
    assert.equal(el.querySelector("[data-counter-total]").textContent, "5");
    assert.equal(el.querySelector("[data-counter-mine]").textContent, "1");
  });
});

describe("NoteStatusHook", () => {
  const mountStatus = (extra = {}) => {
    const window = createDom(`
      <div id="note-status">
        <span data-sync-status>Connecting…</span>
        <button data-action="toggle-offline" disabled>Simulate offline</button>
        <p data-reset-notice hidden></p>
      </div>`);
    const el = window.document.getElementById("note-status");
    const hook = mountHook({ ...NoteStatusHook, ...extra }, el);
    return { el, hook, window };
  };

  test("shows offline, syncing and synced from the store", () => {
    const { el } = mountStatus();
    const status = el.querySelector("[data-sync-status]");
    assert.equal(status.dataset.state, "offline");
    assert.match(status.textContent, /Offline/);

    notes.store.setState({ sync: { status: "syncing", writable: true } });
    assert.equal(status.dataset.state, "syncing");
    notes.store.setState({ sync: { status: "synced", writable: true } });
    assert.equal(status.dataset.state, "synced");
    notes.store.setState({ sync: { status: "synced", writable: false } });
    assert.match(status.textContent, /read-only/);
  });

  test("says when it waits for the server to open the note", () => {
    const { el } = mountStatus();
    const status = el.querySelector("[data-sync-status]");

    notes.store.setState({ sync: { status: "waiting", writable: true } });
    assert.equal(status.dataset.state, "waiting");
    assert.match(status.textContent, /Waiting for the server/);
  });

  test("the button disconnects and reconnects the LiveSocket", () => {
    const calls = [];
    const liveSocket = { disconnect: () => calls.push("disconnect"), connect: () => calls.push("connect") };
    const { el, window } = mountStatus({ liveSocket });
    const button = el.querySelector("[data-action=toggle-offline]");
    assert.equal(button.disabled, false);

    button.dispatchEvent(new window.Event("click"));
    button.dispatchEvent(new window.Event("click"));
    assert.deepEqual(calls, ["disconnect", "connect"]);
  });

  test("says when the note was deleted on the server, and whether this tab dropped changes", () => {
    const { el } = mountStatus();
    const notice = el.querySelector("[data-reset-notice]");
    assert.equal(notice.hidden, true);

    recordReset(notes.store, { generation: "1-a", previous: null, discarded: true });
    assert.equal(notice.hidden, false);
    assert.match(notice.textContent, /deleted on the server/);
    assert.match(notice.textContent, /not sent/);

    recordReset(notes.store, { generation: "2-b", previous: "1-a", discarded: false });
    assert.match(notice.textContent, /deleted on the server/);
    assert.doesNotMatch(notice.textContent, /not sent/);
  });

  test("works on a page kept from before the notice existed", () => {
    const window = createDom(`
      <div id="note-status">
        <span data-sync-status>Connecting…</span>
        <button data-action="toggle-offline" disabled>Simulate offline</button>
      </div>`);
    mountHook(NoteStatusHook, window.document.getElementById("note-status"));
    recordReset(notes.store, { generation: "1-a", previous: null, discarded: true });
  });

  test("an offline mount instance cannot simulate anything", () => {
    const { el } = mountStatus({ offline: true });
    assert.equal(el.querySelector("[data-action=toggle-offline]").disabled, true);
  });
});
