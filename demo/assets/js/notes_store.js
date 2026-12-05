// The shared note of the /notes page (see DemoWeb.NotesLive): the
// collaborative key `note` of the `notes` store, bound to the Yjs document
// "notes:demo" with three root types, so that none of them is ever created
// twice by two clients at once:
//
//   body:    Y.Text,  a plain text edited in a <textarea>
//   items:   Y.Array of Y.Map {id, text, done}, a checklist
//   counter: Y.Map of client id to that client's count, so that increments
//            made at the same time by several clients add up (a single
//            number would keep only one of them)
//
// The store holds the document's JSON (`note`), the sync status (`sync`) and
// the last time the note was deleted on the server (`reset`); the hooks in
// notes_hooks.js draw from it and change the document through the helpers
// below. The document is kept in IndexedDB and synced through the bridge of
// the /notes LiveView.
import * as Y from "yjs";
import { createStore } from "live_slice";
import { createCollaborativeKey } from "live_slice/crdt";

// The LiveView names the same document (DemoWeb.NotesLive.crdt_document/2).
export const NOTE_DOC = "notes:demo";
export const NOTE_SHAPE = { body: "text", items: "array", counter: "map" };

let current = null;

/**
 * Creates the `notes` store and binds its `note` key to the shared document.
 * `persistence` and `BroadcastChannel` are passed on when given (tests turn
 * them off); by default the document is kept in IndexedDB and relayed between
 * the tabs of the browser.
 */
export function createNotes({ persistence, BroadcastChannel } = {}) {
  const store = createStore("notes", {
    state: {
      note: { body: "", items: [], counter: {} },
      sync: { status: "offline", writable: true, unsent: false },
      reset: null,
    },
  });
  const options = {
    Y,
    store,
    key: "note",
    doc: NOTE_DOC,
    type: NOTE_SHAPE,
    statusKey: "sync",
    onReset: (info) => recordReset(store, info),
  };
  if (persistence !== undefined) options.persistence = persistence;
  if (BroadcastChannel !== undefined) options.BroadcastChannel = BroadcastChannel;

  current = { store, binding: createCollaborativeKey(options) };
  return current;
}

/**
 * Keeps in the store that the note was deleted on the server (see the
 * "Delete note" button of DemoWeb.NotesLive) and whether this tab dropped a
 * copy that held something, for NoteStatusHook to say so. The hooks read
 * the document through `binding` each time, so they follow the new one.
 */
export function recordReset(store, { generation, discarded }) {
  store.setState({ reset: { generation, discarded } });
}

/** The note created last, for the hooks. */
export function getNotes() {
  return current;
}

/**
 * The one range that changed between two texts, as `{index, remove, insert}`
 * (`null` when they are equal). Indices count UTF-16 code units, as both
 * JavaScript strings and Y.Text do, and never fall inside a surrogate pair.
 */
export function textDiff(before, after) {
  if (before === after) return null;
  let start = 0;
  const shortest = Math.min(before.length, after.length);
  while (start < shortest && before.charCodeAt(start) === after.charCodeAt(start)) start++;
  if (start > 0 && isHighSurrogate(before.charCodeAt(start - 1))) start--;

  let end = 0;
  while (
    end < shortest - start &&
    before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)
  ) {
    end++;
  }
  if (end > 0 && isLowSurrogate(before.charCodeAt(before.length - end))) end--;

  return { index: start, remove: before.length - start - end, insert: after.slice(start, after.length - end) };
}

/** Where a caret at `position` ends up after `diff`. */
export function mapPosition(position, { index, remove, insert }) {
  if (position <= index) return position;
  if (position >= index + remove) return position - remove + insert.length;
  return index + insert.length;
}

/** Changes the shared text from `before` (what the field showed) to `after`. */
export function editText(binding, before, after) {
  const diff = textDiff(before, after);
  if (!diff) return;
  binding.update(({ body }) => {
    if (diff.remove > 0) body.delete(diff.index, diff.remove);
    if (diff.insert !== "") body.insert(diff.index, diff.insert);
  });
}

export function newItemId() {
  return globalThis.crypto?.randomUUID?.() ?? `item-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** Appends a checklist item; a blank text adds nothing. */
export function addItem(binding, text, id = newItemId()) {
  const trimmed = text.trim();
  if (trimmed === "") return;
  binding.update(({ items }, Yjs) => {
    const item = new Yjs.Map();
    item.set("id", id);
    item.set("text", trimmed);
    item.set("done", false);
    items.push([item]);
  });
}

export function setDone(binding, id, done) {
  binding.update(({ items }) => findItem(items, id)?.set("done", done));
}

export function removeItem(binding, id) {
  binding.update(({ items }) => {
    const index = items.toArray().findIndex((item) => item.get("id") === id);
    if (index !== -1) items.delete(index, 1);
  });
}

/** Adds one to this client's count. */
export function increment(binding) {
  binding.update(({ counter }) => {
    const mine = String(binding.doc.clientID);
    counter.set(mine, (counter.get(mine) ?? 0) + 1);
  });
}

/** This client's count, from the JSON of the counter. */
export function myCount(binding, counter) {
  return counter[String(binding.doc.clientID)] ?? 0;
}

/** The sum of every client's count. */
export function counterTotal(counter) {
  return Object.values(counter).reduce((sum, count) => sum + (Number.isFinite(count) ? count : 0), 0);
}

function findItem(items, id) {
  return items.toArray().find((item) => item.get("id") === id);
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}
