import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createStore, resetStores } from "../js/live_slice/store.js";
import { bindMap } from "../js/live_slice/maplibre.js";
import { FakeMap } from "./support/fake_map.js";

beforeEach(() => resetStores());

const mapStore = (state = {}) =>
  createStore("map", { state: { viewport: null, selectedId: null, hoveredId: null, ...state } });

// A map with the `places` source and its `places-layer`.
function placesMap(options) {
  const map = new FakeMap(options);
  map.addSource("places");
  map.addLayer({ id: "places-layer", source: "places" });
  return map;
}

const feature = (id, layer = "places-layer") => ({ id, layer: { id: layer } });

// Counts the store's notifications of a key.
function countUpdates(store, key) {
  const updates = [];
  store.subscribe((state) => state[key], (value) => updates.push(value));
  return updates;
}

describe("viewport", () => {
  test("writes the map's viewport when bound, as plain JSON", () => {
    const store = mapStore();
    const map = placesMap({ center: [5, 46], zoom: 3, bearing: 10, pitch: 20, bounds: [-10, 40, 20, 52] });

    bindMap(store, map, { viewport: {} });

    assert.deepEqual(store.getState().viewport, {
      center: [5, 46],
      zoom: 3,
      bearing: 10,
      pitch: 20,
      bounds: [-10, 40, 20, 52],
    });
    assert.deepEqual(JSON.parse(JSON.stringify(store.getState().viewport)), store.getState().viewport);
  });

  test("writes it again once per moveend, and not on other events", () => {
    const store = mapStore();
    const map = placesMap();
    bindMap(store, map, { viewport: {} });
    const updates = countUpdates(store, "viewport");

    map.camera.zoom = 5;
    map.fire("move");
    map.fire("moveend");

    assert.equal(updates.length, 1);
    assert.equal(store.getState().viewport.zoom, 5);
  });

  test("does not write a viewport equal in content to the stored one", () => {
    const store = mapStore();
    const map = placesMap();
    bindMap(store, map, { viewport: {} });
    const updates = countUpdates(store, "viewport");

    map.fire("moveend");
    map.fire("moveend");

    assert.deepEqual(updates, []);
  });

  test("takes its key, events and read function from the options", () => {
    const store = mapStore({ bbox: null });
    const map = placesMap({ bounds: [1, 2, 3, 4] });
    bindMap(store, map, {
      viewport: { key: "bbox", events: ["zoomend"], read: (m) => Object.values(m.bounds) },
    });
    assert.deepEqual(store.getState().bbox, [1, 2, 3, 4]);

    map.bounds = [5, 6, 7, 8];
    map.fire("moveend");
    assert.deepEqual(store.getState().bbox, [1, 2, 3, 4]);

    map.fire("zoomend");
    assert.deepEqual(store.getState().bbox, [5, 6, 7, 8]);
    assert.equal(store.getState().viewport, null);
  });

  test("with initial: false, waits for the first event", () => {
    const store = mapStore();
    const map = placesMap();

    bindMap(store, map, { viewport: { initial: false } });
    assert.equal(store.getState().viewport, null);

    map.fire("moveend");
    assert.notEqual(store.getState().viewport, null);
  });

  test("a read that throws is reported and writes nothing", (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const store = mapStore();
    const map = placesMap();

    bindMap(store, map, {
      viewport: {
        read: () => {
          throw new Error("no transform");
        },
      },
    });

    assert.equal(store.getState().viewport, null);
    assert.equal(errors.length, 1);
  });

  test("never moves the map unless apply is given", () => {
    const store = mapStore();
    const map = placesMap();
    bindMap(store, map, { viewport: {} });

    store.setState({ viewport: { center: [0, 0], zoom: 1 } });

    assert.deepEqual(map.calls.filter(([kind]) => kind === "jumpTo"), []);
  });

  test("with apply: true, jumps to a viewport set from outside, and does not re-apply its own report", () => {
    const store = mapStore();
    const map = placesMap();
    bindMap(store, map, { viewport: { apply: true } });

    store.setState({ viewport: { center: [1, 2], zoom: 7, bearing: 0, pitch: 0, ignored: true } });

    assert.deepEqual(
      map.calls.filter(([kind]) => kind === "jumpTo"),
      [["jumpTo", { center: [1, 2], zoom: 7, bearing: 0, pitch: 0 }]],
    );
    // The jump fired moveend: the store now holds what the map reports.
    assert.deepEqual(store.getState().viewport.center, [1, 2]);
    assert.deepEqual(store.getState().viewport.bounds, map.bounds);

    map.camera.zoom = 8;
    map.fire("moveend");
    assert.equal(map.calls.filter(([kind]) => kind === "jumpTo").length, 1);
  });

  test("with apply, a viewport already in the store when bound moves the map before the first report", () => {
    // A deep link, or a viewport the server patched before the map existed.
    const store = mapStore({ viewport: { center: [2.35, 48.86], zoom: 12 } });
    const map = placesMap({ center: [5, 46], zoom: 3 });

    bindMap(store, map, { viewport: { apply: true } });

    assert.deepEqual(
      map.calls.filter(([kind]) => kind === "jumpTo"),
      [["jumpTo", { center: [2.35, 48.86], zoom: 12 }]],
    );
    assert.deepEqual(store.getState().viewport.center, [2.35, 48.86]);
    assert.equal(store.getState().viewport.zoom, 12);

    const applied = [];
    const other = createStore("other", { state: { bbox: [1, 1, 2, 2] } });
    bindMap(other, placesMap(), {
      viewport: { key: "bbox", initial: false, read: () => [0, 0, 1, 1], apply: (m, value) => applied.push(value) },
    });
    assert.deepEqual(applied, [[1, 1, 2, 2]]);
  });

  test("with apply and no viewport in the store when bound, the map stays where it is and reports it", () => {
    const store = mapStore();
    const map = placesMap({ center: [5, 46], zoom: 3 });

    bindMap(store, map, { viewport: { apply: true } });

    assert.deepEqual(map.calls.filter(([kind]) => kind === "jumpTo"), []);
    assert.deepEqual(store.getState().viewport.center, [5, 46]);
  });

  test("with an apply function, calls it with the map and the new value", () => {
    const store = mapStore({ bbox: null });
    const map = placesMap();
    const applied = [];
    bindMap(store, map, {
      viewport: { key: "bbox", read: () => [0, 0, 1, 1], apply: (m, value) => applied.push([m, value]) },
    });

    store.setState({ bbox: [2, 2, 3, 3] });
    store.setState({ bbox: [0, 0, 1, 1] });
    store.setState({ bbox: null });

    assert.deepEqual(applied, [[map, [2, 2, 3, 3]]]);
  });
});

