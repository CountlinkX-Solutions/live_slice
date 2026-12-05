import { test, beforeEach, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";

import { resetStores } from "live_slice";
import {
  NOTE_DOC,
  addItem,
  counterTotal,
  createNotes,
  editText,
  getNotes,
  increment,
  mapPosition,
  recordReset,
  removeItem,
  setDone,
  textDiff,
} from "../js/notes_store.js";

let notes;
beforeEach(async () => {
  await resetStores();
  notes = createNotes({ persistence: null, BroadcastChannel: null });
  await notes.binding.ready;
});
afterEach(() => notes.binding.destroy());

const note = () => notes.store.getState().note;

describe("textDiff and mapPosition", () => {
  test("finds the one changed range between two texts", () => {
    assert.equal(textDiff("same", "same"), null);
    assert.deepEqual(textDiff("Hello world", "Hello, world"), { index: 5, remove: 0, insert: "," });
    assert.deepEqual(textDiff("Hello world", "Hello"), { index: 5, remove: 6, insert: "" });
    assert.deepEqual(textDiff("abc", "aXc"), { index: 1, remove: 1, insert: "X" });
    assert.deepEqual(textDiff("aaa", "aaaa"), { index: 3, remove: 0, insert: "a" });
  });

  test("never splits a surrogate pair", () => {
    // 😀 and 😃 share their first UTF-16 unit.
    assert.deepEqual(textDiff("a😀b", "a😃b"), { index: 1, remove: 2, insert: "😃" });
    assert.deepEqual(textDiff("😀", "😀😀"), { index: 2, remove: 0, insert: "😀" });
  });

  test("moves a caret position through a change made elsewhere", () => {
    const diff = { index: 2, remove: 1, insert: "XYZ" };
    assert.equal(mapPosition(1, diff), 1);
    assert.equal(mapPosition(2, diff), 2);
    assert.equal(mapPosition(3, diff), 5);
    assert.equal(mapPosition(10, diff), 12);
  });
});

describe("the shared note", () => {
  test("is the collaborative key `note` of the `notes` store, on one document", () => {
    assert.equal(getNotes(), notes);
    assert.equal(NOTE_DOC, "notes:demo");
    assert.deepEqual(note(), { body: "", items: [], counter: {} });
    assert.deepEqual(notes.store.getState().sync, { status: "offline", writable: true, unsent: false });
  });

  test("editText turns a new text into Y.Text operations", () => {
    editText(notes.binding, "", "Hello world");
    editText(notes.binding, "Hello world", "Hello, world!");
    assert.equal(note().body, "Hello, world!");
    assert.equal(notes.binding.root.body.toDelta().length, 1);
  });

  test("adds, ticks and removes checklist items", () => {
    addItem(notes.binding, " Milk ", "i1");
    addItem(notes.binding, "Bread", "i2");
    addItem(notes.binding, "   ", "i3");
    assert.deepEqual(note().items, [
      { id: "i1", text: "Milk", done: false },
      { id: "i2", text: "Bread", done: false },
    ]);

    setDone(notes.binding, "i2", true);
    removeItem(notes.binding, "i1");
    removeItem(notes.binding, "missing");
    assert.deepEqual(note().items, [{ id: "i2", text: "Bread", done: true }]);
  });

  test("the counter counts each client apart, so concurrent increments add up", async () => {
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(notes.binding.doc));
    increment(notes.binding);
    increment(notes.binding);
    // Another client increments at the same time.
    const counter = other.getMap("counter");
    counter.set(String(other.clientID), 1);
    Y.applyUpdate(notes.binding.doc, Y.encodeStateAsUpdate(other));
    await Promise.resolve();

    assert.equal(counterTotal(note().counter), 3);
  });
});

describe("a note deleted on the server", () => {
  test("starts with no reset, and keeps the last one in the store for the page to show", () => {
    assert.equal(notes.store.getState().reset, null);
    recordReset(notes.store, { generation: "1-a", previous: null, discarded: true });
    assert.deepEqual(notes.store.getState().reset, { generation: "1-a", discarded: true });
  });
});
