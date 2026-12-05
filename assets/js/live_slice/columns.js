/**
 * The decoder of the binary columnar format that `LiveSlice.Columns.encode/2`
 * writes on the server (its moduledoc and the Large data guide specify
 * the byte layout). Exported from `live_slice/data`.
 *
 *   import { columnsDecoder, createChunkLoader } from "live_slice/data";
 *
 *   createChunkLoader({ ...options, decode: columnsDecoder });
 *   // each chunk: {count, names: ["id", "lon", "kind"], columns: {id: Uint32Array, lon: Float32Array,
 *   //   kind: string[], ...}}
 *
 * Numeric columns are typed-array views into the response body, not copies.
 * `dict` and `utf8` columns are arrays of strings. The decoder never reads
 * outside the buffer: every count and length the data declares is checked
 * against its size first, and anything that does not follow the layout
 * exactly (wrong magic or version, truncation, trailing bytes, non-zero
 * padding, offsets that go down, dictionary indexes out of range, invalid
 * UTF-8, unknown types, empty or duplicate names) throws an Error whose
 * message starts with "live_slice: invalid columns data".
 */

const MAGIC = [0x4c, 0x53, 0x43, 0x46]; // "LSCF"
const FORMAT = 1;
const HEADER_SIZE = 16;
const TYPES = {
  1: "float64",
  2: "float32",
  3: "int32",
  4: "uint32",
  5: "uint8",
  6: "dict",
  7: "utf8",
  8: "int16",
  9: "uint16",
};
const ARRAYS = {
  float64: Float64Array,
  float32: Float32Array,
  int32: Int32Array,
  uint32: Uint32Array,
  uint8: Uint8Array,
  int16: Int16Array,
  uint16: Uint16Array,
};
const GETTERS = {
  float64: "getFloat64",
  float32: "getFloat32",
  int32: "getInt32",
  uint32: "getUint32",
  uint8: "getUint8",
  int16: "getInt16",
  uint16: "getUint16",
};
// Typed arrays use the platform's byte order; the format is little-endian.
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/**
 * Decodes the binary columnar format.
 *
 * @param {ArrayBuffer | ArrayBufferView} input the encoded data. A typed array or DataView whose
 *   byte offset is not a multiple of 8 is copied first, so that the numeric columns can be views.
 * @returns {{count: number, names: string[], columns: Object<string, Float64Array | Float32Array |
 *   Int32Array | Uint32Array | Uint8Array | string[]>}} the record count, the column names in the
 *   order of the data, and one array of `count` values per column name. Read the columns in
 *   order through `names`: an object lists integer-like keys ("10", "2020") first, in numeric
 *   order, whatever order they were added in.
 */