describe("selection", () => {
  const selection = { sources: ["places"], layers: ["places-layer"] };

  test("marks the selected feature with feature state and clears the previous one", () => {
    const store = mapStore();
    const map = placesMap();
    bindMap(store, map, { selection });

    store.setState({ selectedId: 7 });
    assert.deepEqual(map.marked("selected"), ["places:7"]);

    store.setState({ selectedId: 8 });
    assert.deepEqual(map.marked("selected"), ["places:8"]);

    store.setState({ selectedId: null });
    assert.deepEqual(map.marked("selected"), []);
  });

  test("applies the stored selection when bound", () => {
    const store = mapStore({ selectedId: 3 });
    const map = placesMap();

    bindMap(store, map, { selection });

    assert.deepEqual(map.marked("selected"), ["places:3"]);
  });

  test("marks the feature in every listed source, with its source layer", () => {
    const store = mapStore();
    const map = placesMap();
    map.addSource("tiles", { type: "vector" });
    bindMap(store, map, { selection: { sources: ["places", { source: "tiles", sourceLayer: "poi" }] } });

    store.setState({ selectedId: 4 });

    assert.deepEqual(map.marked("selected"), ["places:4", "tiles/poi:4"]);
  });

  test("takes its key and state name from the options", () => {
    const store = mapStore({ picked: null });
    const map = placesMap();
    bindMap(store, map, { selection: { key: "picked", state: "active", sources: ["places"] } });

    store.setState({ picked: "a", selectedId: 1 });

    assert.deepEqual(map.marked("active"), ["places:a"]);
    assert.deepEqual(map.marked("selected"), []);
  });

  test("a click on a feature of a listed layer selects it", () => {
    const store = mapStore();
    const map = placesMap();
    map.addLayer({ id: "other-layer", source: "places" });
    bindMap(store, map, { selection });

    map.rendered = [feature(9, "other-layer"), feature(7)];
    map.fire("click", { point: { x: 1, y: 2 } });

    assert.equal(store.getState().selectedId, 7);
    assert.deepEqual(map.calls.find(([kind]) => kind === "query").slice(1), [{ x: 1, y: 2 }, ["places-layer"]]);
  });

  test("a click on empty map keeps the selection, unless clearOnMiss", () => {
    const store = mapStore({ selectedId: 7 });
    const map = placesMap();
    const unbind = bindMap(store, map, { selection });

    map.fire("click", { point: { x: 0, y: 0 } });
    assert.equal(store.getState().selectedId, 7);

    unbind();
    bindMap(store, map, { selection: { ...selection, clearOnMiss: true } });
    map.fire("click", { point: { x: 0, y: 0 } });
    assert.equal(store.getState().selectedId, null);
  });

  test("a feature without an id is a miss", () => {
    const store = mapStore({ selectedId: 7 });
    const map = placesMap();
    bindMap(store, map, { selection: { ...selection, clearOnMiss: true } });

    map.rendered = [{ layer: { id: "places-layer" } }];
    map.fire("click", { point: { x: 0, y: 0 } });

    assert.equal(store.getState().selectedId, null);
  });

  test("queries only the listed layers that exist, so a missing layer is no error", () => {
    const store = mapStore();
    const map = placesMap();
    bindMap(store, map, { selection: { ...selection, layers: ["places-layer", "not-yet"] } });

    map.rendered = [feature(5)];
    map.fire("click", { point: { x: 0, y: 0 } });
    map.layers.clear();
    map.fire("click", { point: { x: 0, y: 0 } });

    assert.equal(store.getState().selectedId, 5);
    assert.deepEqual(map.errors, []);
  });

  test("without layers, clicks change nothing", () => {
    const store = mapStore();
    const map = placesMap();
    bindMap(store, map, { selection: { sources: ["places"] } });

    map.rendered = [feature(5)];
    map.fire("click", { point: { x: 0, y: 0 } });

    assert.equal(store.getState().selectedId, null);
    assert.deepEqual(map.calls.filter(([kind]) => kind === "query"), []);
  });

  test("a source that does not exist yet is no error; the state is applied once it is added", () => {
    const store = mapStore({ selectedId: 2 });
    const map = new FakeMap();
    bindMap(store, map, { selection });

    store.setState({ selectedId: 3 });
    assert.deepEqual(map.errors, []);

    map.addSource("places");
    assert.deepEqual(map.marked("selected"), ["places:3"]);
  });

  test("a style that is not loaded is no error; the state is applied on the next style event", () => {
    const store = mapStore();
    const map = placesMap();
    bindMap(store, map, { selection });
    map.styleLoaded = false;

    assert.doesNotThrow(() => store.setState({ selectedId: 3 }));

    map.styleLoaded = true;
    map.fire("styledata");
    assert.deepEqual(map.marked("selected"), ["places:3"]);
  });
});

