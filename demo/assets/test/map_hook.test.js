import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { resetStores } from "live_slice";
import { createMapStore } from "../js/map_store.js";
import { FALLBACK_STYLE, createMapHook } from "../js/map_hook.js";
import { createDom, mountHook } from "./support/hooks.js";
// The library's test encoder of the binary columnar format, to serve tiles.
import { encodeColumns } from "../../../assets/test/support/columns_encoder.js";

beforeEach(() => resetStores());

// The subset of the maplibregl.Map API the hook uses, recording what it does.
class FakeMap {
  static instances = [];

  constructor(options) {
    this.options = options;
    this.handlers = [];
    this.sources = new Map();
    this.layers = new Map();
    this.featureState = new Map();
    this.bounds = [-20, 30, 20, 50];
    this.zoom = 3;
    this.rendered = [];
    this.canvas = { style: { cursor: "" } };
    this.removed = false;
    FakeMap.instances.push(this);
  }

  on(event, layerOrHandler, handler) {
    const [layer, callback] = handler ? [layerOrHandler, handler] : [null, layerOrHandler];
    this.handlers.push({ event, layer, callback });
    return this;
  }

  off(event, callback) {
    this.handlers = this.handlers.filter((h) => !(h.event === event && h.layer === null && h.callback === callback));
    return this;
  }

  once(event, callback) {
    const handler = {
      event,
      layer: null,
      callback: (data) => {
        this.handlers = this.handlers.filter((h) => h !== handler);
        callback(data);
      },
    };
    this.handlers.push(handler);
    return this;
  }

  fire(event, data = {}, layer = null) {
    for (const h of [...this.handlers]) {
      if (h.event === event && h.layer === layer) h.callback({ type: event, target: this, ...data });
    }
  }

  addSource(id, source) {
    this.sources.set(id, {
      ...source,
      setData: (data) => {
        this.sources.get(id).data = data;
        // Like MapLibre: the source and its feature state stay, and the new
        // data is reported.
        this.fire("sourcedata", { sourceId: id, sourceDataType: "content" });
      },
    });
  }

  getSource(id) {
    return this.sources.get(id);
  }

  addLayer(layer) {
    this.layers.set(layer.id, structuredClone(layer));
  }

  getLayer(id) {
    return this.layers.get(id);
  }

  setLayoutProperty(id, name, value) {
    this.layers.get(id).layout[name] = value;
  }

  setFeatureState({ source, id }, state) {
    const key = `${source}:${id}`;
    this.featureState.set(key, { ...this.featureState.get(key), ...state });
  }

  removeFeatureState({ source, id }, name) {
    const key = `${source}:${id}`;
    const { [name]: _removed, ...rest } = this.featureState.get(key) ?? {};
    this.featureState.set(key, rest);
  }

  selected() {
    return [...this.featureState].filter(([, state]) => state.selected).map(([key]) => key);
  }

  queryRenderedFeatures(_point, { layers }) {
    return this.rendered.filter((feature) => layers.includes(feature.layer.id));
  }

  getZoom() {
    return this.zoom;
  }

  getBounds() {
    const [w, s, e, n] = this.bounds;
    return { getWest: () => w, getSouth: () => s, getEast: () => e, getNorth: () => n };
  }

  getCanvas() {
    return this.canvas;
  }

  remove() {
    this.removed = true;
  }
}

beforeEach(() => {
  FakeMap.instances = [];
});

const style = { version: 8, sources: {}, layers: [{ id: "land", type: "fill" }] };
const okFetch = async () => ({ ok: true, json: async () => style });

// Serves every tile request with a tile of one feature, whose id encodes the
// tile, and records the requests.
function tileServer() {
  const requests = [];
  const fetch = async (url, init) => {
    const [, z, x, y, version] = url.match(/\/api\/features\/tile\/(\d+)\/(\d+)\/(\d+)\?v=(\d+)$/);
    requests.push({ tile: `${z}/${x}/${y}`, version: Number(version), accept: init.headers?.accept });
    const id = Number(z) * 10000 + Number(x) * 100 + Number(y);
    const body = encodeColumns([
      { name: "id", type: "uint32", values: [id] },
      { name: "lon", type: "float32", values: [1.5] },
      { name: "lat", type: "float32", values: [2.5] },
      { name: "category", type: "dict", values: ["camera"] },
      { name: "city", type: "dict", values: ["Paris"] },
      { name: "value", type: "uint32", values: [7] },
    ]);
    return { ok: true, status: 200, arrayBuffer: async () => body };
  };
  return { fetch, requests };
}

