import { test, beforeEach, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";

import { createStore, resetStores } from "../js/live_slice/store.js";
import { createLiveSliceHook } from "../js/live_slice/bridge.js";
import {
  createCollaborativeKey,
  createIndexedDBDocumentStorage,
  createMemoryDocumentStorage,
} from "../js/live_slice/crdt.js";
import { FakeLiveView, createDom, setOnline } from "./support/fake_live_view.js";
import { createReferenceServer, fromBase64, toBase64 } from "./support/crdt_server.js";
import { createFakeIndexedDB } from "./support/fake_indexed_db.js";
import { createFakeTabs } from "./support/fake_tabs.js";

beforeEach(() => resetStores());

const bindings = [];
afterEach(async () => {
  await Promise.all(bindings.splice(0).map((binding) => binding.destroy()));
});

// Lets queued microtasks and immediates run; enough for the reference
// server, whose replies and events are microtasks.
const settle = async (turns = 5) => {
  for (let i = 0; i < turns; i++) await new Promise((resolve) => setImmediate(resolve));
};

// Waits until `predicate` holds, letting timers (the fake IndexedDB's), promises
// and immediates run between tries.
async function waitFor(predicate, turns = 300) {
  for (let i = 0; i < turns; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.fail("the condition did not hold in time");
}

// One page: a store, a bridge whose LiveView accepts the collaborative key
// `notes`, a FakeLiveView attached to the reference server, and the binding.
// `before(client)` runs once the server knows the client, before the page mounts.
async function openClient(server, { name, writable = true, persistence = null, before, ...options } = {}) {
  const window = createDom();
  const store = createStore(name, { state: { notes: null, status: null } });
  const live = new FakeLiveView();
  const client = server.attach(live, { writable });
  before?.(client);

  const el = window.document.createElement("div");
  el.id = `${name}-store`;
  el.setAttribute("data-store", name);
  el.setAttribute("data-channels", JSON.stringify({ crdt: ["notes"] }));
  window.document.body.appendChild(el);
  const hook = live.mount(createLiveSliceHook(), el);

  const binding = createCollaborativeKey({
    Y,
    store,
    key: "notes",
    doc: "notes:1",
    type: "map",
    persistence,
    BroadcastChannel: null,
    statusKey: "status",
    window,
    // The protocol tests push each task's changes at once; "batching" tests the default.
    batchMs: 0,
    ...options,
  });
  bindings.push(binding);
  await binding.ready;
  await settle();

  return {
    store,
    binding,
    live,
    hook,
    client,
    window,
    // What this page pushed on the channel, as `[step, ...]`.
    steps: () => live.pushed.filter(({ event }) => event === "live_slice:crdt").map(({ payload }) => payload.step),
    disconnect() {
      server.disconnect(client);
      hook.disconnected();
    },
    reconnect() {
      server.reconnect(client);
      hook.reconnected();
    },
  };
}

const json = (doc) => doc.getMap("root").toJSON();

// The "root" map of the document that `updates` build.
function jsonOf(updates) {
  const doc = new Y.Doc();
  for (const update of updates) Y.applyUpdate(doc, update);
  return json(doc);
}

describe("sync over the bridge", () => {
  test("sends sync1, applies what it lacks, then sends what the server lacks", async () => {
    const server = createReferenceServer(Y);
    server.docFor("notes:1").getMap("root").set("fromServer", 1);
    const persistence = createMemoryDocumentStorage();
    const local = new Y.Doc();
    local.getMap("root").set("fromClient", 2);
    await persistence.append("notes:1", Y.encodeStateAsUpdate(local));

    const a = await openClient(server, { name: "a", persistence });
    await a.binding.synced;
    await settle();

    assert.deepEqual(a.steps(), ["sync1", "sync2"]);
    assert.deepEqual(a.store.getState().notes, { fromServer: 1, fromClient: 2 });
    assert.deepEqual(json(server.docFor("notes:1")), { fromServer: 1, fromClient: 2 });
    assert.equal(a.binding.status, "synced");
    assert.deepEqual(a.store.getState().status, { status: "synced", writable: true, unsent: false });

    const sync1 = a.live.pushed[0].payload;
    assert.deepEqual(Object.keys(sync1).sort(), ["doc", "generation", "key", "step", "store", "sv"]);
    assert.deepEqual(fromBase64(sync1.sv), Y.encodeStateVector(local));
    assert.equal(sync1.generation, null, "a copy that was never reset has no generation");
  });

  test("restores a document larger than the server's update limit after sync1", async () => {
    const server = createReferenceServer(Y, { maxUpdateBytes: 64, maxDocumentBytes: 4096 });
    const persistence = createMemoryDocumentStorage();
    const local = new Y.Doc();
    local.getMap("root").set("text", "x".repeat(1000));
    await persistence.append("notes:1", Y.encodeStateAsUpdate(local));

    const a = await openClient(server, { name: "a", persistence });
    await settle();

    assert.deepEqual(a.steps(), ["sync1", "sync2"]);
    assert.deepEqual(json(server.docFor("notes:1")), { text: "x".repeat(1000) });
    assert.equal(a.binding.status, "synced");
  });

  test("a change over the server's update limit reaches it with the next exchange", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(console, "error", () => {});
    const server = createReferenceServer(Y, { maxUpdateBytes: 64, maxDocumentBytes: 4096 });
    const a = await openClient(server, { name: "a" });

    a.binding.update((root) => root.set("pasted", "y".repeat(500)));
    await settle();
    assert.deepEqual(a.steps(), ["sync1", "update"]);

    t.mock.timers.tick(1000);
    await settle();
    assert.deepEqual(a.steps(), ["sync1", "update", "sync1", "sync2"]);
    assert.deepEqual(json(server.docFor("notes:1")), { pasted: "y".repeat(500) });
    assert.equal(a.binding.status, "synced");
  });

  test("sends nothing after sync1 when the server has everything", async () => {
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a" });
    await a.binding.synced;
    assert.deepEqual(a.steps(), ["sync1"]);
  });

  test("pushes local changes once synced and never echoes the server's", async () => {
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a" });
    const b = await openClient(server, { name: "b" });

    a.binding.update((root) => root.set("title", "Hello"));
    await settle();

    assert.deepEqual(b.store.getState().notes, { title: "Hello" });
    assert.deepEqual(a.steps(), ["sync1", "update"]);
    assert.deepEqual(b.steps(), ["sync1"]);
  });

  test("concurrent edits converge with both present, in the same order", async () => {
    const server = createReferenceServer(Y);
    const type = { body: "text", items: "array" };
    const a = await openClient(server, { name: "a", type });
    const b = await openClient(server, { name: "b", type });
    a.binding.update(({ body }) => body.insert(0, "Hello world"));
    await settle();

    // Both edit before either hears of the other.
    a.binding.update(({ body, items }) => {
      body.insert(0, ">> ");
      items.push(["from a"]);
    });
    b.binding.update(({ body, items }) => {
      body.insert(body.length, "!");
      items.push(["from b"]);
    });
    await settle();

    const notesA = a.store.getState().notes;
    assert.deepEqual(notesA, b.store.getState().notes);
    assert.equal(notesA.body, ">> Hello world!");
    assert.deepEqual([...notesA.items].sort(), ["from a", "from b"]);
  });

  test("edits made offline on both sides merge after the reconnect", async () => {
    const server = createReferenceServer(Y);
    const type = { body: "text", items: "array" };
    const a = await openClient(server, { name: "a", type });
    const b = await openClient(server, { name: "b", type });
    a.binding.update(({ body }) => body.insert(0, "shared text"));
    await settle();

    a.disconnect();
    assert.equal(a.binding.status, "offline");
    a.binding.update(({ body, items }) => {
      body.insert(0, "A: ");
      items.push(["a1"]);
    });
    a.binding.update(({ items }) => items.push(["a2"]));
    b.binding.update(({ body, items }) => {
      body.insert(body.length, " :B");
      items.push(["b1"]);
    });
    await settle();
    assert.equal(b.store.getState().notes.body, "shared text :B");

    a.reconnect();
    await settle();
    const merged = a.store.getState().notes;
    assert.deepEqual(merged, b.store.getState().notes);
    assert.equal(merged.body, "A: shared text :B");
    assert.deepEqual([...merged.items].sort(), ["a1", "a2", "b1"]);
    assert.equal(a.binding.status, "synced");
  });

  test("changes made while disconnected are not pushed, and nothing is lost or duplicated", async () => {
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a", type: "array" });
    a.disconnect();
    for (const value of [1, 2, 3]) a.binding.update((root) => root.push([value]));
    await settle();
    assert.deepEqual(a.steps(), ["sync1"]);

    a.reconnect();
    await settle();
    assert.deepEqual(a.steps(), ["sync1", "sync1", "sync2"]);
    assert.deepEqual(server.docFor("notes:1").getArray("root").toJSON(), [1, 2, 3]);
    assert.deepEqual(a.store.getState().notes, [1, 2, 3]);
  });

  test("a client that missed updates catches up on the reconnect", async () => {
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a" });
    const b = await openClient(server, { name: "b" });
    a.disconnect();
    b.binding.update((root) => root.set("missed", true));
    await settle();
    assert.deepEqual(a.store.getState().notes, {});

    a.reconnect();
    await settle();
    assert.deepEqual(a.store.getState().notes, { missed: true });
  });

  test("duplicate and out-of-order delivery is harmless", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a", type: "array" });
    const elsewhere = new Y.Doc();
    const updates = [];
    elsewhere.on("update", (update) => updates.push(toBase64(update)));
    elsewhere.getArray("root").push(["first"]);
    elsewhere.getArray("root").push(["second"]);

    const deliver = (update) =>
      a.live.pushEvent("live_slice:crdt", { store: "a", key: "notes", doc: "notes:1", step: "update", update });
    deliver(updates[1]);
    assert.deepEqual(a.binding.root.toJSON(), []);
    deliver(updates[0]);
    deliver(updates[1]);
    deliver(updates[0]);
    await settle();

    assert.deepEqual(a.store.getState().notes, ["first", "second"]);
    assert.equal(errors.mock.callCount(), 0);
  });

  test("a corrupt or oversized update from the server is reported and answered with a fresh sync1", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a", maxUpdateBytes: 64 });
    const deliver = (update) =>
      a.live.pushEvent("live_slice:crdt", { store: "a", key: "notes", doc: "notes:1", step: "update", update });

    deliver("not base64!");
    await settle();
    assert.equal(errors.mock.callCount(), 1);
    assert.deepEqual(a.steps(), ["sync1", "sync1"]);

    deliver(toBase64(new Uint8Array([1, 2, 3, 250])));
    await settle();
    assert.equal(errors.mock.callCount(), 2);
    assert.deepEqual(a.steps(), ["sync1", "sync1", "sync1"]);

    deliver(toBase64(new Uint8Array(100)));
    await settle();
    assert.equal(errors.mock.callCount(), 3);
    assert.match(String(errors.mock.calls[2].arguments[0]), /too large/);

    // The document is untouched and still syncs.
    a.binding.update((root) => root.set("ok", true));
    await settle();
    assert.deepEqual(json(server.docFor("notes:1")), { ok: true });
  });

  test("stops answering a server that keeps sending corrupt updates until the next connection", async (t) => {
    t.mock.method(console, "error", () => {});
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a" });
    for (let i = 0; i < 6; i++) {
      a.live.pushEvent("live_slice:crdt", { store: "a", key: "notes", doc: "notes:1", step: "update", update: "%%" });
      await settle();
    }
    assert.equal(a.steps().filter((step) => step === "sync1").length, 4);
    // Updates are dropped from now on, which the status says.
    assert.equal(a.binding.status, "offline");
    assert.deepEqual(a.store.getState().status, { status: "offline", writable: true, unsent: false });

    a.disconnect();
    a.reconnect();
    await settle();
    assert.equal(a.binding.status, "synced");
  });

  test("ignores events for another document", async () => {
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a" });
    const other = new Y.Doc();
    other.getMap("root").set("other", true);
    a.live.pushEvent("live_slice:crdt", {
      store: "a",
      key: "notes",
      doc: "notes:2",
      step: "update",
      update: toBase64(Y.encodeStateAsUpdate(other)),
    });
    await settle();
    assert.deepEqual(a.store.getState().notes, {});
  });

  test("the server's resync event makes the client send sync1 again", async () => {
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a" });
    a.live.pushEvent("live_slice:crdt", { store: "a", key: "notes", doc: "notes:1", step: "resync" });
    await settle();
    assert.deepEqual(a.steps(), ["sync1", "sync1"]);
  });

  test("a refused update is followed by a fresh sync1 after a delay", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(console, "error", () => {});
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a" });
    a.client.refuse.push("rate_limited");

    a.binding.update((root) => root.set("first", true));
    await settle();
    assert.deepEqual(a.steps(), ["sync1", "update"]);
    assert.equal(a.binding.status, "syncing");

    t.mock.timers.tick(1000);
    await settle();
    assert.deepEqual(a.steps(), ["sync1", "update", "sync1", "sync2"]);
    assert.deepEqual(json(server.docFor("notes:1")), { first: true });
    assert.equal(a.binding.status, "synced");
  });

  test("a sync1 answered unavailable is tried again after a delay", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(console, "error", () => {});
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a" });
    a.disconnect();
    a.binding.update((root) => root.set("whileAway", true));
    a.client.refuse.push("unavailable");

    a.reconnect();
    await settle();
    assert.deepEqual(a.steps(), ["sync1", "sync1"]);
    assert.equal(a.binding.status, "syncing");

    t.mock.timers.tick(1000);
    await settle();
    assert.deepEqual(a.steps().slice(2, 3), ["sync1"]);
    assert.equal(a.binding.status, "synced");
    assert.deepEqual(json(server.docFor("notes:1")), { whileAway: true });
  });

  test("a rate-limited update is sent again once the server's window is over, beyond the three exchanges", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(console, "error", () => {});
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a" });
    // More rate limits in a row than the exchanges a connection starts: the
    // update, then what the server lacks after each sync1.
    const limited = { reason: "rate_limited", retry_after: 5000 };
    a.client.refuse.push({ ...limited, step: "update" });
    for (let i = 0; i < 3; i++) a.client.refuse.push({ ...limited, step: "sync2" });

    a.binding.update((root) => root.set("first", true));
    await settle();
    for (let i = 0; i < 4; i++) {
      assert.equal(a.binding.status, "syncing");
      const pushed = a.steps().length;
      t.mock.timers.tick(4999);
      await settle();
      assert.equal(a.steps().length, pushed, "waits for the server's window");
      t.mock.timers.tick(1);
      await settle();
      assert.equal(a.steps()[pushed], "sync1");
    }

    assert.equal(a.binding.status, "synced");
    assert.deepEqual(json(server.docFor("notes:1")), { first: true });
  });

  test("a rate limit waits at least a second and at most a minute", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(console, "error", () => {});
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a" });

    for (const [retryAfter, wait] of [
      [undefined, 1000],
      [0, 1000],
      ["soon", 1000],
      [10 * 60_000, 60_000],
    ]) {
      a.client.refuse.push({ step: "update", reason: "rate_limited", retry_after: retryAfter });
      a.binding.update((root) => root.set("at", String(retryAfter)));
      await settle();
      const pushed = a.steps().length;
      t.mock.timers.tick(wait - 1);
      await settle();
      assert.equal(a.steps().length, pushed, `waits ${wait} ms for retry_after ${retryAfter}`);
      t.mock.timers.tick(1);
      await settle();
      assert.equal(a.steps()[pushed], "sync1");
      assert.equal(a.binding.status, "synced");
    }
  });

  test("a refused sync1 is reported and not tried again until the next connection", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const server = createReferenceServer(Y);
    const window = createDom();
    const store = createStore("a", { state: { notes: null } });
    const live = new FakeLiveView();
    const client = server.attach(live);
    client.refuse.push("forbidden");
    const el = window.document.createElement("div");
    el.id = "a-store";
    el.setAttribute("data-store", "a");
    el.setAttribute("data-channels", JSON.stringify({ crdt: ["notes"] }));
    window.document.body.appendChild(el);
    const hook = live.mount(createLiveSliceHook(), el);
    const binding = createCollaborativeKey({
      Y,
      store,
      key: "notes",
      doc: "notes:1",
      type: "map",
      persistence: null,
      BroadcastChannel: null,
    });
    bindings.push(binding);
    await binding.ready;
    await settle();

    assert.equal(errors.mock.callCount(), 1);
    assert.match(String(errors.mock.calls[0].arguments[0]), /forbidden/);
    assert.equal(binding.status, "offline");

    hook.disconnected();
    hook.reconnected();
    await settle();
    assert.equal(binding.status, "synced");
  });

  test("a refusal pushed by the server stops the sync of the key until the next connection", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a" });
    const refuse = (doc) =>
      a.live.pushEvent("live_slice:crdt", { store: "a", key: "notes", doc, step: "refused", reason: "forbidden" });

    refuse("notes:2");
    assert.equal(a.binding.status, "synced", "a refusal for another document is ignored");

    refuse("notes:1");
    assert.equal(a.binding.status, "offline");
    assert.deepEqual(a.store.getState().status, { status: "offline", writable: true, unsent: false });
    assert.equal(errors.mock.callCount(), 1);
    assert.match(String(errors.mock.calls[0].arguments[0]), /forbidden/);

    a.binding.update((root) => root.set("local", true));
    await settle();
    assert.deepEqual(a.steps(), ["sync1"], "nothing is pushed any more");

    a.disconnect();
    a.reconnect();
    await settle();
    assert.equal(a.binding.status, "synced");
    assert.deepEqual(json(server.docFor("notes:1")), { local: true });
  });

  test("a read-only client receives changes but may not make any", async () => {
    const server = createReferenceServer(Y);
    const viewer = await openClient(server, { name: "viewer", writable: false });
    const editor = await openClient(server, { name: "editor" });

    assert.equal(viewer.binding.writable, false);
    assert.deepEqual(viewer.store.getState().status, { status: "synced", writable: false, unsent: false });
    assert.throws(() => viewer.binding.update((root) => root.set("nope", true)), /read-only/);

    editor.binding.update((root) => root.set("shared", true));
    await settle();
    assert.deepEqual(viewer.store.getState().notes, { shared: true });
  });

  test("status: offline before the bridge connects, syncing during sync1, offline when the browser is", async () => {
    const server = createReferenceServer(Y);
    const window = createDom();
    const store = createStore("a", { state: { notes: null, status: null } });
    const live = new FakeLiveView();
    server.attach(live);
    const binding = createCollaborativeKey({
      Y,
      store,
      key: "notes",
      doc: "notes:1",
      type: "map",
      persistence: null,
      BroadcastChannel: null,
      statusKey: "status",
    });
    bindings.push(binding);
    await binding.ready;
    assert.equal(binding.status, "offline");

    const seen = [];
    store.subscribe((state) => state.status.status, (status) => seen.push(status));
    const el = window.document.createElement("div");
    el.id = "a-store";
    el.setAttribute("data-store", "a");
    el.setAttribute("data-channels", JSON.stringify({ crdt: ["notes"] }));
    window.document.body.appendChild(el);
    live.mount(createLiveSliceHook(), el);
    assert.equal(binding.status, "syncing");
    await settle();
    assert.equal(binding.status, "synced");

    setOnline(window, false);
    assert.equal(binding.status, "offline");
    setOnline(window, true);
    await settle();
    assert.deepEqual(seen, ["syncing", "synced", "offline", "syncing", "synced"]);
  });

  test("a server update relayed by another tab is not pushed back to the server", async () => {
    const server = createReferenceServer(Y);
    const tabs = createFakeTabs();
    const a = await openClient(server, { name: "a", BroadcastChannel: tabs.BroadcastChannel });
    const b = await openClient(server, { name: "b", BroadcastChannel: tabs.BroadcastChannel });

    // Another person's change, as the server event that reaches tab a first.
    const other = new Y.Doc();
    other.getMap("root").set("fromOther", 1);
    const update = toBase64(Y.encodeStateAsUpdate(other));
    a.live.pushEvent("live_slice:crdt", { store: "a", key: "notes", doc: "notes:1", step: "update", update });
    await settle();

    assert.deepEqual(b.store.getState().notes, { fromOther: 1 });
    assert.deepEqual(a.steps(), ["sync1"]);
    assert.deepEqual(b.steps(), ["sync1"]);
  });

  test("a change relayed from a disconnected tab still reaches the server through a connected one", async () => {
    const server = createReferenceServer(Y);
    const tabs = createFakeTabs();
    const a = await openClient(server, { name: "a", BroadcastChannel: tabs.BroadcastChannel });
    const b = await openClient(server, { name: "b", BroadcastChannel: tabs.BroadcastChannel });
    a.disconnect();

    a.binding.update((root) => root.set("offlineTab", true));
    await settle();

    assert.deepEqual(b.steps(), ["sync1", "update"]);
    assert.deepEqual(json(server.docFor("notes:1")), { offlineTab: true });
  });

  test("a destroyed binding no longer syncs, and the bridge keeps working", async () => {
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a" });
    const b = await openClient(server, { name: "b" });
    await a.binding.destroy();

    b.binding.update((root) => root.set("after", true));
    await settle();
    assert.deepEqual(a.store.getState().notes, {});
    a.live.pushEvent("live_slice:patch", { store: "a", state: { status: "patched" } });
    assert.equal(a.store.getState().status, "patched");
  });
});

