// The feature table of /map-client, computed in the browser. The page shows
// the same table as / (DemoWeb.MapLive), where the server renders the rows
// from the mirrored viewport and layers: here nothing is mirrored, and this
// plain hook, under phx-update="ignore", lists the features of the visible
// layers in view from the decoded tiles the map's chunk loader already put in
// the `map` store (`featureTiles`). A pan, a layer toggle or a selection sends
// nothing over the websocket.
import { getStore } from "live_slice";
import { CATEGORIES } from "./map_store.js";

// DemoWeb.MapLive's @max_rows: both tables list at most this many rows.
export const MAX_ROWS = 50;

// The classes of the selected row, as the server table's data-store-class.
const SELECTED_CLASSES = ["bg-primary/15", "font-semibold"];

const EMPTY_ROWS = {
  "no-layers": "Turn a layer on to list its features.",
  empty: "Pan or zoom the map to bring features into view.",
};

/**
 * The rows of the table for a state of the `map` store, in one pass over the
 * typed-array columns of the loaded tiles (`featureTiles`, which the loader
 * publishes; null until it has published any).
 *
 * Matches Demo.Features.window/3: the features inside the viewport, edges
 * included, whose category layer is not turned off (`false`), the first
 * `limit` of them in id order, and how many there are. The tiles are disjoint
 * ranges of ids (the dataset is sorted by quadkey), so scanning them by their
 * first id visits the points in id order, whatever order the loader published
 * them in. Tiles carry float32 coordinates while the server compares float64
 * ones, so the bbox is rounded to float32 too: a point on an edge is listed
 * as it is on the server. (Two 5-decimal longitudes beyond ±128° can share a
 * float32, so a point there within 0.00002° of an edge may still differ.)
 * Only the loaded tiles are counted: while some are still loading, the total
 * is lower than the server's. No object is built per point, only the rows
 * listed.
 *
 * @param {{viewport: number[] | null, layers: object, featureTiles: {keys: string[], values: object[]} | null}} state
 * @param {{limit?: number}} [options]
 * @returns {{status: "no-viewport" | "no-layers" | "no-data" | "empty" | "rows",
 *   rows: {id: number, name: string, category: string, value: number}[],
 *   total: number | null, points: number, tiles: number}}
 *   `points` and `tiles` count what is loaded, which is what a scan reads.
 */
export function computeTable({ viewport, layers, featureTiles }, { limit = MAX_ROWS } = {}) {
  const tiles = featureTiles?.values ?? [];
  let points = 0;
  for (const tile of tiles) points += tile.count;
  const result = (status, rows = [], total = 0) => ({ status, rows, total, points, tiles: tiles.length });

  if (!Array.isArray(viewport) || viewport.length !== 4) return result("no-viewport", [], null);
  if (CATEGORIES.every((category) => layers?.[category] === false)) return result("no-layers");
  if (!featureTiles) return result("no-data");

  const [w, s, e, n] = viewport.map(Math.fround);
  const filterLayers = Object.values(layers ?? {}).includes(false);
  const ordered = tiles.filter((tile) => tile.count > 0).sort((a, b) => a.columns.id[0] - b.columns.id[0]);

  // Where the listed rows are: tile and index, until the scan is over.
  const rowTiles = new Uint32Array(limit);
  const rowIndexes = new Uint32Array(limit);
  let total = 0;

  for (let t = 0; t < ordered.length; t++) {
    const { count, columns } = ordered[t];
    const { lon, lat, category } = columns;
    for (let i = 0; i < count; i++) {
      const x = lon[i];
      const y = lat[i];
      // The server's test, written the same way, so that NaN matches nothing.
      if (x >= w && x <= e && y >= s && y <= n && !(filterLayers && layers[category[i]] === false)) {
        if (total < limit) {
          rowTiles[total] = t;
          rowIndexes[total] = i;
        }
        total++;
      }
    }
  }

  const rows = new Array(Math.min(total, limit));
  for (let r = 0; r < rows.length; r++) {
    const { id, city, category, value } = ordered[rowTiles[r]].columns;
    const i = rowIndexes[r];
    // The name as tileFeatures and the server build it.
    rows[r] = { id: id[i], name: `${city[i]} #${id[i]}`, category: category[i], value: value[i] };
  }

  return result(total === 0 ? "empty" : "rows", rows, total);
}

/**
 * The table hook. Its element holds `[data-role=summary]`, `[data-role=timing]`
 * and a `tbody[data-role=rows]`, rendered by the server once and owned by the
 * hook from then on.
 *
 * @param {{schedule?: (callback: () => void) => (() => void) | void, now?: () => number,
 *   limit?: number}} [options]
 *   `schedule` runs a recompute later, at most one at a time (the next animation frame by
 *   default) and may return a function that cancels it; `now` is the clock of the timing line.
 */