const nextTurn = () => new Promise((resolve) => setTimeout(resolve, 0));

async function mountMap({ fetch = okFetch, Map = FakeMap, loader = {} } = {}) {
  const window = createDom(`<div id="map"></div>`);
  const el = window.document.getElementById("map");
  const tiles = tileServer();
  const hook = mountHook(
    createMapHook({
      maplibregl: { Map },
      fetch,
      loader: { fetch: tiles.fetch, baseUrl: "http://localhost/", schedule: (publish) => queueMicrotask(publish), ...loader },
    }),
    el,
  );
  await hook.mapView.ready;
  return { hook, el, map: FakeMap.instances.at(-1), tiles };
}

async function loadedMap(options) {
  const mounted = await mountMap(options);
  mounted.map.fire("load");
  return mounted;
}

test("creates the map in the hook element with the fetched basemap style", async () => {
  createMapStore();
  const requested = [];
  const { map, el } = await mountMap({
    fetch: async (url, options) => (requested.push({ url, signal: options.signal }), okFetch()),
  });

  assert.equal(map.options.container, el);
  assert.deepEqual(map.options.style, style);
  assert.equal(requested[0].url, "https://demotiles.maplibre.org/style.json");
  assert.ok(requested[0].signal, "the style request has a timeout signal");
});

test("starts at the default view, or at the store's viewport when it has one", async () => {
  const store = createMapStore();
  const { map: first } = await mountMap();
  assert.deepEqual([first.options.center, first.options.zoom, first.options.bounds], [[5, 46], 3.5, undefined]);

  // After a live navigation back to the page, or the offline mount's handover.
  store.setState({ viewport: [-10, 40, 10, 50] });
  const { map: second } = await mountMap();
  assert.deepEqual(second.options.bounds, [-10, 40, 10, 50]);
  assert.equal(second.options.center, undefined);
});

test("falls back to a plain background style when the basemap style cannot load", async (t) => {
  t.mock.method(console, "warn", () => {});
  createMapStore();

  const failed = await mountMap({ fetch: async () => Promise.reject(new TypeError("offline")) });
  assert.deepEqual(failed.map.options.style, FALLBACK_STYLE);

  const notOk = await mountMap({ fetch: async () => ({ ok: false, status: 503 }) });
  assert.deepEqual(notOk.map.options.style, FALLBACK_STYLE);
  assert.equal(FALLBACK_STYLE.layers[0].type, "background");
});

test("on load adds the features source and one circle layer per category, then reports the viewport", async () => {
  const store = createMapStore();
  const { map } = await loadedMap();

  assert.deepEqual(map.getSource("features").data, store.getState().features);
  assert.deepEqual([...map.layers.keys()], ["features-sensor", "features-camera", "features-beacon"]);
  for (const layer of map.layers.values()) {
    assert.equal(layer.type, "circle");
    assert.equal(layer.source, "features");
    assert.equal(layer.layout.visibility, "visible");
  }
  assert.deepEqual(map.layers.get("features-camera").filter, ["==", ["get", "category"], "camera"]);
  assert.deepEqual(store.getState().viewport, [-20, 30, 20, 50]);
});

test("moveend reports the bbox rounded to 5 decimals and clamped to valid degrees", async () => {
  const store = createMapStore();
  const { map } = await loadedMap();

  map.bounds = [-200.5, -95, 30.123456789, 40.000004];
  map.fire("moveend");

  assert.deepEqual(store.getState().viewport, [-180, -90, 30.12346, 40]);
});

test("clicking a point selects it and clicking empty map clears the selection", async () => {
  const store = createMapStore();
  const { map } = await loadedMap();

  map.rendered = [{ id: 7, layer: { id: "features-camera" } }];
  map.fire("click", { point: { x: 1, y: 1 } });
  assert.equal(store.getState().selectedId, 7);

  map.rendered = [];
  map.fire("click", { point: { x: 2, y: 2 } });
  assert.equal(store.getState().selectedId, null);
});

test("highlights the selection with feature state and clears the previous one", async () => {
  const store = createMapStore();
  const { map } = await loadedMap();

  store.actions.select(7);
  assert.deepEqual(map.selected(), ["features:7"]);

  store.actions.select(8);
  assert.deepEqual(map.selected(), ["features:8"]);

  store.actions.select(null);
  assert.deepEqual(map.selected(), []);
});