describe("a document the server does not name yet", () => {
  test("a sync1 refused as wrong_document waits, with the status \"waiting\", and syncs once the server sends resync", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a", before: (client) => client.refuse.push("wrong_document") });

    assert.equal(a.binding.status, "waiting");
    assert.deepEqual(a.store.getState().status, { status: "waiting", writable: true, unsent: false });
    assert.match(String(errors.mock.calls[0].arguments[0]), /wrong_document/);

    a.live.pushEvent("live_slice:crdt", { store: "a", key: "notes", doc: "notes:1", step: "resync" });
    await settle();
    assert.deepEqual(a.steps(), ["sync1", "sync1"]);
    assert.equal(a.binding.status, "synced");
  });

  test("no_document waits the same way", async (t) => {
    t.mock.method(console, "error", () => {});
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a", before: (client) => client.refuse.push("no_document") });

    assert.equal(a.binding.status, "waiting");
  });

  test("the resyncs that answer refusals count with the connection's exchanges: no loop", async (t) => {
    t.mock.method(console, "error", () => {});
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a", before: (client) => client.refuse.push("wrong_document") });
    const resync = () => a.live.pushEvent("live_slice:crdt", { store: "a", key: "notes", doc: "notes:1", step: "resync" });

    for (let i = 0; i < 3; i++) {
      a.client.refuse.push("wrong_document");
      resync();
      await settle();
      assert.equal(a.binding.status, "waiting");
    }
    resync();
    await settle();

    assert.equal(a.steps().length, 4, "the first sync1 and three more");
    assert.equal(a.binding.status, "offline");
  });

  test("a refusal pushed as wrong_document while synced waits too, and a resync brings the document back", async (t) => {
    t.mock.method(console, "error", () => {});
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a" });

    a.live.pushEvent("live_slice:crdt", { store: "a", key: "notes", doc: "notes:1", step: "refused", reason: "wrong_document" });
    assert.equal(a.binding.status, "waiting");

    a.live.pushEvent("live_slice:crdt", { store: "a", key: "notes", doc: "notes:1", step: "resync" });
    await settle();
    assert.equal(a.binding.status, "synced");
  });

  test("a resync that comes while a sync1 is on its way sends no second sync1", async () => {
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a" });
    a.client.beforeHandle = (payload) => {
      if (payload.step !== "sync1") return;
      a.live.pushEvent("live_slice:crdt", { store: "a", key: "notes", doc: "notes:1", step: "resync" });
    };

    a.disconnect();
    a.reconnect();
    await settle();

    assert.deepEqual(a.steps(), ["sync1", "sync1"]);
    assert.equal(a.binding.status, "synced");
  });
});

