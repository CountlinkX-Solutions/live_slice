/**
 * An optional binding between a live_slice store and a MapLibre GL JS map,
 * imported as `live_slice/maplibre`. It imports nothing: the map is passed in
 * and used through its public API only (`on`, `off`, `getSource`,
 * `getLayer`, `setFeatureState`, `removeFeatureState`,
 * `queryRenderedFeatures`, `listImages`, `getCanvas`, the camera getters and
 * `jumpTo`), as in maplibre-gl 5 and 6.
 *
 *   import { bindMap } from "live_slice/maplibre";
 *
 *   const unbind = bindMap(store, map, {
 *     viewport: {},
 *     selection: { sources: ["places"], layers: ["places-layer"], clearOnMiss: true, cursor: "pointer" },
 *     hover: { sources: ["places"], layers: ["places-layer"] },
 *   });
 *
 * - viewport: the map writes its camera to a store key once per `moveend`
 *   (and once when bound), as plain JSON, so the bridge's content-equality
 *   guard can tell a real move from a copy. With `apply`, a value written to
 *   the key by anyone else, or already there when bound, moves the map; the
 *   map's own reports are never applied back.
 * - selection and hover: a store key holds a feature id. A click (selection)
 *   or the pointer (hover) on one of `layers` writes the id of the feature
 *   there; a change of the key marks that feature with feature state
 *   (`{selected: true}`, `{hover: true}`) in every listed source and unmarks
 *   the previous one. Paint the layers with the `feature-state` expression.
 *   Features need stable ids: a top-level `id` or the source's `promoteId`.
 *   With `cursor`, the map's canvas shows that CSS cursor while the pointer
 *   is over a feature of `layers`, and the cursor it had before once it is
 *   not.
 * - re-applying: feature state belongs to a source object. New data
 *   (`setData`) keeps it; a source added again starts without it, which
 *   happens to a component's source on every style change, diffed or rebuilt,
 *   when the component replaces its source, and on a new map (maplibrex
 *   `guides/javascript-api.md`, "Feature state"). As that guide's recipe
 *   does, the binding remembers the source object it marked and marks again
 *   each new one, on `sourcedata` of a listed source and on `styledata` and
 *   `style.load`. Only feature state is touched: never paint, layout,
 *   filters or data.
 *
 * The map may be bound before its style or its sources exist: feature state
 * goes on once the source is there, and pointer queries skip layers that do
 * not exist yet.
 *
 * With maplibrex (`<.map id=...>`), follow its map from one map instance to
 * the next with maplibrex's own `followMap`, exported from maplibrex 0.4.0;
 * `bindMap`'s cleanup takes the `mapRemoved` flag it passes:
 *
 *   import { followMap } from "maplibrex";
 *
 *   const stop = followMap("places-map", (map) => bindMap(store, map, options));
 *
 * `tileChunks(options)` is a `chunksFor` for the chunk loader of
 * `live_slice/data`: it maps a viewport's bounding box to the `z/x/y` keys of
 * the Web Mercator tiles it touches, so a map loads its data by tiles.
 */
import { jsonEqual } from "./json_equal.js";

const SELECTION = { key: "selectedId", state: "selected" };
const HOVER = { key: "hoveredId", state: "hover" };
const STYLE_EVENTS = ["styledata", "style.load"];

