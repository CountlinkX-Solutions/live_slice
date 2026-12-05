# Measures, on the synthetic dataset of Demo.Features, what map data costs as
# GeoJSON and as the binary columnar format of LiveSlice.Columns: payload
# bytes (raw and gzip) and server encode time. It writes the payloads to
# tmp/bench/ for assets/bench/decode.mjs, which measures decoding in Node.
#
# Run from demo/ (no application is started, nothing listens on a port):
#
#     mix run --no-start bench/large_data.exs
#     node assets/bench/decode.mjs tmp/bench
#
# Payloads are per tile, as the map hook fetches them: the GeoJSON of a tile
# holds the same points as its binary tile, with float64 coordinates rounded
# to 5 decimals (about a metre) where the binary tile holds float32 ones
# (about a metre too), and the same properties (id, name, category, city,
# value). The whole dataset is measured as its 64 tiles at zoom 3. Each tile
# is encoded in a process of its own, so memory stays about one tile's worth
# (a single 200,000-feature GeoJSON document takes gigabytes of heap to
# encode). Times are the median of 5 runs after a warm-up, in milliseconds,
# summed over the tiles. The data is synthetic: real data may compress and
# decode differently.

alias Demo.Features

Features.load()
out = Path.expand("../tmp/bench", __DIR__)
File.rm_rf!(out)
File.mkdir_p!(out)

cases = [
  {"one-tile", "one tile (3/4/2)", [{3, 4, 2}]},
  {"initial-view", "the initial view (4 tiles at zoom 3)",
   [{3, 3, 2}, {3, 4, 2}, {3, 3, 3}, {3, 4, 3}]},
  {"whole-dataset", "the whole dataset (64 tiles at zoom 3)",
   for(x <- 0..7, y <- 0..7, do: {3, x, y})}
]

geojson_tile = fn {z, x, y} ->
  Features.tile_range(z, x, y)
  |> Enum.map(&Features.feature/1)
  |> Features.to_geojson()
  |> Jason.encode_to_iodata!()
  |> IO.iodata_to_binary()
end

binary_tile = fn {z, x, y} -> z |> Features.encode_tile(x, y) |> IO.iodata_to_binary() end

# Runs `fun` in a process of its own and returns its result.
isolated = fn fun -> fun |> Task.async() |> Task.await(:infinity) end

# Microseconds to encode `tile` with `encode`, in a process of its own.
encode_time = fn encode, tile -> isolated.(fn -> encode |> :timer.tc([tile]) |> elem(0) end) end

# Median over 5 runs (after a warm-up) of the time to encode every tile, in ms.
median = fn encode, tiles ->
  total = fn -> tiles |> Enum.map(&encode_time.(encode, &1)) |> Enum.sum() end
  total.()
  Enum.at(Enum.sort(for _ <- 1..5, do: total.()), 2) / 1000
end

rows =
  for {slug, label, tiles} <- cases do
    # Writes each tile's payloads and returns their sizes, one tile at a time.
    sizes =
      tiles
      |> Enum.with_index()
      |> Enum.map(fn {tile, i} ->
        isolated.(fn ->
          json = geojson_tile.(tile)
          bin = binary_tile.(tile)
          File.write!(Path.join(out, "#{slug}-#{i}.geojson"), json)
          File.write!(Path.join(out, "#{slug}-#{i}.bin"), bin)

          %{
            file: %{geojson: "#{slug}-#{i}.geojson", binary: "#{slug}-#{i}.bin"},
            geojson: byte_size(json),
            geojson_gzip: byte_size(:zlib.gzip(json)),
            binary: byte_size(bin),
            binary_gzip: byte_size(:zlib.gzip(bin))
          }
        end)
      end)

    sum = fn key -> sizes |> Enum.map(& &1[key]) |> Enum.sum() end

    %{
      slug: slug,
      label: label,
      tiles: length(tiles),
      records:
        tiles
        |> Enum.map(fn {z, x, y} -> Range.size(Features.tile_range(z, x, y)) end)
        |> Enum.sum(),
      geojson_bytes: sum.(:geojson),
      geojson_gzip_bytes: sum.(:geojson_gzip),
      binary_bytes: sum.(:binary),
      binary_gzip_bytes: sum.(:binary_gzip),
      encode_geojson_ms: median.(geojson_tile, tiles),
      encode_binary_ms: median.(binary_tile, tiles),
      files: Enum.map(sizes, & &1.file)
    }
  end

File.write!(Path.join(out, "manifest.json"), Jason.encode_to_iodata!(rows, pretty: true))

mb = fn bytes -> :erlang.float_to_binary(bytes / 1_000_000, decimals: 2) end
ms = fn value -> :erlang.float_to_binary(value * 1.0, decimals: 1) end

IO.puts("""
Server side (Elixir #{System.version()}, OTP #{System.otp_release()}), synthetic data.
Payload bytes in MB (10^6 bytes), summed over the tiles; encode times in ms, median of 5.

| Payload | Records | GeoJSON | GeoJSON gzip | Binary | Binary gzip | Encode GeoJSON | Encode binary |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\
""")

for row <- rows do
  IO.puts(
    "| #{row.label} | #{row.records} | #{mb.(row.geojson_bytes)} | #{mb.(row.geojson_gzip_bytes)} | " <>
      "#{mb.(row.binary_bytes)} | #{mb.(row.binary_gzip_bytes)} | #{ms.(row.encode_geojson_ms)} | " <>
      "#{ms.(row.encode_binary_ms)} |"
  )
end

IO.puts("\nPayloads written to #{out}; now run: node assets/bench/decode.mjs tmp/bench")