describe("following the store", () => {
  // A page whose LiveView names `notes:<selected>` from the mirrored
  // `selected` key (debounced), and a binding whose doc follows it.
  async function openFollowing(server, { name = "a", persistence = createMemoryDocumentStorage(), ...options } = {}) {
    const window = createDom();
    const store = createStore(name, { state: { selected: null, notes: null, status: null } });
    const live = new FakeLiveView();
    const client = server.attach(live, {
      document: (mirrored) => (mirrored.selected ? `notes:${mirrored.selected}` : null),
    });
    const el = window.document.createElement("div");
    el.id = `${name}-store`;
    el.setAttribute("data-store", name);
    el.setAttribute("data-mirror", JSON.stringify({ selected: { debounce: 200 } }));
    el.setAttribute("data-channels", JSON.stringify({ crdt: ["notes"] }));
    window.document.body.appendChild(el);
    const hook = live.mount(createLiveSliceHook(), el);
    const binding = createCollaborativeKey({
      Y,
      store,
      key: "notes",
      doc: (state) => (state.selected ? `notes:${state.selected}` : null),
      type: "map",
      persistence,
      BroadcastChannel: null,
      statusKey: "status",
      ...options,
    });
    bindings.push(binding);
    await binding.ready;
    await settle();
    // Each push as [event, step or mirrored value].
    const events = () =>
      live.pushed.map(({ event, payload }) =>
        event === "live_slice:mirror" ? ["mirror", payload.value] : [payload.step, payload.doc],
      );
    return { store, binding, live, hook, client, persistence, events };
  }

  test("without a document, the key holds an empty one and update throws", async () => {
    const server = createReferenceServer(Y);
    const a = await openFollowing(server);

    assert.equal(a.binding.name, null);
    assert.deepEqual(a.store.getState().notes, {});
    assert.equal(a.binding.status, "offline");
    assert.throws(() => a.binding.update((root) => root.set("x", 1)), /no document/);
    assert.deepEqual(a.binding.root.toJSON(), {});
  });

  test("a new name loads its local copy, and the mirrored key reaches the server before the sync1", async () => {
    const server = createReferenceServer(Y);
    server.docFor("notes:1").getMap("root").set("fromServer", 1);
    const persistence = createMemoryDocumentStorage();
    const local = new Y.Doc();
    local.getMap("root").set("kept", "here");
    await persistence.append("notes:1", Y.encodeStateAsUpdate(local));
    const a = await openFollowing(server, { persistence });

    a.store.setState({ selected: 1 });
    assert.equal(a.binding.name, "notes:1");
    await a.binding.flush();
    await settle();

    // The debounce (200 ms) was cut short: the LiveView names the document first.
    assert.deepEqual(a.events().slice(0, 2), [
      ["mirror", 1],
      ["sync1", "notes:1"],
    ]);
    assert.equal(a.binding.status, "synced");
    assert.deepEqual(a.store.getState().notes, { fromServer: 1, kept: "here" });
    assert.deepEqual(json(server.docFor("notes:1")), { fromServer: 1, kept: "here" });
  });

  test("switching never shows the previous document's content under the new name", async () => {
    const server = createReferenceServer(Y);
    server.docFor("notes:2").getMap("root").set("title", "two");
    const a = await openFollowing(server);
    a.store.setState({ selected: 1 });
    await settle();
    a.binding.update((root) => root.set("title", "one"));
    await settle();

    const seen = [];
    a.store.subscribe(
      (state) => state.notes,
      (notes) => seen.push([a.store.getState().selected, notes]),
    );
    a.store.setState({ selected: 2 });
    await settle();

    assert.deepEqual(seen[0], [2, {}], "the new name starts from an empty document");
    assert.ok(seen.every(([selected, notes]) => selected === 2 && notes.title !== "one"));
    assert.deepEqual(a.store.getState().notes, { title: "two" });
    assert.equal(a.binding.status, "synced");
    // The edit of the first document was stored under its name, and synced.
    assert.deepEqual(json(server.docFor("notes:1")), { title: "one" });
  });

  test("a switch while offline opens the local copy at once and syncs it after the reconnect", async () => {
    const server = createReferenceServer(Y);
    const persistence = createMemoryDocumentStorage();
    const local = new Y.Doc();
    local.getMap("root").set("offline", true);
    await persistence.append("notes:3", Y.encodeStateAsUpdate(local));
    const a = await openFollowing(server, { persistence });
    server.disconnect(a.client);
    a.hook.disconnected();

    a.store.setState({ selected: 3 });
    await a.binding.flush();
    await settle();
    assert.deepEqual(a.store.getState().notes, { offline: true });
    assert.equal(a.binding.status, "offline");
    a.binding.update((root) => root.set("typed", "offline"));

    server.reconnect(a.client);
    a.hook.reconnected();
    await settle();
    assert.equal(a.binding.status, "synced");
    assert.deepEqual(json(server.docFor("notes:3")), { offline: true, typed: "offline" });
  });

  test("a sync1 that went before the server named the document syncs once it does", async (t) => {
    t.mock.method(console, "error", () => {});
    const server = createReferenceServer(Y);
    // A LiveView that names the document only once told to (an async lookup).
    let ready = false;
    const a = await openFollowing(server);
    a.client.document = (mirrored) => (ready && mirrored.selected ? `notes:${mirrored.selected}` : null);

    a.store.setState({ selected: 4 });
    await settle();
    assert.equal(a.binding.status, "waiting");

    ready = true;
    a.client.recheck();
    await settle();
    assert.equal(a.binding.status, "synced");
  });

  test("going back to no document leaves the key empty and the status offline", async () => {
    const server = createReferenceServer(Y);
    const a = await openFollowing(server);
    a.store.setState({ selected: 1 });
    await settle();
    a.binding.update((root) => root.set("title", "one"));

    a.store.setState({ selected: null });
    assert.equal(a.binding.name, null);
    assert.deepEqual(a.store.getState().notes, {});
    assert.equal(a.binding.status, "offline");
  });
});