export function createClientTableHook({ schedule = nextFrame, now = () => performance.now(), limit = MAX_ROWS } = {}) {
  return {
    mounted() {
      this.table = mountTable(this.el, { schedule, now, limit });
    },
    destroyed() {
      this.table?.destroy();
    },
  };
}

export const ClientTableHook = createClientTableHook();

function mountTable(el, { schedule, now, limit }) {
  const store = getStore("map");
  const document = el.ownerDocument;
  const summary = el.querySelector("[data-role=summary]");
  const timing = el.querySelector("[data-role=timing]");
  const body = el.querySelector("[data-role=rows]");

  let rowsById = new Map();
  let scheduled = false;
  let cancelScheduled;
  let recomputes = 0;
  let destroyed = false;

  const recompute = () => {
    const start = now();
    const state = store.getState();
    const table = computeTable(state, { limit });
    draw(table, state);
    const elapsed = now() - start;

    recomputes++;
    const tiles = `${table.tiles} tile${table.tiles === 1 ? "" : "s"}`;
    timing.textContent = `Table computed in ${elapsed.toFixed(1)} ms from ${table.points.toLocaleString("en-US")} loaded points in ${tiles}.`;
    timing.dataset.recomputes = String(recomputes);
  };

  const draw = (table, { selectedId, featuresStatus }) => {
    summary.textContent = summaryText(table, featuresStatus);
    rowsById = new Map();
    const children = [];
    for (const row of table.rows) {
      const tr = rowElement(document, row, row.id === selectedId);
      rowsById.set(row.id, tr);
      children.push(tr);
    }
    if (EMPTY_ROWS[table.status]) children.push(emptyRow(document, EMPTY_ROWS[table.status]));
    body.replaceChildren(...children);
  };

  // Coalesces the changes of a frame into one recompute.
  const invalidate = () => {
    if (scheduled || destroyed) return;
    scheduled = true;
    cancelScheduled = schedule(() => {
      if (!scheduled || destroyed) return;
      scheduled = false;
      recompute();
    });
  };

  // A selection only moves the highlight: the rows stay as they are.
  const highlight = (selectedId) => {
    for (const [id, tr] of rowsById) setSelected(tr, id === selectedId);
  };

  const onClick = (event) => {
    const tr = event.target.closest?.("tr[data-feature-id]");
    if (tr && body.contains(tr)) store.actions.select(Number(tr.dataset.featureId));
  };

  el.addEventListener("click", onClick);
  const unsubscribers = [
    store.subscribe((state) => state.viewport, invalidate),
    store.subscribe((state) => state.layers, invalidate),
    store.subscribe((state) => state.featureTiles, invalidate),
    store.subscribe((state) => state.featuresStatus, invalidate),
    store.subscribe((state) => state.selectedId, highlight),
  ];
  // At once: the store may already hold everything (a live navigation from
  // /, or LiveView's instance replacing the offline mount's).
  recompute();

  return {
    destroy() {
      destroyed = true;
      scheduled = false;
      if (typeof cancelScheduled === "function") cancelScheduled();
      el.removeEventListener("click", onClick);
      for (const unsubscribe of unsubscribers) unsubscribe();
    },
  };
}

// The same sentences as the server table's summary, plus the tiles still loading.
function summaryText(table, status) {
  const loading = status?.loading > 0 ? ` ${status.loaded} of ${status.total} tiles loaded so far.` : "";

  switch (table.status) {
    case "no-viewport":
      return "Waiting for the map viewport.";
    case "no-layers":
      return "No layer is visible.";
    case "no-data":
      return `Waiting for the tiles of this view.${loading}`;
    case "empty":
      return `No features of the visible layers in view.${loading}`;
    default:
      return `Showing ${table.rows.length} of ${table.total} features in view. Click a row or a point to select it.${loading}`;
  }
}

// Text content only: the values come from the network.
function rowElement(document, row, selected) {
  const tr = document.createElement("tr");
  tr.dataset.featureId = String(row.id);
  tr.className = "hover:bg-base-200";
  setSelected(tr, selected);
  for (const value of [row.id, row.name, row.category, row.value]) {
    const td = document.createElement("td");
    td.textContent = String(value);
    tr.append(td);
  }
  return tr;
}

function emptyRow(document, text) {
  const tr = document.createElement("tr");
  tr.dataset.role = "empty";
  const td = document.createElement("td");
  td.colSpan = 4;
  td.className = "py-6 text-center text-base-content/65";
  td.textContent = text;
  tr.append(td);
  return tr;
}

function setSelected(tr, selected) {
  for (const name of SELECTED_CLASSES) tr.classList.toggle(name, selected);
}

function nextFrame(callback) {
  if (typeof globalThis.requestAnimationFrame !== "function") {
    const timer = setTimeout(callback, 16);
    return () => clearTimeout(timer);
  }
  const frame = globalThis.requestAnimationFrame(callback);
  return () => globalThis.cancelAnimationFrame(frame);
}
