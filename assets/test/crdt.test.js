import { test, beforeEach, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";

import { createStore, resetStores } from "../js/live_slice/store.js";
import {
  createCollaborativeKey,
  createIndexedDBDocumentStorage,
  createMemoryDocumentStorage,
} from "../js/live_slice/crdt.js";
import { createDom } from "./support/fake_live_view.js";
import { createFakeIndexedDB } from "./support/fake_indexed_db.js";
import { createFakeTabs } from "./support/fake_tabs.js";

beforeEach(() => resetStores());

// Collaborative keys made in a test, destroyed after it so that nothing keeps
// a channel open or writes into the next test.
const bindings = [];
afterEach(async () => {
  await Promise.all(bindings.splice(0).map((binding) => binding.destroy()));
});

function notesStore(name = "notes", options = {}) {
  return createStore(name, { state: { notes: null, notesStatus: null }, ...options });
}

// A collaborative key on the `notes` key, without local persistence or tab
// relay unless the test asks for them.
function notesKey(options = {}) {
  const store = options.store ?? notesStore();
  const binding = createCollaborativeKey({
    Y,
    store,
    key: "notes",
    doc: "notes:1",
    type: "map",
    persistence: null,
    BroadcastChannel: null,
    ...options,
  });
  bindings.push(binding);
  return { binding, store };
}

// Waits until `predicate` holds, letting timers and promises run between tries.
async function waitFor(predicate, turns = 200) {
  for (let i = 0; i < turns; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.fail("the condition did not hold in time");
}

function encodeDoc(build) {
  const doc = new Y.Doc();
  doc.transact(() => build(doc));
  return Y.encodeStateAsUpdate(doc);
}

describe("createCollaborativeKey options", () => {
  test("needs the Yjs module, a store, a key, a document name and a root type", () => {
    const store = notesStore();
    const base = { Y, store, key: "notes", doc: "notes:1", type: "map", persistence: null, BroadcastChannel: null };

    assert.throws(() => createCollaborativeKey({ ...base, Y: undefined }), TypeError);
    assert.throws(() => createCollaborativeKey({ ...base, store: undefined }), TypeError);
    assert.throws(() => createCollaborativeKey({ ...base, store: "missing" }), TypeError);
    assert.throws(() => createCollaborativeKey({ ...base, key: "" }), TypeError);
    assert.throws(() => createCollaborativeKey({ ...base, doc: "" }), TypeError);
    assert.throws(() => createCollaborativeKey({ ...base, doc: 42 }), TypeError);
    assert.throws(() => createCollaborativeKey({ ...base, type: "xml" }), TypeError);
    assert.throws(() => createCollaborativeKey({ ...base, type: { body: "rich" } }), TypeError);
    assert.throws(() => createCollaborativeKey({ ...base, type: {} }), TypeError);
    assert.throws(() => createCollaborativeKey({ ...base, persistence: {} }), TypeError);
  });

  test("accepts the store by name", async () => {
    notesStore();
    const { binding } = notesKey({ store: "notes" });
    await binding.ready;
    assert.equal(binding.status, "offline");
  });

  test("refuses a key that the store persists: the document has its own persistence", () => {
    const store = notesStore("notes", { persist: { keys: ["notes"], storage: createMemoryDocumentStorageStub() } });
    assert.throws(() => notesKey({ store }), /persist/);
  });

  test("refuses a key that a bridge on the page mirrors to the server", () => {
    const dom = createDom(`<div id="notes-store" data-store="notes" data-mirror='{"notes":{}}'></div>`);
    globalThis.document = dom.window.document;
    try {
      assert.throws(() => notesKey(), /mirror/);
    } finally {
      delete globalThis.document;
    }
  });

  test("refuses a second binding of the same store key until the first is destroyed", async () => {
    const { binding, store } = notesKey();
    assert.throws(() => notesKey({ store }), /already/);

    await binding.destroy();
    const { binding: again } = notesKey({ store });
    await again.ready;
  });
});

// A record-store stand-in: `persist` needs a storage, not a document storage.
function createMemoryDocumentStorageStub() {
  const records = new Map();
  return {
    get: async (name) => records.get(name),
    set: async (name, record) => void records.set(name, record),
    remove: async (name) => void records.delete(name),
  };
}

describe("the JSON view", () => {
  test("holds the root as plain JSON once ready, written as confirmed state", async () => {
    const { binding, store } = notesKey();
    assert.equal(store.getState().notes, null);

    await binding.ready;
    assert.deepEqual(store.getState().notes, {});

    binding.update((root) => {
      root.set("title", "Hello");
      root.set("tags", ["a", "b"]);
    });
    // Refreshed when update returns.
    assert.deepEqual(store.getState().notes, { title: "Hello", tags: ["a", "b"] });
    assert.equal(store.pending().length, 0);
  });

  test("supports array and text roots", async () => {
    const list = notesKey({ type: "array" });
    await list.binding.ready;
    list.binding.update((root) => root.push([1, 2]));
    assert.deepEqual(list.store.getState().notes, [1, 2]);

    const text = notesKey({ store: notesStore("text"), type: "text" });
    await text.binding.ready;
    text.binding.update((root) => root.insert(0, "Hello"));
    assert.equal(text.store.getState().notes, "Hello");
  });

  test("a shape of root types gives an object with one entry per root", async () => {
    const { binding, store } = notesKey({ type: { body: "text", items: "array", counter: "map" } });
    await binding.ready;
    assert.deepEqual(store.getState().notes, { body: "", items: [], counter: {} });

    binding.update(({ body, items, counter }) => {
      body.insert(0, "Hi");
      items.push(["x"]);
      counter.set("a", 1);
    });
    assert.deepEqual(store.getState().notes, { body: "Hi", items: ["x"], counter: { a: 1 } });
    assert.ok(binding.root.body instanceof Y.Text);
  });

  test("one update with several changes notifies subscribers once", async () => {
    const { binding, store } = notesKey();
    await binding.ready;
    const seen = [];
    store.subscribe((state) => state.notes, (notes) => seen.push(notes));

    binding.update((root) => {
      root.set("a", 1);
      root.set("b", 2);
      root.set("c", 3);
    });
    assert.deepEqual(seen, [{ a: 1, b: 2, c: 3 }]);
  });

  test("a burst of remote updates in one task causes one store update", async () => {
    const { binding, store } = notesKey();
    await binding.ready;
    let calls = 0;
    store.subscribe((state) => state.notes, () => calls++);

    const other = new Y.Doc();
    const updates = [];
    other.on("update", (update) => updates.push(update));
    for (const value of [1, 2, 3]) other.getMap("root").set(`k${value}`, value);
    for (const update of updates) Y.applyUpdate(binding.doc, update, "elsewhere");

    assert.equal(calls, 0);
    await Promise.resolve();
    assert.equal(calls, 1);
    assert.deepEqual(store.getState().notes, { k1: 1, k2: 2, k3: 3 });
  });

  test("unchanged nested values keep their identity, also when an array shifts", async () => {
    const { binding, store } = notesKey({ type: { items: "array", meta: "map", body: "text" } });
    await binding.ready;
    binding.update(({ items, meta }, Yjs) => {
      for (const text of ["a", "b"]) {
        const item = new Yjs.Map();
        item.set("text", text);
        item.set("done", false);
        items.push([item]);
      }
      const nested = new Yjs.Map();
      nested.set("color", "blue");
      meta.set("style", nested);
    });
    const before = store.getState().notes;
    const metaChanges = [];
    store.subscribe((state) => state.notes.meta, (meta) => metaChanges.push(meta));

    binding.update(({ items }) => items.get(1).set("done", true));
    const ticked = store.getState().notes;
    assert.notEqual(ticked.items, before.items);
    assert.equal(ticked.items[0], before.items[0]);
    assert.deepEqual(ticked.items[1], { text: "b", done: true });
    assert.equal(ticked.meta, before.meta);
    assert.equal(ticked.body, before.body);
    assert.deepEqual(metaChanges, []);

    binding.update(({ items }, Yjs) => {
      const item = new Yjs.Map();
      item.set("text", "first");
      items.insert(0, [item]);
    });
    const shifted = store.getState().notes;
    assert.equal(shifted.items[1], ticked.items[0]);
    assert.equal(shifted.items[2], ticked.items[1]);
  });
});

describe("update", () => {
  test("runs as one Yjs transaction with a local origin, and passes the Yjs module", async () => {
    const { binding } = notesKey();
    await binding.ready;
    const transactions = [];
    binding.doc.on("afterTransaction", (transaction) => transactions.push(transaction));

    let received;
    binding.update((root, Yjs) => {
      received = Yjs;
      root.set("a", 1);
      root.set("b", 2);
    });
    assert.equal(received, Y);
    assert.equal(transactions.length, 1);
    assert.equal(transactions[0].local, true);
  });

  test("an exception reverts what the function changed, rethrows, and leaves the binding usable", async () => {
    const { binding, store } = notesKey();
    await binding.ready;
    binding.update((root) => root.set("kept", 1));
    const before = store.getState().notes;

    assert.throws(
      () =>
        binding.update((root) => {
          root.set("kept", 2);
          root.set("added", true);
          throw new Error("boom");
        }),
      /boom/,
    );
    assert.deepEqual(binding.root.toJSON(), { kept: 1 });
    assert.equal(store.getState().notes, before);

    // A value Yjs refuses (a function) throws the same way.
    assert.throws(() => binding.update((root) => root.set("when", () => {})), /Unexpected content type/);
    assert.deepEqual(binding.root.toJSON(), { kept: 1 });

    binding.update((root) => root.set("next", true));
    assert.deepEqual(store.getState().notes, { kept: 1, next: true });
  });

  test("is applied at once before ready, and merges with the stored document", async () => {
    const persistence = createMemoryDocumentStorage();
    await persistence.append("notes:1", encodeDoc((doc) => doc.getMap("root").set("stored", true)));

    const { binding, store } = notesKey({ persistence });
    binding.update((root) => root.set("early", true));
    await binding.ready;

    assert.deepEqual(store.getState().notes, { stored: true, early: true });
  });

  test("throws when nested in another update or after destroy", async () => {
    const { binding } = notesKey();
    await binding.ready;
    assert.throws(() => binding.update(() => binding.update(() => {})), /inside/);

    await binding.destroy();
    assert.throws(() => binding.update((root) => root.set("a", 1)), /destroyed/);
  });

  test("needs a function", async () => {
    const { binding } = notesKey();
    assert.throws(() => binding.update("nope"), TypeError);
  });
});

describe("status", () => {
  test("is offline without a bridge, and statusKey mirrors it into the store", async () => {
    const { binding, store } = notesKey({ statusKey: "notesStatus" });
    await binding.ready;
    assert.equal(binding.status, "offline");
    assert.equal(binding.writable, true);
    assert.deepEqual(store.getState().notesStatus, { status: "offline", writable: true, unsent: false });
  });
});

describe("local persistence", () => {
  test("stores every change and restores it in a new binding (a reload)", async () => {
    const persistence = createMemoryDocumentStorage();
    const first = notesKey({ persistence });
    await first.binding.ready;
    first.binding.update((root) => root.set("title", "Hello"));
    first.binding.update((root) => root.set("done", true));
    await first.binding.destroy();
    await resetStores();

    const second = notesKey({ persistence });
    await second.binding.ready;
    assert.deepEqual(second.store.getState().notes, { title: "Hello", done: true });
  });

  test("uses IndexedDB, one database per document, and survives an offline cold start", async () => {
    const indexedDB = createFakeIndexedDB();
    const first = notesKey({ persistence: createIndexedDBDocumentStorage({ indexedDB }) });
    await first.binding.ready;
    first.binding.update((root) => root.set("title", "Offline"));
    await first.binding.flush();
    assert.ok(indexedDB.databases.has("live_slice_crdt:notes:1"));
    await first.binding.destroy();
    await resetStores();

    // A new page with a new adapter on the same browser profile.
    const second = notesKey({ persistence: createIndexedDBDocumentStorage({ indexedDB }) });
    await second.binding.ready;
    assert.deepEqual(second.store.getState().notes, { title: "Offline" });
  });

  test("compacts the stored updates into one snapshot past a threshold", async () => {
    const indexedDB = createFakeIndexedDB();
    const persistence = createIndexedDBDocumentStorage({ indexedDB });
    const { binding } = notesKey({ persistence, type: "array" });
    await binding.ready;

    for (let i = 0; i < 150; i++) {
      binding.update((root) => root.push([i]));
      await binding.flush();
    }
    const entries = indexedDB.databases.get("live_slice_crdt:notes:1").stores.get("updates");
    assert.ok(entries.size < 60, `expected a compacted store, found ${entries.size} entries`);

    const { updates } = await persistence.load("notes:1");
    const doc = new Y.Doc();
    for (const update of updates) Y.applyUpdate(doc, update);
    assert.deepEqual(doc.getArray("root").toJSON(), Array.from({ length: 150 }, (_, i) => i));
  });

  test("compaction keeps what another tab stored that this tab never saw", async () => {
    const indexedDB = createFakeIndexedDB();
    const a = notesKey({ persistence: createIndexedDBDocumentStorage({ indexedDB }), type: "array" });
    const b = notesKey({
      store: notesStore("notes-b"),
      persistence: createIndexedDBDocumentStorage({ indexedDB }),
      type: "array",
    });
    await Promise.all([a.binding.ready, b.binding.ready]);

    b.binding.update((root) => root.push(["from b"]));
    await b.binding.flush();
    for (let i = 0; i < 120; i++) {
      a.binding.update((root) => root.push([i]));
      await a.binding.flush();
    }

    const { updates } = await createIndexedDBDocumentStorage({ indexedDB }).load("notes:1");
    const doc = new Y.Doc();
    for (const update of updates) Y.applyUpdate(doc, update);
    assert.ok(doc.getArray("root").toJSON().includes("from b"));
    assert.equal(doc.getArray("root").length, 121);
  });

  test("a failing storage is reported once and the document keeps working in memory", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const indexedDB = createFakeIndexedDB();
    const { binding, store } = notesKey({ persistence: createIndexedDBDocumentStorage({ indexedDB }) });
    await binding.ready;
    indexedDB.failWrites = new Error("QuotaExceededError");

    binding.update((root) => root.set("a", 1));
    await binding.flush();
    binding.update((root) => root.set("b", 2));
    await binding.flush();

    assert.equal(errors.mock.callCount(), 1);
    assert.match(String(errors.mock.calls[0].arguments[0]), /notes:1/);
    assert.match(String(errors.mock.calls[0].arguments[1]), /QuotaExceededError/, "reports the failed request's error");
    assert.deepEqual(store.getState().notes, { a: 1, b: 2 });
  });

  test("skips a corrupt stored entry with an error and loads the others", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const persistence = createMemoryDocumentStorage();
    await persistence.append("notes:1", new Uint8Array([1, 2, 3, 250, 251]));
    await persistence.append("notes:1", encodeDoc((doc) => doc.getMap("root").set("good", true)));

    const { binding, store } = notesKey({ persistence });
    await binding.ready;
    assert.deepEqual(store.getState().notes, { good: true });
    assert.equal(errors.mock.callCount(), 1);
  });

  test("a storage that cannot load leaves an empty document, reported once", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const indexedDB = createFakeIndexedDB();
    indexedDB.failOpen = new Error("SecurityError");
    const { binding, store } = notesKey({ persistence: createIndexedDBDocumentStorage({ indexedDB }) });
    await binding.ready;

    assert.deepEqual(store.getState().notes, {});
    assert.equal(errors.mock.callCount(), 1);
  });
});

