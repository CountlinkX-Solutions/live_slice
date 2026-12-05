// The MapLibre map, as a plain LiveView hook on an element under
// phx-update="ignore". It adds its own source and layers; `bindMap` from
// live_slice/maplibre writes the viewport and clicked features to the `map`
// store and marks the selection with feature state, and the hook follows the
// loaded features and layer visibility itself. The features of the viewport
// come by tiles, in the binary columnar format, from a chunk loader of
// live_slice/data that keeps them in IndexedDB. None of that goes through the
// server except the mirrored viewport.
import { getStore } from "live_slice";
import { columnsDecoder, createChunkLoader } from "live_slice/data";
import { bindMap, tileChunks } from "live_slice/maplibre";
import { CATEGORIES, toFeatureCollection } from "./map_store.js";

export const STYLE_URL = "https://demotiles.maplibre.org/style.json";

// Used when the basemap style cannot be fetched: the points still render.
export const FALLBACK_STYLE = {
  version: 8,
  sources: {},
  layers: [{ id: "background", type: "background", paint: { "background-color": "#dbe4ee" } }],
};

// GET /api/features/tile/:z/:x/:y (DemoWeb.FeatureController.tile/2).
export const TILE_URL = "/api/features/tile";

const SOURCE_ID = "features";
const COLORS = { sensor: "#2563eb", camera: "#dc2626", beacon: "#16a34a" };
const SELECTED = ["boolean", ["feature-state", "selected"], false];
const layerId = (category) => `features-${category}`;
const LAYER_IDS = CATEGORIES.map(layerId);

/**
 * The chunk loader of the map's features: the tiles that the viewport
 * `{bounds, zoom}` touches, at the map's zoom rounded down (1 to 12, lower
 * when the view needs more than 24 tiles), decoded from the binary columnar
 * format and joined into one FeatureCollection under `features`, which keeps
 * the points shown while a view that shares no tile with the last one loads.
 * The decoded tiles themselves go to `featureTiles` in the same store
 * updates, for the client table. It follows `featuresVersion`, which the
 * server patches, and loads nothing before.
 *
 * @param {object} store the `map` store
 * @param {object} [options] more options of createChunkLoader: `cache`, `fetch`, ...
 */
export function createFeatureLoader(store, options = {}) {
  return createChunkLoader({
    store,
    key: "features",
    // The decoded tiles, for code that scans their columns (client_table.js).
    chunksKey: "featureTiles",
    statusKey: "featuresStatus",
    versionKey: "featuresVersion",
    chunksFor: tileChunks({ zoomFor: (query) => query.zoom, minZoom: 1, maxZoom: 12, maxTiles: 24 }),
    url: (tile, version) => `${TILE_URL}/${tile}?v=${version}`,
    decode: columnsDecoder,
    combine: toFeatureCollection,
    maxChunks: 96,
    // Crossing a zoom level shares no tile with the previous view: the points
    // shown stay until the first tile of the new zoom arrives.
    keepPrevious: true,
    name: "features",
    ...options,
  });
}

/**
 * @param {{maplibregl: {Map: Function}, styleUrl?: string, fetch?: typeof fetch, styleTimeout?: number,
 *   loader?: object}} options
 *   `maplibregl` is injected so the hook can be tested without WebGL. `fetch` loads the style;
 *   `loader` holds more options of the tile loader (see createFeatureLoader), such as its `cache`
 *   and `fetch`.
 */
export function createMapHook({
  maplibregl,
  styleUrl = STYLE_URL,
  fetch = (...args) => globalThis.fetch(...args),
  styleTimeout = 5000,
  loader = {},
}) {
  return {
    mounted() {
      this.mapView = mountMap(this.el, { maplibregl, styleUrl, fetch, styleTimeout, loader });
    },
    destroyed() {
      this.mapView?.destroy();
    },
  };
}

// Rounds to 5 decimals (about a metre) and clamps to valid degrees, which
// keeps the mirrored payload small and within what the server accepts. Only
// for the mirrored copy: the tile loader takes the bounds as they are.
export function toBbox(bounds) {
  const round = (value) => Math.round(value * 1e5) / 1e5;
  const clamp = (value, limit) => Math.min(limit, Math.max(-limit, value));

  return [
    clamp(round(bounds.getWest()), 180),
    clamp(round(bounds.getSouth()), 90),
    clamp(round(bounds.getEast()), 180),
    clamp(round(bounds.getNorth()), 90),
  ];
}