describe("hover", () => {
  const hover = { sources: ["places"], layers: ["places-layer"] };

  test("follows the feature under the pointer, writing only when the id changes", () => {
    const store = mapStore();
    const map = placesMap();
    bindMap(store, map, { hover });
    const updates = countUpdates(store, "hoveredId");

    map.rendered = [feature(1)];
    map.fire("mousemove", { point: { x: 1, y: 1 } });
    map.fire("mousemove", { point: { x: 2, y: 1 } });
    map.rendered = [feature(2)];
    map.fire("mousemove", { point: { x: 3, y: 1 } });
    map.rendered = [];
    map.fire("mousemove", { point: { x: 4, y: 1 } });
    map.fire("mousemove", { point: { x: 5, y: 1 } });

    assert.deepEqual(updates, [1, 2, null]);
  });

  test("marks the hovered feature with the hover state, and clears it when the pointer leaves the map", () => {
    const store = mapStore();
    const map = placesMap();
    bindMap(store, map, { hover });

    map.rendered = [feature(1)];
    map.fire("mousemove", { point: { x: 1, y: 1 } });
    assert.deepEqual(map.marked("hover"), ["places:1"]);
    assert.deepEqual(map.marked("selected"), []);

    map.fire("mouseout");
    assert.equal(store.getState().hoveredId, null);
    assert.deepEqual(map.marked("hover"), []);
  });
});

