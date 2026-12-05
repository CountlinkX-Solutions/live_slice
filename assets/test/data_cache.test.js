import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createStore, resetStores } from "../js/live_slice/store.js";
import { createChunkLoader, createChunkCache } from "../js/live_slice/data.js";
import { createFakeIndexedDB } from "./support/fake_indexed_db.js";
import { fakeFetch, manualSchedule, settle } from "./support/fake_chunks.js";

beforeEach(() => resetStores());

// One page: a store, a loader with a persistent cache on `indexedDB`, a fake
// fetch that answers every request with "<chunk>@<version>". Creating a
// second page on the same `indexedDB` is a reload.
function page(indexedDB, { cache, version = 1, ...options } = {}) {
  resetStores();
  const store = createStore("data", { state: { items: null, status: null } });
  const fetch = fakeFetch();
  const schedule = manualSchedule();
  const loader = createChunkLoader({
    store,
    key: "items",
    statusKey: "status",
    chunksFor: (query) => query,
    url: (chunk, v) => `/chunks/${chunk}?v=${v}`,
    fetch,
    schedule,
    baseUrl: "https://app.test/",
    version,
    cache: cache ?? createChunkCache({ indexedDB }),
    ...options,
  });
  const answer = async () => {
    await settle();
    for (const call of fetch.calls) {
      if (call.settled) continue;
      const [, chunk, v] = call.url.match(/chunks\/([^?]+)\?v=(.+)$/);
      call.respond(`${chunk}@${v}`);
    }
    await settle();
    schedule.run();
    await settle();
  };
  return { store, fetch, schedule, loader, answer };
}