/**
 * Binds `store` and `map`, as described above.
 *
 * @param {{getState: Function, setState: Function, subscribe: Function}} store a live_slice store
 * @param {object} map a MapLibre GL JS `Map`, or anything with the same API
 * @param {{
 *   viewport?: {key?: string, events?: string[], read?: (map: object) => any, initial?: boolean,
 *     apply?: boolean | ((map: object, value: any) => void)},
 *   selection?: {key?: string, sources: Array<string | {source: string, sourceLayer?: string}>,
 *     layers?: string[], state?: string, clearOnMiss?: boolean, cursor?: string},
 *   hover?: {key?: string, sources: Array<string | {source: string, sourceLayer?: string}>,
 *     layers?: string[], state?: string, cursor?: string},
 *   ownSources?: string[] | ((map: object) => string[]),
 *   onStyleChange?: (map: object) => void,
 * }} [options]
 *   `viewport`: `key` defaults to `"viewport"`, `events` to `["moveend"]`, and `read(map)` to
 *   `{center: [lng, lat], zoom, bearing, pitch, bounds: [west, south, east, north]}`; it must
 *   return plain JSON. `initial: false` skips the write when bound. `apply: true` moves the map
 *   with `jumpTo` to the `center`, `zoom`, `bearing` and `pitch` of a value written from
 *   outside, and of a value the key already holds when bound (before the map reports its own);
 *   a function `apply(map, value)` moves it any other way.
 *   `selection` and `hover`: `key` defaults to `"selectedId"` and `"hoveredId"`, `state` to
 *   `"selected"` and `"hover"`. `sources` are source ids or `{source, sourceLayer}` (vector
 *   sources need their source layer). Without `layers`, the map does not write the key. A click
 *   that hits no feature leaves the selection alone unless `clearOnMiss` is true; the hover is
 *   cleared when the pointer is over no feature or leaves the map (`mouseout`). `cursor` (a CSS
 *   cursor such as `"pointer"`, which needs `layers`) is set as the canvas's inline cursor
 *   (`map.getCanvas().style.cursor`) while the pointer is over a feature with an id of `layers`,
 *   and the previous one is put back when it is not, when it leaves the map and on `unbind`,
 *   unless someone else changed the cursor meanwhile. Hover and selection over the same layers
 *   share one query per pointer move.
 *   `onStyleChange(map)` is called after a style change, diffed or rebuilt, dropped a source that
 *   was on the map (one of `ownSources`, by default the selection and hover sources), once the
 *   new style accepts sources and layers: add your own sources and layers there again, since
 *   every style change drops them. The marks are re-applied right after it. A watched source
 *   that is gone at a style event is taken for a style change, since maplibre-gl 5 fires no
 *   `style.load` after a diffed one: when the app removes a watched source on purpose, give
 *   `ownSources` as a function `(map) => ids`, asked at each style event for the sources the
 *   app keeps on the map now; a source it no longer returns is not watched.
 * @returns {(mapRemoved?: boolean) => void} `unbind`: removes every listener and subscription
 *   and unmarks the features the binding marked and puts the cursor back, unless `mapRemoved`
 *   is true. Idempotent, and
 *   harmless on a map that was removed already. The store's state stays as it is.
 */
