import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { getStore, resetStores } from "live_slice";
import { PlacesTableHook, STORE, createPlacesMapHook } from "../js/places_hooks.js";
import { createDom, mountHook } from "./support/hooks.js";
import { FakeMap, FakeMapManager } from "./support/maplibrex.js";

beforeEach(() => resetStores());

const SOURCE = "places-layer-source";

// The hook gets maplibrex's followMap only, as app.js gives it.
function mountPlaces(manager = new FakeMapManager()) {
  const window = createDom(`<div id="places-binding"></div>`);
  const followed = [];
  const followMap = (mapId, attach) => {
    followed.push(mapId);
    return manager.followMap(mapId, attach);
  };
  const hook = mountHook(createPlacesMapHook({ followMap }), window.document.getElementById("places-binding"));
  return { hook, manager, followed, store: getStore(STORE) };
}

function registeredMap(manager) {
  const map = new FakeMap();
  manager.register("places-map", map);
  map.addManagedLayer("places-layer");
  return map;
}

test("mounted creates the map:places-map store and follows the map with followMap, destroyed removes it", () => {
  const { hook, store, followed } = mountPlaces();

  assert.equal(STORE, "map:places-map");
  assert.deepEqual(store.getState(), { viewport: null, selectedId: null, hoveredId: null });
  assert.deepEqual(followed, ["places-map"]);

  hook.destroyed();
  assert.equal(getStore(STORE), undefined);
});

test("once maplibrex registers the map, its viewport goes to the store, once per moveend", () => {
  const { manager, store } = mountPlaces();
  assert.equal(store.getState().viewport, null);

  const map = registeredMap(manager);
  assert.deepEqual(store.getState().viewport, {
    center: [0, 42],
    zoom: 4,
    bearing: 0,
    pitch: 0,
    bounds: [-10, 35, 10, 50],
  });

  map.zoom = 6;
  map.fire("moveend");
  assert.equal(store.getState().viewport.zoom, 6);
});

test("the store's selection marks the feature on the layer's managed source, without pushing an event", () => {
  const { hook, manager, store } = mountPlaces();
  store.setState({ selectedId: 12 });

  const map = registeredMap(manager);
  assert.deepEqual(map.marked("selected"), [`${SOURCE}:12`]);

  store.setState({ selectedId: 13 });
  assert.deepEqual(map.marked("selected"), [`${SOURCE}:13`]);
  assert.deepEqual(hook.pushed, []);
});

test("a click on a point selects it, and the pointer over a point marks it as hovered", () => {
  const { manager, store } = mountPlaces();
  const map = registeredMap(manager);

  map.rendered = [{ id: 7, layer: { id: "places-layer" } }];
  map.fire("click", { point: { x: 1, y: 1 } });
  map.fire("mousemove", { point: { x: 1, y: 1 } });

  assert.equal(store.getState().selectedId, 7);
  assert.equal(store.getState().hoveredId, 7);
  assert.deepEqual(map.marked("hover"), [`${SOURCE}:7`]);

  map.rendered = [];
  map.fire("click", { point: { x: 9, y: 9 } });
  assert.equal(store.getState().selectedId, null);
});

// maplibrex 0.4.0 sets no cursor over a layer that asks for no feature event.
test("the cursor is a pointer over a point, and the map's own cursor elsewhere", () => {
  const { manager } = mountPlaces();
  const map = registeredMap(manager);

  map.rendered = [{ id: 7, layer: { id: "places-layer" } }];
  map.fire("mousemove", { point: { x: 1, y: 1 } });
  assert.equal(map.getCanvas().style.cursor, "pointer");

  map.rendered = [];
  map.fire("mousemove", { point: { x: 9, y: 9 } });
  assert.equal(map.getCanvas().style.cursor, "");
});

test("the selection comes back on the source maplibrex adds again after a style change", () => {
  const { manager, store } = mountPlaces();
  const map = registeredMap(manager);
  store.setState({ selectedId: 9 });

  map.replaceManagedSource("places-layer");

  assert.deepEqual(map.marked("selected"), [`${SOURCE}:9`]);
});

test("a map created again under the id gets the selection", () => {
  const { manager, store } = mountPlaces();
  const first = registeredMap(manager);
  store.setState({ selectedId: 5 });

  manager.destroy("places-map");
  const second = registeredMap(manager);

  assert.deepEqual(second.marked("selected"), [`${SOURCE}:5`]);
  assert.equal(first.handlers.length, 0);
});

test("destroyed stops following the map and leaves it without listeners", () => {
  const { hook, manager } = mountPlaces();
  const map = registeredMap(manager);
  assert.ok(map.handlers.length > 0);

  hook.destroyed();

  assert.equal(map.handlers.length, 0);
  manager.destroy("places-map");
  registeredMap(manager);
  assert.equal(getStore(STORE), undefined);
});

test("PlacesTable selects the place of a clicked row in the store", () => {
  const { store } = mountPlaces();
  const window = createDom(`<table id="t"><tbody><tr data-place-id="42"><td id="cell">x</td></tr></tbody></table>
    <p id="outside">y</p>`);
  const table = mountHook(PlacesTableHook, window.document.getElementById("t"));

  window.document.getElementById("outside").click();
  assert.equal(store.getState().selectedId, null);

  window.document.getElementById("cell").click();
  assert.equal(store.getState().selectedId, 42);
  assert.deepEqual(table.pushed, []);
});

test("PlacesTable ignores clicks while the store does not exist", () => {
  const window = createDom(`<table id="t"><tbody><tr data-place-id="1"><td id="cell">x</td></tr></tbody></table>`);
  mountHook(PlacesTableHook, window.document.getElementById("t"));

  assert.doesNotThrow(() => window.document.getElementById("cell").click());
});
