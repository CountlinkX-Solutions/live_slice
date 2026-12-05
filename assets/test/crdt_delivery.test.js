import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";

import { createStore, resetStores } from "../js/live_slice/store.js";
import { createLiveSliceHook } from "../js/live_slice/bridge.js";
import {
  createCollaborativeKey,
  createIndexedDBDocumentStorage,
  createMemoryDocumentStorage,
  deliverUnsentDocuments,
  dropUnsentDocument,
  listUnsentDocuments,
} from "../js/live_slice/crdt.js";
import { FakeLiveView, createDom } from "./support/fake_live_view.js";
import { createReferenceServer } from "./support/crdt_server.js";
import { createFakeIndexedDB } from "./support/fake_indexed_db.js";

beforeEach(() => resetStores());

const settle = async (turns = 5) => {
  for (let i = 0; i < turns; i++) await new Promise((resolve) => setImmediate(resolve));
};

// A local copy of `name` holding `fields` in its "root" map, stored as
// changes the server has not acknowledged (as a binding stores them offline).
async function storeOffline(persistence, name, fields, { generation = null, at = 1000 } = {}) {
  const doc = new Y.Doc();
  for (const [field, value] of Object.entries(fields)) doc.getMap("root").set(field, value);
  if (generation !== null) await persistence.setGeneration(name, () => ({ generation, clear: false }));
  await persistence.append(name, Y.encodeStateAsUpdate(doc), generation, { pending: true, at });
}

// A page whose bridge carries the collaborative key `notes`, with no binding.
function openPage(server, { name = "page", deliverable = (doc) => doc.startsWith("notes:"), connected = true } = {}) {
  const window = createDom();
  const store = createStore(name, { state: { notes: null } });
  const live = new FakeLiveView();
  const client = server.attach(live, { deliverable });
  if (!connected) client.connected = false;
  const el = window.document.createElement("div");
  el.id = `${name}-store`;
  el.setAttribute("data-store", name);
  el.setAttribute("data-channels", JSON.stringify({ crdt: ["notes"] }));
  window.document.body.appendChild(el);
  const hook = live.mount(createLiveSliceHook(), el);
  if (!connected) hook.disconnected();
  return {
    store,
    live,
    client,
    hook,
    steps: () => live.pushed.filter(({ event }) => event === "live_slice:crdt").map(({ payload }) => [payload.step, payload.doc]),
  };
}

const rootOf = (doc) => doc.getMap("root").toJSON();

describe("listing local copies with unsent changes", () => {
  for (const [kind, make] of [
    ["memory", () => createMemoryDocumentStorage()],
    ["IndexedDB", () => createIndexedDBDocumentStorage({ indexedDB: createFakeIndexedDB() })],
  ]) {
    test(`${kind}: names and since when, the oldest first; settled copies are left out`, async () => {
      const persistence = make();
      await storeOffline(persistence, "notes:2", { b: 1 }, { at: 2000 });
      await storeOffline(persistence, "notes:1", { a: 1 }, { at: 1000 });
      await persistence.append("notes:3", Y.encodeStateAsUpdate(new Y.Doc()), null, { pending: false });

      assert.deepEqual(await listUnsentDocuments({ persistence }), [
        { name: "notes:1", since: 1000 },
        { name: "notes:2", since: 2000 },
      ]);
    });
  }

  test("IndexedDB: a database that cannot be opened is reported and skipped, and the listing closes what it opened", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args.map(String).join(" ")));
    const indexedDB = createFakeIndexedDB();
    const writer = createIndexedDBDocumentStorage({ indexedDB });
    for (const [name, at] of [["notes:1", 1], ["notes:2", 2], ["notes:3", 3]]) await storeOffline(writer, name, { [name]: true }, { at });
    for (const connection of indexedDB.connections) connection.close();

    const open = indexedDB.open;
    indexedDB.open = function (name, version) {
      indexedDB.failOpen = name.endsWith(":notes:2") ? new Error("corrupt") : null;
      return open.call(this, name, version);
    };
    const before = indexedDB.connections.length;
    const listed = await listUnsentDocuments({ persistence: createIndexedDBDocumentStorage({ indexedDB }) });

    assert.deepEqual(listed.map(({ name }) => name), ["notes:1", "notes:3"]);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /notes:2/);
    assert.deepEqual(indexedDB.connections.slice(before).filter((connection) => !connection.closed), []);
  });

  test("needs a storage that can list its documents", async () => {
    const { listPending: _none, ...persistence } = createMemoryDocumentStorage();
    await assert.rejects(listUnsentDocuments({ persistence }), TypeError);
  });
});

