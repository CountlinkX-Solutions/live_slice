import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { createChunkCache, estimateSize } from "../js/live_slice/chunk_cache.js";
import { createFakeIndexedDB } from "./support/fake_indexed_db.js";

// A cache on `indexedDB`; a second cache on the same fake behaves like the
// same page after a reload, or like another tab.
const cacheOn = (indexedDB, options = {}) => createChunkCache({ indexedDB, ...options });

const keysOf = (map) => [...map.keys()].sort();

describe("reading and writing", () => {
  test("a chunk written in one page is read back in the next one", async () => {
    const indexedDB = createFakeIndexedDB();
    await cacheOn(indexedDB).write("tiles", [{ key: "1/0/0", value: { n: 1 } }, { key: "1/1/0", value: [2] }], 7);

    const read = await cacheOn(indexedDB).read("tiles", ["1/0/0", "1/1/0", "1/1/1"], 7);

    assert.deepEqual(keysOf(read), ["1/0/0", "1/1/0"]);
    assert.deepEqual(read.get("1/0/0"), { n: 1 });
    assert.deepEqual(read.get("1/1/0"), [2]);
  });

  test("typed arrays and ArrayBuffers round-trip with structured clone, not JSON", async () => {
    const indexedDB = createFakeIndexedDB();
    const buffer = new ArrayBuffer(16);
    const floats = new Float32Array(buffer, 0, 2);
    floats.set([1.5, -2.25]);
    const value = { floats, ids: new Uint32Array([1, 2, 3]), raw: new Uint8Array([9, 8]).buffer };

    await cacheOn(indexedDB).write("data", [{ key: "a", value }], 1);
    const read = (await cacheOn(indexedDB).read("data", ["a"], 1)).get("a");

    assert.ok(read.floats instanceof Float32Array);
    assert.deepEqual([...read.floats], [1.5, -2.25]);
    assert.ok(read.ids instanceof Uint32Array);
    assert.deepEqual([...read.ids], [1, 2, 3]);
    assert.ok(read.raw instanceof ArrayBuffer);
    assert.deepEqual([...new Uint8Array(read.raw)], [9, 8]);
  });

  test("an entry of another dataset version or another cache version is a miss", async () => {
    const indexedDB = createFakeIndexedDB();
    await cacheOn(indexedDB, { version: 1 }).write("tiles", [{ key: "a", value: 1 }], "v1");

    assert.equal((await cacheOn(indexedDB, { version: 1 }).read("tiles", ["a"], "v2")).size, 0);
    assert.equal((await cacheOn(indexedDB, { version: 2 }).read("tiles", ["a"], "v1")).size, 0);
    assert.equal((await cacheOn(indexedDB, { version: 1 }).read("tiles", ["a"], "v1")).size, 1);
  });

  test("scopes keep the same chunk key apart", async () => {
    const indexedDB = createFakeIndexedDB();
    const cache = cacheOn(indexedDB);
    await cache.write("a", [{ key: "k", value: "A" }], 1);
    await cache.write("b", [{ key: "k", value: "B" }], 1);

    assert.equal((await cache.read("a", ["k"], 1)).get("k"), "A");
    assert.equal((await cache.read("b", ["k"], 1)).get("k"), "B");
  });

  test("a new value replaces the entry of the same key", async () => {
    const cache = cacheOn(createFakeIndexedDB());
    await cache.write("s", [{ key: "k", value: "old" }], 1);
    await cache.write("s", [{ key: "k", value: "new" }], 2);

    assert.equal((await cache.read("s", ["k"], 2)).get("k"), "new");
    assert.deepEqual(await cache.usage(), { entries: 1, bytes: estimateSize("new") });
  });

  test("uses its own database, apart from the stores' records", async () => {
    const indexedDB = createFakeIndexedDB();
    await cacheOn(indexedDB).write("s", [{ key: "k", value: 1 }], 1);
    await cacheOn(indexedDB, { name: "other_cache" }).write("s", [{ key: "k", value: 2 }], 1);

    assert.deepEqual([...indexedDB.databases.keys()].sort(), ["live_slice_chunks", "other_cache"]);
  });
});

