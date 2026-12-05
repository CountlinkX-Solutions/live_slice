import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { tileChunks } from "../js/live_slice/maplibre.js";

const parse = (key) => key.split("/").map(Number);
const sorted = (keys) => [...keys].sort();

describe("tileChunks", () => {
  test("maps a bbox to the z/x/y keys of the Web Mercator tiles it touches", () => {
    const chunksFor = tileChunks({ zoom: 1 });

    assert.deepEqual(sorted(chunksFor([-180, -85, 180, 85])), ["1/0/0", "1/0/1", "1/1/0", "1/1/1"]);
    assert.deepEqual(chunksFor([10, 10, 20, 20]), ["1/1/0"]);
    assert.deepEqual(chunksFor([-20, -20, -10, -10]), ["1/0/1"]);
  });

  test("uses the standard tile math", () => {
    // Paris (2.35, 48.86) is in tile 10/518/352; the bbox is a point there.
    assert.deepEqual(tileChunks({ zoom: 10 })([2.35, 48.86, 2.35, 48.86]), ["10/518/352"]);
    // Sydney (151.21, -33.87) is in tile 8/235/153.
    assert.deepEqual(tileChunks({ zoom: 8 })([151.21, -33.87, 151.21, -33.87]), ["8/235/153"]);
  });

  test("a bbox edge on a tile boundary does not take the next tile", () => {
    assert.deepEqual(tileChunks({ zoom: 1 })([0, 0, 180, 85]), ["1/1/0"]);
    assert.deepEqual(sorted(tileChunks({ zoom: 2 })([-90, 0, 0, 70])), ["2/1/0", "2/1/1"]);
  });

  test("clamps latitudes to the Web Mercator range", () => {
    assert.deepEqual(sorted(tileChunks({ zoom: 1 })([10, -90, 20, 90])), ["1/1/0", "1/1/1"]);
  });

  test("handles a bbox that crosses the antimeridian, as west > east or unwrapped", () => {
    const chunksFor = tileChunks({ zoom: 2 });
    const expected = ["2/0/1", "2/3/1"];

    assert.deepEqual(sorted(chunksFor([170, 10, -170, 20])), expected);
    assert.deepEqual(sorted(chunksFor([170, 10, 190, 20])), expected);
    assert.deepEqual(sorted(chunksFor([-190, 10, -170, 20])), expected);
    assert.deepEqual(sorted(chunksFor([-200, 10, 300, 20])), ["2/0/1", "2/1/1", "2/2/1", "2/3/1"]);
  });

  test("lists each tile once when an antimeridian crossing spans every column at a low zoom", () => {
    assert.deepEqual(tileChunks({ zoom: 0 })([170, 10, -170, 20]), ["0/0/0"]);
    assert.deepEqual(sorted(tileChunks({ zoom: 1 })([-100, 10, 190, 20])), ["1/0/0", "1/1/0"]);
  });

  test("reads the bounds and zoom of bindMap's default viewport", () => {
    const chunksFor = tileChunks({ zoomFor: (viewport) => viewport.zoom });

    assert.deepEqual(chunksFor({ center: [15, 15], zoom: 1.7, bounds: [10, 10, 20, 20] }), ["1/1/0"]);
  });

  test("without zoom or zoomFor takes the viewport's zoom, rounded down and clamped", () => {
    const chunksFor = tileChunks({ minZoom: 2, maxZoom: 5 });

    assert.equal(parse(chunksFor({ zoom: 3.9, bounds: [10, 10, 11, 11] })[0])[0], 3);
    assert.equal(parse(chunksFor({ zoom: 0, bounds: [10, 10, 11, 11] })[0])[0], 2);
    assert.equal(parse(chunksFor({ zoom: 12, bounds: [10, 10, 11, 11] })[0])[0], 5);
  });

  test("lowers the zoom until the bbox needs at most maxTiles tiles", () => {
    const chunksFor = tileChunks({ zoom: 6, maxTiles: 4 });

    const keys = chunksFor([-10, 35, 30, 60]);

    assert.ok(keys.length <= 4);
    const zooms = new Set(keys.map((key) => parse(key)[0]));
    assert.equal(zooms.size, 1);
    assert.ok([...zooms][0] < 6);
    assert.equal(tileChunks({ zoom: 6, maxTiles: 4 })([0, 0, 1, 1]).length, 1);
  });

  test("at minZoom keeps the maxTiles tiles nearest the center", () => {
    const keys = tileChunks({ zoom: 3, minZoom: 3, maxTiles: 2 })([-180, -85, 180, 85]);

    assert.equal(keys.length, 2);
    for (const key of keys) {
      const [, x, y] = parse(key);
      assert.ok([3, 4].includes(x) && [3, 4].includes(y), key);
    }
  });

  test("orders the tiles from the center of the bbox outwards", () => {
    const keys = tileChunks({ zoom: 3 })([-180, -85, 180, 85]);

    assert.equal(keys.length, 64);
    const [, x, y] = parse(keys[0]);
    assert.ok([3, 4].includes(x) && [3, 4].includes(y));
    const corners = ["3/0/0", "3/7/0", "3/0/7", "3/7/7"];
    assert.ok(corners.every((corner) => keys.indexOf(corner) >= 60));
  });

  test("at minZoom, a view of far more tiles than maxTiles costs about maxTiles tiles", () => {
    // A world view at zoom 14 touches some 2^14 x 2^14 tiles: listing them all before keeping 64 would take
    // minutes and gigabytes. The center of this bbox is the corner of four tiles at (8192, 8192).
    const chunksFor = tileChunks({ minZoom: 14, maxZoom: 16, maxTiles: 64 });

    const started = performance.now();
    const keys = chunksFor({ zoom: 1.5, bounds: [-200, -80, 200, 80] });
    const elapsed = performance.now() - started;

    assert.equal(keys.length, 64);
    assert.equal(new Set(keys).size, 64);
    assert.deepEqual(sorted(keys.slice(0, 4)), ["14/8191/8191", "14/8191/8192", "14/8192/8191", "14/8192/8192"]);
    for (const key of keys) {
      const [z, x, y] = parse(key);
      assert.equal(z, 14);
      assert.ok((x + 0.5 - 8192) ** 2 + (y + 0.5 - 8192) ** 2 <= 25, `${key} is among the nearest to the center`);
    }
    assert.ok(elapsed < 1000, `took ${elapsed.toFixed(0)} ms`);
  });

  test("keeps the tiles nearest the real center of a view that spans every column, around the antimeridian", () => {
    const chunksFor = tileChunks({ zoom: 2, minZoom: 2, maxTiles: 4 });

    // Centered on the antimeridian (longitude 179.95): the Pacific, columns 3 and 0 at zoom 2.
    assert.deepEqual(sorted(chunksFor([0, -60, 359.9, 60])), ["2/0/1", "2/0/2", "2/3/1", "2/3/2"]);
    // Centered on longitude 100: columns 3 and 2, not those around longitude 0.
    assert.deepEqual(sorted(chunksFor([-70, -60, 270, 60])), ["2/2/1", "2/2/2", "2/3/1", "2/3/2"]);
    // Below maxTiles, every tile is listed, from that center outwards.
    const all = tileChunks({ zoom: 2 })([0, -85, 359.9, 85]);
    assert.equal(all.length, 16);
    assert.deepEqual(sorted(all.slice(0, 4)), ["2/0/1", "2/0/2", "2/3/1", "2/3/2"]);
  });

  test("no viewport needs no tile; a malformed one or bad options throw", () => {
    const chunksFor = tileChunks({ zoom: 3 });

    assert.deepEqual(chunksFor(null), []);
    assert.deepEqual(chunksFor({ center: [0, 0], zoom: 3, bounds: null }), []);
    assert.throws(() => chunksFor([0, 0, 1]), TypeError);
    assert.throws(() => chunksFor([0, 10, 1, 5]), TypeError);
    assert.throws(() => chunksFor([0, NaN, 1, 5]), TypeError);
    assert.throws(() => tileChunks({ zoom: 3, zoomFor: () => 3 }), TypeError);
    assert.throws(() => tileChunks({ zoom: -1 }), TypeError);
    assert.throws(() => tileChunks({ maxTiles: 0 }), TypeError);
    assert.throws(() => tileChunks({ minZoom: 5, maxZoom: 2 }), TypeError);
    assert.throws(() => tileChunks({ zoomFor: () => "3" })([0, 0, 1, 1]), TypeError);
  });
});