describe("cursor", () => {
  const sources = ["places"];
  const layers = ["places-layer"];
  const queries = (map) => map.calls.filter(([kind]) => kind === "query").length;

  test("shows the cursor on the canvas while the pointer is over a feature that a click selects", () => {
    const store = mapStore();
    const map = placesMap();
    bindMap(store, map, { selection: { sources, layers, cursor: "pointer" } });

    map.rendered = [feature(1)];
    map.fire("mousemove", { point: { x: 1, y: 1 } });
    assert.equal(map.canvas.style.cursor, "pointer");

    map.rendered = [];
    map.fire("mousemove", { point: { x: 2, y: 1 } });
    assert.equal(map.canvas.style.cursor, "");

    map.rendered = [feature(1)];
    map.fire("mousemove", { point: { x: 1, y: 1 } });
    map.fire("mouseout");
    assert.equal(map.canvas.style.cursor, "");
    // Moving the pointer selects nothing.
    assert.equal(store.getState().selectedId, null);
  });

  test("puts back the cursor the canvas had before", () => {
    const map = placesMap();
    map.canvas.style.cursor = "crosshair";
    bindMap(mapStore(), map, { hover: { sources, layers, cursor: "pointer" } });

    map.rendered = [feature(1)];
    map.fire("mousemove", { point: { x: 1, y: 1 } });
    assert.equal(map.canvas.style.cursor, "pointer");

    map.rendered = [];
    map.fire("mousemove", { point: { x: 2, y: 1 } });
    assert.equal(map.canvas.style.cursor, "crosshair");
  });

  test("leaves a cursor that someone else set meanwhile", () => {
    const map = placesMap();
    bindMap(mapStore(), map, { selection: { sources, layers, cursor: "pointer" } });

    map.rendered = [feature(1)];
    map.fire("mousemove", { point: { x: 1, y: 1 } });
    map.canvas.style.cursor = "wait";
    map.rendered = [];
    map.fire("mousemove", { point: { x: 2, y: 1 } });

    assert.equal(map.canvas.style.cursor, "wait");
  });

  test("a feature without an id, or a layer that does not exist yet, shows no cursor", () => {
    const map = placesMap();
    bindMap(mapStore(), map, { selection: { sources, layers: ["places-layer", "later"], cursor: "pointer" } });

    map.rendered = [{ layer: { id: "places-layer" } }];
    map.fire("mousemove", { point: { x: 1, y: 1 } });

    assert.equal(map.canvas.style.cursor, "");
    assert.deepEqual(map.errors, []);
  });

  test("without cursor, the canvas cursor is left alone and a selection does not watch the pointer", () => {
    const map = placesMap();
    bindMap(mapStore(), map, { selection: { sources, layers } });

    map.rendered = [feature(1)];
    map.fire("mousemove", { point: { x: 1, y: 1 } });

    assert.equal(map.canvas.style.cursor, "");
    assert.equal(queries(map), 0);
  });

  test("hover and selection over the same layers query the map once per pointer move", () => {
    const store = mapStore();
    const map = placesMap();
    bindMap(store, map, { selection: { sources, layers, cursor: "pointer" }, hover: { sources, layers } });

    map.rendered = [feature(4)];
    map.fire("mousemove", { point: { x: 1, y: 1 } });

    assert.equal(queries(map), 1);
    assert.equal(store.getState().hoveredId, 4);
    assert.equal(map.canvas.style.cursor, "pointer");
  });

  test("unbind puts the cursor back, unless the map was removed", () => {
    const options = { selection: { sources, layers, cursor: "pointer" } };
    const store = mapStore();
    const map = placesMap();
    const unbind = bindMap(store, map, options);
    map.rendered = [feature(1)];
    map.fire("mousemove", { point: { x: 1, y: 1 } });

    unbind();
    assert.equal(map.canvas.style.cursor, "");

    const removed = placesMap();
    const unbindRemoved = bindMap(store, removed, options);
    removed.rendered = [feature(1)];
    removed.fire("mousemove", { point: { x: 1, y: 1 } });
    unbindRemoved(true);
    assert.equal(removed.canvas.style.cursor, "pointer");
  });

  test("a map without a canvas is no error", () => {
    const map = placesMap();
    map.getCanvas = undefined;
    const unbind = bindMap(mapStore(), map, { selection: { sources, layers, cursor: "pointer" } });

    map.rendered = [feature(1)];
    assert.doesNotThrow(() => map.fire("mousemove", { point: { x: 1, y: 1 } }));
    assert.doesNotThrow(() => unbind());
  });

  test("cursor must be a non-empty string, and needs layers", () => {
    const map = placesMap();
    const store = mapStore();

    assert.throws(() => bindMap(store, map, { selection: { sources, layers, cursor: "" } }), TypeError);
    assert.throws(() => bindMap(store, map, { hover: { sources, layers, cursor: true } }), TypeError);
    assert.throws(() => bindMap(store, map, { selection: { sources, cursor: "pointer" } }), TypeError);
    assert.equal(map.listenerCount(), 0);
  });
});

