import { test, beforeEach, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

import { createStore, resetStores } from "../js/live_slice/store.js";
import { createMemoryStorage } from "../js/live_slice/storage.js";
import { createChunkLoader, jsonDecoder, pageChunks } from "../js/live_slice/data.js";
import { fakeFetch, manualSchedule, settle } from "./support/fake_chunks.js";

beforeEach(() => resetStores());

const BASE = "https://app.test/page";

// A loader over a plain store, with a manual scheduler and a fake fetch.
// Chunk keys are the query itself (an array of strings) unless `chunksFor`
// is given; each chunk is served at /chunks/<key>?v=<version>.
function setup(options = {}) {
  const store = createStore("data", { state: { items: null, status: null, ...options.state } });
  const fetch = options.fetch ?? fakeFetch();
  const schedule = manualSchedule();
  const combineCalls = [];
  const loader = createChunkLoader({
    store,
    key: "items",
    chunksFor: (query) => query,
    url: (chunk, version) => `/chunks/${chunk}?v=${version}`,
    combine: (values, keys) => {
      combineCalls.push(keys);
      return Object.fromEntries(keys.map((chunk, i) => [chunk, values[i]]));
    },
    fetch,
    schedule,
    baseUrl: BASE,
    version: 1,
    ...options.loader,
  });
  const updates = [];
  store.subscribe((state) => state.items, (items) => updates.push(items));
  return { store, fetch, schedule, loader, updates, combineCalls };
}

// Lets fetch replies, decoding and the loader's promise chains run, then
// runs the scheduled publish.
async function publish(schedule) {
  await settle();
  schedule.run();
}

describe("options", () => {
  test("needs a store, a key, chunksFor and url", () => {
    const store = createStore("data", { state: { items: null } });
    const valid = { store, key: "items", chunksFor: () => [], url: () => "/x" };

    assert.throws(() => createChunkLoader({ ...valid, store: {} }), TypeError);
    assert.throws(() => createChunkLoader({ ...valid, key: "" }), TypeError);
    assert.throws(() => createChunkLoader({ ...valid, chunksFor: undefined }), TypeError);
    assert.throws(() => createChunkLoader({ ...valid, url: "/x" }), TypeError);
    assert.throws(() => createChunkLoader({ ...valid, decode: "json" }), TypeError);
    assert.throws(() => createChunkLoader({ ...valid, combine: 1 }), TypeError);
    assert.throws(() => createChunkLoader({ ...valid, maxChunks: 0 }), TypeError);
    assert.throws(() => createChunkLoader({ ...valid, concurrency: 1.5 }), TypeError);
    assert.throws(() => createChunkLoader({ ...valid, statusKey: "items" }), TypeError);
    assert.throws(() => createChunkLoader({ ...valid, allowUrl: true }), TypeError);
    assert.throws(() => createChunkLoader({ ...valid, version: {} }), TypeError);
    assert.doesNotThrow(() => createChunkLoader(valid).destroy());
  });

  test("refuses a key the store persists: large values do not belong in its record", () => {
    const store = createStore("data", {
      state: { items: null },
      persist: { keys: ["items"], storage: createMemoryStorage(), locks: null, BroadcastChannel: null },
    });

    assert.throws(
      () => createChunkLoader({ store, key: "items", chunksFor: () => [], url: () => "/x" }),
      (error) => error instanceof TypeError && /persist/.test(error.message),
    );
  });

  describe("with a document", () => {
    let dom;
    beforeEach(() => {
      dom = new JSDOM(
        `<div id="data-store" phx-hook="LiveSlice" data-store="data" data-mirror='{"query":{"debounce":300},"items":{}}'></div>`,
      );
      globalThis.document = dom.window.document;
    });
    afterEach(() => {
      delete globalThis.document;
      dom.window.close();
    });

    test("refuses a key that a bridge on the page mirrors to the server", () => {
      const store = createStore("data", { state: { items: null, query: null } });
      const options = { store, chunksFor: () => [], url: () => "/x" };

      assert.throws(
        () => createChunkLoader({ ...options, key: "items" }),
        (error) => error instanceof TypeError && /mirror/.test(error.message),
      );
      assert.doesNotThrow(() => createChunkLoader({ ...options, key: "other" }).destroy());
    });
  });
});

describe("loading", () => {
  test("fetches each chunk of the query once, with the version, and publishes them in query order", async () => {
    const { fetch, schedule, loader, store } = setup();

    loader.setQuery(["b", "a"]);
    assert.deepEqual(
      fetch.calls.map((call) => call.url),
      ["https://app.test/chunks/b?v=1", "https://app.test/chunks/a?v=1"],
    );
    assert.equal(fetch.calls[0].init.headers.accept, "application/json");

    fetch.calls[1].respond({ name: "A" });
    fetch.calls[0].respond({ name: "B" });
    await publish(schedule);

    assert.deepEqual(Object.keys(store.getState().items), ["b", "a"]);
    assert.deepEqual(store.getState().items, { b: { name: "B" }, a: { name: "A" } });
  });

  test("publishes in batches: chunks that arrive before the scheduled publish make one store update", async () => {
    const { fetch, schedule, loader, updates } = setup();

    loader.setQuery(["a", "b", "c"]);
    for (const call of fetch.calls) call.respond(call.url);
    await settle();
    assert.equal(updates.length, 0, "nothing is published before the scheduler runs");

    schedule.run();
    assert.equal(updates.length, 1);
    assert.deepEqual(Object.keys(updates[0]), ["a", "b", "c"]);
  });

  test("publishes partial results as chunks arrive", async () => {
    const { fetch, schedule, loader, updates } = setup();

    loader.setQuery(["a", "b"]);
    fetch.calls[1].respond("B");
    await publish(schedule);
    assert.deepEqual(updates.at(-1), { b: "B" });

    fetch.calls[0].respond("A");
    await publish(schedule);
    assert.deepEqual(updates.at(-1), { a: "A", b: "B" });
  });

  test("a query that overlaps the held chunks fetches only the missing ones", async () => {
    const { fetch, schedule, loader, store } = setup();
    loader.setQuery(["a", "b"]);
    for (const call of fetch.calls) call.respond(call.url);
    await publish(schedule);

    loader.setQuery(["b", "c"]);

    assert.deepEqual(
      fetch.calls.map((call) => call.url.split("?")[0].split("/").at(-1)),
      ["a", "b", "c"],
    );
    await publish(schedule);
    assert.deepEqual(Object.keys(store.getState().items), ["b"], "held chunks are published at once");
  });

  test("shares a request still in flight with a later query that needs the same chunk", async () => {
    const { fetch, schedule, loader, store } = setup();

    loader.setQuery(["a", "b"]);
    loader.setQuery(["b", "c"]);
    loader.setQuery(["b"]);

    assert.equal(fetch.calls.filter((call) => call.url.includes("/b?")).length, 1);
    fetch.calls[1].respond("B");
    await publish(schedule);
    assert.deepEqual(store.getState().items, { b: "B" });
  });

  test("aborts the requests of chunks the query no longer needs and ignores their late replies", async () => {
    const { fetch, schedule, loader, store, combineCalls } = setup();

    loader.setQuery(["a", "b"]);
    loader.setQuery(["c"]);

    assert.equal(fetch.calls[0].init.signal.aborted, true);
    assert.equal(fetch.calls[1].init.signal.aborted, true);
    fetch.calls[0].respondLate("A");
    fetch.calls[2].respond("C");
    await publish(schedule);

    assert.deepEqual(store.getState().items, { c: "C" });
    assert.ok(combineCalls.every((keys) => !keys.includes("a")));
  });

  test("runs at most `concurrency` requests at once, in query order", async () => {
    const { fetch, schedule, loader } = setup({ loader: { concurrency: 2 } });

    loader.setQuery(["a", "b", "c", "d"]);
    assert.equal(fetch.calls.length, 2);

    fetch.calls[0].respond("A");
    await settle();
    assert.equal(fetch.calls.length, 3);
    assert.match(fetch.calls[2].url, /\/c\?/);

    loader.setQuery(["d", "b"]);
    await settle();
    assert.deepEqual(
      fetch.calls.slice(3).map((call) => call.url.split("?")[0].split("/").at(-1)),
      ["d"],
      "an aborted request frees its slot at once",
    );
    schedule.run();
  });

  test("passes the response and the chunk key to decode and uses its accept header", async () => {
    const decoded = [];
    const decode = async (response, chunk) => {
      decoded.push(chunk);
      return `${chunk}:${(await response.json()).n}`;
    };
    decode.accept = "application/x-test";
    const { fetch, schedule, loader, store } = setup({ loader: { decode } });

    loader.setQuery(["a"]);
    assert.equal(fetch.calls[0].init.headers.accept, "application/x-test");
    fetch.calls[0].respond({ n: 1 });
    await publish(schedule);

    assert.deepEqual(decoded, ["a"]);
    assert.deepEqual(store.getState().items, { a: "a:1" });
  });

  test("jsonDecoder parses the body as JSON and asks for JSON", async () => {
    assert.equal(jsonDecoder.accept, "application/json");
    assert.deepEqual(await jsonDecoder(new Response('{"a":[1,2]}')), { a: [1, 2] });
  });

  test("drops duplicate chunk keys and refuses anything but an array of strings", async () => {
    const { fetch, loader } = setup();

    loader.setQuery(["a", "a", "b"]);
    assert.equal(fetch.calls.length, 2);

    assert.throws(() => loader.setQuery("a"), TypeError);
    assert.throws(() => loader.setQuery([1]), TypeError);
    assert.throws(() => loader.setQuery([""]), TypeError);
  });
});

describe("failures", () => {
  test("a failed chunk is reported in the status and does not hold up the others", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const { fetch, schedule, loader, store } = setup({ loader: { statusKey: "status" } });

    loader.setQuery(["a", "b", "c"]);
    fetch.calls[0].respond("A");
    fetch.calls[1].respond({ error: "boom" }, { status: 500 });
    fetch.calls[2].fail(new TypeError("network down"));
    await publish(schedule);

    assert.deepEqual(store.getState().items, { a: "A" });
    assert.deepEqual(store.getState().status.errors, [
      { chunk: "b", message: "HTTP 500" },
      { chunk: "c", message: "network down" },
    ]);
    assert.equal(store.getState().status.loaded, 1);
    assert.equal(store.getState().status.loading, 0);
    assert.equal(errors.mock.callCount(), 2);
  });

  test("a failed chunk is fetched again by the next query that needs it", async (t) => {
    t.mock.method(console, "error", () => {});
    const { fetch, schedule, loader, store } = setup({ loader: { statusKey: "status" } });
    loader.setQuery(["a"]);
    fetch.calls[0].respond(null, { status: 503 });
    await publish(schedule);

    loader.setQuery(["a"]);
    assert.equal(fetch.calls.length, 2);
    fetch.calls[1].respond("A");
    await publish(schedule);

    assert.deepEqual(store.getState().items, { a: "A" });
    assert.deepEqual(store.getState().status.errors, []);
  });

  test("a decode that throws fails that chunk only", async (t) => {
    t.mock.method(console, "error", () => {});
    const decode = async (response, chunk) => {
      if (chunk === "bad") throw new SyntaxError("not JSON");
      return response.json();
    };
    const { fetch, schedule, loader, store } = setup({ loader: { decode, statusKey: "status" } });

    loader.setQuery(["bad", "good"]);
    fetch.calls[0].respond("x");
    fetch.calls[1].respond("G");
    await publish(schedule);

    assert.deepEqual(store.getState().items, { good: "G" });
    assert.deepEqual(store.getState().status.errors, [{ chunk: "bad", message: "not JSON" }]);
  });

  test("a combine that throws is reported and the next publish tries again", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    let broken = true;
    const combine = (values) => {
      if (broken) throw new Error("combine failed");
      return values;
    };
    const { fetch, schedule, loader, store } = setup({ loader: { combine } });
    loader.setQuery(["a"]);
    fetch.calls[0].respond("A");
    await publish(schedule);
    assert.equal(store.getState().items, null);
    assert.equal(errors.mock.callCount(), 1);

    broken = false;
    loader.setQuery(["a"]);
    schedule.run();
    assert.deepEqual(store.getState().items, ["A"]);
  });
});

