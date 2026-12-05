import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { jsonEqual } from "../js/live_slice/json_equal.js";

describe("jsonEqual", () => {
  test("compares primitives like Object.is", () => {
    assert.equal(jsonEqual(1, 1), true);
    assert.equal(jsonEqual("a", "a"), true);
    assert.equal(jsonEqual(null, null), true);
    assert.equal(jsonEqual(NaN, NaN), true);
    assert.equal(jsonEqual(1, "1"), false);
    assert.equal(jsonEqual(0, -0), false);
    assert.equal(jsonEqual(null, undefined), false);
  });

  test("compares arrays by length and position", () => {
    assert.equal(jsonEqual([-10, 35, 5, 44], [-10, 35, 5, 44]), true);
    assert.equal(jsonEqual([1, 2], [2, 1]), false);
    assert.equal(jsonEqual([1, 2], [1, 2, 3]), false);
    assert.equal(jsonEqual([], []), true);
  });

  test("compares plain objects by keys and values, ignoring key order", () => {
    assert.equal(jsonEqual({ a: 1, b: 2 }, { b: 2, a: 1 }), true);
    assert.equal(jsonEqual({ a: 1 }, { a: 1, b: 2 }), false);
    assert.equal(jsonEqual({ a: 1, b: 2 }, { a: 1, c: 2 }), false);
    assert.equal(jsonEqual(Object.create(null), {}), true);
  });

  test("compares nested values structurally", () => {
    const a = { items: [{ sku: "tea", qty: 1 }], meta: { tags: ["x"] } };
    const b = { items: [{ sku: "tea", qty: 1 }], meta: { tags: ["x"] } };

    assert.equal(jsonEqual(a, b), true);
    assert.equal(jsonEqual(a, { ...b, items: [{ sku: "tea", qty: 2 }] }), false);
  });

  test("never equates an array with an object or a primitive with an object", () => {
    assert.equal(jsonEqual([], {}), false);
    assert.equal(jsonEqual({ 0: "a", length: 1 }, ["a"]), false);
    assert.equal(jsonEqual(null, {}), false);
    assert.equal(jsonEqual(1, [1]), false);
  });

  test("compares objects that are not plain JSON values by identity", () => {
    const date = new Date(0);

    assert.equal(jsonEqual(date, date), true);
    assert.equal(jsonEqual(new Date(0), new Date(0)), false);
    assert.equal(jsonEqual(new Map(), new Map()), false);
  });
});