test("new features replace the source data and keep the highlight", async () => {
  const store = createMapStore();
  const { map } = await loadedMap();
  store.actions.select(3);
  const features = { type: "FeatureCollection", features: [{ type: "Feature", id: 3 }] };

  store.setState({ features });

  assert.equal(map.getSource("features").data, features);
  assert.deepEqual(map.selected(), ["features:3"]);
});

test("layer toggles change the visibility of the matching layer", async () => {
  const store = createMapStore();
  const { map } = await loadedMap();

  store.actions.toggleLayer("camera");

  assert.equal(map.layers.get("features-camera").layout.visibility, "none");
  assert.equal(map.layers.get("features-sensor").layout.visibility, "visible");
});

test("state changed before the map loaded is applied on load", async () => {
  const store = createMapStore();
  const { map } = await mountMap();
  store.actions.select(5);
  store.actions.toggleLayer("beacon");

  map.fire("load");

  assert.deepEqual(map.selected(), ["features:5"]);
  assert.equal(map.layers.get("features-beacon").layout.visibility, "none");
});

test("hovering a point layer shows a pointer cursor", async () => {
  createMapStore();
  const { map } = await loadedMap();

  map.fire("mouseenter", {}, "features-sensor");
  assert.equal(map.canvas.style.cursor, "pointer");

  map.fire("mouseleave", {}, "features-sensor");
  assert.equal(map.canvas.style.cursor, "");
});

test("a map that cannot start shows a message instead of throwing", async (t) => {
  t.mock.method(console, "error", () => {});
  const store = createMapStore();
  class NoWebGL {
    constructor() {
      throw new Error("Failed to initialize WebGL");
    }
  }

  const { el } = await mountMap({ Map: NoWebGL });

  assert.match(el.textContent, /map could not start/i);
  assert.match(el.textContent, /Failed to initialize WebGL/);
  assert.equal(store.getState().viewport, null);
});

test("destroyed removes the map and stops following the store", async () => {
  const store = createMapStore();
  const { hook, map } = await loadedMap();

  hook.destroyed();
  store.actions.select(7);

  assert.equal(map.removed, true);
  assert.deepEqual(map.selected(), []);
});

test("destroyed stops writing map clicks and moves to the store", async () => {
  const store = createMapStore();
  const { hook, map } = await loadedMap();
  const viewport = store.getState().viewport;

  hook.destroyed();
  map.rendered = [{ id: 7, layer: { id: "features-camera" } }];
  map.fire("click", { point: { x: 1, y: 1 } });
  map.bounds = [0, 0, 1, 1];
  map.fire("moveend");

  assert.equal(store.getState().selectedId, null);
  assert.deepEqual(store.getState().viewport, viewport);
});

test("destroyed before the style arrived never creates a map", async () => {
  createMapStore();
  let respond;
  const fetch = () => new Promise((resolve) => (respond = resolve));
  const window = createDom(`<div id="map"></div>`);
  const hook = mountHook(createMapHook({ maplibregl: { Map: FakeMap }, fetch }), window.document.getElementById("map"));

  hook.destroyed();
  respond({ ok: true, json: async () => style });
  await hook.mapView.ready;

  assert.equal(FakeMap.instances.length, 0);
});