describe("publishing", () => {
  test("an unchanged set of chunks is not combined or published again", async () => {
    const { fetch, schedule, loader, updates, combineCalls } = setup();
    loader.setQuery(["a", "b"]);
    for (const call of fetch.calls) call.respond(call.url);
    await publish(schedule);
    const combined = combineCalls.length;

    loader.setQuery(["a", "b"]);
    loader.setQuery(["a", "b"]);
    schedule.run();

    assert.equal(combineCalls.length, combined);
    assert.equal(updates.length, 1);
  });

  test("the default combine keys the chunk values by chunk key, in query order", async () => {
    const { fetch, schedule, loader, store } = setup({ loader: { combine: undefined } });

    loader.setQuery(["z", "y"]);
    fetch.calls[1].respond(2);
    fetch.calls[0].respond(1);
    await publish(schedule);

    assert.deepEqual(Object.entries(store.getState().items), [
      ["z", 1],
      ["y", 2],
    ]);
  });

  test("the status goes to statusKey in the same store update as the data", async () => {
    const { store, fetch, schedule, loader } = setup({ loader: { statusKey: "status" } });
    const seen = [];
    store.subscribe((state) => seen.push([state.items, state.status]));

    loader.setQuery(["a", "b"]);
    schedule.run();
    assert.deepEqual(store.getState().status, {
      total: 2,
      loaded: 0,
      loading: 2,
      errors: [],
      skipped: 0,
      held: 0,
      fromCache: 0,
      fromNetwork: 0,
    });

    fetch.calls[0].respond("A");
    fetch.calls[1].respond("B");
    await publish(schedule);

    assert.equal(seen.length, 2);
    assert.deepEqual(seen.at(-1)[1], {
      total: 2,
      loaded: 2,
      loading: 0,
      errors: [],
      skipped: 0,
      held: 2,
      fromCache: 0,
      fromNetwork: 2,
    });
    assert.deepEqual(loader.status(), seen.at(-1)[1]);
  });

  test("by default publishes on the next animation frame, or on a timer without frames", async (t) => {
    const make = (name) => {
      const store = createStore(name, { state: { items: null } });
      const fetch = fakeFetch();
      const loader = createChunkLoader({
        store,
        key: "items",
        chunksFor: (query) => query,
        url: (chunk) => `/c/${chunk}`,
        fetch,
        baseUrl: BASE,
      });
      loader.setQuery(["a"]);
      fetch.calls[0].respond("A");
      return store;
    };

    const timed = make("timed");
    await settle();
    assert.deepEqual(timed.getState().items, { a: "A" });

    const frames = [];
    globalThis.requestAnimationFrame = (callback) => frames.push(callback);
    globalThis.cancelAnimationFrame = () => {};
    t.after(() => {
      delete globalThis.requestAnimationFrame;
      delete globalThis.cancelAnimationFrame;
    });
    const framed = make("framed");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(framed.getState().items, null);
    assert.equal(frames.length, 1);
    frames[0]();
    assert.deepEqual(framed.getState().items, { a: "A" });
  });

  test("values are written to the confirmed state, under pending server actions", async () => {
    const store = createStore("data", {
      state: { items: null },
      actions: { touch: { apply: () => ({ touched: true }), server: "touch" } },
    });
    const fetch = fakeFetch();
    const schedule = manualSchedule();
    const loader = createChunkLoader({
      store,
      key: "items",
      chunksFor: (query) => query,
      url: (chunk) => `/c/${chunk}`,
      fetch,
      schedule,
      baseUrl: BASE,
    });
    store.actions.touch();

    loader.setQuery(["a"]);
    fetch.calls[0].respond("A");
    await publish(schedule);

    assert.deepEqual(store.getState().items, { a: "A" });
    assert.equal(store.getState().touched, true);
    store.reject(store.pending()[0].id, "test");
    assert.deepEqual(store.getState().items, { a: "A" }, "the loaded value is confirmed state");
  });
});

