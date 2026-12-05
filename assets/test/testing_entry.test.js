// The test support an application imports from live_slice/testing to test its
// own stores and bindings, as the README's example does, through the package
// name (a self-reference through `exports`).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import * as Y from "yjs";
import { JSDOM } from "jsdom";

import { createMemoryStorage, createStore, createLiveSliceHook, getStore, resetStores } from "live_slice";
import { createCollaborativeKey, createMemoryDocumentStorage } from "live_slice/crdt";
import {
  FakeLiveView,
  createFakeIndexedDB,
  createFakeTabs,
  createReferenceServer,
  deferred,
  nextTurn,
} from "live_slice/testing";

beforeEach(() => resetStores());

test("exports the reference CRDT server and the fakes", () => {
  for (const value of [FakeLiveView, createFakeIndexedDB, createFakeTabs, createReferenceServer, deferred, nextTurn]) {
    assert.equal(typeof value, "function");
  }
});

test("the README example: a binding of the application syncs with the reference server", async () => {
  const { window } = new JSDOM(`<div id="notes-store" data-store="notes" data-channels='{"crdt":["body"]}'></div>`);
  const server = createReferenceServer(Y);
  const live = new FakeLiveView();
  server.attach(live);
  const store = createStore("notes", { state: { body: "" } });
  live.mount(createLiveSliceHook(), window.document.getElementById("notes-store"));

  const notes = createCollaborativeKey({
    Y,
    store,
    key: "body",
    doc: "notes:1",
    type: "text",
    persistence: createMemoryDocumentStorage(),
    BroadcastChannel: null,
    batchMs: 0,
  });
  await notes.synced;
  notes.update((text) => text.insert(0, "Hello"));
  for (let i = 0; i < 5; i++) await nextTurn();

  assert.equal(server.docFor("notes:1").getText("root").toString(), "Hello");
  assert.equal(notes.unsent, false);
  await notes.destroy();
});

// Waits until `predicate` holds, letting timers, promises and immediates run.
async function waitFor(predicate, turns = 200) {
  for (let i = 0; i < turns; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.fail("the condition did not hold in time");
}

test("openTab: each tab has its own stores, and the tabs of a profile share the storage, locks and channel", async () => {
  const profile = createFakeTabs();
  const a = await profile.openTab();
  const b = await profile.openTab();
  const definition = {
    state: { theme: "light", draft: "" },
    actions: { save: { apply: (state, text) => ({ draft: text }), server: "save" } },
    persist: { keys: ["theme"] },
  };

  // The same name in each tab, and none in the test's own registry.
  const storeA = a.createStore("settings", definition);
  const storeB = b.createStore("settings", definition);
  await Promise.all([storeA.ready, storeB.ready]);
  assert.notEqual(storeA, storeB);
  assert.equal(a.getStore("settings"), storeA);
  assert.equal(b.getStore("settings"), storeB);
  assert.equal(getStore("settings"), undefined);

  // Persisted keys reach the other tab through the profile's storage and channel.
  storeA.setState({ theme: "dark" });
  await storeA.flush();
  await waitFor(() => storeB.getState().theme === "dark");
  assert.deepEqual((await profile.storage.get("settings")).state, { theme: "dark" });

  // One tab at a time sends the queue (the profile's locks).
  const granted = [];
  const releaseA = storeA.claimQueue(() => granted.push("a"));
  const releaseB = storeB.claimQueue(() => granted.push("b"));
  await waitFor(() => granted.length > 0);
  for (let i = 0; i < 5; i++) await nextTurn();
  assert.deepEqual(granted, ["a"]);

  releaseA();
  releaseB();
  await a.resetStores();
  await b.resetStores();
});

test("openTab: what a definition names itself wins over the profile's", async () => {
  const own = createMemoryStorage();
  const profile = createFakeTabs({ storage: createMemoryStorage() });
  const tab = await profile.openTab();
  const store = tab.ensureStore("prefs", {
    state: { size: 1 },
    persist: { keys: ["size"], storage: own, locks: null, BroadcastChannel: null },
  });
  await store.ready;
  store.setState({ size: 2 });
  await store.flush();

  assert.equal((await own.get("prefs")).state.size, 2);
  assert.equal(await profile.storage.get("prefs"), undefined);
  assert.equal(profile.channels.size, 0);
  await tab.resetStores();
});

test("no production entry point imports the testing entry", () => {
  const dir = new URL("../js/live_slice/", import.meta.url);
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".js") && name !== "testing.js")) {
    const source = readFileSync(new URL(file, dir), "utf8");
    assert.doesNotMatch(source, /from "\.\/testing/, file);
  }
});