describe("tiles", () => {
  test("loads the features of the viewport by tiles once the server patched the dataset version", async () => {
    const store = createMapStore();
    const { map, tiles } = await loadedMap();
    await nextTurn();
    assert.deepEqual(tiles.requests, [], "nothing is fetched before the version is known");

    store.setState({ featuresVersion: 4 });
    await nextTurn();

    // bounds [-20, 30, 20, 50] at zoom 3: tiles x 3 and 4, y 2 and 3
    assert.deepEqual(tiles.requests.map((r) => r.tile).sort(), ["3/3/2", "3/3/3", "3/4/2", "3/4/3"]);
    assert.ok(tiles.requests.every((r) => r.version === 4 && r.accept === "application/octet-stream"));
    const { features } = store.getState().features;
    assert.deepEqual(features.map((f) => f.id).sort(), [30302, 30303, 30402, 30403]);
    assert.equal(map.getSource("features").data, store.getState().features);
    assert.deepEqual(features[0].properties, { name: `Paris #${features[0].id}`, category: "camera", city: "Paris", value: 7 });
    assert.deepEqual(store.getState().featuresStatus.loaded, 4);
  });

  test("publishes the decoded tiles under featureTiles, in the same store updates as the features", async () => {
    const store = createMapStore();
    await loadedMap();
    const updates = [];
    store.subscribe((state) => updates.push([state.features, state.featureTiles]));

    store.setState({ featuresVersion: 4 });
    await nextTurn();

    const { features, featureTiles } = store.getState();
    assert.deepEqual([...featureTiles.keys].sort(), ["3/3/2", "3/3/3", "3/4/2", "3/4/3"]);
    assert.ok(featureTiles.values.every((tile) => tile.count === 1 && tile.columns.id instanceof Uint32Array));
    assert.deepEqual(
      featureTiles.values.map((tile) => tile.columns.id[0]),
      features.features.map((feature) => feature.id),
      "the tiles the features were built from, in the same order",
    );
    for (const [shown, tiles] of updates) {
      assert.equal(shown.features.length, tiles?.values.length ?? 0, "never one without the other");
    }
  });

  test("a small pan fetches only the tiles that came into view", async () => {
    const store = createMapStore();
    const { map, tiles } = await loadedMap();
    store.setState({ featuresVersion: 1 });
    await nextTurn();
    const first = tiles.requests.length;

    map.bounds = [-10, 30, 30, 50];
    map.fire("moveend");
    await nextTurn();

    assert.deepEqual(tiles.requests.slice(first).map((r) => r.tile).sort(), []);
    map.bounds = [10, 30, 50, 50];
    map.fire("moveend");
    await nextTurn();

    assert.deepEqual(tiles.requests.slice(first).map((r) => r.tile).sort(), ["3/5/2", "3/5/3"]);
  });

  test("a view across the antimeridian loads the tiles on both sides, while the mirrored viewport is clamped", async () => {
    const store = createMapStore();
    const { map, tiles } = await loadedMap();
    store.setState({ featuresVersion: 1 });
    await nextTurn();
    const first = tiles.requests.length;

    // MapLibre reports a view across the antimeridian with longitudes past 180.
    map.bounds = [160, 30, 200, 50];
    map.fire("moveend");
    await nextTurn();

    assert.deepEqual(store.getState().viewport, [160, 30, 180, 50]);
    assert.deepEqual(tiles.requests.slice(first).map((r) => r.tile).sort(), ["3/0/2", "3/0/3", "3/7/2", "3/7/3"]);
  });

  test("crossing a zoom level keeps the points shown until the first tile of the new zoom arrives", async () => {
    const store = createMapStore();
    const server = tileServer();
    // While `held` is set, tile requests wait for it.
    let held = null;
    const fetch = async (url, init) => {
      if (held) await held.promise;
      return server.fetch(url, init);
    };
    const { map } = await loadedMap({ loader: { fetch } });
    store.setState({ featuresVersion: 1 });
    await nextTurn();
    const shown = store.getState().features;
    const shownTiles = store.getState().featureTiles;
    assert.equal(shown.features.length, 4);

    let release;
    held = { promise: new Promise((resolve) => (release = resolve)) };
    map.zoom = 5;
    map.fire("moveend");
    await nextTurn();
    assert.equal(store.getState().features, shown, "the points of zoom 3 stay while zoom 5 loads");
    assert.equal(store.getState().featureTiles, shownTiles, "and so do their tiles");
    assert.equal(store.getState().featuresStatus.loaded, 0);

    release();
    await nextTurn();
    await nextTurn();
    const { features } = store.getState().features;
    assert.ok(features.length > 0);
    assert.ok(features.every((feature) => Math.floor(feature.id / 10000) === 5));
    assert.ok(store.getState().featureTiles.keys.every((key) => key.startsWith("5/")));
  });

  test("a new dataset version fetches the tiles again under the new version", async () => {
    const store = createMapStore();
    const { tiles } = await loadedMap();
    store.setState({ featuresVersion: 1 });
    await nextTurn();

    store.setState({ featuresVersion: 2 });
    await nextTurn();

    assert.equal(tiles.requests.filter((r) => r.version === 2).length, 4);
  });

  test("destroyed stops the loader", async () => {
    const store = createMapStore();
    const { hook, tiles } = await loadedMap();
    hook.destroyed();

    store.setState({ featuresVersion: 1 });
    await nextTurn();

    assert.deepEqual(tiles.requests, []);
  });
});