describe("reopening a document that is still closing", () => {
  const offlineBinding = (store, persistence) => {
    const binding = createCollaborativeKey({
      Y,
      store,
      key: "notes",
      doc: (state) => (state.sel ? `notes:${state.sel}` : null),
      type: "map",
      persistence,
      BroadcastChannel: null,
      window: null,
    });
    bindings.push(binding);
    return binding;
  };

  for (const [kind, storage] of [
    ["memory", () => createMemoryDocumentStorage()],
    ["IndexedDB", () => createIndexedDBDocumentStorage({ indexedDB: createFakeIndexedDB() })],
  ]) {
    for (const [path, steps] of [
      ["A -> B -> A", ["2", "1"]],
      ["A -> none -> A", [null, "1"]],
    ]) {
      test(`${kind}, ${path} in one task: the reopened document shows the edits and reports them unsent`, async () => {
        const persistence = storage();
        const store = createStore(`reopen-${kind}`, { state: { notes: null, sel: "1" } });
        const binding = offlineBinding(store, persistence);
        await binding.ready;
        binding.update((root) => root.set("first", 1));
        await Promise.resolve();
        binding.update((root) => root.set("second", 2));
        for (const sel of steps) store.setState({ sel });
        await binding.flush();
        await waitFor(() => store.getState().notes?.second === 2);

        assert.deepEqual(store.getState().notes, { first: 1, second: 2 });
        assert.equal(binding.unsent, true);
      });
    }
  }
});

