import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createStore, resetStores } from "../js/live_slice/store.js";
import { createChunkLoader, pageChunks } from "../js/live_slice/data.js";
import { fakeFetch, manualSchedule, settle } from "./support/fake_chunks.js";

beforeEach(() => resetStores());

describe("pageChunks", () => {
  test("maps a range of rows [start, end) to the keys of the pages it touches", () => {
    const chunksFor = pageChunks({ pageSize: 100 });

    assert.deepEqual(chunksFor({ start: 0, end: 100 }), ["0"]);
    assert.deepEqual(chunksFor({ start: 0, end: 101 }), ["0", "1"]);
    assert.deepEqual(chunksFor({ start: 150, end: 420 }), ["1", "2", "3", "4"]);
    assert.deepEqual(chunksFor({ start: 99.5, end: 100.2 }), ["0", "1"]);
  });

  test("clamps the range to the rows that exist", () => {
    const chunksFor = pageChunks({ pageSize: 100, total: 250 });

    assert.deepEqual(chunksFor({ start: -50, end: 50 }), ["0"]);
    assert.deepEqual(chunksFor({ start: 180, end: 10_000 }), ["1", "2"]);
    assert.deepEqual(chunksFor({ start: 300, end: 400 }), []);
    assert.deepEqual(pageChunks({ pageSize: 10, total: 0 })({ start: 0, end: 10 }), []);
  });

  test("an empty range or no query needs no page", () => {
    const chunksFor = pageChunks({ pageSize: 100 });

    assert.deepEqual(chunksFor({ start: 40, end: 40 }), []);
    assert.deepEqual(chunksFor({ start: 50, end: 10 }), []);
    assert.deepEqual(chunksFor(null), []);
    assert.deepEqual(chunksFor(undefined), []);
  });

  test("with a limit, lists only the first pages and counts the others as skipped", () => {
    const chunksFor = pageChunks({ pageSize: 10 });

    const keys = chunksFor({ start: 0, end: 1000 }, { limit: 5 });
    assert.deepEqual(keys, ["0", "1", "2", "3", "4"]);
    assert.equal(keys.skipped, 95);
    assert.equal(chunksFor({ start: 0, end: 30 }, { limit: 5 }).skipped, undefined);

    // A huge range without total costs only its first pages.
    const huge = chunksFor({ start: 20, end: 1e12 }, { limit: 3 });
    assert.deepEqual(huge, ["2", "3", "4"]);
    assert.equal(huge.skipped, 1e11 - 2 - 3);
  });

  test("refuses a bad page size, total or query", () => {
    assert.throws(() => pageChunks({ pageSize: 0 }), TypeError);
    assert.throws(() => pageChunks({ pageSize: 1.5 }), TypeError);
    assert.throws(() => pageChunks({ pageSize: 10, total: -1 }), TypeError);
    assert.throws(() => pageChunks({ pageSize: 10 })({ start: "0", end: 10 }), TypeError);
    assert.throws(() => pageChunks({ pageSize: 10 })({ start: 0, end: NaN }), TypeError);
  });
});

describe("versionKey", () => {
  function setup(state = {}) {
    const store = createStore("data", { state: { items: null, featuresVersion: null, ...state } });
    const fetch = fakeFetch();
    const schedule = manualSchedule();
    const loader = createChunkLoader({
      store,
      key: "items",
      versionKey: "featuresVersion",
      chunksFor: (query) => query,
      url: (chunk, version) => `/c/${chunk}?v=${version}`,
      fetch,
      schedule,
      baseUrl: "https://app.test/",
    });
    return { store, fetch, schedule, loader };
  }

  test("waits while the key holds no version, then loads with the version the server patched in", async () => {
    const { store, fetch, schedule, loader } = setup();

    loader.setQuery(["a"]);
    assert.equal(fetch.calls.length, 0);
    assert.equal(loader.status().loading, 1);

    // What the bridge does with LiveSlice.patch(socket, :data, %{featuresVersion: 7}).
    store.setState({ featuresVersion: 7 });
    assert.deepEqual(
      fetch.calls.map((call) => call.url),
      ["https://app.test/c/a?v=7"],
    );
    fetch.calls[0].respond("A7");
    await settle();
    schedule.run();
    assert.deepEqual(store.getState().items, { a: "A7" });
  });

  test("starts with the version the key already holds, and follows its changes", async () => {
    const { store, fetch, loader } = setup({ featuresVersion: "2026-11-30" });

    loader.setQuery(["a"]);
    store.setState({ featuresVersion: "2026-12-01" });

    assert.deepEqual(
      fetch.calls.map((call) => call.url),
      ["https://app.test/c/a?v=2026-11-30", "https://app.test/c/a?v=2026-12-01"],
    );
    assert.equal(fetch.calls[0].init.signal.aborted, true);
  });

  test("a value that is not a version is reported and ignored", (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const { store, fetch, loader } = setup({ featuresVersion: 1 });
    loader.setQuery(["a"]);

    store.setState({ featuresVersion: { v: 2 } });

    assert.equal(fetch.calls.length, 1);
    assert.equal(errors.mock.callCount(), 1);
  });

  test("destroy stops following the key", () => {
    const { store, fetch, loader } = setup({ featuresVersion: 1 });
    loader.setQuery(["a"]);

    loader.destroy();
    store.setState({ featuresVersion: 2 });

    assert.equal(fetch.calls.length, 1);
  });

  test("cannot be combined with version, and must be another key", () => {
    const store = createStore("x", { state: {} });
    const options = { store, key: "items", chunksFor: () => [], url: () => "/x" };

    assert.throws(() => createChunkLoader({ ...options, versionKey: "v", version: 1 }), TypeError);
    assert.throws(() => createChunkLoader({ ...options, versionKey: "items" }), TypeError);
    assert.throws(() => createChunkLoader({ ...options, versionKey: "" }), TypeError);
  });

  test("must be another key than statusKey, whose reports would overwrite the version", () => {
    const store = createStore("x", { state: { v: 1 } });
    const options = { store, key: "items", chunksFor: () => [], url: () => "/x" };

    assert.throws(
      () => createChunkLoader({ ...options, versionKey: "v", statusKey: "v" }),
      (error) => error instanceof TypeError && /statusKey/.test(error.message),
    );
    assert.equal(store.getState().v, 1);
  });
});