export function decodeColumns(input) {
  const { buffer, base, length } = source(input);
  const view = new DataView(buffer, base, length);
  const bytes = new Uint8Array(buffer, base, length);
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  const need = (offset, size, what) => {
    if (size > length - offset) invalid(`${what} needs ${size} bytes at ${offset}; the data is truncated`);
  };

  const text = (part, what) => {
    try {
      return utf8.decode(part);
    } catch {
      return invalid(`${what} is not valid UTF-8`);
    }
  };

  // A typed array of `count` values of `type` at `offset` (aligned for it).
  const numbers = (type, offset, count) => {
    const Array = ARRAYS[type];
    if (LITTLE_ENDIAN) return new Array(buffer, base + offset, count);
    const copy = new Array(count);
    for (let i = 0; i < count; i++) copy[i] = view[GETTERS[type]](offset + i * Array.BYTES_PER_ELEMENT, true);
    return copy;
  };

  const skipPadding = (offset, alignment) => {
    const padding = (alignment - (offset % alignment)) % alignment;
    need(offset, padding, "padding");
    for (let i = 0; i < padding; i++) if (bytes[offset + i] !== 0) invalid("padding bytes must be zero");
    return offset + padding;
  };

  // `count` strings stored as count + 1 offsets then their bytes.
  const strings = (offset, count, what) => {
    need(offset, 4 * (count + 1), `the string offsets of ${what}`);
    const offsets = numbers("uint32", offset, count + 1);
    if (offsets[0] !== 0) invalid(`the string offsets of ${what} do not start at 0`);
    for (let i = 1; i <= count; i++) {
      if (offsets[i] < offsets[i - 1]) invalid(`the string offsets of ${what} go down`);
    }
    const start = offset + 4 * (count + 1);
    const total = offsets[count];
    need(start, total, `the strings of ${what}`);

    const block = bytes.subarray(start, start + total);
    const all = text(block, `${what}`);
    const list = new Array(count);
    if (all.length === total) {
      // Only ASCII: byte offsets are character offsets.
      for (let i = 0; i < count; i++) list[i] = all.slice(offsets[i], offsets[i + 1]);
    } else {
      for (let i = 0; i < count; i++) list[i] = text(block.subarray(offsets[i], offsets[i + 1]), `${what}`);
    }
    return { list, end: start + total };
  };

  need(0, HEADER_SIZE, "the header");
  if (!MAGIC.every((byte, i) => bytes[i] === byte)) invalid("wrong magic, expected LSCF");
  if (bytes[4] !== FORMAT) invalid(`unsupported format version ${bytes[4]}`);
  if (bytes[5] !== 0 || bytes[6] !== 0 || bytes[7] !== 0) invalid("reserved header bytes must be zero");
  const count = view.getUint32(8, true);
  const columnCount = view.getUint32(12, true);
  // Each descriptor takes at least 3 bytes.
  if (columnCount * 3 > length - HEADER_SIZE) invalid(`the column count ${columnCount} exceeds the data`);

  let offset = HEADER_SIZE;
  const descriptors = [];
  const names = new Set();
  for (let i = 0; i < columnCount; i++) {
    need(offset, 2, "a column descriptor");
    const type = TYPES[bytes[offset]];
    const nameLength = bytes[offset + 1];
    if (nameLength === 0) invalid("a column name is empty");
    if (!type) invalid(`unknown column type ${bytes[offset]}`);
    need(offset + 2, nameLength, "a column name");
    const name = text(bytes.subarray(offset + 2, offset + 2 + nameLength), "a column name");
    if (names.has(name)) invalid(`duplicate column name "${name}"`);
    names.add(name);
    descriptors.push({ type, name });
    offset += 2 + nameLength;
  }

  const columns = {};
  for (const { type, name } of descriptors) {
    const what = `column "${name}"`;
    offset = skipPadding(offset, 8);
    let values;

    if (type === "dict") {
      need(offset, 4, `the dictionary of ${what}`);
      const entryCount = view.getUint32(offset, true);
      const { list: entries, end } = strings(offset + 4, entryCount, `the dictionary of ${what}`);
      offset = skipPadding(end, 4);
      const indexType = entryCount <= 256 ? "uint8" : entryCount <= 65536 ? "uint16" : "uint32";
      const width = ARRAYS[indexType].BYTES_PER_ELEMENT;
      need(offset, count * width, `the indexes of ${what}`);
      const indexes = numbers(indexType, offset, count);
      values = new Array(count);
      for (let i = 0; i < count; i++) {
        const index = indexes[i];
        if (index >= entryCount) invalid(`${what} has a dictionary index out of range`);
        values[i] = entries[index];
      }
      offset += count * width;
    } else if (type === "utf8") {
      const { list, end } = strings(offset, count, what);
      values = list;
      offset = end;
    } else {
      const size = count * ARRAYS[type].BYTES_PER_ELEMENT;
      need(offset, size, what);
      values = numbers(type, offset, count);
      offset += size;
    }

    // An own property even for a name such as "__proto__".
    Object.defineProperty(columns, name, { value: values, enumerable: true, writable: true, configurable: true });
  }

  if (offset !== length) invalid(`${length - offset} trailing bytes`);
  return { count, names: descriptors.map(({ name }) => name), columns };
}

/**
 * A `decode` for the chunk loader: decodes the response body with
 * `decodeColumns`. The loader sends `accept: application/octet-stream`.
 *
 * @param {Response} response
 */
export async function columnsDecoder(response) {
  return decodeColumns(await response.arrayBuffer());
}
columnsDecoder.accept = "application/octet-stream";

// The buffer to read and where the data starts in it: a typed array at an
// offset that is not 8-byte aligned (or over shared memory) is copied.
function source(input) {
  if (input instanceof ArrayBuffer) return { buffer: input, base: 0, length: input.byteLength };
  if (ArrayBuffer.isView(input)) {
    if (input.buffer instanceof ArrayBuffer && input.byteOffset % 8 === 0) {
      return { buffer: input.buffer, base: input.byteOffset, length: input.byteLength };
    }
    const copy = new Uint8Array(input.buffer, input.byteOffset, input.byteLength).slice();
    return { buffer: copy.buffer, base: 0, length: copy.byteLength };
  }
  throw new TypeError("live_slice: decodeColumns expects an ArrayBuffer or a typed array");
}

function invalid(message) {
  throw new Error(`live_slice: invalid columns data: ${message}`);
}
