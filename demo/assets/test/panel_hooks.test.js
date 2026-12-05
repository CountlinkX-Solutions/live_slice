import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { resetStores } from "live_slice";
import { createMapStore } from "../js/map_store.js";
import { DetailPanelHook, FeatureTableHook, LayerTogglesHook, LoaderStatusHook } from "../js/panel_hooks.js";
import { createDom, mountHook } from "./support/hooks.js";

beforeEach(() => resetStores());

const features = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      id: 7,
      geometry: { type: "Point", coordinates: [-9.1, 38.7] },
      properties: { name: "Lisbon #7", category: "camera", value: 12 },
    },
  ],
};

describe("DetailPanelHook", () => {
  const mountPanel = () => {
    const window = createDom(`<div id="detail-panel"></div>`);
    const el = window.document.getElementById("detail-panel");
    return { hook: mountHook(DetailPanelHook, el), el };
  };

  test("asks for a selection while nothing is selected", () => {
    createMapStore();
    const { el } = mountPanel();

    assert.match(el.textContent, /Nothing selected/);
  });

  test("renders the selected feature from the store synchronously, without pushing events", () => {
    const store = createMapStore();
    store.setState({ features });
    const { el, hook } = mountPanel();

    store.actions.select(7);

    assert.match(el.textContent, /Lisbon #7/);
    assert.match(el.textContent, /camera/);
    assert.match(el.textContent, /12/);
    assert.match(el.textContent, /-9\.1/);
    assert.deepEqual(hook.pushed, []);
  });

  test("fills in once the features arrive after the selection", () => {
    const store = createMapStore();
    const { el } = mountPanel();

    store.actions.select(7);
    assert.match(el.textContent, /not in the loaded data/);

    store.setState({ features });
    assert.match(el.textContent, /Lisbon #7/);
  });

  test("renders property values as text, never as markup", () => {
    const store = createMapStore();
    const hostile = structuredClone(features);
    hostile.features[0].properties.name = `<img src=x onerror="alert(1)">`;
    store.setState({ features: hostile, selectedId: 7 });
    const { el } = mountPanel();

    assert.equal(el.querySelector("img"), null);
    assert.match(el.textContent, /<img src=x/);
  });

  test("stops rendering once destroyed", () => {
    const store = createMapStore();
    const { el, hook } = mountPanel();

    hook.destroyed();
    store.setState({ features, selectedId: 7 });

    assert.match(el.textContent, /Nothing selected/);
  });
});

describe("FeatureTableHook", () => {
  const table = `<table id="feature-table">
    <thead><tr><th id="head">Id</th></tr></thead>
    <tbody id="feature-rows">
      <tr id="feature-3" data-feature-id="3"><td id="cell-3">3</td></tr>
    </tbody>
  </table>`;

  test("selects the clicked row's feature in the store, without pushing events", () => {
    const store = createMapStore();
    const { document } = createDom(table);
    const hook = mountHook(FeatureTableHook, document.getElementById("feature-table"));

    document.getElementById("cell-3").click();

    assert.equal(store.getState().selectedId, 3);
    assert.deepEqual(hook.pushed, []);
  });

  test("handles rows added by a later LiveView patch and ignores clicks outside rows", () => {
    const store = createMapStore();
    const { document } = createDom(table);
    mountHook(FeatureTableHook, document.getElementById("feature-table"));

    document.getElementById("head").click();
    assert.equal(store.getState().selectedId, null);

    document
      .getElementById("feature-rows")
      .insertAdjacentHTML("beforeend", `<tr data-feature-id="9"><td id="cell-9">9</td></tr>`);
    document.getElementById("cell-9").click();
    assert.equal(store.getState().selectedId, 9);
  });

  test("stops selecting once destroyed", () => {
    const store = createMapStore();
    const { document } = createDom(table);
    const hook = mountHook(FeatureTableHook, document.getElementById("feature-table"));

    hook.destroyed();
    document.getElementById("cell-3").click();

    assert.equal(store.getState().selectedId, null);
  });
});

describe("LayerTogglesHook", () => {
  const toggles = `<div id="layer-toggles">
    <input type="checkbox" name="sensor" checked>
    <input type="checkbox" name="camera" checked>
    <input type="checkbox" name="beacon" checked>
  </div>`;

  const mountToggles = () => {
    const { document } = createDom(toggles);
    const hook = mountHook(LayerTogglesHook, document.getElementById("layer-toggles"));
    const box = (name) => document.querySelector(`input[name=${name}]`);
    return { hook, box };
  };

  test("shows the store's layer visibility on mount", () => {
    const store = createMapStore();
    store.actions.toggleLayer("beacon");
    const { box } = mountToggles();

    assert.equal(box("beacon").checked, false);
    assert.equal(box("sensor").checked, true);
  });

  test("clicking a checkbox toggles that layer in the store, without pushing events", () => {
    const store = createMapStore();
    const { box, hook } = mountToggles();

    box("camera").click();

    assert.equal(store.getState().layers.camera, false);
    assert.equal(box("camera").checked, false);
    assert.deepEqual(hook.pushed, []);
  });

  test("follows layer changes made elsewhere, and stops once destroyed", () => {
    const store = createMapStore();
    const { box, hook } = mountToggles();

    store.actions.toggleLayer("sensor");
    assert.equal(box("sensor").checked, false);

    hook.destroyed();
    store.actions.toggleLayer("sensor");
    assert.equal(box("sensor").checked, false);
  });
});

describe("LoaderStatusHook", () => {
  const mountStatus = () => {
    const window = createDom(`
      <dl id="loader-status">
        <dd data-status="loaded">-</dd><dd data-status="fromCache">0</dd>
        <dd data-status="fromNetwork">0</dd><dd data-status="failed">0</dd>
      </dl>`);
    const el = window.document.getElementById("loader-status");
    const text = (name) => el.querySelector(`[data-status="${name}"]`).textContent;
    return { hook: mountHook(LoaderStatusHook, el), text };
  };

  test("shows the tile loader's status from the store, and stops once destroyed", () => {
    const store = createMapStore();
    const { hook, text } = mountStatus();
    assert.equal(text("loaded"), "-");

    store.setState({
      featuresStatus: { total: 8, loaded: 5, loading: 2, errors: [{ chunk: "3/1/1", message: "HTTP 500" }],
        skipped: 0, held: 5, fromCache: 3, fromNetwork: 2 },
    });

    assert.equal(text("loaded"), "5 of 8");
    assert.equal(text("fromCache"), "3");
    assert.equal(text("fromNetwork"), "2");
    assert.equal(text("failed"), "1");
    assert.deepEqual(hook.pushed, []);

    hook.destroyed();
    store.setState({ featuresStatus: { total: 1, loaded: 1, loading: 0, errors: [], skipped: 0, held: 1, fromCache: 9, fromNetwork: 2 } });
    assert.equal(text("fromCache"), "3");
  });
});