export function bindMap(store, map, options = {}) {
  if (!["getState", "setState", "subscribe"].every((name) => typeof store?.[name] === "function")) {
    throw new TypeError("live_slice: bindMap needs a store (getState, setState, subscribe)");
  }
  if (typeof map?.on !== "function" || typeof map.off !== "function") {
    throw new TypeError("live_slice: bindMap needs a MapLibre map (on, off)");
  }

  const viewport = options.viewport && viewportOptions(options.viewport);
  const followers = [];
  if (options.selection) followers.push(featureOptions("selection", options.selection, SELECTION));
  if (options.hover) followers.push(featureOptions("hover", options.hover, HOVER));
  const { onStyleChange, ownSources } = options;
  if (onStyleChange !== undefined && typeof onStyleChange !== "function") {
    throw new TypeError("live_slice: bindMap onStyleChange must be a function");
  }
  if (ownSources !== undefined && typeof ownSources !== "function" && !isStringList(ownSources)) {
    throw new TypeError("live_slice: bindMap ownSources must be an array of source ids, or a function returning one");
  }

  const listeners = [];
  const unsubscribers = [];
  let bound = true;

  const on = (event, handler) => {
    map.on(event, handler);
    listeners.push([event, handler]);
  };

  const write = (key, value) => {
    if (!jsonEqual(store.getState()[key], value)) store.setState({ [key]: value });
  };

  // viewport

  if (viewport) {
    const { key, events, read, initial, apply } = viewport;
    // What the map reported last: a value equal to it is the map's own and
    // is never applied back.
    let reported;

    const report = () => {
      let value;
      try {
        value = read(map);
      } catch (error) {
        console.error(`live_slice: could not read the viewport of the map for "${key}"`, error);
        return;
      }
      reported = value;
      write(key, value);
    };

    for (const event of events) on(event, report);

    if (apply) {
      const move = apply === true ? (value) => map.jumpTo(camera(value)) : (value) => apply(map, value);
      const follow = (value) => {
        if (value === null || value === undefined || jsonEqual(value, reported)) return;
        try {
          move(value);
        } catch (error) {
          console.error(`live_slice: could not move the map to "${key}"`, error);
        }
      };
      unsubscribers.push(store.subscribe((state) => state[key], follow, { equals: jsonEqual }));
      // A value already there (a deep link, a server patch, the last map's
      // camera) moves the map before the map reports its own.
      follow(store.getState()[key]);
    }
    if (initial) report();
  }

  // selection and hover: feature state

  const sourceOf = (id) => {
    try {
      return map.getSource(id);
    } catch {
      return undefined;
    }
  };

  // Per listed source id, the source object whose marks are all set. A new
  // object (a source added again) has none: see `refresh`.
  const markedOn = new Map();

  // A source that does not exist yet, or a style that is not loaded (the
  // feature state calls then throw), is not an error: the source is
  // forgotten, so the mark goes on with the next style or source event.
  const mark = ({ source, sourceLayer }, id, state) => {
    if (!isFeatureId(id) || !sourceOf(source)) return;
    try {
      map.setFeatureState(featureTarget(source, sourceLayer, id), { [state]: true });
    } catch {
      markedOn.delete(source);
    }
  };

  const unmark = ({ source, sourceLayer }, id, state) => {
    if (!isFeatureId(id) || !sourceOf(source)) return;
    try {
      map.removeFeatureState(featureTarget(source, sourceLayer, id), state);
    } catch {
      // The style is not loaded or gone: so is the mark.
    }
  };

  const marked = followers.map((follower) => {
    const { key, sources, state } = follower;
    // The id marked on the map, or null.
    let current = null;

    const follow = (id) => {
      const next = isFeatureId(id) ? id : null;
      if (Object.is(next, current)) return;
      for (const source of sources) unmark(source, current, state);
      current = next;
      for (const source of sources) mark(source, current, state);
    };

    unsubscribers.push(store.subscribe((s) => s[key], follow));
    follow(store.getState()[key]);

    return {
      sources,
      // Marks the current id in `source` (a new source object of that id).
      remark: (sourceId) => {
        for (const source of sources) if (source.source === sourceId) mark(source, current, state);
      },
      clear: () => {
        for (const source of sources) unmark(source, current, state);
        current = null;
      },
    };
  });

  const listed = new Set(followers.flatMap(({ sources }) => sources.map(({ source }) => source)));

  // The marks of every listed source that is a new object since it was last
  // marked, as in the recipe of maplibrex's JavaScript API guide.
  const refresh = () => {
    for (const id of listed) {
      const source = sourceOf(id);
      if (!source) {
        markedOn.delete(id);
        continue;
      }
      if (markedOn.get(id) === source) continue;
      markedOn.set(id, source);
      for (const follower of marked) follower.remark(id);
    }
  };
  refresh();

  // The id of the first feature with an id under `point` in the layers that
  // exist, or null. A query naming a layer the style does not have fires an
  // error event in MapLibre.
  const featureAt = (point, layers) => {
    const existing = typeof map.getLayer === "function" ? layers.filter((id) => map.getLayer(id)) : layers;
    if (existing.length === 0) return null;
    try {
      const hit = map.queryRenderedFeatures(point, { layers: existing }).find((feature) => isFeatureId(feature?.id));
      return hit ? hit.id : null;
    } catch {
      return null;
    }
  };

  for (const { kind, key, layers, clearOnMiss } of followers) {
    if (kind !== "selection" || layers.length === 0) continue;
    on("click", (event) => {
      const id = featureAt(event.point, layers);
      if (id !== null || clearOnMiss) write(key, id);
    });
  }

  // The pointer: the hover, and the cursor over the features of the layers
  // given a `cursor`.
  const pointed = followers.filter(({ kind, layers, cursor }) => layers.length > 0 && (kind === "hover" || cursor));
  const cursor = canvasCursor(map);

  if (pointed.length > 0) {
    on("mousemove", (event) => {
      // One query per list of layers and pointer move.
      const hits = new Map();
      const hitIn = (layers) => {
        const list = layers.join("\n");
        if (!hits.has(list)) hits.set(list, featureAt(event.point, layers));
        return hits.get(list);
      };
      let shown = null;
      for (const follower of pointed) {
        const id = hitIn(follower.layers);
        if (follower.kind === "hover") write(follower.key, id);
        if (shown === null && follower.cursor && id !== null) shown = follower.cursor;
      }
      cursor.show(shown);
    });
    on("mouseout", () => {
      for (const { kind, key } of pointed) if (kind === "hover") write(key, null);
      cursor.show(null);
    });
  }

  // re-applying after style and source changes

  // MapLibre gives no event that tells a style change on every path:
  // maplibre-gl 6 fires `style.load` after a diffed style change too, but
  // maplibre-gl 5 does not (5.15.0 `Style.setState`), and a diff fires the
  // same `sourcedata` and `styledata` as the app's own `removeSource`. So a
  // watched source that was there and is gone at a style event is taken for
  // a style change, and the app tells which sources it keeps on the map now
  // with an `ownSources` function: one it removed on purpose is not watched.
  let reportedOwnSources = false;
  const currentlyWatched = () => {
    if (typeof ownSources !== "function") return ownSources ?? [...listed];
    let ids;
    try {
      ids = ownSources(map);
      if (!isStringList(ids)) throw new TypeError("ownSources() must return an array of source ids");
    } catch (error) {
      if (!reportedOwnSources) console.error("live_slice: bindMap ownSources failed; no source is watched", error);
      reportedOwnSources = true;
      return [];
    }
    return ids;
  };
  let watched = onStyleChange ? currentlyWatched() : [];
  // Watched sources seen on a style that accepted changes: one of them
  // missing later means a style change dropped it.
  const seen = new Set(watched.filter((id) => sourceOf(id)));
  // MapLibre can fire style events synchronously from inside a feature state
  // call or a style change (a render it forces); those are skipped.
  let busy = false;

  // Only style events tell that a style change dropped a source: a source
  // event can come from the middle of one (MapLibre removes a source, then
  // adds the new style's), when it is too early to add sources back.
  const settle = (styleEvent) => {
    if (busy || !bound) return;
    busy = true;
    try {
      if (onStyleChange && styleAccepts(map)) {
        watched = currentlyWatched();
        // A source the app no longer keeps is forgotten: it has to be seen
        // again before its absence counts.
        for (const id of seen) if (!watched.includes(id)) seen.delete(id);
        if (styleEvent) restoreIfLost();
        else noteSeen();
      }
      refresh();
    } finally {
      busy = false;
    }
  };

  const noteSeen = () => {
    for (const id of watched) if (sourceOf(id)) seen.add(id);
  };

  const restoreIfLost = () => {
    const lost = watched.some((id) => seen.has(id) && !sourceOf(id));
    if (lost) {
      seen.clear();
      try {
        onStyleChange(map);
      } catch (error) {
        console.error("live_slice: onStyleChange threw", error);
      }
    }
    noteSeen();
  };

  if (followers.length > 0 || onStyleChange) {
    for (const event of STYLE_EVENTS) on(event, () => settle(true));
    on("sourcedata", (event) => {
      if (listed.has(event?.sourceId) || watched.includes(event?.sourceId)) settle(false);
    });
  }

  return function unbind(mapRemoved = false) {
    if (!bound) return;
    bound = false;
    for (const unsubscribe of unsubscribers) unsubscribe();
    for (const [event, handler] of listeners) {
      try {
        map.off(event, handler);
      } catch {
        // A map that is gone has no listeners to remove.
      }
    }
    if (mapRemoved !== true) {
      for (const follower of marked) follower.clear();
      cursor.show(null);
    }
  };
}