describe("loading with a persistent cache", () => {
  test("a reload serves the chunks from the cache without a request", async () => {
    const indexedDB = createFakeIndexedDB();
    const first = page(indexedDB);
    first.loader.setQuery(["a", "b"]);
    await first.answer();
    assert.equal(first.fetch.calls.length, 2);
    assert.deepEqual(first.store.getState().items, { a: "a@1", b: "b@1" });

    const reloaded = page(indexedDB);
    reloaded.loader.setQuery(["a", "b"]);
    await reloaded.answer();

    assert.equal(reloaded.fetch.calls.length, 0);
    assert.deepEqual(reloaded.store.getState().items, { a: "a@1", b: "b@1" });
    assert.equal(reloaded.store.getState().status.fromCache, 2);
    assert.equal(reloaded.store.getState().status.fromNetwork, 0);
  });

  test("only the chunks the cache misses go to the network", async () => {
    const indexedDB = createFakeIndexedDB();
    const first = page(indexedDB);
    first.loader.setQuery(["a"]);
    await first.answer();

    const reloaded = page(indexedDB);
    reloaded.loader.setQuery(["a", "b"]);
    await reloaded.answer();

    assert.deepEqual(
      reloaded.fetch.calls.map((call) => call.url),
      ["https://app.test/chunks/b?v=1"],
    );
    assert.deepEqual(reloaded.store.getState().items, { a: "a@1", b: "b@1" });
  });

  test("another version misses the cache and refetches; setVersion prunes the old entries", async () => {
    const indexedDB = createFakeIndexedDB();
    const cache = createChunkCache({ indexedDB });
    const first = page(indexedDB, { cache });
    first.loader.setQuery(["a"]);
    await first.answer();

    first.loader.setVersion(2);
    await first.answer();
    assert.deepEqual(
      first.fetch.calls.map((call) => call.url),
      ["https://app.test/chunks/a?v=1", "https://app.test/chunks/a?v=2"],
    );
    assert.deepEqual(first.store.getState().items, { a: "a@2" });
    await settle();
    const scope = JSON.stringify(["data", "items"]);
    assert.equal((await cache.read(scope, ["a"], 1)).size, 0, "the old version was pruned");
    assert.equal((await cache.read(scope, ["a"], 2)).size, 1);

    const reloaded = page(indexedDB, { version: 2 });
    reloaded.loader.setQuery(["a"]);
    await reloaded.answer();
    assert.equal(reloaded.fetch.calls.length, 0);
  });

  test("reads the missing chunks of a query in one cache call and writes fetched chunks in batches", async () => {
    const reads = [];
    const writes = [];
    const cache = {
      read: async (scope, keys, version) => (reads.push({ scope, keys, version }), new Map([["b", "cached-b"]])),
      write: async (scope, entries, version) => writes.push({ scope, keys: entries.map((e) => e.key), version }),
    };
    const { loader, store, answer } = page(null, { cache, name: "rows" });

    loader.setQuery(["a", "b", "c"]);
    await answer();

    assert.deepEqual(reads, [{ scope: "rows", keys: ["a", "b", "c"], version: 1 }]);
    assert.deepEqual(writes, [{ scope: "rows", keys: ["a", "c"], version: 1 }]);
    assert.deepEqual(store.getState().items, { a: "a@1", b: "cached-b", c: "c@1" });
  });

  test("the default scope keeps store and key apart, also for names with dots", async () => {
    const reads = [];
    const cache = { read: async (scope) => (reads.push(scope), new Map()), write: async () => {} };
    const stores = [createStore("a.b", { state: { c: null } }), createStore("a", { state: { "b.c": null } })];
    const options = { chunksFor: (q) => q, url: (k) => `/${k}`, cache, version: 1, baseUrl: "https://app.test/" };
    const pending = () => new Promise(() => {});
    const loaders = [
      createChunkLoader({ ...options, store: stores[0], key: "c", fetch: pending }),
      createChunkLoader({ ...options, store: stores[1], key: "b.c", fetch: pending }),
    ];

    for (const loader of loaders) loader.setQuery(["x"]);
    await settle();

    assert.deepEqual(reads, [JSON.stringify(["a.b", "c"]), JSON.stringify(["a", "b.c"])]);
    for (const loader of loaders) loader.destroy();
  });

  test("chunks read from the cache reach chunksKey as fetched ones do, as the cache returned them", async () => {
    const cached = { count: 1, columns: { id: new Uint32Array([7]) } };
    const scopes = [];
    const cache = {
      read: async (scope) => (scopes.push(scope), new Map([["a", cached]])),
      write: async () => {},
    };
    const { store, loader, answer } = page(null, { cache, key: undefined, chunksKey: "chunks" });

    loader.setQuery(["a", "b"]);
    await answer();

    const { chunks } = store.getState();
    assert.deepEqual(chunks.keys, ["a", "b"]);
    assert.equal(chunks.values[0], cached);
    assert.equal(chunks.values[1], "b@1");
    assert.equal(store.getState().status.fromCache, 1);
    assert.deepEqual(scopes, [JSON.stringify(["data", "chunks"])], "without key, the default scope names chunksKey");
  });

  test("a held chunk is published from memory without asking the cache", async () => {
    const reads = [];
    const cache = { read: async (_scope, keys) => (reads.push(keys), new Map()), write: async () => {} };
    const { loader, answer, fetch } = page(null, { cache });

    loader.setQuery(["a"]);
    await answer();
    loader.setQuery(["a"]);
    await answer();

    assert.deepEqual(reads, [["a"]]);
    assert.equal(fetch.calls.length, 1);
  });

  test("a server refusing the requested version (409) fails the chunk, and nothing is cached for it", async (t) => {
    t.mock.method(console, "error", () => {});
    const writes = [];
    const cache = { read: async () => new Map(), write: async (_scope, entries) => writes.push(entries) };
    const { loader, store, fetch, schedule } = page(null, { cache, version: 7 });

    loader.setQuery(["a"]);
    await settle();
    fetch.calls[0].respond({ error: "version 8 is served" }, { status: 409 });
    await settle();
    schedule.run();
    await settle();

    assert.deepEqual(store.getState().status.errors, [{ chunk: "a", message: "HTTP 409" }]);
    assert.equal(store.getState().items, null, "nothing was published");
    assert.deepEqual(writes, []);
    loader.setQuery(["a"]);
    await settle();
    assert.equal(fetch.calls.length, 2, "the next query asks again");
  });

  test("a cache that fails or answers garbage is skipped and the network serves the chunks", async () => {
    for (const read of [
      async () => {
        throw new Error("broken");
      },
      () => {
        throw new Error("sync throw");
      },
      async () => "not a map",
    ]) {
      const { loader, store, answer, fetch } = page(null, { cache: { read, write: async () => {} } });
      loader.setQuery(["a"]);
      await answer();

      assert.equal(fetch.calls.length, 1);
      assert.deepEqual(store.getState().items, { a: "a@1" });
    }
  });

  test("a broken IndexedDB does not break the loader", async (t) => {
    t.mock.method(console, "error", () => {});
    const indexedDB = createFakeIndexedDB();
    indexedDB.failOpen = new Error("UnknownError");
    const { loader, store, answer } = page(indexedDB);

    loader.setQuery(["a", "b"]);
    await answer();

    assert.deepEqual(store.getState().items, { a: "a@1", b: "b@1" });
  });

  test("needs a cache with read and write functions", () => {
    const store = createStore("x", { state: {} });
    const options = { store, key: "items", chunksFor: () => [], url: () => "/x" };

    assert.throws(() => createChunkLoader({ ...options, cache: {} }), TypeError);
    assert.throws(() => createChunkLoader({ ...options, cache: { read() {} } }), TypeError);
    assert.throws(() => createChunkLoader({ ...options, name: "" }), TypeError);
  });

  test("destroy still writes the chunks fetched since the last write", async () => {
    const writes = [];
    const cache = { read: async () => new Map(), write: async (_s, entries) => writes.push(entries.map((e) => e.key)) };
    const { loader, fetch } = page(null, { cache });
    loader.setQuery(["a"]);
    await settle();
    fetch.calls[0].respond("A");
    await new Promise((resolve) => setImmediate(resolve));

    loader.destroy();
    await settle();

    assert.deepEqual(writes, [["a"]]);
  });
});

