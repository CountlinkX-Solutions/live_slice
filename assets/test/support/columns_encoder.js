// A test-only encoder of the binary columnar format that decodeColumns reads
// (the layout is specified in columns.js and LiveSlice.Columns), written from
// the specification, for property tests of the decoder. The library itself
// only decodes; the server encodes with LiveSlice.Columns.encode/2.

const TYPES = { float64: 1, float32: 2, int32: 3, uint32: 4, uint8: 5, dict: 6, utf8: 7, int16: 8, uint16: 9 };
const WIDTH = { float64: 8, float32: 4, int32: 4, uint32: 4, uint8: 1, int16: 2, uint16: 2 };
const SETTER = {
  float64: "setFloat64",
  float32: "setFloat32",
  int32: "setInt32",
  uint32: "setUint32",
  uint8: "setUint8",
  int16: "setInt16",
  uint16: "setUint16",
};

// `columns` is an array of {name, type, values}; every column has `count` values.
export function encodeColumns(columns, count = columns[0]?.values.length ?? 0) {
  const utf8 = new TextEncoder();
  const parts = [];
  let size = 0;
  const push = (bytes) => {
    parts.push({ at: size, bytes });
    size += bytes.length;
  };
  const pad = (to) => {
    const padding = (to - (size % to)) % to;
    if (padding > 0) push(new Uint8Array(padding));
  };
  const uint32s = (values) => {
    const bytes = new Uint8Array(values.length * 4);
    const view = new DataView(bytes.buffer);
    values.forEach((value, i) => view.setUint32(i * 4, value, true));
    return bytes;
  };

  const header = new Uint8Array(16);
  header.set([0x4c, 0x53, 0x43, 0x46, 1, 0, 0, 0]);
  new DataView(header.buffer).setUint32(8, count, true);
  new DataView(header.buffer).setUint32(12, columns.length, true);
  push(header);
  for (const { name, type } of columns) {
    const bytes = utf8.encode(name);
    push(new Uint8Array([TYPES[type], bytes.length]));
    push(bytes);
  }

  for (const { type, values } of columns) {
    pad(8);
    if (type in WIDTH) {
      const bytes = new Uint8Array(values.length * WIDTH[type]);
      const view = new DataView(bytes.buffer);
      values.forEach((value, i) => view[SETTER[type]](i * WIDTH[type], value, true));
      push(bytes);
    } else if (type === "dict") {
      const entries = [...new Set(values)];
      const encoded = entries.map((entry) => utf8.encode(entry));
      const offsets = [0];
      for (const bytes of encoded) offsets.push(offsets.at(-1) + bytes.length);
      push(uint32s([entries.length]));
      push(uint32s(offsets));
      for (const bytes of encoded) push(bytes);
      pad(4);
      const width = entries.length <= 256 ? 1 : entries.length <= 65536 ? 2 : 4;
      const indexes = new Uint8Array(values.length * width);
      const view = new DataView(indexes.buffer);
      const indexOf = new Map(entries.map((entry, i) => [entry, i]));
      values.forEach((value, i) => {
        const index = indexOf.get(value);
        if (width === 1) view.setUint8(i, index);
        else if (width === 2) view.setUint16(i * 2, index, true);
        else view.setUint32(i * 4, index, true);
      });
      push(indexes);
    } else {
      const encoded = values.map((value) => utf8.encode(value));
      const offsets = [0];
      for (const bytes of encoded) offsets.push(offsets.at(-1) + bytes.length);
      push(uint32s(offsets));
      for (const bytes of encoded) push(bytes);
    }
  }

  const buffer = new Uint8Array(size);
  for (const { at, bytes } of parts) buffer.set(bytes, at);
  return buffer.buffer;
}
