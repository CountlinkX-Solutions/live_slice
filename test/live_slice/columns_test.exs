defmodule LiveSlice.ColumnsTest do
  use ExUnit.Case, async: true

  alias LiveSlice.Columns

  doctest LiveSlice.Columns

  @fixture_dir Path.expand("../../assets/test/fixtures", __DIR__)

  # A small dataset with every column type, edge values and non-ASCII
  # strings, shared with the JavaScript decoder through the fixtures.
  @fixture_schema [
    id: :uint32,
    lon: :float64,
    lat: :float32,
    temp: :int32,
    level: :uint8,
    kind: :dict,
    label: :utf8
  ]

  @fixture_records [
    %{id: 1, lon: -9.14, lat: 38.72, temp: -12, level: 0, kind: "sensor", label: "Lisbon"},
    %{id: 2, lon: 2.35, lat: 48.86, temp: 31, level: 255, kind: "camera", label: "Zürich ⛰"},
    %{
      id: 4_294_967_295,
      lon: 139.69,
      lat: 35.69,
      temp: -2_147_483_648,
      level: 7,
      kind: "sensor",
      label: ""
    },
    %{
      id: 0,
      lon: -180.0,
      lat: -85.0,
      temp: 2_147_483_647,
      level: 1,
      kind: "beacon",
      label: "🌍 world"
    },
    %{id: 42, lon: 180, lat: 85, temp: 0, level: 128, kind: "camera", label: "naïve"}
  ]

  defp encode!(data, schema), do: data |> Columns.encode(schema) |> IO.iodata_to_binary()

  defp round_trip(data, schema) do
    {:ok, decoded} = data |> encode!(schema) |> Columns.decode()
    decoded
  end

  # The value a float32 column holds for `value`.
  defp f32(value) do
    <<rounded::float-32-little>> = <<value::float-32-little>>
    rounded
  end

  describe "encode/2 and decode/1" do
    test "round-trip records of every column type" do
      decoded = round_trip(@fixture_records, @fixture_schema)

      assert decoded.count == 5
      assert decoded.columns["id"] == [1, 2, 4_294_967_295, 0, 42]
      assert decoded.columns["lon"] == [-9.14, 2.35, 139.69, -180.0, 180.0]
      assert decoded.columns["lat"] == Enum.map([38.72, 48.86, 35.69, -85.0, 85], &f32/1)
      assert decoded.columns["temp"] == [-12, 31, -2_147_483_648, 2_147_483_647, 0]
      assert decoded.columns["level"] == [0, 255, 7, 1, 128]
      assert decoded.columns["kind"] == ["sensor", "camera", "sensor", "beacon", "camera"]
      assert decoded.columns["label"] == ["Lisbon", "Zürich ⛰", "", "🌍 world", "naïve"]
    end

    test "accept a map of columns, with string or atom names" do
      columns = %{"a" => [1.5, 2.5], b: ["x", "y"]}

      assert round_trip(columns, [{"a", :float64}, {:b, :dict}]) == %{
               count: 2,
               columns: %{"a" => [1.5, 2.5], "b" => ["x", "y"]}
             }
    end

    test "take a numeric column as a binary already encoded little-endian, without copying it" do
      values = [1, 2, 3, 70_000]
      encoded = for v <- values, into: <<>>, do: <<v::unsigned-little-32>>
      slice = binary_part(<<0::32>> <> encoded, 4, 16)

      iodata =
        Columns.encode(%{ids: slice, names: ["a", "b", "c", "d"]}, ids: :uint32, names: :utf8)

      assert {:ok, %{columns: %{"ids" => ^values}}} =
               iodata |> IO.iodata_to_binary() |> Columns.decode()

      assert slice in List.flatten(iodata)
    end

    test "handle no records and no columns" do
      assert round_trip([], id: :uint32, name: :utf8) == %{
               count: 0,
               columns: %{"id" => [], "name" => []}
             }

      assert round_trip([%{}, %{}], []) == %{count: 2, columns: %{}}
    end

    test "round-trip random data of every type" do
      state = :rand.seed_s(:exsss, {2026, 11, 30})

      Enum.reduce(1..60, state, fn _, state ->
        {data, schema, expected, state} = random_columns(state)
        assert round_trip(data, schema) == expected
        state
      end)
    end
  end

  describe "16-bit integers" do
    test "int16 and uint16 round-trip their whole range in 2 bytes per value" do
      data = %{s: [-32_768, -1, 0, 32_767], u: [0, 1, 65_535, 300]}
      binary = data |> Columns.encode(s: :int16, u: :uint16) |> IO.iodata_to_binary()

      assert {:ok,
              %{count: 4, columns: %{"s" => [-32_768, -1, 0, 32_767], "u" => [0, 1, 65_535, 300]}}} =
               Columns.decode(binary)

      # Header (16) + descriptors (2 x 3) padded to 24, then 8 bytes, padding to 32, then 8 bytes.
      assert byte_size(binary) == 24 + 8 + 8
      assert <<_::binary-size(16), 8, 1, "s", 9, 1, "u", _::binary>> = binary
    end

    test "a packed binary passes through, and values out of range are refused" do
      packed = <<1::signed-little-16, -2::signed-little-16>>

      assert {:ok, %{columns: %{"s" => [1, -2]}}} =
               %{s: packed}
               |> Columns.encode(s: :int16)
               |> IO.iodata_to_binary()
               |> Columns.decode()

      assert_raise ArgumentError, ~r/32768 is not a valid int16/, fn ->
        Columns.encode(%{s: [32_768]}, s: :int16)
      end

      assert_raise ArgumentError, ~r/-1 is not a valid uint16/, fn ->
        Columns.encode(%{u: [-1]}, u: :uint16)
      end

      assert_raise ArgumentError, ~r/whole number/, fn ->
        Columns.encode(%{u: <<1, 2, 3>>}, u: :uint16)
      end
    end
  end

  describe "dictionaries" do
    test "a value that is not a valid string is refused, also after the first records" do
      assert_raise ArgumentError, ~r/3 is not a valid string/, fn ->
        Columns.encode(%{k: ["a", "a", 3]}, k: :dict)
      end

      assert_raise ArgumentError, ~r/not a valid string/, fn ->
        Columns.encode(%{k: ["a", <<0xFF>>]}, k: :dict)
      end
    end
  end

  describe "the byte layout" do
    test "is a header, column descriptors and 8-byte aligned little-endian sections" do
      binary = encode!(%{v: [1, 2, 3], s: ["a", "b", "a"]}, v: :uint8, s: :dict)

      assert <<"LSCF", 1, 0, 0, 0, 3::little-32, 2::little-32, rest::binary>> = binary
      assert <<5, 1, "v", 6, 1, "s", 0, 0, sections::binary>> = rest
      # header 16 + descriptors 6 = 22, padded to 24
      assert byte_size(binary) - byte_size(sections) == 24

      # uint8 section at 24 (3 bytes), padded to 32; then the dictionary: 2 entries,
      # 3 offsets, 2 bytes, padding to 4, then 3 one-byte indexes.
      assert <<1, 2, 3, 0, 0, 0, 0, 0, dict::binary>> = sections

      assert dict ==
               <<2::little-32, 0::little-32, 1::little-32, 2::little-32, "ab", 0, 0, 0, 1, 0>>
    end

    test "dictionary indexes take 1, 2 or 4 bytes depending on the number of entries" do
      index_bytes = fn entries ->
        values = Enum.map(1..entries, &Integer.to_string/1)
        binary = encode!(%{s: values}, s: :dict)
        strings = values |> Enum.map(&byte_size/1) |> Enum.sum()
        # header 16 + descriptor 3, padded to 24; dictionary 4 + offsets + strings, padded to 4
        dictionary = 4 + 4 * (entries + 1) + strings
        div(byte_size(binary) - 24 - (dictionary + rem(4 - rem(dictionary, 4), 4)), entries)
      end

      assert index_bytes.(256) == 1
      assert index_bytes.(257) == 2
      assert index_bytes.(65_537) == 4
    end

    test "utf8 columns are offsets then bytes" do
      binary = encode!(%{s: ["é", "", "ab"]}, s: :utf8)

      assert <<_header::binary-size(24), section::binary>> = binary
      assert section == <<0::little-32, 2::little-32, 2::little-32, 4::little-32, "é", "ab">>
    end
  end

  describe "encode/2 refuses" do
    test "a schema it does not understand" do
      for schema <- [
            [id: :int64],
            [{"", :uint8}],
            [{String.duplicate("n", 256), :uint8}],
            [{<<0xFF>>, :uint8}],
            [id: :uint8, id: :uint32],
            [{:id, :uint8}, {"id", :uint8}],
            :not_a_list,
            [{1, :uint8}]
          ] do
        assert_raise ArgumentError, fn -> Columns.encode([], schema) end
      end
    end

    test "values out of the range of their type" do
      for {type, value} <- [
            uint8: 256,
            uint8: -1,
            uint32: 4_294_967_296,
            int32: 2_147_483_648,
            int32: -2_147_483_649,
            uint32: 1.0,
            float64: "1",
            float32: 1.0e39,
            float32: -1.0e39,
            dict: :atom,
            utf8: 1,
            utf8: <<0xFF>>,
            dict: <<0xC3>>,
            uint8: nil
          ] do
        error = assert_raise ArgumentError, fn -> Columns.encode([%{x: value}], x: type) end
        assert error.message =~ "column \"x\""
      end
    end

    test "columns of different lengths and binaries of the wrong size" do
      assert_raise ArgumentError, ~r/same number/, fn ->
        Columns.encode(%{a: [1, 2], b: [1]}, a: :uint8, b: :uint8)
      end

      assert_raise ArgumentError, ~r/bytes/, fn ->
        Columns.encode(%{a: <<1, 2, 3>>, b: [1]}, a: :uint32, b: :uint8)
      end

      assert_raise ArgumentError, ~r/list/, fn -> Columns.encode(%{a: <<"ab">>}, a: :utf8) end
      assert_raise ArgumentError, ~r/missing/, fn -> Columns.encode(%{}, a: :uint8) end
      assert_raise ArgumentError, ~r/no "b"/, fn -> Columns.encode([%{a: 1}], b: :uint8) end
    end
  end

  describe "decode/1 refuses" do
    setup do
      %{binary: encode!(@fixture_records, @fixture_schema)}
    end

    test "every truncated prefix and any trailing byte", %{binary: binary} do
      for size <- 0..(byte_size(binary) - 1) do
        assert {:error, message} = Columns.decode(binary_part(binary, 0, size))
        assert is_binary(message)
      end

      assert {:error, _} = Columns.decode(binary <> <<0>>)
    end

    test "a wrong magic, version or reserved bytes", %{binary: binary} do
      <<_::binary-size(4), rest::binary>> = binary
      assert {:error, _} = Columns.decode("LSCX" <> rest)

      <<head::binary-size(4), _version, rest::binary>> = binary
      assert {:error, _} = Columns.decode(head <> <<2>> <> rest)

      <<head::binary-size(5), _reserved, rest::binary>> = binary
      assert {:error, _} = Columns.decode(head <> <<1>> <> rest)
    end

    test "a dictionary index out of range and invalid UTF-8" do
      bad_index =
        %{s: ["a", "b"]}
        |> encode!(s: :dict)
        |> then(fn binary -> binary_part(binary, 0, byte_size(binary) - 1) <> <<2>> end)

      assert {:error, message} = Columns.decode(bad_index)
      assert message =~ "index"

      bad_utf8 = %{s: ["ab"]} |> encode!(s: :utf8) |> String.replace("ab", <<0xC3, 0x28>>)
      assert {:error, message} = Columns.decode(bad_utf8)
      assert message =~ "UTF-8"
    end

    test "anything but a binary" do
      assert {:error, _} = Columns.decode(:nope)
    end
  end

  describe "the cross-language fixture" do
    test "matches the encoder; the JavaScript decoder reads it in assets/test/columns.test.js" do
      binary = encode!(@fixture_records, @fixture_schema)
      path = Path.join(@fixture_dir, "columns.bin")
      expected_path = Path.join(@fixture_dir, "columns.json")

      if System.get_env("LIVE_SLICE_UPDATE_FIXTURES") == "1" or not File.exists?(path) do
        File.mkdir_p!(@fixture_dir)
        File.write!(path, binary)

        expected = %{
          count: length(@fixture_records),
          types: Map.new(@fixture_schema, fn {name, type} -> {name, type} end),
          columns:
            Map.new(@fixture_schema, fn {name, _type} ->
              {name, Enum.map(@fixture_records, &Map.fetch!(&1, name))}
            end)
        }

        File.write!(expected_path, Jason.encode_to_iodata!(expected, pretty: true))
      end

      assert File.read!(path) == binary
      assert byte_size(binary) < 1024
      assert %{"count" => 5} = expected_path |> File.read!() |> Jason.decode!()
    end

    # Dictionaries on each side of the index width thresholds. The 4-byte
    # case is over 800 KB, so the fixture holds the size and SHA-256 of each
    # encoding instead of the bytes: assets/test/columns.test.js encodes the
    # same column from the specification, checks it is these very bytes and
    # decodes it.
    test "dictionary index widths; the JavaScript tests check the same bytes through columns_dict.json" do
      cases =
        for {entries, width} <- [{256, 1}, {257, 2}, {65_536, 2}, {65_537, 4}] do
          records = entries + 2
          # Every entry at least once, in an order that is not sorted, with UTF-8.
          values = for i <- 0..(records - 1), do: "é#{rem(i * 7, entries)}"
          binary = encode!(%{s: values}, s: :dict)

          assert byte_size(binary) == dict_layout_size(values, width)
          assert {:ok, %{columns: %{"s" => ^values}}} = Columns.decode(binary)

          %{
            entries: entries,
            records: records,
            index_bytes: width,
            bytes: byte_size(binary),
            sha256: :sha256 |> :crypto.hash(binary) |> Base.encode16(case: :lower)
          }
        end

      path = Path.join(@fixture_dir, "columns_dict.json")

      if System.get_env("LIVE_SLICE_UPDATE_FIXTURES") == "1" or not File.exists?(path) do
        File.write!(path, Jason.encode_to_iodata!(%{cases: cases}, pretty: true))
      end

      expected = cases |> Jason.encode!() |> Jason.decode!()
      assert %{"cases" => ^expected} = path |> File.read!() |> Jason.decode!()
    end
  end

  # The size of a one-column dict layout with indexes of `width` bytes: the
  # 16-byte header and the 3-byte descriptor padded to 24, the entry count,
  # the offsets, the strings padded to 4, then the indexes.
  defp dict_layout_size(values, width) do
    entries = Enum.uniq(values)
    after_strings = 24 + 4 + 4 * (length(entries) + 1) + Enum.sum(Enum.map(entries, &byte_size/1))
    after_strings + rem(4 - rem(after_strings, 4), 4) + length(values) * width
  end

  # Random columns of every type, the schema, and what decoding must return.
  defp random_columns(state) do
    {count, state} = :rand.uniform_s(40, state)
    count = count - 1

    generators = [
      float64: fn s ->
        {x, s} = :rand.normal_s(s)
        {x * 1.0e6, s}
      end,
      float32: fn s ->
        {x, s} = :rand.normal_s(s)
        {x * 1000, s}
      end,
      int32: fn s ->
        {x, s} = :rand.uniform_s(4_294_967_296, s)
        {x - 2_147_483_649, s}
      end,
      uint32: fn s ->
        {x, s} = :rand.uniform_s(4_294_967_296, s)
        {x - 1, s}
      end,
      uint8: fn s ->
        {x, s} = :rand.uniform_s(256, s)
        {x - 1, s}
      end,
      dict: fn s ->
        {x, s} = :rand.uniform_s(5, s)
        {Enum.at(["", "a", "é", "日本", "🌍"], x - 1), s}
      end,
      utf8: fn s ->
        {length, s} = :rand.uniform_s(6, s)

        Enum.reduce(1..length, {"", s}, fn _, {acc, s} ->
          {c, s} = :rand.uniform_s(4, s)
          {acc <> Enum.at(["x", "ñ", "語", "😀"], c - 1), s}
        end)
      end
    ]

    {columns, state} =
      generators
      |> Enum.with_index()
      |> Enum.map_reduce(state, fn {{type, generate}, i}, state ->
        {values, state} = Enum.map_reduce(1..count//1, state, fn _, s -> generate.(s) end)
        {{"c#{i}", type, values}, state}
      end)

    schema = Enum.map(columns, fn {name, type, _} -> {name, type} end)
    data = Map.new(columns, fn {name, _, values} -> {name, values} end)

    expected =
      Map.new(columns, fn
        {name, :float32, values} -> {name, Enum.map(values, &f32/1)}
        {name, _, values} -> {name, values}
      end)

    {data, schema, %{count: count, columns: expected}, state}
  end
end