describe("background delivery", () => {
  test("delivers the offline changes of documents no binding shows, one after the other, and settles them", async () => {
    const server = createReferenceServer(Y);
    const persistence = createMemoryDocumentStorage();
    await storeOffline(persistence, "notes:1", { a: 1 }, { at: 1000 });
    await storeOffline(persistence, "notes:2", { b: 2 }, { at: 2000 });
    const page = openPage(server);

    const result = await deliverUnsentDocuments({ Y, store: page.store, key: "notes", persistence });

    assert.deepEqual(result, { delivered: ["notes:1", "notes:2"], reset: [], failed: [], skipped: [] });
    assert.deepEqual(rootOf(server.docFor("notes:1")), { a: 1 });
    assert.deepEqual(rootOf(server.docFor("notes:2")), { b: 2 });
    assert.deepEqual(page.steps(), [
      ["deliver1", "notes:1"],
      ["deliver2", "notes:1"],
      ["deliver1", "notes:2"],
      ["deliver2", "notes:2"],
    ]);
    assert.deepEqual(await listUnsentDocuments({ persistence }), []);
    // Nothing of those documents is sent to the page afterwards.
    server.docFor("notes:1").getMap("root").set("later", true);
    await settle();
    assert.equal(page.live.pushed.length, 4 + page.live.pushed.filter(({ event }) => event !== "live_slice:crdt").length);
  });

  test("filter picks the documents, limit bounds how many go in one call", async () => {
    const server = createReferenceServer(Y);
    const persistence = createMemoryDocumentStorage();
    for (const [i, at] of [[1, 3000], [2, 1000], [3, 2000]]) await storeOffline(persistence, `notes:${i}`, { i }, { at });
    await storeOffline(persistence, "other:1", { x: 1 });
    const page = openPage(server);

    const result = await deliverUnsentDocuments({
      Y,
      store: page.store,
      key: "notes",
      persistence,
      filter: (name) => name.startsWith("notes:"),
      limit: 2,
    });

    // The oldest first.
    assert.deepEqual(result.delivered, ["notes:2", "notes:3"]);
    assert.deepEqual((await listUnsentDocuments({ persistence })).map(({ name }) => name).sort(), ["notes:1", "other:1"]);
  });

  test("a copy of a deleted generation is reported as reset and dropped, never delivered", async () => {
    const server = createReferenceServer(Y);
    server.docFor("notes:1").getMap("root").set("old", true);
    const generation = server.delete("notes:1", { by: "Ana" });
    const persistence = createMemoryDocumentStorage();
    await storeOffline(persistence, "notes:1", { stale: true });
    const page = openPage(server);

    const result = await deliverUnsentDocuments({ Y, store: page.store, key: "notes", persistence, type: "map" });

    assert.deepEqual(result.delivered, []);
    assert.deepEqual(result.reset, [{ name: "notes:1", generation, meta: { by: "Ana" }, value: { stale: true } }]);
    assert.deepEqual(rootOf(server.docFor("notes:1")), {});
    const stored = await persistence.load("notes:1");
    assert.equal(stored.generation, generation);
    assert.deepEqual(stored.updates, []);
    assert.deepEqual(await listUnsentDocuments({ persistence }), []);
  });

  test("a document a binding of the page shows is left to that binding", async () => {
    const server = createReferenceServer(Y);
    const persistence = createMemoryDocumentStorage();
    await storeOffline(persistence, "notes:1", { a: 1 });
    await storeOffline(persistence, "notes:2", { b: 2 });
    const page = openPage(server, { connected: false });
    const binding = createCollaborativeKey({
      Y,
      store: page.store,
      key: "notes",
      doc: "notes:1",
      type: "map",
      persistence,
      BroadcastChannel: null,
    });
    await binding.ready;
    server.reconnect(page.client);
    page.hook.reconnected();

    const result = await deliverUnsentDocuments({ Y, store: page.store, key: "notes", persistence });
    assert.deepEqual(result.skipped, ["notes:1"]);
    assert.deepEqual(result.delivered, ["notes:2"]);
    await binding.destroy();
  });

  test("a document the LiveView does not accept is reported and stays unsent", async (t) => {
    t.mock.method(console, "error", () => {});
    const server = createReferenceServer(Y);
    const persistence = createMemoryDocumentStorage();
    await storeOffline(persistence, "notes:1", { a: 1 });
    const page = openPage(server, { deliverable: () => false });

    const result = await deliverUnsentDocuments({ Y, store: page.store, key: "notes", persistence });
    assert.deepEqual(result.failed, [{ name: "notes:1", reason: "not_deliverable" }]);
    assert.equal((await listUnsentDocuments({ persistence })).length, 1);
  });

  test("without a connected bridge for the key, nothing is sent", async () => {
    const server = createReferenceServer(Y);
    const persistence = createMemoryDocumentStorage();
    await storeOffline(persistence, "notes:1", { a: 1 });
    const page = openPage(server, { connected: false });

    const result = await deliverUnsentDocuments({ Y, store: page.store, key: "notes", persistence, timeout: 20 });
    assert.deepEqual(result.failed, [{ name: "notes:1", reason: "not_connected" }]);
    assert.deepEqual(page.steps(), []);
  });

  test("copies refused for good do not count against limit, so newer ones are not starved", async (t) => {
    t.mock.method(console, "error", () => {});
    const server = createReferenceServer(Y);
    const persistence = createMemoryDocumentStorage();
    await storeOffline(persistence, "notes:old-1", { a: 1 }, { at: 1000 });
    await storeOffline(persistence, "notes:old-2", { a: 2 }, { at: 1001 });
    await storeOffline(persistence, "notes:new", { typed: "today" }, { at: 5000 });
    const page = openPage(server, { deliverable: (doc) => doc.startsWith("notes:") && !doc.startsWith("notes:old-") });

    const result = await deliverUnsentDocuments({ Y, store: page.store, key: "notes", persistence, limit: 1 });

    assert.deepEqual(result.delivered, ["notes:new"]);
    assert.deepEqual(result.failed, [
      { name: "notes:old-1", reason: "not_deliverable" },
      { name: "notes:old-2", reason: "not_deliverable" },
    ]);
    assert.deepEqual(rootOf(server.docFor("notes:new")), { typed: "today" });
  });

  test("checks its options", async () => {
    const store = createStore("bad", { state: {} });
    const persistence = createMemoryDocumentStorage();
    await assert.rejects(deliverUnsentDocuments({ store, key: "notes", persistence }), TypeError);
    await assert.rejects(deliverUnsentDocuments({ Y, store, key: "", persistence }), TypeError);
    await assert.rejects(deliverUnsentDocuments({ Y, store, key: "notes", persistence, limit: 0 }), TypeError);
  });
});

