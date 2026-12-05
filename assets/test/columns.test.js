import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

import { columnsDecoder, decodeColumns } from "../js/live_slice/data.js";
import { encodeColumns } from "./support/columns_encoder.js";

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

// The fixture as an ArrayBuffer of its own, starting at offset 0.
function fixtureBuffer() {
  const bytes = fixture("columns.bin");
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

const INVALID = /^live_slice: invalid columns data/;

// Asserts that decoding throws the decoder's own error, never another one
// (a RangeError from a typed array would mean it read out of bounds).
function assertInvalid(input, pattern = INVALID) {
  assert.throws(
    () => decodeColumns(input),
    (error) => error instanceof Error && !(error instanceof RangeError) && pattern.test(error.message),
  );
}

// A deterministic pseudo-random generator (mulberry32).
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("decodeColumns", () => {
  test("decodes the fixture written by the Elixir encoder (LiveSlice.Columns)", () => {
    const expected = JSON.parse(fixture("columns.json"));
    const decoded = decodeColumns(fixtureBuffer());
    const { columns } = decoded;

    assert.equal(decoded.count, expected.count);
    assert.deepEqual(Object.keys(columns), ["id", "lon", "lat", "temp", "level", "kind", "label"]);
    assert.ok(columns.id instanceof Uint32Array);
    assert.ok(columns.lon instanceof Float64Array);
    assert.ok(columns.lat instanceof Float32Array);
    assert.ok(columns.temp instanceof Int32Array);
    assert.ok(columns.level instanceof Uint8Array);
    assert.deepEqual([...columns.id], expected.columns.id);
    assert.deepEqual([...columns.lon], expected.columns.lon);
    assert.deepEqual([...columns.lat], expected.columns.lat.map(Math.fround));
    assert.deepEqual([...columns.temp], expected.columns.temp);
    assert.deepEqual([...columns.level], expected.columns.level);
    assert.deepEqual(columns.kind, expected.columns.kind);
    assert.deepEqual(columns.label, expected.columns.label);
  });

  test("the Elixir encoder and an encoder written from the specification produce the same bytes", () => {
    const expected = JSON.parse(fixture("columns.json"));
    const order = Object.keys(decodeColumns(fixtureBuffer()).columns);

    const encoded = encodeColumns(
      order.map((name) => ({ name, type: expected.types[name], values: expected.columns[name] })),
    );

    assert.deepEqual(new Uint8Array(encoded), new Uint8Array(fixtureBuffer()));
  });

  test("gives the column names in the order of the data, which an object does not keep for integer-like names", () => {
    const decoded = decodeColumns(
      encodeColumns([
        { name: "2021", type: "uint8", values: [1] },
        { name: "2020", type: "uint8", values: [2] },
        { name: "b", type: "uint8", values: [3] },
        { name: "10", type: "uint8", values: [4] },
      ]),
    );

    assert.deepEqual(decoded.names, ["2021", "2020", "b", "10"]);
    assert.deepEqual(
      decoded.names.map((name) => decoded.columns[name][0]),
      [1, 2, 3, 4],
    );
    assert.deepEqual(decodeColumns(fixtureBuffer()).names, ["id", "lon", "lat", "temp", "level", "kind", "label"]);
  });

  test("numeric columns are views into the buffer, not copies", () => {
    const buffer = fixtureBuffer();
    const { columns } = decodeColumns(buffer);

    for (const name of ["id", "lon", "lat", "temp", "level"]) assert.equal(columns[name].buffer, buffer);
  });

  test("accepts a typed array view, copying it only when its offset is not 8-byte aligned", () => {
    const bytes = new Uint8Array(fixtureBuffer());
    const expected = decodeColumns(fixtureBuffer());

    const aligned = new Uint8Array(bytes.length + 8);
    aligned.set(bytes, 8);
    const fromAligned = decodeColumns(aligned.subarray(8));
    assert.equal(fromAligned.columns.lon.buffer, aligned.buffer);
    assert.deepEqual([...fromAligned.columns.lon], [...expected.columns.lon]);

    const misaligned = new Uint8Array(bytes.length + 3);
    misaligned.set(bytes, 3);
    const fromMisaligned = decodeColumns(misaligned.subarray(3));
    assert.notEqual(fromMisaligned.columns.lon.buffer, misaligned.buffer);
    assert.deepEqual([...fromMisaligned.columns.lon], [...expected.columns.lon]);
    assert.deepEqual(fromMisaligned.columns.label, expected.columns.label);
  });

  test("a column named __proto__ is an own property", () => {
    const decoded = decodeColumns(encodeColumns([{ name: "__proto__", type: "uint8", values: [1] }]));

    assert.ok(Object.hasOwn(decoded.columns, "__proto__"));
    assert.deepEqual([...decoded.columns["__proto__"]], [1]);
  });

  test("round-trips random columns of every type", () => {
    const next = random(20261130);
    const pick = (list) => list[Math.floor(next() * list.length)];
    const generators = {
      float64: () => (next() - 0.5) * 1e9,
      float32: () => Math.fround((next() - 0.5) * 1e4),
      int32: () => Math.floor(next() * 2 ** 32) - 2 ** 31,
      uint32: () => Math.floor(next() * 2 ** 32),
      uint8: () => Math.floor(next() * 256),
      int16: () => Math.floor(next() * 2 ** 16) - 2 ** 15,
      uint16: () => Math.floor(next() * 2 ** 16),
      dict: () => pick(["", "a", "é", "日本", "🌍"]),
      utf8: () => Array.from({ length: Math.floor(next() * 6) }, () => pick(["x", "ñ", "語", "😀"])).join(""),
    };

    for (let round = 0; round < 100; round++) {
      const count = Math.floor(next() * 40);
      const columns = Object.entries(generators)
        .filter(() => next() < 0.8)
        .map(([type, generate], i) => ({ name: `c${i}`, type, values: Array.from({ length: count }, generate) }));

      const decoded = decodeColumns(encodeColumns(columns, count));

      assert.equal(decoded.count, count);
      for (const { name, type, values } of columns) {
        const actual = type === "dict" || type === "utf8" ? decoded.columns[name] : [...decoded.columns[name]];
        assert.deepEqual(actual, values, `${type} column ${name}`);
      }
    }
  });

  test("16-bit integer columns are Int16Array and Uint16Array views", () => {
    const decoded = decodeColumns(
      encodeColumns([
        { name: "s", type: "int16", values: [-32768, -1, 32767] },
        { name: "u", type: "uint16", values: [0, 65535, 300] },
      ]),
    );
    assert.ok(decoded.columns.s instanceof Int16Array);
    assert.ok(decoded.columns.u instanceof Uint16Array);
    assert.deepEqual([...decoded.columns.s], [-32768, -1, 32767]);
    assert.deepEqual([...decoded.columns.u], [0, 65535, 300]);
  });

  test("a dictionary of more than 256 entries uses 2-byte indexes", () => {
    const values = Array.from({ length: 300 }, (_, i) => `v${i % 290}`);
    const decoded = decodeColumns(encodeColumns([{ name: "s", type: "dict", values }]));

    assert.deepEqual(decoded.columns.s, values);
  });
});

// assets/test/fixtures/columns_dict.json is written by the Elixir tests
// (test/live_slice/columns_test.exs): for dictionaries on each side of the
// 1-, 2- and 4-byte index thresholds, the size and SHA-256 of what
// LiveSlice.Columns.encode/2 writes for the column `dictValues` describes.
// The same column encoded here from the specification must be those very
// bytes, so decoding it decodes the Elixir encoder's output, without
// committing the 4-byte case (over 800 KB).
describe("dictionary index widths, against the Elixir encoder", () => {
  // Every entry at least once, in an order that is not sorted, with UTF-8.
  const dictValues = (entries, records) => Array.from({ length: records }, (_, i) => `é${(i * 7) % entries}`);

  // The size of a one-column dict layout with indexes of `width` bytes.
  const layoutSize = (values, width) => {
    const entries = [...new Set(values)];
    const strings = entries.reduce((sum, entry) => sum + Buffer.byteLength(entry), 0);
    const afterStrings = 24 + 4 + 4 * (entries.length + 1) + strings;
    return afterStrings + ((4 - (afterStrings % 4)) % 4) + values.length * width;
  };

  const { cases } = JSON.parse(fixture("columns_dict.json"));

  test("covers both sides of each index width threshold", () => {
    assert.deepEqual(
      cases.map(({ entries, index_bytes }) => [entries, index_bytes]),
      [
        [256, 1],
        [257, 2],
        [65536, 2],
        [65537, 4],
      ],
    );
  });

  for (const { entries, records, index_bytes: width, bytes, sha256 } of cases) {
    test(`${entries} entries: ${width}-byte indexes, the same bytes as the Elixir encoder`, () => {
      const values = dictValues(entries, records);
      const encoded = encodeColumns([{ name: "s", type: "dict", values }]);

      assert.equal(encoded.byteLength, bytes);
      assert.equal(layoutSize(values, width), bytes);
      assert.equal(createHash("sha256").update(new Uint8Array(encoded)).digest("hex"), sha256);
      const decoded = decodeColumns(encoded);
      assert.equal(decoded.count, records);
      assert.deepEqual(decoded.columns.s, values);
    });
  }
});

describe("decodeColumns refuses malformed data", () => {
  test("anything but an ArrayBuffer or a typed array", () => {
    for (const input of [undefined, null, "LSCF", [1, 2], { byteLength: 16 }]) {
      assert.throws(() => decodeColumns(input), TypeError);
    }
  });

  test("every truncated prefix, and trailing bytes", () => {
    const bytes = new Uint8Array(fixtureBuffer());
    for (let size = 0; size < bytes.length; size++) assertInvalid(bytes.slice(0, size).buffer);

    const longer = new Uint8Array(bytes.length + 1);
    longer.set(bytes);
    assertInvalid(longer.buffer, /trailing/);
  });

  test("a wrong magic, version or reserved bytes", () => {
    for (const [at, value, pattern] of [
      [0, 0x58, /magic/],
      [4, 2, /version/],
      [6, 1, /reserved/],
    ]) {
      const bytes = new Uint8Array(fixtureBuffer());
      bytes[at] = value;
      assertInvalid(bytes.buffer, pattern);
    }
  });

  test("counts larger than the buffer can hold", () => {
    const records = new Uint8Array(fixtureBuffer());
    new DataView(records.buffer).setUint32(8, 0xffffffff, true);
    assertInvalid(records.buffer);

    const columns = new Uint8Array(fixtureBuffer());
    new DataView(columns.buffer).setUint32(12, 0xffffffff, true);
    assertInvalid(columns.buffer, /column count/);
  });

  test("unknown types, empty or duplicate names and names that are not UTF-8", () => {
    const one = (name, type = "uint8") => new Uint8Array(encodeColumns([{ name, type, values: [1] }]));

    const unknown = one("a");
    unknown[16] = 10;
    assertInvalid(unknown.buffer, /type/);

    const empty = one("a");
    empty[17] = 0;
    assertInvalid(empty.buffer);

    assertInvalid(
      encodeColumns([
        { name: "a", type: "uint8", values: [1] },
        { name: "a", type: "uint8", values: [2] },
      ]),
      /duplicate/,
    );

    const notUtf8 = one("a");
    notUtf8[18] = 0xff;
    assertInvalid(notUtf8.buffer, /UTF-8/);
  });

  test("dictionary indexes out of range, decreasing offsets and strings that are not UTF-8", () => {
    const dict = new Uint8Array(encodeColumns([{ name: "s", type: "dict", values: ["a", "b"] }]));
    dict[dict.length - 1] = 2;
    assertInvalid(dict.buffer, /index/);

    const utf8 = new Uint8Array(encodeColumns([{ name: "s", type: "utf8", values: ["ab", "c"] }]));
    const offsets = new DataView(utf8.buffer, 24);
    // offsets [0, 3, 2]: they go down
    offsets.setUint32(4, 3, true);
    offsets.setUint32(8, 2, true);
    assertInvalid(utf8.buffer, /offset/);

    const bad = new Uint8Array(encodeColumns([{ name: "s", type: "utf8", values: ["ab"] }]));
    bad[bad.length - 2] = 0xc3;
    bad[bad.length - 1] = 0x28;
    assertInvalid(bad.buffer, /UTF-8/);
  });

  test("random corruptions either decode to well-formed columns or throw the decoder's error", () => {
    const next = random(7);
    const original = new Uint8Array(fixtureBuffer());

    for (let round = 0; round < 2000; round++) {
      const bytes = original.slice();
      const flips = 1 + Math.floor(next() * 4);
      for (let i = 0; i < flips; i++) bytes[Math.floor(next() * bytes.length)] = Math.floor(next() * 256);
      const size = next() < 0.2 ? Math.floor(next() * bytes.length) : bytes.length;

      let decoded;
      try {
        decoded = decodeColumns(bytes.slice(0, size).buffer);
      } catch (error) {
        assert.ok(!(error instanceof RangeError) && INVALID.test(error.message), `round ${round}: ${error}`);
        continue;
      }
      for (const column of Object.values(decoded.columns)) assert.equal(column.length, decoded.count);
    }
  });
});

describe("columnsDecoder", () => {
  test("decodes the response body and asks for binary data", async () => {
    const response = new Response(fixture("columns.bin"));

    const decoded = await columnsDecoder(response);

    assert.equal(decoded.count, 5);
    assert.equal(columnsDecoder.accept, "application/octet-stream");
  });
});
