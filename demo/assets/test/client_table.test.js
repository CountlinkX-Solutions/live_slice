import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { resetStores } from "live_slice";
import { CATEGORIES, createMapStore, toFeatureCollection } from "../js/map_store.js";
import { MAX_ROWS, computeTable, createClientTableHook } from "../js/client_table.js";
import { createDom, mountHook } from "./support/hooks.js";

beforeEach(() => resetStores());

// A decoded tile, as columnsDecoder returns it: typed arrays for the numbers,
// arrays of strings for the dictionary columns. Points are [id, lon, lat] or
// [id, lon, lat, category, city]; ids ascend within a tile, as on the server.
const tile = (points) => ({
  count: points.length,
  columns: {
    id: new Uint32Array(points.map(([id]) => id)),
    lon: new Float32Array(points.map(([, lon]) => lon)),
    lat: new Float32Array(points.map(([, , lat]) => lat)),
    category: points.map(([id, , , category]) => category ?? CATEGORIES[id % 3]),
    city: points.map(([, , , , city]) => city ?? "Paris"),
    value: new Uint32Array(points.map(([id]) => id * 2)),
  },
});

// The decoded tiles as the map's chunk loader publishes them under
// `featureTiles` (its chunksKey): their keys and values in the loader's order.
const loaded = (decoded) => ({ keys: decoded.map((_, i) => `3/${i}/0`), values: decoded });

const ALL_LAYERS = { sensor: true, camera: true, beacon: true };
const BBOX = [0, 40, 10, 50];

// Two tiles in the order the loader publishes them (the middle of the view
// first), which is not id order.
const tiles = () => [
  tile([
    [10, 5, 45], // camera (10 % 3 = 1)
    [11, 20, 45], // outside: east of the bbox
    [12, 9, 49], // sensor
  ]),
  tile([
    [1, 1, 41], // camera
    [2, 2, 39], // outside: south of the bbox
    [3, 3, 43], // sensor
  ]),
];

const state = (overrides = {}) => ({
  viewport: BBOX,
  layers: ALL_LAYERS,
  featureTiles: loaded(tiles()),
  featuresStatus: null,
  ...overrides,
});

describe("computeTable", () => {
  test("lists the features inside the viewport in id order across tiles, as Demo.Features.window/3", () => {
    const table = computeTable(state());

    assert.equal(table.status, "rows");
    assert.deepEqual(
      table.rows.map((row) => row.id),
      [1, 3, 10, 12],
    );
    assert.equal(table.total, 4);
    assert.equal(table.points, 6, "every loaded point is scanned");
    assert.equal(table.tiles, 2);
  });

  test("builds the rows from the columns: id, name, category and value", () => {
    const [first] = computeTable(state()).rows;

    assert.deepEqual(first, { id: 1, name: "Paris #1", category: "camera", value: 2 });
  });

  test("includes the edges, comparing the float32 coordinates with the bbox in float32", () => {
    // Math.fround(2.12345) is above 2.12345 and Math.fround(38.72001) below
    // 38.72001: compared with the float64 bbox, this point on its east and
    // south edges would be left out, while the server (float64 data) lists it.
    const featureTiles = loaded([tile([[4, 2.12345, 38.72001]])]);

    const table = computeTable(state({ featureTiles, viewport: [0, 38.72001, 2.12345, 40] }));

    assert.deepEqual(
      table.rows.map((row) => row.id),
      [4],
    );
  });

  test("lists only the features of the visible layers, and counts only those", () => {
    const table = computeTable(state({ layers: { sensor: true, camera: false, beacon: true } }));

    assert.deepEqual(
      table.rows.map((row) => row.id),
      [3, 12],
    );
    assert.equal(table.total, 2);
    assert.ok(table.rows.every((row) => row.category !== "camera"));
  });

  test("a layer missing from `layers` stays visible, as on the map and the server", () => {
    const table = computeTable(state({ layers: { camera: false } }));

    assert.deepEqual(
      table.rows.map((row) => row.id),
      [3, 12],
    );
  });

  test(`caps the rows at ${MAX_ROWS}, the server page's limit, keeping the lowest ids, and counts them all`, () => {
    assert.equal(MAX_ROWS, 50);
    const points = Array.from({ length: 120 }, (_, i) => [i + 101, 5, 45, "sensor"]);
    const featureTiles = loaded([tile(points.slice(60)), tile(points.slice(0, 60))]);

    const table = computeTable(state({ featureTiles }));

    assert.equal(table.rows.length, 50);
    assert.equal(table.total, 120);
    assert.deepEqual(
      table.rows.map((row) => row.id),
      points.slice(0, 50).map(([id]) => id),
    );
  });

  test("takes a smaller limit", () => {
    const table = computeTable(state(), { limit: 1 });

    assert.deepEqual(
      table.rows.map((row) => row.id),
      [1],
    );
    assert.equal(table.total, 4);
  });

  test("waits for a viewport before anything else", () => {
    const table = computeTable(state({ viewport: null, layers: { sensor: false, camera: false, beacon: false } }));

    assert.equal(table.status, "no-viewport");
    assert.deepEqual(table.rows, []);
    assert.equal(table.total, null);
  });

  test("with every layer off, says so and lists nothing", () => {
    const table = computeTable(state({ layers: { sensor: false, camera: false, beacon: false } }));

    assert.equal(table.status, "no-layers");
    assert.deepEqual(table.rows, []);
    assert.equal(table.total, 0);
  });

  test("waits for tiles while the loader has published none", () => {
    const table = computeTable(state({ featureTiles: null }));

    assert.equal(table.status, "no-data");
    assert.deepEqual(table.rows, []);
    assert.equal(table.points, 0);
  });

  test("a view whose tiles all failed, or that needs none, is empty rather than waiting", () => {
    const table = computeTable(state({ featureTiles: loaded([]) }));

    assert.equal(table.status, "empty");
    assert.equal(table.tiles, 0);
  });

  test("reports an empty view when no feature of the visible layers is inside the viewport", () => {
    const table = computeTable(state({ viewport: [100, 0, 101, 1] }));

    assert.equal(table.status, "empty");
    assert.deepEqual(table.rows, []);
    assert.equal(table.total, 0);
    assert.equal(table.points, 6);
  });

  test("skips empty tiles", () => {
    const featureTiles = loaded([tile([]), ...tiles(), tile([])]);

    assert.deepEqual(
      computeTable(state({ featureTiles })).rows.map((row) => row.id),
      [1, 3, 10, 12],
    );
  });
});