describe("bounds", () => {
  test("keeps at most maxEntries entries, evicting the least recently used", async () => {
    const indexedDB = createFakeIndexedDB();
    const cache = cacheOn(indexedDB, { maxEntries: 3 });
    for (const key of ["a", "b", "c"]) await cache.write("s", [{ key, value: key }], 1);
    await cache.read("s", ["a"], 1); // a is now more recent than b and c
    await tick();

    await cache.write("s", [{ key: "d", value: "d" }], 1);

    assert.deepEqual(keysOf(await cache.read("s", ["a", "b", "c", "d"], 1)), ["a", "c", "d"]);
    assert.equal((await cache.usage()).entries, 3);
  });

  test("keeps the estimated size at most maxBytes, and never stores an entry larger than that", async () => {
    const cache = cacheOn(createFakeIndexedDB(), { maxBytes: 100 });
    await cache.write("s", [{ key: "a", value: new Uint8Array(40) }], 1);
    await cache.write("s", [{ key: "b", value: new Uint8Array(40) }], 1);
    await cache.write("s", [{ key: "c", value: new Uint8Array(40) }], 1);
    await cache.write("s", [{ key: "huge", value: new Uint8Array(101) }], 1);

    assert.deepEqual(keysOf(await cache.read("s", ["a", "b", "c", "huge"], 1)), ["b", "c"]);
    assert.deepEqual(await cache.usage(), { entries: 2, bytes: 80 });
  });

  test("two tabs writing at once keep the bound and the totals consistent", async () => {
    const indexedDB = createFakeIndexedDB();
    const one = cacheOn(indexedDB, { maxEntries: 5 });
    const two = cacheOn(indexedDB, { maxEntries: 5 });

    await Promise.all(
      Array.from({ length: 8 }, (_, i) => (i % 2 ? one : two).write("s", [{ key: `k${i}`, value: i }], 1)),
    );

    const all = await one.read("s", Array.from({ length: 8 }, (_, i) => `k${i}`), 1);
    assert.equal(all.size, 5);
    assert.deepEqual(await two.usage(), { entries: 5, bytes: 5 * estimateSize(0) });
  });
});

describe("versions and clearing", () => {
  test("prune removes the entries of a scope with another version, and only those", async () => {
    const indexedDB = createFakeIndexedDB();
    const cache = cacheOn(indexedDB);
    await cache.write("s", [{ key: "old", value: 1 }], 1);
    await cache.write("s", [{ key: "new", value: 2 }], 2);
    await cache.write("other", [{ key: "x", value: 3 }], 1);

    await cache.prune("s", 2);

    assert.equal((await cache.read("s", ["old"], 1)).size, 0);
    assert.equal((await cache.read("s", ["new"], 2)).size, 1);
    assert.equal((await cache.read("other", ["x"], 1)).size, 1);
    assert.equal((await cache.usage()).entries, 2);
  });

  test("clear removes every entry", async () => {
    const cache = cacheOn(createFakeIndexedDB());
    await cache.write("s", [{ key: "a", value: 1 }], 1);

    await cache.clear();

    assert.equal((await cache.read("s", ["a"], 1)).size, 0);
    assert.deepEqual(await cache.usage(), { entries: 0, bytes: 0 });
  });
});