// Sets the inline cursor of the map's canvas (`show(cursor)`) and puts back
// the one it replaced (`show(null)`), unless someone else changed it
// meanwhile. A map without a canvas is left alone.
function canvasCursor(map) {
  // The cursor set here, or null, and the one it replaced.
  let shown = null;
  let replaced = "";

  const style = () => {
    try {
      return typeof map.getCanvas === "function" ? map.getCanvas()?.style : undefined;
    } catch {
      return undefined;
    }
  };

  return {
    show(cursor) {
      if (cursor === shown) return;
      const css = style();
      if (!css) return;
      if (cursor !== null) {
        if (shown === null) replaced = css.cursor;
        css.cursor = cursor;
      } else if (css.cursor === shown) {
        css.cursor = replaced;
      }
      shown = cursor;
    },
  };
}

function viewportOptions({
  key = "viewport",
  events = ["moveend"],
  read = readViewport,
  initial = true,
  apply = false,
} = {}) {
  const invalid = (problem) => new TypeError(`live_slice: bindMap viewport.${problem}`);
  if (typeof key !== "string" || key === "") throw invalid("key must be a non-empty string");
  if (!isStringList(events)) throw invalid("events must be an array of event names");
  if (typeof read !== "function") throw invalid("read must be a function");
  if (typeof apply !== "boolean" && typeof apply !== "function") throw invalid("apply must be a boolean or a function");
  return { key, events, read, initial: initial !== false, apply };
}