describe("batching", () => {
  const updates = (page) => page.live.pushed.filter(({ payload }) => payload?.step === "update");

  // 20 edits, 10 ms apart, as quick typing makes them.
  async function type(page, t, count = 20) {
    for (let i = 0; i < count; i++) {
      page.binding.update((root) => root.set(`k${i}`, i));
      t.mock.timers.tick(10);
      await settle(2);
    }
    t.mock.timers.tick(1000);
    await settle(10);
  }

  test("20 quick edits go out in a few merged pushes, by default 50 ms apart", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a", batchMs: undefined });
    assert.equal(a.binding.status, "synced");

    await type(a, t);
    // Measured: the edits of each 50 ms window go out as one push.
    assert.equal(updates(a).length, 4);
    assert.equal(Object.keys(json(server.docFor("notes:1"))).length, 20);
    assert.equal(a.binding.unsent, false);
  });

  test("batchMs: 0 pushes the changes of each task at once, as before", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a", batchMs: 0 });

    await type(a, t);
    assert.equal(updates(a).length, 20);
  });

  test("a batch goes out at once when the page is hidden or left", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const server = createReferenceServer(Y);
    for (const [event, target] of [
      ["pagehide", "window"],
      ["beforeunload", "window"],
      ["visibilitychange", "document"],
    ]) {
      await resetStores();
      const page = await openClient(server, { name: `p-${event}`, batchMs: 5000 });
      Object.defineProperty(page.window.document, "visibilityState", { configurable: true, get: () => "hidden" });
      // The binding listens on the window given (the global one by default).
      page.binding.update((root) => root.set(event, true));
      await settle();
      assert.equal(updates(page).length, 0, event);

      const on = target === "window" ? page.window : page.window.document;
      on.dispatchEvent(new page.window.Event(event));
      await settle();
      assert.equal(updates(page).length, 1, event);
      assert.equal(json(server.docFor("notes:1"))[event], true);
      await page.binding.destroy();
    }
  });

  test("destroying the binding or switching documents sends its batch first", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a", batchMs: 5000 });
    a.binding.update((root) => root.set("last", true));
    await a.binding.destroy();
    await settle();
    assert.equal(json(server.docFor("notes:1")).last, true);
  });

  test("the local copy is written at once, not after the batch", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const server = createReferenceServer(Y);
    const persistence = createMemoryDocumentStorage();
    const a = await openClient(server, { name: "a", batchMs: 5000, persistence });
    a.binding.update((root) => root.set("kept", true));
    await settle();

    assert.equal(updates(a).length, 0);
    assert.deepEqual(jsonOf((await persistence.load("notes:1")).updates), { kept: true });
  });

  test("batchMs must be a non-negative integer", () => {
    const store = createStore("bad", { state: { notes: null } });
    const options = { Y, store, key: "notes", doc: "notes:1", type: "map", persistence: null, BroadcastChannel: null };
    for (const batchMs of [-1, 1.5, "50"]) {
      assert.throws(() => createCollaborativeKey({ ...options, batchMs }), TypeError);
    }
  });
});

