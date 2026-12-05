import { test } from "node:test";
import assert from "node:assert/strict";

import * as liveSlice from "../js/live_slice/index.js";

test("the package entry point exports the store API", () => {
  assert.equal(typeof liveSlice.createStore, "function");
  assert.equal(typeof liveSlice.getStore, "function");
  assert.equal(typeof liveSlice.resetStores, "function");
  assert.equal(typeof liveSlice.ensureStore, "function");
  assert.equal(typeof liveSlice.removeStore, "function");
});

test("the package entry point has nothing map-specific", () => {
  assert.equal(liveSlice.bindMap, undefined);
});

test("the package exports the optional MapLibre binding as live_slice/maplibre", async () => {
  // A self-reference through the package's own name and `exports` map.
  const maplibre = await import("live_slice/maplibre");

  assert.equal(typeof maplibre.bindMap, "function");
  assert.equal(typeof maplibre.readViewport, "function");
});

test("the package entry point exports the storage adapters", () => {
  assert.equal(typeof liveSlice.createIndexedDBStorage, "function");
  assert.equal(typeof liveSlice.createMemoryStorage, "function");
});

test("the package entry point exports the bridge hook and its helpers", () => {
  assert.equal(typeof liveSlice.LiveSliceHook.mounted, "function");
  assert.equal(typeof liveSlice.LiveSliceHook.destroyed, "function");
  assert.equal(typeof liveSlice.LiveSliceHook.reconnected, "function");
  assert.equal(typeof liveSlice.createLiveSliceHook, "function");
  assert.equal(typeof liveSlice.onBeforeElUpdated, "function");
  assert.equal(typeof liveSlice.flushMirror, "function");
  assert.equal(typeof liveSlice.defineInvalidation, "function");
});

test("the package exports the optional service worker as live_slice/sw, apart from the entry point", async () => {
  const sw = await import("live_slice/sw");

  assert.equal(typeof sw.installServiceWorker, "function");
  assert.equal(liveSlice.installServiceWorker, undefined);
});

test("the package exports collaborative keys as live_slice/crdt, apart from the entry point", async () => {
  const crdt = await import("live_slice/crdt");

  assert.equal(typeof crdt.createCollaborativeKey, "function");
  assert.equal(typeof crdt.createIndexedDBDocumentStorage, "function");
  assert.equal(typeof crdt.createMemoryDocumentStorage, "function");
  assert.equal(liveSlice.createCollaborativeKey, undefined);
});

test("the package exports the page side of the service worker as live_slice/offline", async () => {
  const offline = await import("live_slice/offline");

  assert.equal(typeof offline.registerServiceWorker, "function");
  assert.equal(typeof offline.unregisterServiceWorker, "function");
  assert.equal(typeof offline.clearUserCaches, "function");
  assert.equal(typeof offline.offlineReadiness, "function");
});