describe("re-applying feature state", () => {
  const options = {
    selection: { sources: ["places"], layers: ["places-layer"] },
    hover: { sources: ["places"], layers: ["places-layer"] },
  };

  test("after a style change that re-added the source, on the next style event", () => {
    const store = mapStore({ selectedId: 1, hoveredId: 2 });
    const map = placesMap();
    bindMap(store, map, options);

    map.changeStyle({ keep: ["places"] });

    assert.deepEqual(map.marked("selected"), ["places:1"]);
    assert.deepEqual(map.marked("hover"), ["places:2"]);
  });

  test("after its source was replaced, on that source's sourcedata", () => {
    const store = mapStore({ selectedId: 1 });
    const map = placesMap();
    bindMap(store, map, options);

    map.removeSource("places");
    map.addSource("places");

    assert.deepEqual(map.marked("selected"), ["places:1"]);
  });

  test("after a diffed style change, on the source a component puts back", () => {
    const store = mapStore({ selectedId: 1, hoveredId: 2 });
    const map = placesMap();
    bindMap(store, map, options);

    map.diffStyle();
    assert.deepEqual(map.marked("selected"), []);
    map.addSource("places");

    assert.deepEqual(map.marked("selected"), ["places:1"]);
    assert.deepEqual(map.marked("hover"), ["places:2"]);
  });

  test("sets nothing again on the same source: new data and unchanged style sources keep their state", () => {
    const store = mapStore({ selectedId: 1 });
    const map = placesMap();
    bindMap(store, map, options);
    const calls = map.setCalls();

    map.fire("styledata");
    map.fire("sourcedata", { sourceId: "places" });
    map.setData("places");
    map.diffStyle({ unchanged: ["places"] });

    assert.equal(map.setCalls(), calls);
    assert.deepEqual(map.marked("selected"), ["places:1"]);
  });

  test("ignores the sourcedata of other sources", () => {
    const store = mapStore({ selectedId: 1 });
    const map = placesMap();
    bindMap(store, map, options);
    const calls = map.calls.length;

    map.addSource("basemap");
    map.fire("sourcedata", {});

    assert.equal(map.calls.length, calls);
  });

  test("a style event fired from inside a feature state call does not re-enter", () => {
    const store = mapStore({ selectedId: 1 });
    const map = placesMap();
    bindMap(store, map, options);
    // As a synchronous render inside a style change can: the event comes
    // before the state is stored.
    const setFeatureState = map.setFeatureState.bind(map);
    map.setFeatureState = (target, state) => {
      map.fire("styledata");
      return setFeatureState(target, state);
    };
    const calls = map.setCalls();

    map.removeSource("places");
    map.addSource("places");

    assert.deepEqual(map.marked("selected"), ["places:1"]);
    assert.equal(map.setCalls() - calls, 1);
  });
});