describe("unsent changes", () => {
  const unsentOf = (page) => page.store.getState().status.unsent;

  test("a change is unsent until the server acknowledges it, and the status key says so", async () => {
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a", persistence: createMemoryDocumentStorage() });
    await waitFor(() => a.binding.status === "synced");
    assert.equal(a.binding.unsent, false);
    assert.equal(a.binding.unsentSince, null);
    assert.deepEqual(a.store.getState().status, { status: "synced", writable: true, unsent: false });

    const before = Date.now();
    a.binding.update((root) => root.set("typed", 1));
    assert.equal(a.binding.unsent, true);
    assert.ok(a.binding.unsentSince >= before);
    await Promise.resolve();
    assert.equal(unsentOf(a), true);

    await waitFor(() => a.binding.status === "synced" && !a.binding.unsent);
    assert.equal(unsentOf(a), false);
    assert.equal(a.binding.unsentSince, null);
  });

  test("changes made offline stay unsent until the sync after the reconnect is answered", async () => {
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a" });
    await waitFor(() => a.binding.status === "synced");
    a.disconnect();
    a.binding.update((root) => root.set("offline", 1));
    await settle();
    assert.equal(a.binding.unsent, true);
    assert.deepEqual(a.store.getState().status, { status: "offline", writable: true, unsent: true });

    a.reconnect();
    await waitFor(() => a.binding.status === "synced");
    assert.equal(a.binding.unsent, false);
    assert.deepEqual(json(server.docFor("notes:1")), { offline: 1 });
  });

  test("a refused push keeps the change unsent until a later exchange carries it", async (t) => {
    t.mock.method(console, "error", () => {});
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const server = createReferenceServer(Y);
    const a = await openClient(server, { name: "a" });
    assert.equal(a.binding.status, "synced");
    a.client.refuse.push({ reason: "too_large", step: "update" });

    a.binding.update((root) => root.set("refused", 1));
    await settle();
    assert.equal(a.binding.unsent, true);

    t.mock.timers.tick(1000);
    await settle(10);
    assert.equal(a.binding.status, "synced");
    assert.equal(a.binding.unsent, false);
  });

  test("a read-only client's changes made offline stay unsent", async () => {
    const server = createReferenceServer(Y);
    const persistence = createMemoryDocumentStorage();
    const local = new Y.Doc();
    local.getMap("root").set("mine", true);
    await persistence.append("notes:1", Y.encodeStateAsUpdate(local), null, { pending: true, at: 5 });

    const viewer = await openClient(server, { name: "viewer", writable: false, persistence });
    await waitFor(() => viewer.binding.status === "synced");
    assert.equal(viewer.binding.writable, false);
    assert.equal(viewer.binding.unsent, true);
    assert.equal(viewer.binding.unsentSince, 5);
  });

  test("unsentSince is the time stored with the change, so a reload reports the same", async (t) => {
    let clock = 1_000_000;
    t.mock.method(Date, "now", () => (clock += 7));
    const persistence = createMemoryDocumentStorage();
    const store = createStore("since", { state: { notes: null } });
    const binding = createCollaborativeKey({ Y, store, key: "notes", doc: "notes:1", type: "map", persistence, BroadcastChannel: null, window: null });
    bindings.push(binding);
    await binding.ready;
    binding.update((root) => root.set("a", 1));
    const since = binding.unsentSince;
    await binding.flush();

    const { pending } = await persistence.load("notes:1");
    assert.deepEqual(pending.map(({ at }) => at), [since]);
  });

  test("unsent changes are remembered across a reload, and forgotten once sent", async () => {
    const server = createReferenceServer(Y);
    const indexedDB = createFakeIndexedDB();
    const open = (name, before) =>
      openClient(server, { name, persistence: createIndexedDBDocumentStorage({ indexedDB }), before });

    const a = await open("a");
    await waitFor(() => a.binding.status === "synced");
    a.disconnect();
    a.binding.update((root) => root.set("offline", 1));
    const since = a.binding.unsentSince;
    await a.binding.flush();
    await a.binding.destroy();
    await resetStores();

    // An offline reload: the copy says what it has not sent, and since when.
    const b = await open("b", (client) => (client.connected = false));
    assert.equal(b.binding.unsent, true);
    assert.equal(b.binding.unsentSince, since);
    assert.equal(b.store.getState().status.unsent, true);

    server.reconnect(b.client);
    b.hook.reconnected();
    await waitFor(() => b.binding.status === "synced" && !b.binding.unsent);
    await b.binding.flush();
    await b.binding.destroy();
    await resetStores();

    const c = await open("c", (client) => (client.connected = false));
    assert.equal(c.binding.unsent, false);
    const stored = await createIndexedDBDocumentStorage({ indexedDB }).load("notes:1");
    assert.deepEqual(stored.pending, []);
  });

  test("a change another tab made offline is settled in the shared copy by the tab that sent it", async () => {
    const server = createReferenceServer(Y);
    const persistence = createMemoryDocumentStorage();
    const tabs = createFakeTabs();
    const tab = (name) => openClient(server, { name, persistence, BroadcastChannel: tabs.BroadcastChannel });
    const a = await tab("a");
    const b = await tab("b");
    await waitFor(() => a.binding.status === "synced" && b.binding.status === "synced");
    a.disconnect();

    a.binding.update((root) => root.set("fromA", 1));
    await waitFor(() => b.store.getState().notes?.fromA === 1);
    await waitFor(() => json(server.docFor("notes:1")).fromA === 1 && !b.binding.unsent);
    await Promise.all([a.binding.flush(), b.binding.flush()]);

    assert.deepEqual((await persistence.load("notes:1")).pending, []);
    // Tab a has not heard from the server itself: its own copy still says unsent.
    assert.equal(a.binding.unsent, true);
  });

  test("onReset says whether the discarded copy held unsent changes", async () => {
    const server = createReferenceServer(Y);
    const resets = [];
    const a = await openClient(server, { name: "a", onReset: (info) => resets.push(info) });
    a.binding.update((root) => root.set("sent", 1));
    await waitFor(() => a.binding.status === "synced" && !a.binding.unsent);
    server.delete("notes:1");
    await waitFor(() => resets.length === 1);

    a.disconnect();
    a.binding.update((root) => root.set("unsent", 1));
    server.delete("notes:1");
    a.reconnect();
    await waitFor(() => resets.length === 2 && a.binding.status === "synced");

    assert.deepEqual(resets.map(({ unsent }) => unsent), [false, true]);
    assert.equal(a.binding.unsent, false);
  });
});

