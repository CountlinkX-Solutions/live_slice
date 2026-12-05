// A stand-in for the parts of a MapLibre GL JS `Map` that the binding uses,
// modeled on maplibre-gl 6.18.0 (`src/ui/map.ts`, `src/style/style.ts`):
//
// - listeners are called in the order they were added, synchronously, with
//   `{type, target, ...data}`;
// - feature state lives with the source (its TileManager): removing a source
//   drops it, so a source added again starts without state; `getSource`
//   returns the same object for the life of a source, and a new one for a
//   source added again; `setData` keeps the source and its state (see
//   maplibrex `guides/javascript-api.md`, "Feature state");
// - `setFeatureState`, `removeFeatureState`, `getFeatureState` and
//   `listImages` throw "Style is not done loading." while the style is not
//   loaded (`Style._checkLoaded`), and a feature state call for a missing
//   source fires an `error` event instead of throwing;
// - `queryRenderedFeatures` with a layer that is not in the style fires an
//   `error` event and returns [];
// - `jumpTo` fires `movestart`, `move` and `moveend` synchronously;
// - after `remove()` the map has no style: `getSource` returns undefined and
//   feature state calls throw a TypeError;
// - `getCanvas()` returns the same canvas for the life of the map; only its
//   inline `style.cursor` is modeled.
export class FakeMap {
  constructor({ center = [5, 46], zoom = 3, bearing = 0, pitch = 0, bounds = [-10, 40, 20, 52] } = {}) {
    this.camera = { center, zoom, bearing, pitch };
    this.bounds = bounds;
    this.handlers = [];
    this.sources = new Map();
    this.layers = new Map();
    this.states = new Map();
    this.rendered = [];
    this.errors = [];
    this.calls = [];
    this.styleLoaded = true;
    this.removed = false;
    this.canvas = { style: { cursor: "" } };
    this.on("error", (event) => this.errors.push(event.error.message));
  }

  on(event, handler) {
    this.handlers.push({ event, handler });
    return this;
  }

  off(event, handler) {
    const index = this.handlers.findIndex((h) => h.event === event && h.handler === handler);
    if (index !== -1) this.handlers.splice(index, 1);
    return this;
  }

  fire(event, data = {}) {
    for (const h of this.handlers.filter((h) => h.event === event)) {
      if (this.handlers.includes(h)) h.handler({ type: event, target: this, ...data });
    }
  }

  // Listeners added by others than the fake itself.
  listenerCount() {
    return this.handlers.length - 1;
  }

  addSource(id, spec = { type: "geojson" }) {
    // A source object of its own, as MapLibre creates one per added source.
    this.sources.set(id, { ...spec });
    this.fire("sourcedata", { sourceId: id, sourceDataType: "metadata" });
  }

  // New data in place (GeoJSONSource.setData): same source, state kept.
  setData(id) {
    this.fire("sourcedata", { sourceId: id, sourceDataType: "content" });
  }

  removeSource(id) {
    this.sources.delete(id);
    for (const key of [...this.states.keys()]) {
      if (key.startsWith(`${id}|`)) this.states.delete(key);
    }
  }

  getSource(id) {
    if (this.removed) return undefined;
    return this.sources.get(id);
  }

  addLayer(layer) {
    this.layers.set(layer.id, layer);
  }

  getLayer(id) {
    return this.layers.get(id);
  }

  listImages() {
    this.checkLoaded();
    return [];
  }

  checkLoaded() {
    if (this.removed) throw new TypeError("Cannot read properties of undefined (reading 'listImages')");
    if (!this.styleLoaded) throw new Error("Style is not done loading.");
  }

  key({ source, sourceLayer, id }) {
    return `${source}|${sourceLayer ?? ""}|${id}`;
  }