function featureOptions(kind, options, defaults) {
  const invalid = (problem) => new TypeError(`live_slice: bindMap ${kind} ${problem}`);
  if (typeof options !== "object" || options === null) throw invalid("must be an object");

  const { key = defaults.key, state = defaults.state, sources, layers = [], clearOnMiss = false, cursor } = options;
  if (typeof key !== "string" || key === "") throw invalid("key must be a non-empty string");
  if (typeof state !== "string" || state === "") throw invalid("state must be a non-empty string");
  if (!isStringList(layers)) throw invalid("layers must be an array of layer ids");
  if (cursor !== undefined && (typeof cursor !== "string" || cursor === "")) {
    throw invalid("cursor must be a CSS cursor, such as \"pointer\"");
  }
  if (cursor !== undefined && layers.length === 0) throw invalid("cursor needs layers");
  if (!Array.isArray(sources) || sources.length === 0) {
    throw invalid("needs sources: source ids or {source, sourceLayer}");
  }

  const normalized = sources.map((entry) => {
    const spec = typeof entry === "string" ? { source: entry } : entry;
    if (typeof spec?.source !== "string" || spec.source === "") throw invalid("sources must name a source");
    if (spec.sourceLayer !== undefined && typeof spec.sourceLayer !== "string") {
      throw invalid("sourceLayer must be a string");
    }
    return { source: spec.source, sourceLayer: spec.sourceLayer };
  });
  return { kind, key, state, sources: normalized, layers, clearOnMiss: clearOnMiss === true, cursor };
}

// The latitude where the Web Mercator square ends.
const MAX_LATITUDE = 85.0511287798066;

/**
 * A `chunksFor` for the chunk loader (`createChunkLoader` in `live_slice/data`)
 * that maps a viewport to the keys `"z/x/y"` of the Web Mercator tiles (the
 * XYZ scheme of slippy maps: x from the antimeridian eastwards, y from the
 * north) that its bounding box touches:
 *
 *   createChunkLoader({
 *     store, key: "features",
 *     chunksFor: tileChunks({ zoomFor: (viewport) => viewport.zoom - 1, maxTiles: 32 }),
 *     url: (tile, version) => `/api/features/tile/${tile}?v=${version}`,
 *   });
 *
 * The viewport is a bbox `[west, south, east, north]` in degrees or an object
 * with such `bounds` (as `bindMap`'s default viewport); without one (null, or
 * no bounds yet) no tile is needed. Latitudes are clamped to the Web Mercator
 * range. A bbox that crosses the antimeridian, given with west > east or with
 * unwrapped longitudes beyond ±180, takes the tiles on both sides.
 *
 * The tile zoom is `zoom`, or `zoomFor(viewport)`, or else the viewport's
 * `zoom`; it is rounded down and clamped to [minZoom, maxZoom]. When the bbox
 * needs more than `maxTiles` tiles at that zoom, the zoom is lowered until it
 * needs at most that many; at `minZoom`, only the `maxTiles` tiles nearest the
 * center are kept, found without listing the others, so a call costs about
 * `maxTiles` tiles whatever the bbox. Tiles come ordered from the center of
 * the bbox outwards, so the loader fetches the middle of the view first. For
 * a bbox that spans every column, the center is still the bbox's own (a world
 * view centered on the Pacific keeps the Pacific), and distances in x go the
 * short way around the globe.
 *
 * @param {{zoom?: number, zoomFor?: (viewport: any) => number, minZoom?: number, maxZoom?: number,
 *   maxTiles?: number}} [options] `minZoom` 0, `maxZoom` 22, `maxTiles` 64.
 * @returns {(viewport: number[] | {bounds?: number[], zoom?: number} | null | undefined) => string[]}
 */