describe("background delivery with carryOver", () => {
  // A local copy of `name` holding `text` in its "root" text, unsent.
  async function storeText(persistence, name, text) {
    const doc = new Y.Doc();
    doc.getText("root").insert(0, text);
    await persistence.append(name, Y.encodeStateAsUpdate(doc), null, { pending: true, at: 1000 });
  }
  const textOf = (doc) => doc.getText("root").toString();
  const notKept = { carried: false, carriedValue: null };
  const deliver = (page, persistence, options = {}) =>
    deliverUnsentDocuments({ Y, store: page.store, key: "notes", persistence, type: "text", carryOver: true, ...options });

  test("a copy of a deleted generation is carried onto the new one and delivered, once", async () => {
    const server = createReferenceServer(Y);
    const persistence = createMemoryDocumentStorage();
    await storeText(persistence, "notes:1", "typed offline");
    server.docFor("notes:1").getText("root").insert(0, "old");
    const generation = server.delete("notes:1", { by: "Ana" });
    const page = openPage(server);

    const result = await deliver(page, persistence);

    assert.deepEqual(result, {
      delivered: ["notes:1"],
      reset: [
        {
          name: "notes:1",
          generation,
          meta: { by: "Ana" },
          value: "typed offline",
          carried: true,
          carriedValue: "typed offline",
          notCarried: null,
        },
      ],
      failed: [],
      skipped: [],
    });
    assert.equal(textOf(server.docFor("notes:1")), "typed offline");
    assert.deepEqual(await listUnsentDocuments({ persistence }), []);
    assert.deepEqual(await deliver(page, persistence), { delivered: [], reset: [], failed: [], skipped: [] });

    // A binding that opens the document afterwards shows the text once and carries nothing.
    const resets = [];
    const binding = createCollaborativeKey({
      Y,
      store: page.store,
      key: "notes",
      doc: "notes:1",
      type: "text",
      persistence,
      BroadcastChannel: null,
      carryOver: true,
      onReset: (info) => resets.push(info),
    });
    await binding.synced;
    await settle();
    assert.equal(page.store.getState().notes, "typed offline");
    assert.equal(textOf(server.docFor("notes:1")), "typed offline");
    assert.equal(binding.generation, generation);
    assert.deepEqual(resets, []);
    await binding.destroy();
  });

  test("two deliveries of one copy (two tabs) carry it once, and both report it carried", async () => {
    const server = createReferenceServer(Y);
    const persistence = createMemoryDocumentStorage();
    await storeText(persistence, "notes:1", "typed offline");
    const generation = server.delete("notes:1", { by: "Ana" });
    const [one, two] = [openPage(server, { name: "one" }), openPage(server, { name: "two" })];

    // The second finds the copy switched by the first: it reads what was carried from the storage.
    const results = await Promise.all([deliver(one, persistence), deliver(two, persistence)]);

    assert.equal(textOf(server.docFor("notes:1")), "typed offline");
    assert.deepEqual(results.flatMap(({ delivered }) => delivered), ["notes:1"]);
    const reset = {
      name: "notes:1",
      generation,
      meta: { by: "Ana" },
      value: "typed offline",
      carried: true,
      carriedValue: "typed offline",
      notCarried: null,
    };
    assert.deepEqual(
      results.map((result) => result.reset),
      [[reset], [reset]],
    );
    assert.deepEqual(await listUnsentDocuments({ persistence }), []);
  });

  test("a function may refuse: the copy is dropped as without carryOver", async () => {
    const server = createReferenceServer(Y);
    const persistence = createMemoryDocumentStorage();
    await storeText(persistence, "notes:1", "typed offline");
    const generation = server.delete("notes:1", { by: "Ana" });
    const page = openPage(server);
    const asked = [];

    const result = await deliver(page, persistence, {
      carryOver: (info) => {
        asked.push(info);
        return info.meta?.by !== "Ana";
      },
    });

    assert.deepEqual(asked, [
      { name: "notes:1", generation, previous: null, meta: { by: "Ana" }, value: "typed offline", unsent: true },
    ]);
    assert.deepEqual(result.reset, [
      {
        name: "notes:1",
        generation,
        meta: { by: "Ana" },
        value: "typed offline",
        carried: false,
        carriedValue: null,
        notCarried: "refused",
      },
    ]);
    assert.deepEqual(result.delivered, []);
    assert.equal(textOf(server.docFor("notes:1")), "");
    assert.deepEqual((await persistence.load("notes:1")).updates, []);
  });

  test("a copy whose unsent changes only removed text: nothing to carry, and the entry tells that from a loss", async () => {
    const server = createReferenceServer(Y);
    const persistence = createMemoryDocumentStorage();
    const doc = new Y.Doc();
    doc.getText("root").insert(0, "Old note.");
    await persistence.append("notes:1", Y.encodeStateAsUpdate(doc), null, { pending: false, at: 1000 });
    const before = Y.encodeStateVector(doc);
    doc.getText("root").delete(0, 4);
    await persistence.append("notes:1", Y.encodeStateAsUpdate(doc, before), null, { pending: true, at: 2000 });
    const generation = server.delete("notes:1");
    const page = openPage(server);

    const result = await deliver(page, persistence);

    assert.deepEqual(result.reset, [
      { name: "notes:1", generation, meta: null, value: "note.", ...notKept, notCarried: "nothing" },
    ]);
    assert.equal(textOf(server.docFor("notes:1")), "");
  });

  test("a copy switched first by a tab that recorded no carry-over: the entry cannot say it was kept", async () => {
    const server = createReferenceServer(Y);
    const persistence = createMemoryDocumentStorage();
    await storeText(persistence, "notes:1", "typed offline");
    const generation = server.delete("notes:1");
    const page = openPage(server);
    // A tab without carryOver switches the stored copy just before this call does.
    const raced = {
      ...persistence,
      setGeneration: async (doc, decide) => {
        await persistence.setGeneration(doc, () => ({ generation, clear: true, meta: null }));
        return persistence.setGeneration(doc, decide);
      },
    };

    const result = await deliver(page, raced);

    assert.deepEqual(result.reset, [
      { name: "notes:1", generation, meta: null, value: "typed offline", ...notKept, notCarried: "unknown" },
    ]);
    assert.deepEqual(result.delivered, []);
  });

  test("a storage that does not pass what it holds cannot take part: the entry says the carry-over failed", async () => {
    const server = createReferenceServer(Y);
    const persistence = createMemoryDocumentStorage();
    await storeText(persistence, "notes:1", "typed offline");
    const generation = server.delete("notes:1");
    const page = openPage(server);
    // An adapter written before carry-over: decide gets the generation only.
    const blind = { ...persistence, setGeneration: (doc, decide) => persistence.setGeneration(doc, (stored) => decide(stored)) };

    const result = await deliver(page, blind);

    assert.deepEqual(result.reset, [
      { name: "notes:1", generation, meta: null, value: "typed offline", ...notKept, notCarried: "failed" },
    ]);
    assert.equal(textOf(server.docFor("notes:1")), "");
  });

  test("carryOver needs type, and is a boolean or a function", async () => {
    const page = openPage(createReferenceServer(Y));
    const persistence = createMemoryDocumentStorage();
    await assert.rejects(deliverUnsentDocuments({ Y, store: page.store, key: "notes", persistence, carryOver: true }), /type/);
    await assert.rejects(deliver(page, persistence, { carryOver: "yes" }), /carryOver/);
  });
});

