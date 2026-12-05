// Plain LiveView hooks that read and change the `map` store directly. None of
// them pushes an event: selection and layer visibility never leave the browser.
import { getStore } from "live_slice";
import { findFeature } from "./map_store.js";

// Renders the selected feature's properties from the client store.
// The element is under phx-update="ignore", so this hook owns its content.
export const DetailPanelHook = {
  mounted() {
    const store = getStore("map");
    const render = () => renderDetails(this.el, store.getState());

    this.unsubscribers = [
      store.subscribe((state) => state.selectedId, render),
      store.subscribe((state) => state.features, render),
    ];
    render();
  },
  destroyed() {
    for (const unsubscribe of this.unsubscribers ?? []) unsubscribe();
  },
};

// Selects the feature of a clicked table row. The listener is delegated to the
// table, so rows added or replaced by LiveView patches need no wiring.
export const FeatureTableHook = {
  mounted() {
    this.onClick = (event) => {
      const row = event.target.closest?.("[data-feature-id]");
      if (row && this.el.contains(row)) getStore("map").actions.select(Number(row.dataset.featureId));
    };
    this.el.addEventListener("click", this.onClick);
  },
  destroyed() {
    this.el.removeEventListener("click", this.onClick);
  },
};

// Keeps the layer checkboxes and the store's `layers` in sync. The store is
// the source of truth: the checkboxes are re-synced from it after every change.
export const LayerTogglesHook = {
  mounted() {
    const store = getStore("map");
    const sync = (layers) => {
      for (const input of this.el.querySelectorAll("input[type=checkbox][name]")) {
        if (input.name in layers) input.checked = layers[input.name];
      }
    };

    this.onChange = (event) => {
      if (event.target.matches?.("input[type=checkbox][name]")) store.actions.toggleLayer(event.target.name);
    };
    this.el.addEventListener("change", this.onChange);
    this.unsubscribe = store.subscribe((state) => state.layers, sync);
    sync(store.getState().layers);
  },
  destroyed() {
    this.el.removeEventListener("change", this.onChange);
    this.unsubscribe?.();
  },
};

// Shows the tile loader's status (the `featuresStatus` key) in the
// `[data-status]` children of its element.
export const LoaderStatusHook = {
  mounted() {
    const store = getStore("map");
    const render = (status) => {
      const values = {
        loaded: status ? `${status.loaded} of ${status.total}` : "-",
        fromCache: status?.fromCache ?? 0,
        fromNetwork: status?.fromNetwork ?? 0,
        failed: status?.errors.length ?? 0,
      };
      for (const el of this.el.querySelectorAll("[data-status]")) {
        el.textContent = String(values[el.dataset.status] ?? "");
      }
    };

    this.unsubscribe = store.subscribe((state) => state.featuresStatus, render);
    render(store.getState().featuresStatus);
  },
  destroyed() {
    this.unsubscribe?.();
  },
};

function renderDetails(el, { selectedId, features }) {
  const document = el.ownerDocument;
  const paragraph = (text) =>
    Object.assign(document.createElement("p"), { textContent: text, className: "text-base-content/65" });

  if (selectedId === null) {
    el.replaceChildren(paragraph("Nothing selected. Click a point on the map or a row in the table."));
    return;
  }

  const feature = findFeature(features, selectedId);
  if (!feature) {
    el.replaceChildren(paragraph(`Feature ${selectedId} is not in the loaded data yet.`));
    return;
  }

  const [lon, lat] = feature.geometry?.coordinates ?? [];
  const rows = [
    ["Id", feature.id],
    ["Name", feature.properties?.name],
    ["Category", feature.properties?.category],
    ["Value", feature.properties?.value],
    // Tiles carry float32 coordinates: shown to 5 decimals, about a metre.
    ["Longitude", round5(lon)],
    ["Latitude", round5(lat)],
  ];

  const list = document.createElement("dl");
  list.className = "readout";
  for (const [label, value] of rows) {
    const term = Object.assign(document.createElement("dt"), { textContent: label });
    const description = Object.assign(document.createElement("dd"), { textContent: String(value ?? "") });
    list.append(term, description);
  }
  el.replaceChildren(list);
}

function round5(value) {
  return typeof value === "number" ? Math.round(value * 1e5) / 1e5 : value;
}
