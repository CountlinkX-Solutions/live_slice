import { test, beforeEach, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";

import { createStore, resetStores } from "../js/live_slice/store.js";
import { createLiveSliceHook } from "../js/live_slice/bridge.js";
import { createCollaborativeKey, createIndexedDBDocumentStorage } from "../js/live_slice/crdt.js";
import { FakeLiveView, createDom } from "./support/fake_live_view.js";
import { createReferenceServer } from "./support/crdt_server.js";
import { createFakeIndexedDB } from "./support/fake_indexed_db.js";
import { createFakeTabs } from "./support/fake_tabs.js";

// Carry-over (see "Carry-over" in crdt.js): changes the server never
// acknowledged, re-applied onto the new generation of a deleted document.

beforeEach(() => resetStores());

const bindings = [];
afterEach(async () => {
  await Promise.all(bindings.splice(0).map((binding) => binding.destroy()));
});

const settle = async (turns = 5) => {
  for (let i = 0; i < turns; i++) await new Promise((resolve) => setImmediate(resolve));
};

async function waitFor(predicate, turns = 300) {
  for (let i = 0; i < turns; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.fail("the condition did not hold in time");
}

// One page whose bridge carries the collaborative key `notes`, a text bound
// to "notes:1" unless `type` says otherwise (as in crdt_sync.test.js).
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
    type: "text",
    persistence,
    BroadcastChannel: null,
    statusKey: "status",
    window,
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

const textOf = (server) => server.docFor("notes:1").getText("root").toString();
const done = (page, generation) =>
  page.binding.generation === generation && page.binding.status === "synced" && !page.binding.unsent;
const carryOf = ({ carried, carriedValue, notCarried }) => ({ carried, carriedValue, notCarried });

describe("carry-over", () => {
  test("carryOver puts what the server never acknowledged onto the new generation, and onReset says what", async () => {
    const server = createReferenceServer(Y);
    const resets = [];
    const a = await openClient(server, { name: "a", carryOver: true, onReset: (info) => resets.push(info) });
    a.binding.update((text) => text.insert(0, "Sent."));
    await waitFor(() => a.binding.status === "synced" && !a.binding.unsent);
    a.disconnect();
    a.binding.update((text) => text.insert(text.length, " Typed offline."));

    const generation = server.delete("notes:1", { by: "Ana" });
    a.reconnect();
    await waitFor(() => done(a, generation));

    assert.equal(a.store.getState().notes, " Typed offline.");
    assert.equal(textOf(server), " Typed offline.");
    assert.equal(resets.length, 1);
    const { unsent, value, meta } = resets[0];
    assert.deepEqual(
      { ...carryOf(resets[0]), unsent, value, meta },
      {
        carried: true,
        carriedValue: " Typed offline.",
        notCarried: null,
        unsent: true,
        value: "Sent. Typed offline.",
        meta: { by: "Ana" },
      },
    );
  });

  test("without carryOver nothing is carried, as before, and onReset says so", async () => {
    const server = createReferenceServer(Y);
    const resets = [];
    const a = await openClient(server, { name: "a", onReset: (info) => resets.push(info) });
    a.disconnect();
    a.binding.update((text) => text.insert(0, "Typed offline."));

    const generation = server.delete("notes:1");
    a.reconnect();
    await waitFor(() => done(a, generation));

    assert.equal(a.store.getState().notes, "");
    assert.equal(textOf(server), "");
    assert.deepEqual(resets.map(carryOf), [{ carried: false, carriedValue: null, notCarried: "off" }]);
  });

  test("a function decides each time, from who reset the document and what was unsent", async () => {
    const server = createReferenceServer(Y);
    const resets = [];
    const asked = [];
    const a = await openClient(server, {
      name: "a",
      onReset: (info) => resets.push(info),
      carryOver: ({ meta, unsent, value }) => {
        asked.push({ meta, unsent, value });
        return meta?.by !== "Ana";
      },
    });

    a.disconnect();
    a.binding.update((text) => text.insert(0, "first"));
    let generation = server.delete("notes:1", { by: "Ana" });
    a.reconnect();
    await waitFor(() => done(a, generation));
    assert.equal(a.store.getState().notes, "");

    a.disconnect();
    a.binding.update((text) => text.insert(0, "second"));
    generation = server.delete("notes:1", { by: "Bob" });
    a.reconnect();
    await waitFor(() => done(a, generation));

    assert.equal(a.store.getState().notes, "second");
    assert.equal(textOf(server), "second");
    assert.deepEqual(asked, [
      { meta: { by: "Ana" }, unsent: true, value: "first" },
      { meta: { by: "Bob" }, unsent: true, value: "second" },
    ]);
    assert.deepEqual(resets.map(carryOf), [
      { carried: false, carriedValue: null, notCarried: "refused" },
      { carried: true, carriedValue: "second", notCarried: null },
    ]);
  });

  test("only what was not acknowledged yet is carried, also after a reload", async () => {
    const server = createReferenceServer(Y);
    const indexedDB = createFakeIndexedDB();
    const resets = [];
    const page = (name) =>
      openClient(server, {
        name,
        carryOver: true,
        persistence: createIndexedDBDocumentStorage({ indexedDB }),
        onReset: (info) => resets.push(info),
      });
    const a = await page("a");
    await waitFor(() => a.binding.status === "synced");

    // "Hello" is acknowledged while " world", typed after it, is still on its way.
    const answer = a.live.onPush;
    const held = [];
    a.live.onPush = (push) => (push.payload?.step === "update" ? held.push(push) : answer(push));
    a.binding.update((text) => text.insert(0, "Hello"));
    await waitFor(() => held.length === 1);
    await a.binding.flush();
    a.binding.update((text) => text.insert(5, " world"));
    await waitFor(() => held.length === 2);
    await a.binding.flush();
    answer(held[0]);
    await settle();
    await a.binding.flush();
    assert.equal(a.binding.unsent, true);

    // The tab closes before " world" is answered; the document is deleted meanwhile.
    a.disconnect();
    await a.binding.destroy();
    await resetStores();
    const generation = server.delete("notes:1");
    const again = await page("a");
    await waitFor(() => done(again, generation));

    assert.equal(textOf(server), " world");
    assert.equal(again.store.getState().notes, " world");
    assert.deepEqual(resets.map(carryOf), [{ carried: true, carriedValue: " world", notCarried: null }]);
  });

  test("array items and map entries made unsent are carried as they are, Yjs types included", async () => {
    const server = createReferenceServer(Y);
    const resets = [];
    const type = { body: "text", items: "array", props: "map" };
    const a = await openClient(server, { name: "a", type, carryOver: true, onReset: (info) => resets.push(info) });
    a.binding.update(({ body, items, props }, Yjs) => {
      body.insert(0, "Sent");
      const item = new Yjs.Map();
      item.set("text", "sent item");
      items.push([item]);
      props.set("sent", 1);
    });
    await waitFor(() => a.binding.status === "synced" && !a.binding.unsent);

    a.disconnect();
    a.binding.update(({ body, items, props }, Yjs) => {
      body.insert(4, " and typed");
      const item = new Yjs.Map();
      item.set("text", "offline item");
      items.push([item, "plain"]);
      // A change inside content the server already had goes with that content.
      items.get(0).set("done", true);
      props.set("offline", { nested: [1, 2] });
    });
    const generation = server.delete("notes:1");
    a.reconnect();
    await waitFor(() => done(a, generation));

    const expected = { body: " and typed", items: [{ text: "offline item" }, "plain"], props: { offline: { nested: [1, 2] } } };
    assert.deepEqual(a.store.getState().notes, expected);
    assert.ok(a.binding.root.items.get(0) instanceof Y.Map);
    const serverDoc = server.docFor("notes:1");
    assert.deepEqual(
      { body: serverDoc.getText("body").toString(), items: serverDoc.getArray("items").toJSON(), props: serverDoc.getMap("props").toJSON() },
      expected,
    );
    assert.deepEqual(resets.map(carryOf), [{ carried: true, carriedValue: expected, notCarried: null }]);
  });

  test("on a new device, what was typed before the first sync of a deleted document is carried", async () => {
    const server = createReferenceServer(Y);
    server.docFor("notes:1").getText("root").insert(0, "old");
    const generation = server.delete("notes:1", { by: "Ana" });
    const resets = [];
    const a = await openClient(server, {
      name: "a",
      carryOver: true,
      onReset: (info) => resets.push(info),
      before: (client) => (client.connected = false),
    });
    a.binding.update((text) => text.insert(0, "typed"));
    server.reconnect(a.client);
    a.hook.reconnected();
    await waitFor(() => done(a, generation));

    assert.equal(a.store.getState().notes, "typed");
    assert.equal(textOf(server), "typed");
    assert.deepEqual(resets.map(carryOf), [{ carried: true, carriedValue: "typed", notCarried: null }]);
  });

  test("a read-only client carries nothing: its changes would never reach the server", async () => {
    const server = createReferenceServer(Y);
    const resets = [];
    const viewer = await openClient(server, {
      name: "viewer",
      writable: false,
      carryOver: true,
      onReset: (info) => resets.push(info),
      before: (client) => (client.connected = false),
    });
    viewer.binding.update((text) => text.insert(0, "before it knew"));
    viewer.reconnect();
    await waitFor(() => viewer.binding.status === "synced" && !viewer.binding.writable);

    viewer.disconnect();
    const generation = server.delete("notes:1");
    viewer.reconnect();
    await waitFor(() => viewer.binding.generation === generation && viewer.binding.status === "synced");

    assert.equal(viewer.store.getState().notes, "");
    assert.deepEqual(resets.map(carryOf), [{ carried: false, carriedValue: null, notCarried: "readonly" }]);
  });

  test("unsent changes that only removed text leave nothing to carry, and onReset tells that from a loss", async () => {
    for (const offline of [
      (text) => text.delete(0, 4),
      (text) => {
        text.insert(text.length, " typed");
        text.delete(text.length - 6, 6);
      },
    ]) {
      const server = createReferenceServer(Y);
      const resets = [];
      const a = await openClient(server, { name: "a", carryOver: true, onReset: (info) => resets.push(info) });
      a.binding.update((text) => text.insert(0, "Old note."));
      await waitFor(() => a.binding.status === "synced" && !a.binding.unsent);
      a.disconnect();
      a.binding.update(offline);
      assert.equal(a.binding.unsent, true);

      const generation = server.delete("notes:1");
      a.reconnect();
      await waitFor(() => done(a, generation));

      assert.equal(textOf(server), "");
      assert.deepEqual(
        resets.map(({ unsent, ...info }) => ({ unsent, ...carryOf(info) })),
        [{ unsent: true, carried: false, carriedValue: null, notCarried: "nothing" }],
      );
      await Promise.all(bindings.splice(0).map((binding) => binding.destroy()));
      resetStores();
    }
  });

  test("a function that throws carries nothing, and onReset says it failed", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const server = createReferenceServer(Y);
    const resets = [];
    const a = await openClient(server, {
      name: "a",
      carryOver: () => {
        throw new Error("boom");
      },
      onReset: (info) => resets.push(info),
    });
    a.disconnect();
    a.binding.update((text) => text.insert(0, "typed"));

    const generation = server.delete("notes:1");
    a.reconnect();
    await waitFor(() => done(a, generation));

    assert.equal(textOf(server), "");
    assert.deepEqual(resets.map(carryOf), [{ carried: false, carriedValue: null, notCarried: "failed" }]);
    assert.match(String(errors.mock.calls[0]?.arguments[0]), /carryOver .* threw/);
  });

  test("carryOver must be a boolean or a function", () => {
    const store = createStore("bad", { state: { notes: null } });
    const options = { Y, store, key: "notes", doc: "notes:1", type: "text", persistence: null, BroadcastChannel: null };
    assert.throws(() => createCollaborativeKey({ ...options, carryOver: "yes" }), /carryOver/);
    const { getTypeChildren: _old, ...olderYjs } = Y;
    assert.throws(() => createCollaborativeKey({ ...options, Y: olderYjs, carryOver: true }), /carryOver/);
  });
});

describe("carry-over happens once", () => {
  const tabOf = (server, indexedDB, tabs, resets) => (name) =>
    openClient(server, {
      name,
      carryOver: true,
      persistence: createIndexedDBDocumentStorage({ indexedDB }),
      BroadcastChannel: tabs.BroadcastChannel,
      onReset: (info) => (resets[name] ??= []).push(info),
    });

  test("two tabs of one browser that both held the unsent text carry it once", async () => {
    const server = createReferenceServer(Y);
    const resets = {};
    const tab = tabOf(server, createFakeIndexedDB(), createFakeTabs(), resets);
    const a = await tab("a");
    const b = await tab("b");
    await waitFor(() => a.binding.status === "synced" && b.binding.status === "synced");
    a.disconnect();
    b.disconnect();
    a.binding.update((text) => text.insert(0, "foo"));
    await waitFor(() => b.store.getState().notes === "foo" && b.binding.unsent);
    await Promise.all([a.binding.flush(), b.binding.flush()]);

    const generation = server.delete("notes:1");
    a.reconnect();
    b.reconnect();
    await waitFor(() => done(a, generation) && done(b, generation));
    await settle();

    assert.equal(textOf(server), "foo");
    assert.equal(a.store.getState().notes, "foo");
    assert.equal(b.store.getState().notes, "foo");
    const carried = { carried: true, carriedValue: "foo", notCarried: null };
    assert.deepEqual({ a: resets.a.map(carryOf), b: resets.b.map(carryOf) }, { a: [carried], b: [carried] });
  });

  test("a function that refuses in one tab and accepts in another: the text is kept, and each tab says what it found", async () => {
    // `first` meets the delete first and switches the stored copy; the other meets it afterwards.
    for (const first of ["accepting", "refusing"]) {
      const server = createReferenceServer(Y);
      const indexedDB = createFakeIndexedDB();
      const tabs = createFakeTabs();
      const resets = {};
      const tab = (name, carryOver) =>
        openClient(server, {
          name,
          carryOver,
          persistence: createIndexedDBDocumentStorage({ indexedDB }),
          BroadcastChannel: tabs.BroadcastChannel,
          onReset: (info) => (resets[name] ??= []).push(info),
        });
      const accepting = await tab("accepting", () => true);
      const refusing = await tab("refusing", () => false);
      const pages = { accepting, refusing };
      const second = first === "accepting" ? refusing : accepting;
      await waitFor(() => accepting.binding.status === "synced" && refusing.binding.status === "synced");
      accepting.disconnect();
      refusing.disconnect();
      accepting.binding.update((text) => text.insert(0, "foo"));
      await waitFor(() => refusing.store.getState().notes === "foo" && refusing.binding.unsent);
      await Promise.all([accepting.binding.flush(), refusing.binding.flush()]);

      const generation = server.delete("notes:1");
      pages[first].reconnect();
      await waitFor(() => done(pages[first], generation));
      second.reconnect();
      await waitFor(() => done(accepting, generation) && done(refusing, generation));
      await settle();

      assert.equal(textOf(server), "foo", first);
      assert.equal(refusing.store.getState().notes, "foo", first);
      const carried = { carried: true, carriedValue: "foo", notCarried: null };
      // A tab that refuses first reports what it found then: the other tab carries the text afterwards.
      const refused = first === "refusing" ? { carried: false, carriedValue: null, notCarried: "refused" } : carried;
      assert.deepEqual(
        { first, accepting: resets.accepting.map(carryOf), refusing: resets.refusing.map(carryOf) },
        { first, accepting: [carried], refusing: [refused] },
      );
      await Promise.all(bindings.splice(0).map((binding) => binding.destroy()));
      resetStores();
    }
  });

  test("a reload after the carry-over, before the text reached the server, sends it once without carrying again", async () => {
    const server = createReferenceServer(Y);
    const resets = {};
    const tab = tabOf(server, createFakeIndexedDB(), createFakeTabs(), resets);
    const a = await tab("a");
    await waitFor(() => a.binding.status === "synced");
    a.disconnect();
    a.binding.update((text) => text.insert(0, "foo"));
    await a.binding.flush();

    const generation = server.delete("notes:1");
    // The page goes before its first sync of the new generation.
    a.client.beforeHandle = (payload) => {
      if (payload.step === "sync1" && payload.generation === generation) a.client.connected = false;
    };
    a.reconnect();
    await waitFor(() => a.binding.generation === generation && resets.a?.length === 1);
    await a.binding.flush();
    assert.equal(textOf(server), "");
    await a.binding.destroy();
    await resetStores();

    const again = await tab("a");
    await waitFor(() => done(again, generation));
    assert.equal(textOf(server), "foo");
    assert.equal(again.store.getState().notes, "foo");
    assert.equal(resets.a.length, 1);
  });

  test("tabs without a storage carry what each made itself, so a relayed text is not carried twice", async () => {
    const server = createReferenceServer(Y);
    const tabs = createFakeTabs();
    const resets = {};
    const tab = (name) =>
      openClient(server, {
        name,
        carryOver: true,
        BroadcastChannel: tabs.BroadcastChannel,
        onReset: (info) => (resets[name] ??= []).push(info),
      });
    const a = await tab("a");
    const b = await tab("b");
    await waitFor(() => a.binding.status === "synced" && b.binding.status === "synced");
    a.disconnect();
    b.disconnect();
    a.binding.update((text) => text.insert(0, "foo"));
    await waitFor(() => b.store.getState().notes === "foo");

    const generation = server.delete("notes:1");
    a.reconnect();
    b.reconnect();
    await waitFor(() => done(a, generation) && done(b, generation));
    await settle();

    assert.equal(textOf(server), "foo");
    // b cannot tell whether a, which made the text, carried it.
    assert.deepEqual(
      { a: resets.a.map(carryOf), b: resets.b.map(carryOf) },
      {
        a: [{ carried: true, carriedValue: "foo", notCarried: null }],
        b: [{ carried: false, carriedValue: null, notCarried: "unknown" }],
      },
    );
  });

  test("a storage that ignores the carry fields still gets the text, as a change of the tab", async () => {
    const server = createReferenceServer(Y);
    const memory = (await import("../js/live_slice/crdt.js")).createMemoryDocumentStorage();
    // An adapter written before carry-over: decide gets the generation only, and the change its first fields.
    const persistence = {
      ...memory,
      setGeneration: (doc, decide) =>
        memory.setGeneration(doc, (stored) => {
          const change = decide(stored);
          return change && { generation: change.generation, clear: change.clear, meta: change.meta };
        }),
    };
    const resets = [];
    const a = await openClient(server, { name: "a", carryOver: true, persistence, onReset: (info) => resets.push(info) });
    a.disconnect();
    a.binding.update((text) => text.insert(0, "foo"));
    await a.binding.flush();

    const generation = server.delete("notes:1");
    a.reconnect();
    await waitFor(() => done(a, generation));
    await a.binding.flush();

    assert.equal(textOf(server), "foo");
    assert.deepEqual(resets.map(carryOf), [{ carried: true, carriedValue: "foo", notCarried: null }]);
    const stored = await memory.load("notes:1");
    assert.equal(stored.generation, generation);
    assert.equal(Y.mergeUpdates(stored.updates).length > 2, true);
  });

  test("a tab closed with unsent text: the next tab that meets the delete carries it, and reopening carries nothing more", async () => {
    const server = createReferenceServer(Y);
    const indexedDB = createFakeIndexedDB();
    const resets = {};
    const tab = tabOf(server, indexedDB, createFakeTabs(), resets);
    const a = await tab("a");
    await waitFor(() => a.binding.status === "synced");
    a.disconnect();
    a.binding.update((text) => text.insert(0, "foo"));
    await a.binding.destroy();

    const generation = server.delete("notes:1");
    const b = await tab("b");
    await waitFor(() => done(b, generation));
    await b.binding.flush();
    assert.equal(textOf(server), "foo");
    assert.deepEqual(resets.b.map(carryOf), [{ carried: true, carriedValue: "foo", notCarried: null }]);

    // Tab a again (a reload): it opens the new generation, which holds the text once.
    await b.binding.destroy();
    await resetStores();
    const again = await tab("a");
    await waitFor(() => done(again, generation));
    await settle();
    assert.equal(again.store.getState().notes, "foo");
    assert.equal(textOf(server), "foo");
    assert.equal(resets.a, undefined);
  });
});
