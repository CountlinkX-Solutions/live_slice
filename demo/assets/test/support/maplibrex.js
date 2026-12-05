// Stand-ins for maplibrex's MapManager and the MapLibre map it registers,
// enough for the demo's hook tests. The library's own tests model them on
// the maplibrex and maplibre-gl sources in detail (assets/test in the
// repository root).

// maplibrex 0.4.0 MapManager: whenReady calls back at once for a registered
// map, otherwise on the next register; MapHook unregisters a map, then
// removes it. `followMap` is the package's export of that name, bound to this
// registry.
export class FakeMapManager {
  maps = {};
  waiters = new Map();

  register(mapId, map) {
    this.maps[mapId] = map;
    const waiters = this.waiters.get(mapId) ?? new Set();
    this.waiters.delete(mapId);
    for (const callback of waiters) callback(map);
  }

  whenReady(mapId, callback) {
    if (this.maps[mapId]) {
      callback(this.maps[mapId]);
      return () => {};
    }
    return this.whenNextRegistered(mapId, callback);
  }

  whenNextRegistered(mapId, callback) {
    const waiters = this.waiters.get(mapId) ?? new Set();
    this.waiters.set(mapId, waiters);
    waiters.add(callback);
    return () => waiters.delete(callback);
  }

  isRegistered(mapId, map) {
    return this.maps[mapId] === map;
  }

  get(mapId) {
    return this.maps[mapId];
  }

  // What MapHook's destroyed() does.
  destroy(mapId) {
    const map = this.maps[mapId];
    delete this.maps[mapId];
    map.remove();
  }

  // maplibrex 0.4.0 `followMap(mapId, attach)` (core/map-manager.ts), with
  // this registry for its MapManager: `attach(map)` for the map registered
  // under the id, at once if there is one; when that map is removed, its
  // cleanup with `true`, then `attach` again with the map in its place or
  // the next one. The returned function calls the cleanup with `false`.
  followMap = (mapId, attach) => {
    let stopped = false;
    let cancelWait = () => {};
    let current;

    const follow = (map) => {
      if (stopped) return;
      const onRemove = () => {
        if (current?.map !== map) return;
        const { detach } = current;
        current = undefined;
        map.off("remove", onRemove);
        detach?.(true);
        if (stopped) return;
        cancelWait = this.isRegistered(mapId, map)
          ? this.whenNextRegistered(mapId, follow)
          : this.whenReady(mapId, follow);
      };
      map.on("remove", onRemove);
      const following = { map, onRemove };
      current = following;
      following.detach = attach(map);
    };

    cancelWait = this.whenReady(mapId, follow);
    return () => {
      if (stopped) return;
      stopped = true;
      cancelWait();
      if (!current) return;
      const { map, detach, onRemove } = current;
      current = undefined;
      map.off("remove", onRemove);
      detach?.(false);
    };
  };
}

export class FakeMap {
  constructor({ bounds = [-10, 35, 10, 50] } = {}) {
    this.handlers = [];
    // Source id to source object: one object per added source, as MapLibre has.
    this.sources = new Map();
    this.layers = new Set();
    this.states = new Map();
    this.rendered = [];
    this.bounds = bounds;
    this.zoom = 4;
    this.canvas = { style: { cursor: "" } };
  }

  on(event, handler) {
    this.handlers.push({ event, handler });
  }

  off(event, handler) {
    this.handlers = this.handlers.filter((h) => !(h.event === event && h.handler === handler));
  }

  fire(event, data = {}) {
    for (const h of this.handlers.filter((h) => h.event === event)) h.handler({ type: event, ...data });
  }

  // What maplibrex does once the style is ready: add the layer's source and layer.
  addManagedLayer(id) {
    this.sources.set(`${id}-source`, { id: `${id}-source` });
    this.layers.add(id);
    this.fire("sourcedata", { sourceId: `${id}-source` });
  }

  // What a style change does to a component's source (maplibrex
  // guides/javascript-api.md): it goes with its feature state, and the
  // component adds it again as a new source.
  replaceManagedSource(id) {
    const source = `${id}-source`;
    this.sources.delete(source);
    for (const key of [...this.states.keys()]) if (key.startsWith(`${source}:`)) this.states.delete(key);
    this.addManagedLayer(id);
  }

  getSource(id) {
    return this.sources.get(id);
  }

  getLayer(id) {
    return this.layers.has(id) ? { id } : undefined;
  }

  setFeatureState({ source, id }, state) {
    const key = `${source}:${id}`;
    this.states.set(key, { ...this.states.get(key), ...state });
  }

  removeFeatureState({ source, id }, name) {
    const key = `${source}:${id}`;
    const { [name]: _removed, ...rest } = this.states.get(key) ?? {};
    this.states.set(key, rest);
  }

  getFeatureState({ source, id }) {
    return { ...this.states.get(`${source}:${id}`) };
  }

  marked(name) {
    return [...this.states].filter(([, state]) => state[name]).map(([key]) => key);
  }

  queryRenderedFeatures(_point, { layers }) {
    return this.rendered.filter((feature) => layers.includes(feature.layer.id));
  }

  getCanvas() {
    return this.canvas;
  }

  getCenter() {
    return { lng: 0, lat: 42 };
  }

  getZoom() {
    return this.zoom;
  }

  getBearing() {
    return 0;
  }

  getPitch() {
    return 0;
  }

  getBounds() {
    const [w, s, e, n] = this.bounds;
    return { getWest: () => w, getSouth: () => s, getEast: () => e, getNorth: () => n };
  }

  remove() {
    this.fire("remove");
  }
}