describe("keepPrevious", () => {
  // Loads ["a"] and publishes it.
  async function loaded(loaderOptions) {
    const page = setup({ loader: { statusKey: "status", ...loaderOptions } });
    page.loader.setQuery(["a"]);
    page.fetch.calls[0].respond("A");
    await publish(page.schedule);
    return page;
  }

  test("by default, a query that shares no chunk with the previous one publishes what it holds: nothing", async () => {
    const { schedule, loader, store } = await loaded();

    loader.setQuery(["b", "c"]);
    await publish(schedule);

    assert.deepEqual(store.getState().items, {});
  });

  test("keeps the last published value until a chunk of a query that shares none has loaded", async () => {
    const { fetch, schedule, loader, store } = await loaded({ keepPrevious: true });

    loader.setQuery(["b", "c"]);
    await publish(schedule);
    assert.deepEqual(store.getState().items, { a: "A" });
    assert.deepEqual(
      [store.getState().status.total, store.getState().status.loaded, store.getState().status.loading],
      [2, 0, 2],
      "the status follows the new query",
    );

    fetch.calls[1].respond("B");
    await publish(schedule);
    assert.deepEqual(store.getState().items, { b: "B" });
  });

  test("keeps it across a new version too, until a chunk of that version has loaded", async () => {
    const { fetch, schedule, loader, store } = await loaded({ keepPrevious: true });

    loader.setVersion(2);
    await publish(schedule);
    assert.deepEqual(store.getState().items, { a: "A" });

    fetch.calls[1].respond("A2");
    await publish(schedule);
    assert.deepEqual(store.getState().items, { a: "A2" });
  });

  test("publishes the empty value once nothing of the new query is still loading", async (t) => {
    t.mock.method(console, "error", () => {});
    const { fetch, schedule, loader, store } = await loaded({ keepPrevious: true });

    loader.setQuery(["b"]);
    fetch.calls[1].fail(new TypeError("offline"));
    await publish(schedule);
    assert.deepEqual(store.getState().items, {}, "every chunk of the query failed");

    loader.setQuery(["a"]); // still held
    await publish(schedule);
    assert.deepEqual(store.getState().items, { a: "A" });
    loader.setQuery([]);
    await publish(schedule);
    assert.deepEqual(store.getState().items, {}, "the query needs no chunk");
  });

  test("must be a boolean", () => {
    const store = createStore("data", { state: { items: null } });

    assert.throws(
      () => createChunkLoader({ store, key: "items", chunksFor: () => [], url: () => "/x", keepPrevious: "yes" }),
      TypeError,
    );
  });
});