describe("ClientTableHook", () => {
  const markup = `<section id="client-table">
    <p data-role="summary">Waiting for the map viewport.</p>
    <p data-role="timing"></p>
    <table>
      <thead><tr><th id="head">Id</th></tr></thead>
      <tbody data-role="rows"></tbody>
    </table>
  </section>`;

  // A fake animation frame scheduler: callbacks run only when the test says so.
  const fakeFrames = () => {
    const frames = [];
    const schedule = (callback) => {
      const frame = { callback, cancelled: false };
      frames.push(frame);
      return () => (frame.cancelled = true);
    };
    const runFrames = () => {
      for (const frame of frames.splice(0)) if (!frame.cancelled) frame.callback();
    };
    return { frames, schedule, runFrames };
  };

  const mountTable = ({ now } = {}) => {
    const { document } = createDom(markup);
    const el = document.getElementById("client-table");
    const frames = fakeFrames();
    const hook = mountHook(createClientTableHook({ schedule: frames.schedule, now }), el);
    const rowIds = () => [...el.querySelectorAll("tbody tr[data-feature-id]")].map((tr) => Number(tr.dataset.featureId));
    const summary = () => el.querySelector("[data-role=summary]").textContent;
    const timing = () => el.querySelector("[data-role=timing]");
    const row = (id) => el.querySelector(`tr[data-feature-id="${id}"]`);
    const emptyRow = () => el.querySelector("tbody tr[data-role=empty]");
    return { el, hook, document, rowIds, summary, timing, row, emptyRow, ...frames };
  };

  test("draws the rows of the store's viewport on mount, from the loaded tiles", () => {
    const store = createMapStore();
    store.setState(state());

    const { rowIds, summary, row } = mountTable();

    assert.deepEqual(rowIds(), [1, 3, 10, 12]);
    assert.equal(summary(), "Showing 4 of 4 features in view. Click a row or a point to select it.");
    assert.deepEqual(
      [...row(3).querySelectorAll("td")].map((td) => td.textContent),
      ["3", "Paris #3", "sensor", "6"],
    );
  });

  test("recomputes on viewport, layers and data changes, at most once per animation frame", () => {
    const store = createMapStore();
    store.setState(state());
    const { rowIds, frames, runFrames, timing } = mountTable();
    assert.equal(timing().dataset.recomputes, "1");

    store.actions.setViewport([0, 40, 4, 50]);
    store.actions.toggleLayer("camera");
    store.setState({ featureTiles: loaded([...tiles(), tile([[20, 2, 42, "sensor"]])]) });
    store.actions.setViewport([0, 40, 6, 50]);

    assert.equal(frames.length, 1, "one frame scheduled for four changes");
    assert.deepEqual(rowIds(), [1, 3, 10, 12], "nothing recomputed before the frame");

    runFrames();

    assert.deepEqual(rowIds(), [3, 20]);
    assert.equal(timing().dataset.recomputes, "2");
  });

  test("does not recompute for changes the table does not depend on", () => {
    const store = createMapStore();
    store.setState(state());
    const { frames } = mountTable();

    store.setState({ featuresVersion: 4 });
    store.actions.select(3);
    // The GeoJSON source of the map: the table reads the tiles, not this.
    store.setState({ features: toFeatureCollection(tiles()) });

    assert.equal(frames.length, 0);
  });

  test("a click on a row selects its feature through the store action and highlights the row, without pushing events", () => {
    const store = createMapStore();
    store.setState(state());
    const { hook, row, frames, document } = mountTable();

    row(10).querySelector("td").click();

    assert.equal(store.getState().selectedId, 10);
    assert.ok(row(10).classList.contains("bg-primary/15"));
    assert.ok(!row(3).classList.contains("bg-primary/15"));
    assert.equal(frames.length, 0, "a selection only moves the highlight");

    row(3).click();
    assert.equal(store.getState().selectedId, 3);
    assert.ok(row(3).classList.contains("bg-primary/15"));
    assert.ok(!row(10).classList.contains("bg-primary/15"));

    document.getElementById("head").click();
    assert.equal(store.getState().selectedId, 3, "a click outside the rows changes nothing");
    assert.deepEqual(hook.pushed, []);
  });

  test("highlights a selection made elsewhere (a click on the map), also after a recompute", () => {
    const store = createMapStore();
    store.setState(state());
    const { row, runFrames } = mountTable();

    store.actions.select(12);
    assert.ok(row(12).classList.contains("bg-primary/15"));

    store.actions.setViewport([0, 40, 10, 48]);
    runFrames();
    assert.equal(row(12), null, "out of view, no longer listed");

    store.actions.setViewport(BBOX);
    runFrames();
    assert.ok(row(12).classList.contains("bg-primary/15"));
  });

  test("shows the server page's empty states", () => {
    const store = createMapStore();
    const { summary, emptyRow, rowIds, runFrames } = mountTable();

    assert.equal(summary(), "Waiting for the map viewport.");
    assert.equal(emptyRow(), null);

    store.setState({ viewport: BBOX });
    runFrames();
    assert.match(summary(), /Waiting for the tiles of this view/);
    assert.equal(emptyRow(), null);

    store.setState({ featureTiles: loaded(tiles()) });
    store.setState({ layers: { sensor: false, camera: false, beacon: false } });
    runFrames();
    assert.equal(summary(), "No layer is visible.");
    assert.deepEqual(rowIds(), []);
    assert.equal(emptyRow().textContent, "Turn a layer on to list its features.");

    store.setState({ layers: ALL_LAYERS, viewport: [100, 0, 101, 1] });
    runFrames();
    assert.equal(summary(), "No features of the visible layers in view.");
    assert.equal(emptyRow().textContent, "Pan or zoom the map to bring features into view.");

    store.setState({ viewport: BBOX });
    runFrames();
    assert.deepEqual(rowIds(), [1, 3, 10, 12]);
    assert.equal(emptyRow(), null);
  });

  test("says how many tiles of the view are still loading", () => {
    const store = createMapStore();
    store.setState(
      state({
        featuresStatus: { total: 4, loaded: 2, loading: 2, errors: [], skipped: 0, held: 2, fromCache: 0, fromNetwork: 2 },
      }),
    );
    const { summary, runFrames } = mountTable();

    assert.match(summary(), /^Showing 4 of 4 features in view\./);
    assert.match(summary(), /2 of 4 tiles loaded so far/);

    store.setState({
      featuresStatus: { total: 4, loaded: 4, loading: 0, errors: [], skipped: 0, held: 4, fromCache: 0, fromNetwork: 4 },
    });
    runFrames();
    assert.doesNotMatch(summary(), /tiles loaded so far/);
  });

  test("shows how long the recompute took and over how many loaded points", () => {
    const store = createMapStore();
    store.setState(state());
    const clock = [10, 12.25];
    const { timing } = mountTable({ now: () => clock.shift() });

    assert.equal(timing().textContent, "Table computed in 2.3 ms from 6 loaded points in 2 tiles.");
  });

  test("renders values as text, never as markup", () => {
    const store = createMapStore();
    const hostile = `<img src=x onerror="alert(1)">`;
    store.setState(state({ featureTiles: loaded([tile([[7, 5, 45, "sensor", hostile]])]) }));

    const { el } = mountTable();

    assert.equal(el.querySelector("img"), null);
    assert.equal(el.querySelector("tbody td:nth-child(2)").textContent, `${hostile} #7`);
  });

  test("once destroyed, cancels a scheduled recompute and stops following the store and the clicks", () => {
    const store = createMapStore();
    store.setState(state());
    const { hook, frames, runFrames, rowIds, row } = mountTable();

    store.actions.setViewport([0, 40, 4, 50]);
    assert.equal(frames.length, 1);
    const [scheduled] = frames;

    hook.destroyed();
    assert.equal(scheduled.cancelled, true);
    runFrames();
    assert.deepEqual(rowIds(), [1, 3, 10, 12]);

    store.actions.setViewport(BBOX);
    assert.equal(frames.length, 0);

    row(3).click();
    assert.equal(store.getState().selectedId, null);
  });
});