describe("deleted documents", () => {
  const sync1Generations = (page) =>
    page.live.pushed.filter(({ payload }) => payload?.step === "sync1").map(({ payload }) => payload.generation);
  // The fields of onReset's argument that every reset has.
  const basics = ({ generation, previous, discarded }) => ({ generation, previous, discarded });

  test("onReset receives the metadata of the delete and the value the key held", async () => {
    const server = createReferenceServer(Y);
    const resets = [];
    const a = await openClient(server, { name: "a", onReset: (info) => resets.push(info) });
    a.binding.update((root) => root.set("secret", "old"));
    await waitFor(() => a.binding.status === "synced");

    const generation = server.delete("notes:1", { by: "Ana", at: 1700000000 });
    await waitFor(() => a.binding.generation === generation && a.binding.status === "synced");

    assert.equal(resets.length, 1);
    const [reset] = resets;
    assert.deepEqual(basics(reset), { generation, previous: null, discarded: true });
    assert.deepEqual(reset.meta, { by: "Ana", at: 1700000000 });
    assert.deepEqual(reset.value, { secret: "old" });
  });

  test("a client that was away gets the metadata from the server's answer to its sync1", async () => {
    const server = createReferenceServer(Y);
    const resets = [];
    const a = await openClient(server, { name: "a", onReset: (info) => resets.push(info) });
    a.binding.update((root) => root.set("shared", 1));
    await waitFor(() => a.binding.status === "synced");
    a.disconnect();
    a.binding.update((root) => root.set("offline", 2));

    const generation = server.delete("notes:1", { by: "Ana" });
    a.reconnect();
    await waitFor(() => a.binding.generation === generation && a.binding.status === "synced");

    assert.deepEqual(resets.map(({ meta, value }) => ({ meta, value })), [
      { meta: { by: "Ana" }, value: { shared: 1, offline: 2 } },
    ]);
  });

  test("on a new device, what was typed before the first sync of a deleted document goes to onReset", async () => {
    const server = createReferenceServer(Y);
    server.docFor("notes:1").getMap("root").set("old", true);
    const generation = server.delete("notes:1", { by: "Ana" });
    const resets = [];
    // The page starts offline: the key is edited before any sync1.
    const a = await openClient(server, {
      name: "a",
      onReset: (info) => resets.push(info),
      before: (client) => (client.connected = false),
    });
    a.binding.update((root) => root.set("typed", "before the first sync"));
    server.reconnect(a.client);
    a.hook.reconnected();
    await waitFor(() => a.binding.generation === generation && a.binding.status === "synced");

    assert.deepEqual(a.store.getState().notes, {});
    assert.equal(resets.length, 1);
    assert.deepEqual(basics(resets[0]), { generation, previous: null, discarded: true });
    assert.deepEqual(resets[0].value, { typed: "before the first sync" });
    assert.deepEqual(resets[0].meta, { by: "Ana" });
  });

  test("a delete without metadata gives meta null", async () => {
    const server = createReferenceServer(Y);
    const resets = [];
    await openClient(server, { name: "a", onReset: (info) => resets.push(info) });
    server.delete("notes:1");
    await waitFor(() => resets.length === 1);
    assert.equal(resets[0].meta, null);
    assert.deepEqual(resets[0].value, {});
  });

  test("a tab that learns of the delete from another tab gets the metadata from the shared copy", async () => {
    const server = createReferenceServer(Y);
    const persistence = createMemoryDocumentStorage();
    const tabs = createFakeTabs();
    const resets = { a: [], b: [] };
    const tab = (name) =>
      openClient(server, {
        name,
        persistence,
        BroadcastChannel: tabs.BroadcastChannel,
        onReset: (info) => resets[name].push(info),
      });
    const a = await tab("a");
    const b = await tab("b");
    a.binding.update((root) => root.set("old", true));
    await waitFor(() => b.store.getState().notes?.old === true);
    b.disconnect();

    const generation = server.delete("notes:1", { by: "Ana" });
    await waitFor(() => a.binding.generation === generation && a.binding.status === "synced");
    await a.binding.flush();
    a.binding.update((root) => root.set("new", true));
    await waitFor(() => b.binding.generation === generation && resets.b.length === 1);

    assert.deepEqual(resets.a[0].meta, { by: "Ana" });
    assert.deepEqual(resets.b[0].meta, { by: "Ana" });
    assert.deepEqual(resets.b[0].value, { old: true });
  });

  test("a deleted copy is discarded in memory and in IndexedDB, and none of it reaches the server", async () => {
    const server = createReferenceServer(Y);
    const indexedDB = createFakeIndexedDB();
    const resets = [];
    const a = await openClient(server, {
      name: "a",
      persistence: createIndexedDBDocumentStorage({ indexedDB }),
      onReset: (info) => resets.push(basics(info)),
    });
    a.binding.update((root) => root.set("secret", "old"));
    await waitFor(() => a.binding.status === "synced");
    await a.binding.flush();
    a.disconnect();

    const generation = server.delete("notes:1");
    a.reconnect();
    await waitFor(() => a.binding.generation === generation && a.binding.status === "synced");
    await a.binding.flush();

    assert.deepEqual(a.store.getState().notes, {});
    assert.deepEqual(a.binding.root.toJSON(), {});
    assert.deepEqual(json(server.docFor("notes:1")), {});
    // The refused sync1, then one at the new generation; never a sync2 or an update.
    assert.deepEqual(a.steps(), ["sync1", "update", "sync1", "sync1"]);
    assert.deepEqual(sync1Generations(a), [null, null, generation]);
    assert.deepEqual(resets, [{ generation, previous: null, discarded: true }]);

    const stored = await createIndexedDBDocumentStorage({ indexedDB }).load("notes:1");
    assert.equal(stored.generation, generation);
    assert.deepEqual(jsonOf(stored.updates), {});

    // A reload starts from the new generation.
    await a.binding.destroy();
    await resetStores();
    const again = await openClient(server, { name: "a", persistence: createIndexedDBDocumentStorage({ indexedDB }) });
    assert.equal(again.binding.generation, generation);
    assert.deepEqual(sync1Generations(again), [generation]);
  });

  test("a client syncing the document when it is deleted drops its copy at once and syncs the new one", async () => {
    const server = createReferenceServer(Y);
    const resets = [];
    const a = await openClient(server, { name: "a", onReset: (info) => resets.push(basics(info)) });
    const { doc: oldDoc, root: oldRoot } = a.binding;
    a.binding.update((root) => root.set("secret", "old"));
    await settle();
    const seen = [];
    a.store.subscribe((state) => state.notes, (notes) => seen.push(notes));

    const generation = server.delete("notes:1");
    await waitFor(() => a.binding.generation === generation && a.binding.status === "synced");

    assert.deepEqual(resets, [{ generation, previous: null, discarded: true }]);
    assert.deepEqual(a.store.getState().notes, {});
    assert.deepEqual(seen, [{}]);
    // The binding holds a new Y.Doc: code that kept the old one must read binding.doc and binding.root again.
    assert.notEqual(a.binding.doc, oldDoc);
    assert.notEqual(a.binding.root, oldRoot);
    assert.equal(oldDoc.isDestroyed, true);

    a.binding.update((root) => root.set("fresh", true));
    await settle();
    assert.deepEqual(json(server.docFor("notes:1")), { fresh: true });
    assert.deepEqual(a.steps(), ["sync1", "update", "sync1", "update"]);
  });

  test("an empty copy is replaced too, and onReset says nothing was discarded", async () => {
    const server = createReferenceServer(Y);
    const resets = [];
    const a = await openClient(server, { name: "a", onReset: (info) => resets.push(basics(info)) });
    const oldRoot = a.binding.root;

    const generation = server.delete("notes:1");
    await waitFor(() => a.binding.generation === generation && a.binding.status === "synced");

    assert.deepEqual(resets, [{ generation, previous: null, discarded: false }]);
    assert.notEqual(a.binding.root, oldRoot);
  });

  test("changes made offline on a document deleted meanwhile are dropped, and the application is told", async () => {
    const server = createReferenceServer(Y);
    const resets = [];
    const a = await openClient(server, { name: "a", onReset: (info) => resets.push(basics(info)) });
    a.binding.update((root) => root.set("shared", 1));
    await settle();

    a.disconnect();
    a.binding.update((root) => root.set("offline", 2));
    const generation = server.delete("notes:1");
    server.docFor("notes:1").getMap("root").set("recreated", true);
    a.reconnect();
    await waitFor(() => a.binding.generation === generation && a.binding.status === "synced");

    assert.deepEqual(a.store.getState().notes, { recreated: true });
    assert.deepEqual(json(server.docFor("notes:1")), { recreated: true });
    assert.deepEqual(resets, [{ generation, previous: null, discarded: true }]);
  });

  test("a client that held nothing takes the new generation without a reset", async () => {
    const server = createReferenceServer(Y);
    const generation = server.delete("notes:1");
    server.docFor("notes:1").getMap("root").set("after", true);
    const resets = [];
    const a = await openClient(server, { name: "a", onReset: (info) => resets.push(basics(info)) });
    await waitFor(() => a.binding.status === "synced");

    assert.equal(a.binding.generation, generation);
    assert.deepEqual(a.store.getState().notes, { after: true });
    assert.deepEqual(resets, []);
  });

  test("a generation the server confirmed on this connection wins over a newer one another tab names", async () => {
    const server = createReferenceServer(Y);
    const generation = server.delete("notes:1");
    const tabs = createFakeTabs();
    const resets = [];
    const a = await openClient(server, {
      name: "a",
      BroadcastChannel: tabs.BroadcastChannel,
      onReset: (info) => resets.push(basics(info)),
    });
    await waitFor(() => a.binding.generation === generation && a.binding.status === "synced");
    a.binding.update((root) => root.set("mine", true));
    await settle();

    // Another tab still holds a newer generation, say from before the server restored a backup.
    const newer = `${Number.parseInt(generation, 10) + 1}-ffffffffffff`;
    const other = new tabs.BroadcastChannel("live_slice_crdt:notes:1");
    other.postMessage({ type: "generation", generation: newer });
    await settle();
    other.close();

    assert.equal(a.binding.generation, generation);
    assert.deepEqual(resets, []);
    assert.deepEqual(a.store.getState().notes, { mine: true });
  });

  test("a copy that held nothing takes the new generation without what an old tab stored meanwhile", async () => {
    const server = createReferenceServer(Y);
    const generation = server.delete("notes:1");
    const indexedDB = createFakeIndexedDB();
    const persistence = createIndexedDBDocumentStorage({ indexedDB });
    const stale = new Y.Doc();
    stale.getMap("root").set("stale", true);

    // Another tab, still on the deleted document, stores a change after this
    // tab loaded the (empty) copy and before the server's answer arrives
    // (through an open connection, so that it lands first).
    const other = createIndexedDBDocumentStorage({ indexedDB });
    await other.load("notes:1");
    const a = await openClient(server, {
      name: "a",
      persistence,
      before: (client) => {
        client.beforeHandle = (payload) => {
          if (payload.step === "sync1") other.append("notes:1", Y.encodeStateAsUpdate(stale), null);
        };
      },
    });
    await waitFor(() => a.binding.status === "synced" && a.binding.generation === generation);
    await a.binding.flush();

    const stored = await createIndexedDBDocumentStorage({ indexedDB }).load("notes:1");
    assert.equal(stored.generation, generation);
    assert.deepEqual(jsonOf(stored.updates), {});
    assert.deepEqual(a.store.getState().notes, {});
  });

  test("a server with no record restores the document from a client, which keeps its generation", async () => {
    const server = createReferenceServer(Y);
    const persistence = createMemoryDocumentStorage();
    const a = await openClient(server, { name: "a", persistence });
    const generation = server.delete("notes:1");
    await waitFor(() => a.binding.generation === generation && a.binding.status === "synced");
    a.binding.update((root) => root.set("kept", true));
    await settle();

    // The in-memory persistence after a restart.
    a.disconnect();
    server.forget("notes:1");
    a.reconnect();
    await waitFor(() => a.binding.status === "synced");

    assert.deepEqual(json(server.docFor("notes:1")), { kept: true });
    // The server knows no generation until its next delete; the copy keeps its own.
    assert.equal(server.generation("notes:1"), null);
    assert.equal(a.binding.generation, generation);
    assert.deepEqual(a.steps().slice(-2), ["sync1", "sync2"]);
  });

  test("a tab still holding the old document puts nothing back, through the tab relay or the shared copy", async () => {
    const server = createReferenceServer(Y);
    const indexedDB = createFakeIndexedDB();
    const tabs = createFakeTabs();
    const resets = { a: [], b: [] };
    const tab = (name) =>
      openClient(server, {
        name,
        persistence: createIndexedDBDocumentStorage({ indexedDB }),
        BroadcastChannel: tabs.BroadcastChannel,
        onReset: (info) => resets[name].push(basics(info)),
      });
    const a = await tab("a");
    const b = await tab("b");
    a.binding.update((root) => root.set("old", true));
    await waitFor(() => b.store.getState().notes?.old === true);
    await Promise.all([a.binding.flush(), b.binding.flush()]);

    // Tab b is away and hears nothing of the delete from the server.
    b.disconnect();
    const generation = server.delete("notes:1");
    await waitFor(() => a.binding.generation === generation && a.binding.status === "synced");
    await a.binding.flush();

    // It edits its stale copy: tab a and the shared copy refuse it, and tab b is brought to the new document.
    b.binding.update((root) => root.set("stale", true));
    await waitFor(() => b.binding.generation === generation && resets.b.length === 1);
    await Promise.all([a.binding.flush(), b.binding.flush()]);
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.deepEqual(a.store.getState().notes, {});
    assert.deepEqual(b.store.getState().notes, {});
    const reset = { generation, previous: null, discarded: true };
    assert.deepEqual(resets, { a: [reset], b: [reset] });
    const stored = await createIndexedDBDocumentStorage({ indexedDB }).load("notes:1");
    assert.equal(stored.generation, generation);
    assert.deepEqual(jsonOf(stored.updates), {});

    // Back online, it syncs the new document and sends nothing old.
    b.reconnect();
    await waitFor(() => b.binding.status === "synced");
    assert.deepEqual(json(server.docFor("notes:1")), {});
    assert.deepEqual(b.steps().slice(-1), ["sync1"]);
    a.binding.update((root) => root.set("new", 1));
    await waitFor(() => b.store.getState().notes?.new === 1);
  });

  test("a read-only client holding a copy of a deleted document is reset too", async () => {
    const server = createReferenceServer(Y);
    server.docFor("notes:1").getMap("root").set("old", true);
    const resets = [];
    const viewer = await openClient(server, {
      name: "viewer",
      writable: false,
      persistence: createMemoryDocumentStorage(),
      onReset: (info) => resets.push(basics(info)),
    });
    assert.deepEqual(viewer.store.getState().notes, { old: true });

    viewer.disconnect();
    const generation = server.delete("notes:1");
    viewer.reconnect();
    await waitFor(() => viewer.binding.generation === generation && viewer.binding.status === "synced");

    assert.deepEqual(viewer.store.getState().notes, {});
    assert.deepEqual(resets, [{ generation, previous: null, discarded: true }]);
    assert.equal(viewer.binding.writable, false);
    assert.deepEqual(viewer.steps(), ["sync1", "sync1", "sync1"]);
  });

  test("a second delete while the client syncs the first new document ends on the newest one", async () => {
    const server = createReferenceServer(Y);
    const resets = [];
    const a = await openClient(server, { name: "a", onReset: (info) => resets.push(basics(info)) });
    a.binding.update((root) => root.set("old", true));
    await settle();

    let first;
    let second;
    // The client edits the first new document after its sync1 left, and the
    // server deletes it again before that sync1 arrives.
    a.client.beforeHandle = (payload) => {
      if (payload.step !== "sync1" || payload.generation !== first || second !== undefined) return;
      a.binding.update((root) => root.set("onFirst", true));
      second = server.delete("notes:1");
    };
    first = server.delete("notes:1");
    await waitFor(() => second !== undefined && a.binding.generation === second && a.binding.status === "synced");

    assert.deepEqual(a.store.getState().notes, {});
    assert.deepEqual(json(server.docFor("notes:1")), {});
    assert.deepEqual(resets, [
      { generation: first, previous: null, discarded: true },
      { generation: second, previous: first, discarded: true },
    ]);
    assert.ok(!a.steps().includes("sync2"));
  });

  test("onReset must be a function", () => {
    const store = createStore("bad", { state: { notes: null } });
    const options = { Y, store, key: "notes", doc: "notes:1", type: "map", persistence: null, BroadcastChannel: null };
    assert.throws(() => createCollaborativeKey({ ...options, onReset: "nope" }), TypeError);
  });
});