describe("chunksKey", () => {
  // A loader that also publishes its chunks under `chunks`.
  const withChunks = (loaderOptions = {}) =>
    setup({ state: { chunks: null }, loader: { chunksKey: "chunks", ...loaderOptions } });

  test("publishes keys and values of the loaded chunks in query order, in the same update as key", async () => {
    const { store, fetch, schedule, loader } = withChunks({ statusKey: "status" });
    const seen = [];
    store.subscribe((state) => seen.push([state.items, state.chunks, state.status?.loaded]));

    loader.setQuery(["b", "a"]);
    fetch.calls[1].respond({ name: "A" });
    fetch.calls[0].respond({ name: "B" });
    await publish(schedule);

    assert.deepEqual(store.getState().chunks, { keys: ["b", "a"], values: [{ name: "B" }, { name: "A" }] });
    assert.equal(seen.length, 1, "one store update");
    assert.deepEqual(seen[0], [{ b: { name: "B" }, a: { name: "A" } }, store.getState().chunks, 2]);
  });

  test("hands out the decoded values the loader holds, not copies, in a frozen object", async () => {
    const decoded = { count: 2, columns: { id: new Uint32Array([1, 2]) } };
    const { store, fetch, schedule, loader } = withChunks({ decode: async () => decoded });

    loader.setQuery(["a"]);
    fetch.calls[0].respond(null);
    await publish(schedule);

    const { chunks } = store.getState();
    assert.equal(chunks.values[0], decoded);
    assert.equal(chunks.values[0].columns.id, decoded.columns.id);
    assert.ok(Object.isFrozen(chunks) && Object.isFrozen(chunks.keys) && Object.isFrozen(chunks.values));
  });

  test("publishes partial results, and an unchanged set not again", async () => {
    const { store, fetch, schedule, loader } = withChunks({ statusKey: "status" });
    const updates = [];
    store.subscribe((state) => state.chunks, (chunks) => updates.push(chunks.keys));

    loader.setQuery(["a", "b"]);
    fetch.calls[0].respond("A");
    await publish(schedule);
    fetch.calls[1].respond("B");
    await publish(schedule);
    loader.setQuery(["a", "b"]);
    schedule.run();

    assert.deepEqual(updates, [["a"], ["a", "b"]]);
  });

  test("holds only chunks of the current query: none held for an earlier one, none of another version", async () => {
    const { store, fetch, schedule, loader } = withChunks();
    loader.setQuery(["a", "b"]);
    fetch.calls[0].respond("A");
    fetch.calls[1].respond("B");
    await publish(schedule);

    loader.setQuery(["c", "b"]);
    await publish(schedule);
    assert.deepEqual(store.getState().chunks, { keys: ["b"], values: ["B"] });
    assert.equal(loader.status().held, 2, "a is still held, outside the query");

    fetch.calls[2].respond("C");
    await publish(schedule);
    assert.deepEqual(store.getState().chunks, { keys: ["c", "b"], values: ["C", "B"] });

    loader.setVersion(2);
    await publish(schedule);
    assert.deepEqual(store.getState().chunks, { keys: [], values: [] });
    fetch.calls[4].respond("B2");
    await publish(schedule);
    assert.deepEqual(store.getState().chunks, { keys: ["b"], values: ["B2"] });
  });

  test("follows keepPrevious as key does", async () => {
    const { store, fetch, schedule, loader } = withChunks({ keepPrevious: true });
    loader.setQuery(["a"]);
    fetch.calls[0].respond("A");
    await publish(schedule);
    const previous = store.getState().chunks;

    loader.setQuery(["b"]);
    await publish(schedule);
    assert.equal(store.getState().chunks, previous, "kept while no chunk of the new query has loaded");

    fetch.calls[1].respond("B");
    await publish(schedule);
    assert.deepEqual(store.getState().chunks, { keys: ["b"], values: ["B"] });
  });

  test("is published even when combine throws", async (t) => {
    t.mock.method(console, "error", () => {});
    const combine = () => {
      throw new Error("combine failed");
    };
    const { store, fetch, schedule, loader } = withChunks({ combine });

    loader.setQuery(["a"]);
    fetch.calls[0].respond("A");
    await publish(schedule);

    assert.equal(store.getState().items, null);
    assert.deepEqual(store.getState().chunks, { keys: ["a"], values: ["A"] });
  });

  test("without key, nothing is combined: only the chunks and the status are published", async () => {
    const { store, fetch, schedule, loader, combineCalls } = withChunks({
      key: undefined,
      combine: undefined,
      statusKey: "status",
    });

    loader.setQuery(["a"]);
    fetch.calls[0].respond("A");
    await publish(schedule);

    assert.deepEqual(store.getState().chunks, { keys: ["a"], values: ["A"] });
    assert.equal(store.getState().status.loaded, 1);
    assert.equal(store.getState().items, null);
    assert.equal("undefined" in store.getState(), false);
    assert.deepEqual(combineCalls, []);
  });

  test("without key, messages name the chunks key", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const { fetch, loader } = withChunks({ key: undefined, combine: undefined });

    loader.setQuery(["a"]);
    fetch.calls[0].fail(new TypeError("offline"));
    await settle();

    assert.match(String(errors.mock.calls[0].arguments[0]), /"data\.chunks"/);
  });

  test("checks its options: a key or a chunksKey, all keys different, combine only with key", () => {
    const store = createStore("data", { state: { items: null } });
    const valid = { store, key: "items", chunksKey: "chunks", chunksFor: () => [], url: () => "/x" };

    assert.throws(() => createChunkLoader({ ...valid, chunksKey: "" }), TypeError);
    assert.throws(() => createChunkLoader({ ...valid, chunksKey: 1 }), TypeError);
    assert.throws(() => createChunkLoader({ ...valid, chunksKey: "items" }), TypeError);
    assert.throws(() => createChunkLoader({ ...valid, statusKey: "chunks" }), TypeError);
    assert.throws(() => createChunkLoader({ ...valid, versionKey: "chunks" }), TypeError);
    assert.throws(() => createChunkLoader({ ...valid, key: undefined, chunksKey: undefined }), TypeError);
    assert.throws(
      () => createChunkLoader({ ...valid, key: undefined, combine: (values) => values }),
      (error) => error instanceof TypeError && /combine/.test(error.message),
    );
    assert.doesNotThrow(() => createChunkLoader(valid).destroy());
    assert.doesNotThrow(() => createChunkLoader({ ...valid, key: undefined }).destroy());
  });

  test("refuses a chunksKey the store persists", () => {
    const store = createStore("data", {
      state: { items: null, chunks: null },
      persist: { keys: ["chunks"], storage: createMemoryStorage(), locks: null, BroadcastChannel: null },
    });

    assert.throws(
      () => createChunkLoader({ store, key: "items", chunksKey: "chunks", chunksFor: () => [], url: () => "/x" }),
      (error) => error instanceof TypeError && /persist/.test(error.message),
    );
  });

  describe("with a document", () => {
    let dom;
    beforeEach(() => {
      dom = new JSDOM(`<div id="data-store" phx-hook="LiveSlice" data-store="data" data-mirror='{"chunks":{}}'></div>`);
      globalThis.document = dom.window.document;
    });
    afterEach(() => {
      delete globalThis.document;
      dom.window.close();
    });

    test("refuses a chunksKey that a bridge on the page mirrors to the server", () => {
      const store = createStore("data", { state: { items: null, chunks: null } });

      assert.throws(
        () => createChunkLoader({ store, chunksKey: "chunks", chunksFor: () => [], url: () => "/x" }),
        (error) => error instanceof TypeError && /mirror/.test(error.message),
      );
    });
  });
});