export function tileChunks({ zoom, zoomFor, minZoom = 0, maxZoom = 22, maxTiles = 64 } = {}) {
  const invalid = (problem) => new TypeError(`live_slice: tileChunks ${problem}`);
  const isZoom = (value) => Number.isInteger(value) && value >= 0 && value <= 30;
  if (zoom !== undefined && zoomFor !== undefined) throw invalid("takes zoom or zoomFor, not both");
  if (zoom !== undefined && !(Number.isFinite(zoom) && zoom >= 0)) throw invalid("zoom must be a number >= 0");
  if (zoomFor !== undefined && typeof zoomFor !== "function") throw invalid("zoomFor must be a function");
  if (!isZoom(minZoom) || !isZoom(maxZoom) || minZoom > maxZoom) {
    throw invalid("minZoom and maxZoom must be integers from 0 to 30, minZoom <= maxZoom");
  }
  if (!Number.isInteger(maxTiles) || maxTiles < 1) throw invalid("maxTiles must be a positive integer");

  return (viewport) => {
    if (viewport === null || viewport === undefined) return [];
    const bounds = Array.isArray(viewport) ? viewport : viewport.bounds;
    if (bounds === null || bounds === undefined) return [];
    if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite) || bounds[1] > bounds[3]) {
      throw invalid("needs a bbox [west, south, east, north] of finite numbers with south <= north");
    }

    const wanted = zoom ?? (zoomFor ? zoomFor(viewport) : viewport.zoom);
    if (!Number.isFinite(wanted)) throw invalid("needs a zoom: a number from zoom, zoomFor or the viewport");
    let z = Math.min(maxZoom, Math.max(minZoom, Math.floor(wanted)));
    let tiles = tilesOf(bounds, z);
    while (tiles.count > maxTiles && z > minZoom) tiles = tilesOf(bounds, --z);

    return tiles.nearest(maxTiles).map(({ x, y }) => `${z}/${x}/${y}`);
  };
}

// The tiles of zoom `z` that the bbox touches: how many, and a function that
// lists the `limit` of them nearest the center of the bbox, from the center
// outwards.
function tilesOf([west, south, east, north], z) {
  const n = 2 ** z;
  const toX = (lon) => ((lon + 180) / 360) * n;
  const toY = (lat) => {
    const phi = (Math.min(MAX_LATITUDE, Math.max(-MAX_LATITUDE, lat)) * Math.PI) / 180;
    return ((1 - Math.log(Math.tan(phi) + 1 / Math.cos(phi)) / Math.PI) / 2) * n;
  };
  const clampTile = (value) => Math.min(n - 1, Math.max(0, value));

  // Unwrapped x: a bbox across the antimeridian goes past n, wrapped when
  // listed.
  if (east < west) east += 360;
  let x0 = Math.floor(toX(west));
  let x1 = Math.max(x0, Math.ceil(toX(east)) - 1);
  const cx = (toX(west) + toX(east)) / 2;
  // A span of n columns or more is every column, each once: the n columns
  // whose centers are within half a world of the bbox's center, so that a
  // distance in x goes the short way around the globe.
  if (east - west >= 360 || x1 - x0 + 1 >= n) {
    x0 = Math.ceil(cx - n / 2 - 0.5);
    x1 = x0 + n - 1;
  }
  const y0 = clampTile(Math.floor(toY(north)));
  const y1 = Math.max(y0, clampTile(Math.ceil(toY(south)) - 1));
  const cy = (toY(north) + toY(south)) / 2;
  const count = (x1 - x0 + 1) * (y1 - y0 + 1);

  return { count, nearest: (limit) => nearestTiles({ x0, x1, y0, y1 }, cx, cy, n, limit) };
}

