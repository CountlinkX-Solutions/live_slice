// The /maplibrex page (DemoWeb.PlacesLive): a map rendered by the maplibrex
// components and a server-rendered table, sharing the `map:places-map` store.
//
// The store belongs to the page: the PlacesMap hook creates it when it mounts
// and removes it when it goes. Its element comes before the bridge in the
// template, so the store exists when the bridge mounts. The map is reached
// through maplibrex's `followMap` only, and only its feature state and its
// canvas cursor are touched: the layer's paint and data come from assigns.
import { ensureStore, getStore, removeStore } from "live_slice";
import { bindMap } from "live_slice/maplibre";

export const MAP_ID = "places-map";
export const STORE = `map:${MAP_ID}`;
// maplibrex names the source of <.geojson_layer id="places-layer"> "<id>-source".
const LAYER_ID = "places-layer";
const SOURCE_ID = `${LAYER_ID}-source`;

/**
 * @param {{followMap: (mapId: string, attach: Function) => () => void}} options
 *   maplibrex's `followMap` (exported from maplibrex 0.4.0), injected so the
 *   hook can be tested without maplibrex and MapLibre.
 */
export function createPlacesMapHook({ followMap }) {
  return {
    mounted() {
      const store = ensureStore(STORE, { state: { viewport: null, selectedId: null, hoveredId: null } });
      const features = { sources: [SOURCE_ID], layers: [LAYER_ID] };

      // From one map instance to the next: maplibrex creates a new map when
      // the <.map> element is rendered again. bindMap's cleanup takes the
      // `mapRemoved` flag that followMap passes.
      this.stopFollowing = followMap(MAP_ID, (map) =>
        bindMap(store, map, {
          viewport: {},
          // The layer asks maplibrex for no feature event, so maplibrex sets
          // no cursor over it: the binding shows that a click selects.
          selection: { ...features, clearOnMiss: true, cursor: "pointer" },
          hover: features,
        }),
      );
    },
    destroyed() {
      this.stopFollowing?.();
      removeStore(STORE);
    },
  };
}

// Selects the place of a clicked row. The listener is delegated to the
// table, so rows added or replaced by LiveView patches need no wiring.
export const PlacesTableHook = {
  mounted() {
    this.onClick = (event) => {
      const row = event.target.closest?.("[data-place-id]");
      if (row && this.el.contains(row)) getStore(STORE)?.setState({ selectedId: Number(row.dataset.placeId) });
    };
    this.el.addEventListener("click", this.onClick);
  },
  destroyed() {
    this.el.removeEventListener("click", this.onClick);
  },
};