describe("memory bound", () => {
  test("holds at most maxChunks chunks and evicts the least recently used ones outside the query", async () => {
    const { fetch, schedule, loader } = setup({ loader: { maxChunks: 3 } });
    const fetched = () => fetch.calls.map((call) => call.url.split("?")[0].split("/").at(-1));
    const load = async (query) => {
      loader.setQuery(query);
      for (const call of fetch.calls) if (!call.settled) call.respond(call.url);
      await publish(schedule);
    };

    await load(["a", "b"]);
    await load(["c"]);
    await load(["a"]); // a is now more recent than b
    await load(["d"]); // evicts b, the least recently used
    assert.equal(loader.status().held, 3);

    await load(["a", "c", "d"]);
    assert.deepEqual(fetched(), ["a", "b", "c", "d"], "a, c and d were still held");
    await load(["b"]);
    assert.deepEqual(fetched(), ["a", "b", "c", "d", "b"], "b had been evicted");
    assert.equal(loader.status().held, 3);
  });

  test("never evicts a chunk of the current query, even one loaded before the chunk evicted", async () => {
    const { fetch, schedule, loader, store } = setup({ loader: { maxChunks: 2 } });
    const fetched = () => fetch.calls.map((call) => call.url.split("?")[0].split("/").at(-1));
    const load = async (query) => {
      loader.setQuery(query);
      for (const call of fetch.calls) if (!call.settled) call.respond(fetched()[fetch.calls.indexOf(call)].toUpperCase());
      await publish(schedule);
    };

    await load(["a"]);
    await load(["b"]); // holds a and b: both chunks maxChunks allows
    await load(["a", "c"]); // c makes three: one goes, and it is b, though a was loaded first

    assert.deepEqual(store.getState().items, { a: "A", c: "C" });
    assert.equal(loader.status().held, 2);
    await load(["c", "a"]);
    assert.deepEqual(fetched(), ["a", "b", "c"], "a and c were kept");
    await load(["b"]);
    assert.deepEqual(fetched(), ["a", "b", "c", "b"], "b was evicted");
  });

  test("a query of more than maxChunks chunks loads the first maxChunks and reports the rest as skipped", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const { fetch, loader } = setup({ loader: { maxChunks: 2 } });

    loader.setQuery(["a", "b", "c"]);
    loader.setQuery(["a", "b", "c", "d"]);

    assert.equal(fetch.calls.length, 2);
    assert.equal(loader.status().total, 2);
    assert.equal(loader.status().skipped, 2);
    assert.equal(warn.mock.callCount(), 1, "warned once");
  });

  test("asks chunksFor for at most maxChunks keys, and counts the keys it says it left out as skipped", (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const asked = [];
    const chunksFor = (query, options) => {
      asked.push(options);
      return Object.assign(query.slice(0, options.limit), { skipped: query.length - options.limit });
    };
    const { fetch, loader } = setup({ loader: { maxChunks: 2, chunksFor } });

    loader.setQuery(["a", "b", "c", "d", "e"]);

    assert.deepEqual(asked, [{ limit: 2 }]);
    assert.equal(fetch.calls.length, 2);
    assert.equal(loader.status().total, 2);
    assert.equal(loader.status().skipped, 3);
    assert.match(String(warn.mock.calls[0].arguments[0]), /needs 5 chunks/);
  });

  test("with pageChunks, a huge range without total loads its first pages at once", async (t) => {
    t.mock.method(console, "warn", () => {});
    const { fetch, loader } = setup({ loader: { maxChunks: 3, chunksFor: pageChunks({ pageSize: 10 }) } });

    loader.setQuery({ start: 0, end: 1e12 });

    assert.deepEqual(
      fetch.calls.map((call) => call.url),
      ["https://app.test/chunks/0?v=1", "https://app.test/chunks/1?v=1", "https://app.test/chunks/2?v=1"],
    );
    assert.equal(loader.status().skipped, 1e11 - 3);
  });

  test("a skipped count that is not a non-negative integer is refused", () => {
    const { loader } = setup({ loader: { chunksFor: (query) => Object.assign([...query], { skipped: -1 }) } });

    assert.throws(() => loader.setQuery(["a"]), TypeError);
  });
});