describe("onStyleChange", () => {
  // The app's own source and layer, which a style change drops.
  const addOwn = (map) => {
    map.addSource("own");
    map.addLayer({ id: "own-layer", source: "own" });
  };

  test("is called once a rebuilt style dropped a source the app added itself, then the state is re-applied", () => {
    const store = mapStore({ selectedId: 4 });
    const map = new FakeMap();
    addOwn(map);
    const rebuilt = [];
    bindMap(store, map, {
      selection: { sources: ["own"], layers: ["own-layer"] },
      onStyleChange: (m) => {
        rebuilt.push(m.styleLoaded);
        addOwn(m);
      },
    });

    map.changeStyle();

    assert.deepEqual(rebuilt, [true]);
    assert.deepEqual(map.marked("selected"), ["own:4"]);
    map.fire("styledata");
    assert.equal(rebuilt.length, 1);
  });

  test("watches ownSources when given, and is not called while nothing was lost", () => {
    const store = mapStore();
    const map = placesMap();
    addOwn(map);
    const rebuilt = [];
    bindMap(store, map, {
      selection: { sources: ["places"] },
      ownSources: ["own"],
      onStyleChange: (m) => rebuilt.push(m),
    });

    map.fire("styledata");
    map.fire("style.load");
    assert.deepEqual(rebuilt, []);

    map.changeStyle({ keep: ["places"] });
    assert.deepEqual(rebuilt, [map]);
  });

  test("watches a source the app added after binding, from its sourcedata on", () => {
    const store = mapStore();
    const map = new FakeMap();
    const rebuilt = [];
    bindMap(store, map, { ownSources: ["own"], onStyleChange: (m) => rebuilt.push(m) });

    addOwn(map);
    map.changeStyle();

    assert.deepEqual(rebuilt, [map]);
  });

  test("is called after a diffed style change too, which drops the app's own sources", () => {
    const store = mapStore({ selectedId: 4 });
    const map = placesMap();
    addOwn(map);
    const changed = [];
    bindMap(store, map, {
      selection: { sources: ["own"], layers: ["own-layer"] },
      onStyleChange: (m) => {
        changed.push(m);
        addOwn(m);
      },
    });

    map.diffStyle({ unchanged: ["places"] });

    assert.deepEqual(changed, [map]);
    assert.deepEqual(map.marked("selected"), ["own:4"]);
  });

  test("is called after a style change maplibre-gl 5 diffs in, which fires no style.load", () => {
    const store = mapStore();
    const map = new FakeMap();
    addOwn(map);
    const changed = [];
    bindMap(store, map, { ownSources: ["own"], onStyleChange: (m) => changed.push(m) });

    map.diffStyle({ styleLoad: false });

    assert.deepEqual(changed, [map]);
  });

  test("with ownSources as a function, a source the app removed on purpose is no style change", () => {
    const store = mapStore({ selectedId: 4 });
    const map = new FakeMap();
    addOwn(map);
    let shown = true;
    const changed = [];
    bindMap(store, map, {
      selection: { sources: ["own"], layers: ["own-layer"] },
      // The sources the app keeps on the map now.
      ownSources: () => (shown ? ["own"] : []),
      onStyleChange: (m) => {
        changed.push(m);
        if (shown) addOwn(m);
      },
    });

    // The app hides its data: it removes its layer and source, and MapLibre fires styledata on the next frame.
    shown = false;
    map.layers.delete("own-layer");
    map.removeSource("own");
    map.fire("styledata");
    map.fire("style.load");
    assert.deepEqual(changed, []);
    assert.equal(map.getSource("own"), undefined);

    // Shown again, then a style change drops it, diffed or rebuilt: that is a style change.
    shown = true;
    addOwn(map);
    map.diffStyle({ styleLoad: false });
    assert.deepEqual(changed, [map]);
    map.changeStyle();
    assert.deepEqual(changed, [map, map]);
    assert.deepEqual(map.marked("selected"), ["own:4"]);
  });

  test("an ownSources function that throws or returns no list of ids is reported once and loses nothing", (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const store = mapStore();
    const map = new FakeMap();
    addOwn(map);
    const changed = [];
    let answer = () => {
      throw new Error("boom");
    };
    bindMap(store, map, { ownSources: () => answer(), onStyleChange: (m) => changed.push(m) });

    map.changeStyle();
    answer = () => "own";
    addOwn(map);
    map.changeStyle();

    assert.deepEqual(changed, []);
    assert.equal(errors.length, 1);
  });

  test("is not called for a source that was never there", () => {
    const store = mapStore();
    const map = new FakeMap();
    const rebuilt = [];
    bindMap(store, map, { ownSources: ["own"], onStyleChange: (m) => rebuilt.push(m) });

    map.fire("styledata");
    map.changeStyle();

    assert.deepEqual(rebuilt, []);
  });

  test("a callback that throws is reported and the binding keeps working", (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const store = mapStore();
    const map = new FakeMap();
    addOwn(map);
    bindMap(store, map, {
      selection: { sources: ["own"] },
      onStyleChange: () => {
        throw new Error("boom");
      },
    });

    map.changeStyle();
    addOwn(map);
    store.setState({ selectedId: 1 });

    assert.equal(errors.length, 1);
    assert.deepEqual(map.marked("selected"), ["own:1"]);
  });
});

