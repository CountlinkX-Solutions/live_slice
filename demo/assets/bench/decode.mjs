// Measures, in Node, decoding the payloads written by demo/bench/large_data.exs:
// JSON.parse of the GeoJSON tiles against decodeColumns of the binary tiles,
// and decodeColumns plus building the GeoJSON features the map source needs
// (toFeatureCollection, what the map hook does). Node timings are not browser
// timings: the engine is the same family (V8), but the machine, the load and
// the browser's own work (rendering, the MapLibre worker) differ.
//
// Run from demo/, after `mix run --no-start bench/large_data.exs`:
//
//     node assets/bench/decode.mjs tmp/bench
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { decodeColumns } from "live_slice/data";
import { toFeatureCollection } from "../js/map_store.js";

const dir = process.argv[2] ?? "tmp/bench";
const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));

// Median of 5 runs after a warm-up, in milliseconds.
function median(fn) {
  fn();
  const times = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    fn();
    times.push(performance.now() - start);
  }
  return times.sort((a, b) => a - b)[2];
}

const buffer = (file) => {
  const bytes = readFileSync(join(dir, file));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
};

console.log(`Node ${process.version}, synthetic data; times in ms, median of 5.\n`);
console.log("| Payload | Records | JSON.parse GeoJSON | decodeColumns | decodeColumns + GeoJSON features |");
console.log("| --- | ---: | ---: | ---: | ---: |");

for (const row of manifest) {
  const texts = row.files.map(({ geojson }) => readFileSync(join(dir, geojson), "utf8"));
  const buffers = row.files.map(({ binary }) => buffer(binary));

  const records = buffers.reduce((sum, b) => sum + decodeColumns(b).count, 0);
  if (records !== row.records) throw new Error(`${row.slug}: decoded ${records} records, expected ${row.records}`);

  const parse = median(() => texts.map((text) => JSON.parse(text)));
  const decode = median(() => buffers.map((b) => decodeColumns(b)));
  // A fresh decode each run, so the per-tile feature cache does not hide the cost.
  const features = median(() => toFeatureCollection(buffers.map((b) => decodeColumns(b))));

  console.log(
    `| ${row.label} | ${row.records} | ${parse.toFixed(1)} | ${decode.toFixed(1)} | ${features.toFixed(1)} |`,
  );
}
