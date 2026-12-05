// The `map` store shared by the map, the table, the detail panel and the
// layer toggles. `viewport` and `layers` are mirrored to the server (see
// DemoWeb.MapLive), which lists the features of the visible layers in view;
// its initial `layers` (every layer visible) is what the server mounts with.
// `features` is filled by the map hook's chunk loader, tile
// by tile over HTTP, with the decoded tiles in `featureTiles` and its status
// in `featuresStatus`; the server patches `featuresVersion`, the dataset
// version the loader follows.
import { createStore } from "live_slice";

// Must match Demo.Features.categories/0: one map layer per category.
export const CATEGORIES = ["sensor", "camera", "beacon"];

const EMPTY_FEATURES = { type: "FeatureCollection", features: [] };

/**
 * @param {{persist?: boolean, storage?: object}} [options] with `persist`, the last dataset
 *   version the server patched is kept (in IndexedDB, or `storage`), so that after a reload
 *   without a server (a page served by the service worker) the loader can still read the
 *   tiles of that version from its cache.
 */
export function createMapStore({ persist = false, storage } = {}) {
  return createStore("map", {
    state: {
      // [west, south, east, north] in degrees, set by the map.
      viewport: null,
      selectedId: null,
      layers: Object.fromEntries(CATEGORIES.map((category) => [category, true])),
      // A GeoJSON FeatureCollection, made from the loaded tiles.
      features: EMPTY_FEATURES,
      // The loaded tiles themselves, as the loader publishes them (its
      // chunksKey): {keys, values}, each value {count, names, columns} with
      // typed arrays for the numbers. Read-only. The client table of
      // /map-client scans these columns rather than the GeoJSON objects.
      featureTiles: null,
      // Set by the server (LiveSlice.patch); the loader waits for it.
      featuresVersion: null,
      // The loader's status(): {total, loaded, loading, errors, ...}.
      featuresStatus: null,
    },
    actions: {
      select: (state, id) => (state.selectedId === id ? undefined : { selectedId: id }),
      setViewport: (state, bbox) => (sameBbox(state.viewport, bbox) ? undefined : { viewport: bbox }),
      toggleLayer: (state, name) =>
        name in state.layers ? { layers: { ...state.layers, [name]: !state.layers[name] } } : undefined,
    },
    ...(persist ? { persist: { keys: ["featuresVersion"], version: 1, ...(storage ? { storage } : {}) } } : {}),
  });
}

const tileFeatureLists = new WeakMap();

// The GeoJSON point features of a decoded tile ({count, columns}, see
// Demo.Features.tile_schema/0), built once per tile: the loader publishes
// every partial result, and only the new tiles need converting.
export function tileFeatures(tile) {
  let features = tileFeatureLists.get(tile);
  if (features) return features;

  const { count, columns } = tile;
  const { id, lon, lat, category, city, value } = columns;
  features = new Array(count);
  for (let i = 0; i < count; i++) {
    features[i] = {
      type: "Feature",
      id: id[i],
      geometry: { type: "Point", coordinates: [lon[i], lat[i]] },
      properties: { name: `${city[i]} #${id[i]}`, category: category[i], city: city[i], value: value[i] },
    };
  }
  tileFeatureLists.set(tile, features);
  return features;
}

// The chunk loader's `combine`: one FeatureCollection of the loaded tiles.
export function toFeatureCollection(tiles) {
  return { type: "FeatureCollection", features: tiles.flatMap(tileFeatures) };
}

const indexes = new WeakMap();

// Finds a feature by id in a FeatureCollection. The id index is built once per
// collection object, since a selection change should not scan every feature.
export function findFeature(collection, id) {
  if (id === null || id === undefined || !collection?.features) return undefined;

  let index = indexes.get(collection);
  if (!index) {
    index = new Map(collection.features.map((feature) => [feature.id, feature]));
    indexes.set(collection, index);
  }
  return index.get(id);
}

function sameBbox(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, i) => value === b[i]);
}
