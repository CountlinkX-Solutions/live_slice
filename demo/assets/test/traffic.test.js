import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { createLiveSliceHook, resetStores } from "live_slice";
import { createMapStore } from "../js/map_store.js";
import {
  TrafficCounterHook,
  countFetches,
  countMirrorEvents,
  countStoreUpdates,
  createTraffic,
} from "../js/traffic.js";
import { createDom, mountHook } from "./support/hooks.js";

beforeEach(() => resetStores());

test("counts every change of the map store, and no-op actions not at all", () => {
  const traffic = createTraffic();
  const store = createMapStore();
  countStoreUpdates(store, traffic);

  store.actions.select(1);
  store.actions.select(1);
  store.actions.toggleLayer("camera");

  assert.equal(traffic.getState().storeUpdates, 2);
});

test("counts the mirror events the bridge sends and still sends them", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const traffic = createTraffic();
  const store = createMapStore();
  const { document } = createDom(
    `<div id="map-store" data-store="map" data-mirror='{"viewport":{"debounce":300}}'></div>`,
  );
  const hook = mountHook(
    countMirrorEvents(createLiveSliceHook({ fetch: async () => ({ ok: true, json: async () => ({}) }) }), traffic),
    document.getElementById("map-store"),
  );

  store.actions.select(5);
  store.actions.setViewport([0, 0, 1, 1]);
  store.actions.setViewport([0, 0, 2, 2]);
  t.mock.timers.tick(300);

  assert.equal(traffic.getState().mirrorEvents, 1);
  assert.deepEqual(hook.pushed, [
    { event: "live_slice:mirror", payload: { store: "map", key: "viewport", value: [0, 0, 2, 2] } },
  ]);
  hook.destroyed();
});

test("counts fetches and passes them through", async () => {
  const traffic = createTraffic();
  const calls = [];
  const fetch = countFetches(async (...args) => (calls.push(args), "response"), traffic);

  assert.equal(await fetch("/api/features?bbox=0,0,1,1", { headers: {} }), "response");
  assert.deepEqual(calls, [["/api/features?bbox=0,0,1,1", { headers: {} }]]);
  assert.equal(traffic.getState().fetches, 1);
});

test("TrafficCounterHook shows the counts and keeps them current", () => {
  const traffic = createTraffic();
  const { document } = createDom(`<dl id="traffic">
    <dd data-count="storeUpdates">0</dd><dd data-count="mirrorEvents">0</dd><dd data-count="fetches">0</dd>
  </dl>`);
  traffic.actions.count("storeUpdates");
  const hook = mountHook(TrafficCounterHook, document.getElementById("traffic"));
  const shown = () => [...document.querySelectorAll("[data-count]")].map((el) => el.textContent);

  assert.deepEqual(shown(), ["1", "0", "0"]);

  traffic.actions.count("mirrorEvents");
  traffic.actions.count("storeUpdates");
  assert.deepEqual(shown(), ["2", "1", "0"]);

  hook.destroyed();
  traffic.actions.count("fetches");
  assert.deepEqual(shown(), ["2", "1", "0"]);
});