describe("failures degrade to no cache", () => {
  test("without IndexedDB every read misses and every write is a no-op", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const cache = createChunkCache({ indexedDB: undefined });

    assert.equal((await cache.read("s", ["a"], 1)).size, 0);
    await cache.write("s", [{ key: "a", value: 1 }], 1);
    await cache.prune("s", 1);
    assert.deepEqual(await cache.usage(), { entries: 0, bytes: 0 });
    assert.equal(errors.mock.callCount(), 1, "the failure is reported once");
  });

  test("a failed open misses, and a later call opens again", async (t) => {
    t.mock.method(console, "error", () => {});
    const indexedDB = createFakeIndexedDB();
    const cache = cacheOn(indexedDB);
    indexedDB.failOpen = new Error("UnknownError");
    assert.equal((await cache.read("s", ["a"], 1)).size, 0);

    indexedDB.failOpen = null;
    await cache.write("s", [{ key: "a", value: 1 }], 1);
    assert.equal((await cache.read("s", ["a"], 1)).size, 1);
  });

  test("a failed write stores nothing and rejects nothing", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const indexedDB = createFakeIndexedDB();
    const cache = cacheOn(indexedDB);
    indexedDB.failWrites = new DOMException("quota", "QuotaExceededError");

    await cache.write("s", [{ key: "a", value: 1 }], 1);
    await cache.write("s", [{ key: "b", value: () => {} }], 1);

    indexedDB.failWrites = null;
    assert.equal((await cache.read("s", ["a"], 1)).size, 0);
    assert.equal(errors.mock.callCount(), 1);
    assert.match(String(errors.mock.calls[0].arguments[1]), /quota/, "reports the failed request's error");
  });

  test("a value that cannot be cloned is skipped without failing the batch", async (t) => {
    t.mock.method(console, "error", () => {});
    const cache = cacheOn(createFakeIndexedDB());

    await cache.write("s", [{ key: "fn", value: { f: () => {} } }, { key: "ok", value: 1 }], 1);

    assert.deepEqual(keysOf(await cache.read("s", ["fn", "ok"], 1)), ["ok"]);
  });

  test("a connection closed by another tab or the browser is reopened", async () => {
    const indexedDB = createFakeIndexedDB();
    const cache = cacheOn(indexedDB);
    await cache.write("s", [{ key: "a", value: 1 }], 1);

    indexedDB.versionChange();
    assert.equal((await cache.read("s", ["a"], 1)).size, 1);
    indexedDB.forceClose();
    assert.equal((await cache.read("s", ["a"], 1)).size, 1);
    assert.equal(indexedDB.opens.length, 3);
  });

  test("a read does not wait longer than readTimeout, also when another tab blocks the open", async (t) => {
    t.mock.method(console, "error", () => {});
    const indexedDB = createFakeIndexedDB();
    indexedDB.blockOpens = true;
    const cache = cacheOn(indexedDB, { readTimeout: 20, blockedTimeout: 10_000 });

    const started = Date.now();
    const read = await cache.read("s", ["a"], 1);

    assert.equal(read.size, 0);
    assert.ok(Date.now() - started < 1000);
    indexedDB.unblock();
  });
});

describe("estimateSize", () => {
  test("counts the bytes of buffers once each and about the JSON length of the rest", () => {
    const buffer = new ArrayBuffer(64);
    assert.equal(estimateSize(buffer), 64);
    assert.equal(estimateSize(new Float64Array(4)), 32);
    assert.equal(
      estimateSize({ a: new Float32Array(buffer, 0, 4), b: new Uint8Array(buffer, 16, 4) }),
      64 + estimateSize({ a: null, b: null }) - 2 * estimateSize(null),
      "two views of one buffer count the buffer once, as structured clone stores it",
    );
    assert.equal(estimateSize("abc"), 5);
    assert.equal(estimateSize(12.5), 8);
    assert.ok(estimateSize({ name: "x", list: [1, 2, 3] }) >= JSON.stringify({ name: "x", list: [1, 2, 3] }).length);

    const cyclic = { a: 1 };
    cyclic.self = cyclic;
    assert.ok(Number.isFinite(estimateSize(cyclic)));
  });

  test("counts what structured clone keeps of a Map, a Set, a Blob, a Date and a RegExp", () => {
    const strings = Array.from({ length: 1000 }, (_, i) => `${i}`.padStart(100, "x"));
    const listed = estimateSize(strings);

    assert.ok(estimateSize(new Map(strings.map((s, i) => [i, s]))) >= listed, "a Map counts its keys and values");
    assert.ok(estimateSize(new Set(strings)) >= listed, "a Set counts its values");
    assert.ok(estimateSize(new Blob([new Uint8Array(1 << 20)])) >= 1 << 20, "a Blob counts its bytes");
    assert.ok(estimateSize(new Date(0)) >= 8);
    assert.ok(estimateSize(/x{1000}/) >= "x{1000}".length);

    const nested = new Map([["self", null]]);
    nested.set("self", nested);
    assert.ok(Number.isFinite(estimateSize(nested)));
  });

  test("a Map larger than maxBytes is not stored", async () => {
    const indexedDB = createFakeIndexedDB();
    const cache = cacheOn(indexedDB, { maxBytes: 10_000 });
    const big = new Map(Array.from({ length: 1000 }, (_, i) => [i, "x".repeat(100)]));

    await cache.write("s", [{ key: "big", value: big }], 1);

    assert.deepEqual(await cache.usage(), { entries: 0, bytes: 0 });
  });
});

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 5));
}