describe("per-chunk versions", () => {
  // A page whose chunk URLs carry the chunk's own version too.
  const chunkPage = (indexedDB, options = {}) =>
    page(indexedDB, {
      url: (chunk, v, chunkVersion) => `/chunks/${chunk}?v=${v}${chunkVersion == null ? "" : `.${chunkVersion}`}`,
      ...options,
    });

  test("a chunk whose version changes is fetched again, alone, also past the cache", async () => {
    const indexedDB = createFakeIndexedDB();
    const first = chunkPage(indexedDB, { chunkVersionsKey: "chunkVersions" });
    first.loader.setQuery(["a", "b"]);
    await first.answer();
    assert.deepEqual(first.store.getState().items, { a: "a@1", b: "b@1" });

    // The server says b changed (a patch of one entry of the map).
    first.store.setState({ chunkVersions: { b: 2 } });
    await first.answer();
    assert.deepEqual(
      first.fetch.calls.map((call) => call.url),
      ["https://app.test/chunks/a?v=1", "https://app.test/chunks/b?v=1", "https://app.test/chunks/b?v=1.2"],
    );
    assert.deepEqual(first.store.getState().items, { a: "a@1", b: "b@1.2" });

    // A reload with the same chunk versions serves both from the cache, b at its new version.
    const reloaded = chunkPage(indexedDB, { chunkVersionsKey: "chunkVersions" });
    reloaded.store.setState({ chunkVersions: { b: 2 } });
    reloaded.loader.setQuery(["a", "b"]);
    await reloaded.answer();
    assert.equal(reloaded.fetch.calls.length, 0);
    assert.deepEqual(reloaded.store.getState().items, { a: "a@1", b: "b@1.2" });
  });

  test("the chunk versions 1 and \"1\" are different versions, as dataset versions are", async () => {
    const indexedDB = createFakeIndexedDB();
    const first = chunkPage(indexedDB, { chunkVersions: { a: 1 } });
    first.loader.setQuery(["a"]);
    await first.answer();
    first.loader.destroy();

    const second = chunkPage(indexedDB, { chunkVersions: { a: "1" } });
    second.loader.setQuery(["a"]);
    await second.answer();
    assert.equal(second.fetch.calls.length, 1, "the entry of version 1 is not served for version \"1\"");
  });

  test("setChunkVersions does the same without a store key, and the dataset version still drops everything", async () => {
    const indexedDB = createFakeIndexedDB();
    const { loader, fetch, store, answer, schedule } = chunkPage(indexedDB);
    loader.setQuery(["a", "b"]);
    await answer();
    loader.setChunkVersions({ a: "x" });
    await settle();
    schedule.run();
    assert.deepEqual(store.getState().items, { a: "a@1", b: "b@1" }, "the old value shows until the new one arrives");
    await answer();
    assert.deepEqual(store.getState().items, { a: "a@1.x", b: "b@1" });
    assert.equal(fetch.calls.length, 3);

    loader.setChunkVersions({ a: "x" });
    await answer();
    assert.equal(fetch.calls.length, 3, "unchanged versions fetch nothing");

    loader.setVersion(2);
    await answer();
    assert.deepEqual(store.getState().items, { a: "a@2.x", b: "b@2" });
  });

  test("checks its options", () => {
    const store = createStore("data", { state: {} });
    const valid = { store, key: "items", chunksFor: () => [], url: () => "/x" };
    assert.throws(() => createChunkLoader({ ...valid, chunkVersionsKey: "items" }), TypeError);
    assert.throws(() => createChunkLoader({ ...valid, chunkVersionsKey: "" }), TypeError);
    const loader = createChunkLoader(valid);
    assert.throws(() => loader.setChunkVersions([1]), TypeError);
    loader.destroy();
  });
});

describe("versionKey offline", () => {
  test("a loader with a cache warns when its versionKey is not persisted: offline it would load nothing", (t) => {
    const warnings = t.mock.method(console, "warn", () => {});
    const indexedDB = createFakeIndexedDB();
    const make = (store) =>
      createChunkLoader({
        store,
        key: "items",
        chunksFor: (query) => query,
        url: (chunk) => `/chunks/${chunk}`,
        versionKey: "itemsVersion",
        cache: createChunkCache({ indexedDB }),
      });

    make(createStore("plain", { state: { items: null, itemsVersion: 1 } })).destroy();
    assert.equal(warnings.mock.callCount(), 1);
    assert.match(String(warnings.mock.calls[0].arguments[0]), /"plain\.itemsVersion".*persist/);

    const persisted = createStore("persisted", {
      state: { items: null, itemsVersion: 1 },
      persist: { keys: ["itemsVersion"], storage: { get: async () => undefined, set: async () => {}, remove: async () => {} } },
    });
    make(persisted).destroy();
    assert.equal(warnings.mock.callCount(), 1);
  });
});
