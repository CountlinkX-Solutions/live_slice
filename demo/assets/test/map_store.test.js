import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { createMemoryStorage, resetStores } from "live_slice";
import {
  CATEGORIES,
  createMapStore,
  findFeature,
  tileFeatures,
  toFeatureCollection,
} from "../js/map_store.js";

beforeEach(() => resetStores());

const collection = (...ids) => ({
  type: "FeatureCollection",
  features: ids.map((id) => ({ type: "Feature", id, geometry: null, properties: { name: `f${id}` } })),
});

test("starts with no viewport, no selection, every layer visible, no features and no tiles", () => {
  const store = createMapStore();

  assert.deepEqual(store.getState(), {
    viewport: null,
    selectedId: null,
    layers: { sensor: true, camera: true, beacon: true },
    features: { type: "FeatureCollection", features: [] },
    featureTiles: null,
    featuresVersion: null,
    featuresStatus: null,
  });
  assert.deepEqual(CATEGORIES, ["sensor", "camera", "beacon"]);
});

test("with persist, keeps only the dataset version across a reload, so the map can load cached tiles offline", async () => {
  const storage = createMemoryStorage();
  const before = createMapStore({ persist: true, storage });
  before.setState({ featuresVersion: 3, selectedId: 7, viewport: [0, 0, 1, 1] });
  await before.flush();
  await resetStores();

  const after = createMapStore({ persist: true, storage });
  await after.ready;

  assert.equal(after.getState().featuresVersion, 3);
  assert.equal(after.getState().selectedId, null);
  assert.equal(after.getState().viewport, null);
});

test("without persist, nothing is kept", async () => {
  const store = createMapStore();
  assert.equal(store.hydrated, true);
  assert.deepEqual(store.persistedKeys, []);
});

// A decoded tile, as columnsDecoder returns it.
const tile = (ids) => ({
  count: ids.length,
  columns: {
    id: new Uint32Array(ids),
    lon: new Float32Array(ids.map((id) => id / 10)),
    lat: new Float32Array(ids.map((id) => -id / 10)),
    category: ids.map((id) => CATEGORIES[id % 3]),
    city: ids.map(() => "Paris"),
    value: new Uint32Array(ids.map((id) => id * 2)),
  },
});

test("tileFeatures builds GeoJSON point features from a decoded tile, once per tile", () => {
  const chunk = tile([4, 5]);

  const features = tileFeatures(chunk);

  assert.deepEqual(features, [
    {
      type: "Feature",
      id: 4,
      geometry: { type: "Point", coordinates: [Math.fround(0.4), Math.fround(-0.4)] },
      properties: { name: "Paris #4", category: "camera", city: "Paris", value: 8 },
    },
    {
      type: "Feature",
      id: 5,
      geometry: { type: "Point", coordinates: [Math.fround(0.5), Math.fround(-0.5)] },
      properties: { name: "Paris #5", category: "beacon", city: "Paris", value: 10 },
    },
  ]);
  assert.equal(tileFeatures(chunk), features, "the same tile is converted once");
});

test("toFeatureCollection joins the features of the tiles in order", () => {
  const collection = toFeatureCollection([tile([1, 2]), tile([]), tile([3])]);

  assert.equal(collection.type, "FeatureCollection");
  assert.deepEqual(
    collection.features.map((feature) => feature.id),
    [1, 2, 3],
  );
});

test("select sets the selected id, and selecting it again changes nothing", () => {
  const store = createMapStore();
  let notified = 0;
  store.subscribe(() => notified++);

  store.actions.select(42);
  store.actions.select(42);

  assert.equal(store.getState().selectedId, 42);
  assert.equal(notified, 1);
});

test("setViewport stores the bbox and ignores an identical one", () => {
  const store = createMapStore();
  let notified = 0;
  store.subscribe(() => notified++);

  store.actions.setViewport([-10, 35, 5, 44]);
  store.actions.setViewport([-10, 35, 5, 44]);

  assert.deepEqual(store.getState().viewport, [-10, 35, 5, 44]);
  assert.equal(notified, 1);
});

test("toggleLayer flips one known layer and ignores unknown ones", () => {
  const store = createMapStore();

  store.actions.toggleLayer("camera");
  store.actions.toggleLayer("nope");

  assert.deepEqual(store.getState().layers, { sensor: true, camera: false, beacon: true });

  store.actions.toggleLayer("camera");
  assert.equal(store.getState().layers.camera, true);
});

test("findFeature looks a feature up by id in the loaded collection", () => {
  const first = collection(1, 2, 3);
  const second = collection(7);

  assert.equal(findFeature(first, 2).properties.name, "f2");
  assert.equal(findFeature(first, 7), undefined);
  assert.equal(findFeature(first, null), undefined);
  assert.equal(findFeature(second, 7).properties.name, "f7");
  assert.equal(findFeature(undefined, 1), undefined);
});