describe("document storages keep which updates the server has not acknowledged", () => {
  const storages = {
    memory: () => createMemoryDocumentStorage(),
    IndexedDB: () => createIndexedDBDocumentStorage({ indexedDB: createFakeIndexedDB() }),
  };
  const bytes = (updates) => updates.map((update) => [...update]);

  for (const [kind, make] of Object.entries(storages)) {
    test(`${kind}: load lists the pending updates with their time; an update without the flag counts as pending`, async () => {
      const storage = make();
      await storage.append("d", new Uint8Array([1]), null, { pending: false });
      await storage.append("d", new Uint8Array([2]), null, { pending: true, at: 10 });
      await storage.append("d", new Uint8Array([3]), null);

      const { updates, pending } = await storage.load("d");
      assert.equal(updates.length, 3);
      assert.deepEqual(
        pending.map(({ update, at }) => [[...update], at]).sort(),
        [[[2], 10], [[3], null]].sort(),
      );
    });

    test(`${kind}: settle marks the pending updates that contains() accepts, under the stored generation only`, async () => {
      const storage = make();
      await storage.append("d", new Uint8Array([1]), null, { pending: true, at: 1 });
      await storage.append("d", new Uint8Array([2]), null, { pending: true, at: 2 });

      assert.equal(await storage.settle("d", (update) => update[0] === 1, "5-other"), 2);
      assert.equal(await storage.settle("d", (update) => update[0] === 1, null), 1);
      const { pending } = await storage.load("d");
      assert.deepEqual(pending.map(({ update, at }) => [[...update], at]), [[[2], 2]]);
    });

    test(`${kind}: compact merges pending and acknowledged updates apart`, async () => {
      const storage = make();
      await storage.append("d", new Uint8Array([1]), null, { pending: false });
      await storage.append("d", new Uint8Array([2]), null, { pending: false });
      await storage.append("d", new Uint8Array([3]), null, { pending: true, at: 7 });
      await storage.append("d", new Uint8Array([4]), null, { pending: true, at: 4 });

      const merges = [];
      await storage.compact("d", (updates) => {
        merges.push(bytes(updates).flat().sort());
        return new Uint8Array(bytes(updates).flat().sort());
      });
      assert.deepEqual(merges.sort(), [[1, 2], [3, 4]]);
      const { updates, pending } = await storage.load("d");
      assert.equal(updates.length, 2);
      assert.deepEqual(pending.map(({ update, at }) => [[...update], at]), [[[3, 4], 4]]);
    });
  }
});