describe("dropping a local copy", () => {
  for (const [kind, make] of [
    ["memory", () => createMemoryDocumentStorage()],
    ["IndexedDB", () => createIndexedDBDocumentStorage({ indexedDB: createFakeIndexedDB() })],
  ]) {
    test(`${kind}: drops the stored copy, keeps its generation, and hands back what it held`, async () => {
      const persistence = make();
      await storeOffline(persistence, "notes:gone", { typed: "lost" }, { generation: "g1" });
      await storeOffline(persistence, "notes:kept", { typed: "kept" });

      const dropped = await dropUnsentDocument("notes:gone", { persistence, Y, type: "map" });

      assert.deepEqual(dropped, { name: "notes:gone", generation: "g1", value: { typed: "lost" } });
      assert.deepEqual((await listUnsentDocuments({ persistence })).map(({ name }) => name), ["notes:kept"]);
      const stored = await persistence.load("notes:gone");
      assert.deepEqual(stored.updates, []);
      assert.equal(stored.generation, "g1");
    });
  }

  test("refuses a document a binding of the page has open", async () => {
    const persistence = createMemoryDocumentStorage();
    const store = createStore("open", { state: { notes: null } });
    const binding = createCollaborativeKey({ Y, store, key: "notes", doc: "notes:1", type: "map", persistence, BroadcastChannel: null });
    await binding.ready;
    binding.update((root) => root.set("a", 1));
    await binding.flush();

    await assert.rejects(dropUnsentDocument("notes:1", { persistence }), /open/);
    assert.equal((await listUnsentDocuments({ persistence })).length, 1);
    await binding.destroy();
  });
});