// The `limit` tiles of the rectangle `[x0, x1] x [y0, y1]` (x unwrapped)
// whose centers are nearest the point (cx, cy), nearest first, ties by y then
// x. It looks at the rings of tiles around the tile of the point, from the
// inside out, and stops at the first ring that cannot hold a tile as near as
// the `limit`-th one found so far, so its cost follows `limit`, not the size
// of the rectangle.
function nearestTiles({ x0, x1, y0, y1 }, cx, cy, n, limit) {
  const tx = Math.min(x1, Math.max(x0, Math.floor(cx)));
  const ty = Math.min(y1, Math.max(y0, Math.floor(cy)));
  // A tile of ring d (d tiles away from (tx, ty) in x or y) is at least
  // d - slack away from the point.
  const slack = Math.max(Math.abs(tx + 0.5 - cx), Math.abs(ty + 0.5 - cy));
  const lastRing = Math.max(tx - x0, x1 - tx, ty - y0, y1 - ty);
  const byDistance = (a, b) => a.distance - b.distance || a.y - b.y || a.x - b.x;

  const found = [];
  const add = (x, y) => found.push({ x: ((x % n) + n) % n, y, distance: (x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 });
  let stopAt = lastRing;
  let bounded = false;
  for (let d = 0; d <= stopAt; d++) {
    if (d === 0) {
      add(tx, ty);
    } else {
      // Ring d, clipped to the rectangle: its top and bottom rows, then its
      // left and right columns without their corners.
      const left = Math.max(x0, tx - d);
      const right = Math.min(x1, tx + d);
      if (ty - d >= y0) for (let x = left; x <= right; x++) add(x, ty - d);
      if (ty + d <= y1) for (let x = left; x <= right; x++) add(x, ty + d);
      const top = Math.max(y0, ty - d + 1);
      const bottom = Math.min(y1, ty + d - 1);
      if (tx - d >= x0) for (let y = top; y <= bottom; y++) add(tx - d, y);
      if (tx + d <= x1) for (let y = top; y <= bottom; y++) add(tx + d, y);
    }
    if (!bounded && found.length >= limit) {
      // The rings beyond `bound + slack` only hold tiles farther than the
      // `limit`-th found here, which nearer finds can only bring closer.
      bounded = true;
      found.sort(byDistance);
      const bound = Math.sqrt(found[limit - 1].distance);
      stopAt = Math.min(lastRing, Math.floor(bound + slack + 1e-9));
    }
  }
  return found.sort(byDistance).slice(0, limit);
}

/** The default viewport: plain JSON numbers read from the map's camera. */
export function readViewport(map) {
  const center = map.getCenter();
  const bounds = map.getBounds();
  return {
    center: [center.lng, center.lat],
    zoom: map.getZoom(),
    bearing: map.getBearing(),
    pitch: map.getPitch(),
    bounds: [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()],
  };
}

// The camera options of a viewport value that `jumpTo` understands.
function camera(value) {
  const options = {};
  for (const name of ["center", "zoom", "bearing", "pitch"]) {
    if (value?.[name] !== undefined) options[name] = value[name];
  }
  return options;
}

// Whether the map's style accepts sources and layers now. `listImages` goes
// through the same `Style._checkLoaded()` as `addSource` and `addLayer` in
// maplibre-gl 5 and 6 and throws exactly when they would; `isStyleLoaded()`
// is also false while tiles load. The probe maplibrex uses (style-ready.ts).
function styleAccepts(map) {
  if (typeof map.listImages !== "function") return true;
  try {
    map.listImages();
    return true;
  } catch {
    return false;
  }
}

function featureTarget(source, sourceLayer, id) {
  return sourceLayer === undefined ? { source, id } : { source, sourceLayer, id };
}

function isFeatureId(id) {
  return (typeof id === "number" && Number.isFinite(id)) || (typeof id === "string" && id !== "");
}

function isStringList(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item !== "");
}