describe("document storages keep a generation", () => {
  const storages = {
    memory: () => createMemoryDocumentStorage(),
    IndexedDB: () => createIndexedDBDocumentStorage({ indexedDB: createFakeIndexedDB() }),
  };
  const bytes = (updates) => updates.map((update) => [...update]);

  for (const [kind, make] of Object.entries(storages)) {
    test(`${kind}: load gives the updates and the generation, null until one is recorded`, async () => {
      const storage = make();
      assert.deepEqual(await storage.load("d"), { updates: [], generation: null, meta: null, carry: null, pending: [] });
      assert.equal(await storage.append("d", new Uint8Array([1]), null), true);

      const loaded = await storage.load("d");
      assert.equal(loaded.generation, null);
      assert.deepEqual(bytes(loaded.updates), [[1]]);
    });

    test(`${kind}: setGeneration records what decide returns, clearing the updates when asked`, async () => {
      const storage = make();
      await storage.append("d", new Uint8Array([1]), null);
      const seen = [];

      let result = await storage.setGeneration("d", (stored) => {
        seen.push(stored);
        return { generation: "5-a", clear: false };
      });
      assert.equal(result.generation, "5-a");
      assert.deepEqual(bytes(result.updates), [[1]]);

      result = await storage.setGeneration("d", (stored) => {
        seen.push(stored);
        return { generation: "6-b", clear: true, meta: { by: "Ana" } };
      });
      assert.deepEqual(result, { updates: [], generation: "6-b", meta: { by: "Ana" }, carry: null, pending: [] });
      assert.deepEqual((await storage.load("d")).meta, { by: "Ana" });

      // null changes nothing: it only reads.
      await storage.append("d", new Uint8Array([2]), "6-b");
      result = await storage.setGeneration("d", (stored) => {
        seen.push(stored);
        return null;
      });
      assert.deepEqual(seen, [null, "5-a", "6-b"]);
      assert.equal(result.generation, "6-b");
      assert.deepEqual(bytes(result.updates), [[2]]);
      assert.deepEqual(bytes((await storage.load("d")).updates), [[2]]);
    });

    test(`${kind}: decide sees what is stored, and the change can store a carry record and updates in the same write`, async () => {
      const storage = make();
      await storage.append("d", new Uint8Array([1]), null, { pending: true, at: 3 });
      const carry = { seen: { 7: [[0, 2]] }, carried: { 7: [[1, 2]] } };
      const pendingOf = (result) => result.pending.map(({ update, at }) => [[...update], at]);

      let current;
      let result = await storage.setGeneration("d", (stored, now) => {
        current = now;
        return {
          generation: "6-b",
          clear: true,
          meta: { by: "Ana" },
          carry,
          append: [{ update: new Uint8Array([9]), pending: true, at: 5 }],
        };
      });
      assert.equal(current.generation, null);
      assert.equal(current.carry, null);
      assert.deepEqual(bytes(current.updates), [[1]]);
      assert.deepEqual(pendingOf(current), [[[1], 3]]);
      assert.deepEqual(bytes(result.updates), [[9]]);
      assert.deepEqual(pendingOf(result), [[[9], 5]]);
      assert.deepEqual(result.carry, carry);
      assert.deepEqual((await storage.load("d")).carry, carry);

      // Kept while the generation stays and the change gives none, dropped with a new generation.
      result = await storage.setGeneration("d", (stored) => ({ generation: stored, clear: true, meta: null }));
      assert.deepEqual(result.carry, carry);
      result = await storage.setGeneration("d", () => ({ generation: "7-c", clear: true }));
      assert.equal(result.carry, null);
    });

    test(`${kind}: append stores nothing under another generation than the stored one`, async () => {
      const storage = make();
      await storage.setGeneration("d", () => ({ generation: "6-b", clear: true }));

      assert.equal(await storage.append("d", new Uint8Array([1]), "5-a"), false);
      assert.equal(await storage.append("d", new Uint8Array([2]), null), false);
      assert.equal(await storage.append("d", new Uint8Array([3]), "6-b"), true);
      assert.deepEqual(bytes((await storage.load("d")).updates), [[3]]);
    });
  }

  test("IndexedDB: a database of the first version is upgraded and keeps its updates", async () => {
    const indexedDB = createFakeIndexedDB();
    await new Promise((resolve, reject) => {
      const request = indexedDB.open("live_slice_crdt:d", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("updates");
      request.onerror = reject;
      request.onsuccess = () => {
        const db = request.result;
        const transaction = db.transaction("updates", "readwrite");
        transaction.objectStore("updates").put({ id: "a", update: new Uint8Array([7]) }, "a");
        transaction.oncomplete = () => resolve(db.close());
        transaction.onabort = reject;
      };
    });

    const loaded = await createIndexedDBDocumentStorage({ indexedDB }).load("d");
    assert.equal(loaded.generation, null);
    assert.deepEqual(bytes(loaded.updates), [[7]]);
  });

  test("the binding needs a storage with setGeneration", () => {
    const old = { load: async () => [], append: async () => {}, compact: async () => 0 };
    assert.throws(() => notesKey({ persistence: old }), /setGeneration/);
  });
});

describe("tabs of one profile", () => {
  test("relay their changes to each other", async () => {
    const tabs = createFakeTabs();
    const a = notesKey({ BroadcastChannel: tabs.BroadcastChannel });
    const b = notesKey({ store: notesStore("notes-b"), BroadcastChannel: tabs.BroadcastChannel });
    await Promise.all([a.binding.ready, b.binding.ready]);

    a.binding.update((root) => root.set("from", "a"));
    b.binding.update((root) => root.set("other", "b"));
    await waitFor(() => b.store.getState().notes?.from === "a" && a.store.getState().notes?.other === "b");
    assert.deepEqual(a.store.getState().notes, b.store.getState().notes);
  });

  test("a tab opened later asks the others for what it lacks", async () => {
    const tabs = createFakeTabs();
    const a = notesKey({ BroadcastChannel: tabs.BroadcastChannel });
    await a.binding.ready;
    a.binding.update((root) => root.set("before", true));

    const b = notesKey({ store: notesStore("notes-b"), BroadcastChannel: tabs.BroadcastChannel });
    await b.binding.ready;
    await waitFor(() => b.store.getState().notes?.before === true);
  });

  test("a relayed change is not stored again by the receiving tab", async () => {
    const tabs = createFakeTabs();
    const persistence = createMemoryDocumentStorage();
    const appends = [];
    const spy = {
      ...persistence,
      append: (doc, update, generation) => (appends.push(update), persistence.append(doc, update, generation)),
    };
    const a = notesKey({ BroadcastChannel: tabs.BroadcastChannel, persistence: spy });
    const b = notesKey({ store: notesStore("notes-b"), BroadcastChannel: tabs.BroadcastChannel, persistence: spy });
    await Promise.all([a.binding.ready, b.binding.ready]);

    a.binding.update((root) => root.set("once", true));
    await waitFor(() => b.store.getState().notes?.once === true);
    await Promise.all([a.binding.flush(), b.binding.flush()]);
    assert.equal(appends.length, 1);
  });
});

describe("switching documents, as the subscribers see it", () => {
  // A text key that follows `selectedId`, as an application that shows the
  // selected record's notes binds it.
  function followingKey(options = {}) {
    const store = createStore("following", { state: { selectedId: null, notes: "", notesStatus: null } });
    const binding = createCollaborativeKey({
      Y,
      store,
      key: "notes",
      doc: (state) => (state.selectedId ? `notes:${state.selectedId}` : null),
      type: "text",
      persistence: createMemoryDocumentStorage(),
      BroadcastChannel: null,
      batchMs: 0,
      ...options,
    });
    bindings.push(binding);
    return { binding, store };
  }

  test("the key empties under the new name: subscribers never read the name null in a switch", async () => {
    const { binding, store } = followingKey();
    store.setState({ selectedId: 1 });
    await binding.flush();
    binding.update((text) => text.insert(0, "one"));
    const first = binding.doc;

    // Subscribed after the binding, as a hook that mounts after it does.
    const seen = [];
    store.subscribe(
      (state) => state.selectedId,
      (id) => seen.push(["selectedId", id, binding.name, binding.doc !== first]),
    );
    store.subscribe(
      (state) => state.notes,
      (text) => seen.push(["notes", text, binding.name, binding.doc !== first]),
    );
    store.setState({ selectedId: 2 });
    await binding.flush();

    assert.ok(seen.length >= 2, "both subscribers were called");
    for (const [what, value, name, newDoc] of seen) {
      assert.equal(name, "notes:2", `${what} -> ${JSON.stringify(value)} read the name ${name}`);
      assert.equal(newDoc, true, `${what} -> ${JSON.stringify(value)} read the previous Y.Doc`);
    }
    assert.ok(seen.some(([what, value]) => what === "notes" && value === ""));
  });

  test("the status key that the switch writes belongs to the new document", async () => {
    const { binding, store } = followingKey({ statusKey: "notesStatus" });
    store.setState({ selectedId: 1 });
    await binding.flush();
    binding.update((text) => text.insert(0, "one"));

    const seen = [];
    store.subscribe(
      (state) => state.notes,
      () => seen.push([binding.name, store.getState().notesStatus]),
    );
    store.setState({ selectedId: 2 });
    assert.deepEqual(seen[0], ["notes:2", { status: "offline", writable: true, unsent: false }]);
  });

  test("a subscriber that switches again while the key empties leaves the binding on the last name", async () => {
    const { binding, store } = followingKey();
    store.setState({ selectedId: 1 });
    await binding.flush();
    binding.update((text) => text.insert(0, "one"));
    await binding.flush();
    store.setState({ selectedId: 3 });
    await binding.flush();
    binding.update((text) => text.insert(0, "three"));
    await binding.flush();
    store.setState({ selectedId: 1 });
    await binding.flush();

    // Selecting 2 redirects to 3 (a record that was merged into another).
    store.subscribe(
      (state) => state.selectedId,
      (id) => id === 2 && store.setState({ selectedId: 3 }),
    );
    store.setState({ selectedId: 2 });
    await binding.flush();

    assert.equal(binding.name, "notes:3");
    assert.equal(store.getState().notes, "three");
    binding.update((text) => text.insert(5, "!"));
    assert.equal(store.getState().notes, "three!");
  });

  describe("knowing when a document has loaded", () => {
    // Document storage holding `text` for `name`.
    async function storageWith(entries) {
      const persistence = createMemoryDocumentStorage();
      for (const [name, text] of Object.entries(entries)) {
        await persistence.append(name, encodeDoc((doc) => doc.getText("root").insert(0, text)));
      }
      return persistence;
    }

    test("loaded is false while the current document loads and true once the key holds its copy", async () => {
      const persistence = await storageWith({ "notes:1": "one", "notes:2": "two" });
      const { binding, store } = followingKey({ persistence });
      await binding.ready;
      assert.equal(binding.loaded, false, "no document named");

      store.setState({ selectedId: 1 });
      assert.equal(binding.loaded, false);
      await waitFor(() => binding.loaded);
      assert.equal(store.getState().notes, "one");

      const seen = [];
      store.subscribe(
        (state) => state.notes,
        (text) => seen.push([text, binding.loaded]),
      );
      store.setState({ selectedId: 2 });
      await waitFor(() => binding.loaded);
      assert.deepEqual(seen, [
        ["", false],
        ["two", true],
      ]);

      store.setState({ selectedId: null });
      assert.equal(binding.loaded, false);
    });

    test("onLoad is called once per document, after the key holds its local copy", async () => {
      const persistence = await storageWith({ "notes:1": "one", "notes:3": "" });
      const loads = [];
      const { binding, store } = followingKey({
        persistence,
        onLoad: (info) => loads.push([info, binding.name, binding.loaded, store.getState().notes]),
      });
      store.setState({ selectedId: 1 });
      await binding.flush();
      // 2 is left before its copy loaded: only 3 loads.
      store.setState({ selectedId: 2 });
      store.setState({ selectedId: 3 });
      await binding.flush();
      await waitFor(() => loads.length === 2);

      assert.deepEqual(loads, [
        [{ name: "notes:1" }, "notes:1", true, "one"],
        // An empty copy changes no key: onLoad says it loaded all the same.
        [{ name: "notes:3" }, "notes:3", true, ""],
      ]);
    });

    test("the first document's onLoad comes before ready resolves; one that throws is reported", async (t) => {
      const errors = t.mock.method(console, "error", () => {});
      const order = [];
      const { binding } = notesKey({
        persistence: createMemoryDocumentStorage(),
        onLoad: () => {
          order.push("onLoad");
          throw new Error("boom");
        },
      });
      await binding.ready;
      order.push("ready");

      assert.deepEqual(order, ["onLoad", "ready"]);
      assert.equal(binding.loaded, true);
      assert.match(String(errors.mock.calls[0].arguments[0]), /onLoad/);
      assert.throws(() => notesKey({ store: notesStore("other"), onLoad: 1 }), /onLoad must be a function/);
    });
  });
});

describe("destroy", () => {
  test("closes the tab channel, stops updating the store and waits for writes", async () => {
    const tabs = createFakeTabs();
    const persistence = createMemoryDocumentStorage();
    const { binding, store } = notesKey({ BroadcastChannel: tabs.BroadcastChannel, persistence });
    await binding.ready;
    assert.equal(tabs.channels.size, 1);

    binding.update((root) => root.set("last", true));
    await binding.destroy();
    assert.equal(tabs.channels.size, 0);
    assert.equal((await persistence.load("notes:1")).updates.length, 1);
    assert.deepEqual(store.getState().notes, { last: true });

    // A second destroy is harmless.
    await binding.destroy();
  });
});