describe("versions", () => {
  test("setVersion drops the held chunks, aborts requests and reloads the query with the new version", async () => {
    const { fetch, schedule, loader, store } = setup();
    loader.setQuery(["a", "b"]);
    fetch.calls[0].respond("A1");
    await publish(schedule);

    loader.setVersion(2);

    assert.equal(fetch.calls[1].init.signal.aborted, true);
    assert.deepEqual(
      fetch.calls.slice(2).map((call) => call.url),
      ["https://app.test/chunks/a?v=2", "https://app.test/chunks/b?v=2"],
    );
    fetch.calls[1].respondLate("B1");
    fetch.calls[2].respond("A2");
    fetch.calls[3].respond("B2");
    await publish(schedule);
    assert.deepEqual(store.getState().items, { a: "A2", b: "B2" });
  });

  test("setVersion with the current version changes nothing", async () => {
    const { fetch, schedule, loader } = setup();
    loader.setQuery(["a"]);
    fetch.calls[0].respond("A");
    await publish(schedule);

    loader.setVersion(1);

    assert.equal(fetch.calls.length, 1);
    assert.equal(loader.status().held, 1);
  });
});

describe("URL policy", () => {
  test("fetches only http(s) URLs of the page's origin unless allowUrl accepts them", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const allowed = [];
    const { fetch, schedule, loader, store } = setup({
      loader: {
        statusKey: "status",
        url: (chunk) =>
          ({
            same: "/same",
            other: "https://other.test/x",
            data: "data:application/json,1",
            tiles: "https://tiles.test/t",
          })[chunk],
        allowUrl: (url) => (allowed.push(url.href), url.origin === "https://tiles.test"),
      },
    });

    loader.setQuery(["same", "other", "data", "tiles"]);

    assert.deepEqual(
      fetch.calls.map((call) => call.url),
      ["https://app.test/same", "https://tiles.test/t"],
    );
    assert.deepEqual(allowed, ["https://other.test/x", "data:application/json,1", "https://tiles.test/t"]);
    schedule.run();
    assert.deepEqual(
      store.getState().status.errors.map((error) => error.chunk),
      ["other", "data"],
    );
    assert.match(store.getState().status.errors[0].message, /refus/);
    assert.equal(errors.mock.callCount(), 2);
  });

  test("an allowUrl that throws refuses the URL", async (t) => {
    t.mock.method(console, "error", () => {});
    const { fetch, loader } = setup({
      loader: {
        url: () => "https://other.test/x",
        allowUrl: () => {
          throw new Error("bad policy");
        },
      },
    });

    loader.setQuery(["a"]);

    assert.equal(fetch.calls.length, 0);
    assert.equal(loader.status().errors.length, 1);
  });
});

describe("destroy", () => {
  test("aborts the requests in flight and publishes nothing more", async () => {
    const { fetch, schedule, loader, updates } = setup();
    loader.setQuery(["a"]);

    loader.destroy();
    fetch.calls[0].respondLate("A");
    await publish(schedule);
    loader.setQuery(["b"]);
    loader.setVersion(3);
    schedule.run();

    assert.equal(fetch.calls[0].init.signal.aborted, true);
    assert.equal(fetch.calls.length, 1);
    assert.deepEqual(updates, []);
    assert.doesNotThrow(() => loader.destroy());
  });
});