describe("unbind", () => {
  const options = {
    viewport: { apply: true },
    selection: { sources: ["places"], layers: ["places-layer"] },
    hover: { sources: ["places"], layers: ["places-layer"] },
    onStyleChange: () => {},
  };

  test("removes every listener and subscription, and clears the feature state it set", () => {
    const store = mapStore({ selectedId: 1, hoveredId: 2 });
    const map = placesMap();
    const unbind = bindMap(store, map, options);
    assert.ok(map.listenerCount() > 0);

    unbind();

    assert.equal(map.listenerCount(), 0);
    assert.deepEqual(map.marked("selected"), []);
    assert.deepEqual(map.marked("hover"), []);
    const calls = map.calls.length;
    store.setState({ selectedId: 5, viewport: { center: [0, 0], zoom: 1 } });
    assert.equal(map.calls.length, calls);
  });

  test("leaves the store's state alone, so a map bound later shows it", () => {
    const store = mapStore({ selectedId: 1 });
    const unbind = bindMap(store, placesMap(), options);

    unbind();
    const next = placesMap();
    bindMap(store, next, options);

    assert.equal(store.getState().selectedId, 1);
    assert.deepEqual(next.marked("selected"), ["places:1"]);
  });

  test("tolerates a map that was already removed, and is idempotent", () => {
    const store = mapStore({ selectedId: 1 });
    const map = placesMap();
    const unbind = bindMap(store, map, options);
    map.remove();

    assert.doesNotThrow(() => unbind());
    assert.doesNotThrow(() => unbind());
    assert.equal(map.listenerCount(), 0);
  });

  test("with mapRemoved, does not touch the map's feature state", () => {
    const store = mapStore({ selectedId: 1 });
    const map = placesMap();
    const unbind = bindMap(store, map, options);
    const calls = map.calls.length;

    unbind(true);

    assert.equal(map.calls.length, calls);
    assert.equal(map.listenerCount(), 0);
  });
});

describe("arguments", () => {
  test("a store and a map are required", () => {
    const map = placesMap();
    const store = mapStore();

    assert.throws(() => bindMap(null, map), TypeError);
    assert.throws(() => bindMap({ getState() {} }, map), TypeError);
    assert.throws(() => bindMap(store, null), TypeError);
    assert.throws(() => bindMap(store, {}), TypeError);
  });

  test("selection and hover need sources; ownSources and onStyleChange are checked", () => {
    const map = placesMap();
    const store = mapStore();

    assert.throws(() => bindMap(store, map, { selection: {} }), TypeError);
    assert.throws(() => bindMap(store, map, { hover: { sources: [{}] } }), TypeError);
    assert.throws(() => bindMap(store, map, { selection: { sources: ["places"], layers: "places-layer" } }), TypeError);
    assert.throws(() => bindMap(store, map, { onStyleChange: "no" }), TypeError);
    assert.throws(() => bindMap(store, map, { ownSources: "own" }), TypeError);
    assert.throws(() => bindMap(store, map, { ownSources: [1] }), TypeError);
    assert.throws(() => bindMap(store, map, { viewport: { read: 1 } }), TypeError);
    assert.equal(map.listenerCount(), 0);
    assert.doesNotThrow(() => bindMap(store, map, { ownSources: () => [], onStyleChange: () => {} })());
  });

  test("with no options it binds nothing", () => {
    const store = mapStore();
    const map = placesMap();

    const unbind = bindMap(store, map);

    assert.equal(map.listenerCount(), 0);
    assert.deepEqual(store.getState(), { viewport: null, selectedId: null, hoveredId: null });
    unbind();
  });
});