  setFeatureState(target, state) {
    this.checkLoaded();
    this.calls.push(["set", target, state]);
    if (!this.sources.has(target.source)) {
      this.fire("error", { error: new Error(`The source '${target.source}' does not exist in the map's style.`) });
      return this;
    }
    const key = this.key(target);
    this.states.set(key, { ...this.states.get(key), ...state });
    return this;
  }

  removeFeatureState(target, name) {
    this.checkLoaded();
    this.calls.push(["remove", target, name]);
    if (!this.sources.has(target.source)) {
      this.fire("error", { error: new Error(`The source '${target.source}' does not exist in the map's style.`) });
      return this;
    }
    const key = this.key(target);
    const { [name]: _removed, ...rest } = this.states.get(key) ?? {};
    this.states.set(key, rest);
    return this;
  }

  getFeatureState(target) {
    this.checkLoaded();
    this.calls.push(["get", target]);
    return { ...this.states.get(this.key(target)) };
  }

  // The `[source, id]` pairs whose state has `name` set to true.
  marked(name) {
    return [...this.states]
      .filter(([, state]) => state[name] === true)
      .map(([key]) => {
        const [source, sourceLayer, id] = key.split("|");
        return sourceLayer ? `${source}/${sourceLayer}:${id}` : `${source}:${id}`;
      })
      .sort();
  }

  setCalls() {
    return this.calls.filter(([kind]) => kind === "set").length;
  }

  queryRenderedFeatures(point, { layers }) {
    this.calls.push(["query", point, layers]);
    for (const id of layers) {
      if (!this.layers.has(id)) {
        this.fire("error", { error: new Error(`The layer '${id}' does not exist in the map's style.`) });
        return [];
      }
    }
    return this.rendered.filter((feature) => layers.includes(feature.layer.id));
  }

  getCanvas() {
    return this.canvas;
  }

  getCenter() {
    const [lng, lat] = this.camera.center;
    return { lng, lat };
  }

  getZoom() {
    return this.camera.zoom;
  }

  getBearing() {
    return this.camera.bearing;
  }

  getPitch() {
    return this.camera.pitch;
  }

  getBounds() {
    const [w, s, e, n] = this.bounds;
    return { getWest: () => w, getSouth: () => s, getEast: () => e, getNorth: () => n };
  }

  jumpTo(options) {
    this.calls.push(["jumpTo", options]);
    this.camera = { ...this.camera, ...options };
    for (const event of ["movestart", "move", "moveend"]) this.fire(event);
    return this;
  }

  // A style change MapLibre rebuilds from scratch: every source and layer
  // goes and the style reloads; the sources of the new style (`keep`) come
  // back as new sources, without state. Others do not.
  changeStyle({ keep = [] } = {}) {
    const kept = keep.filter((id) => this.sources.has(id)).map((id) => [id, this.sources.get(id)]);
    for (const id of [...this.sources.keys()]) this.removeSource(id);
    this.layers.clear();
    this.styleLoaded = false;
    this.fire("styledata");
    this.styleLoaded = true;
    for (const [id, spec] of kept) this.sources.set(id, { ...spec });
    this.fire("styledata");
    this.fire("style.load");
  }

  // A style change MapLibre diffs in (maplibre-gl 6 `Style.setState`): the
  // style stays loaded; sources and layers the new style does not have go
  // (those `unchanged` stay, with their state), then `style.load` fires. A
  // component puts its own source back afterwards, as a new source. With
  // `styleLoad: false`, as maplibre-gl 5 (5.15.0 `Style.setState` fires no
  // `style.load`): only `styledata` follows, from the next frame's
  // `Style.update`.
  diffStyle({ unchanged = [], styleLoad = true } = {}) {
    for (const id of [...this.sources.keys()]) if (!unchanged.includes(id)) this.removeSource(id);
    for (const [id, layer] of [...this.layers]) if (!unchanged.includes(layer.source)) this.layers.delete(id);
    this.fire(styleLoad ? "style.load" : "styledata");
  }

  remove() {
    this.removed = true;
    this.fire("remove");
  }
}