function mountMap(el, { maplibregl, styleUrl, fetch, styleTimeout, loader }) {
  const store = getStore("map");
  const cleanups = [];
  let destroyed = false;

  const ready = loadStyle(styleUrl, fetch, styleTimeout).then((style) => {
    if (destroyed) return;

    // The store outlives the hook: after a live navigation back to the page,
    // or when LiveView's instance replaces the one of the offline mount, the
    // map starts where the last one was.
    const viewport = store.getState().viewport;
    const camera = viewport ? { bounds: viewport } : { center: [5, 46], zoom: 3.5 };

    let map;
    try {
      map = new maplibregl.Map({ container: el, style, ...camera });
    } catch (error) {
      console.error("demo: the map could not start", error);
      showMessage(el, `The map could not start (${error.message}). The table and the panel still work.`);
      return;
    }

    cleanups.push(() => map.remove());
    // Failed tiles or glyphs are reported here and leave the rest of the map working.
    map.on("error", (event) => console.warn("demo: map error", event.error ?? event));
    map.once("load", () => {
      if (!destroyed) wireMap(map, store, cleanups, loader);
    });
  });

  return {
    ready,
    destroy() {
      destroyed = true;
      for (const cleanup of cleanups.splice(0).reverse()) cleanup();
    },
  };
}

function wireMap(map, store, cleanups, loaderOptions) {
  const state = store.getState();

  map.addSource(SOURCE_ID, { type: "geojson", data: state.features });
  for (const category of CATEGORIES) {
    map.addLayer({
      id: layerId(category),
      type: "circle",
      source: SOURCE_ID,
      filter: ["==", ["get", "category"], category],
      layout: { visibility: visibility(state.layers[category]) },
      paint: {
        "circle-color": COLORS[category],
        "circle-radius": ["case", SELECTED, 8, 3.5],
        "circle-stroke-color": "#111827",
        "circle-stroke-width": ["case", SELECTED, 2, 0.5],
      },
    });
    map.on("mouseenter", layerId(category), () => (map.getCanvas().style.cursor = "pointer"));
    map.on("mouseleave", layerId(category), () => (map.getCanvas().style.cursor = ""));
  }

  cleanups.push(
    bindMap(store, map, {
      // Written once now, since moveend does not fire for the initial camera.
      viewport: { read: (m) => toBbox(m.getBounds()) },
      // setData keeps the feature state: the selection stays marked when the
      // tiles replace the data.
      selection: { sources: [SOURCE_ID], layers: LAYER_IDS, clearOnMiss: true },
    }),
    store.subscribe(
      (s) => s.features,
      (features) => map.getSource(SOURCE_ID).setData(features),
    ),
    store.subscribe(
      (s) => s.layers,
      (layers) => {
        for (const category of CATEGORIES) {
          map.setLayoutProperty(layerId(category), "visibility", visibility(layers[category]));
        }
      },
    ),
  );

  // The tiles follow the map's own bounds, not the mirrored viewport: across
  // the antimeridian MapLibre reports longitudes past ±180, the other side of
  // the view, which the clamped copy loses.
  const loader = createFeatureLoader(store, loaderOptions);
  const query = () => ({ bounds: rawBbox(map.getBounds()), zoom: map.getZoom() });
  const onMoveEnd = () => loader.setQuery(query());
  map.on("moveend", onMoveEnd);
  cleanups.push(
    () => loader.destroy(),
    () => map.off("moveend", onMoveEnd),
  );
  loader.setQuery(query());
}

function rawBbox(bounds) {
  return [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()];
}

async function loadStyle(url, fetch, timeout) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } catch (error) {
    console.warn(`demo: could not load the basemap style from ${url}; using a plain background`, error);
    return FALLBACK_STYLE;
  }
}

function visibility(visible) {
  return visible === false ? "none" : "visible";
}

function showMessage(el, text) {
  const message = el.ownerDocument.createElement("p");
  message.className = "p-4 text-sm";
  message.textContent = text;
  el.replaceChildren(message);
}
