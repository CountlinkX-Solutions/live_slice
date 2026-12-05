defmodule LiveSlice.Columns do
  @moduledoc """
  A small binary columnar format for flat records, decoded in the browser by
  `decodeColumns` and `columnsDecoder` from `live_slice/data`.

  Each column is stored as one contiguous little-endian array, so the client
  makes typed-array views over the response body without copying it, and
  repeated strings can be stored once in a dictionary. It suits large lists of
  flat records (points, rows, samples) sent as chunks to the chunk loader:

      def tile(conn, %{"z" => z, "x" => x, "y" => y}) do
        points = MyApp.Points.in_tile(z, x, y)

        conn
        |> put_resp_content_type(LiveSlice.Columns.content_type(), nil)
        |> send_resp(200, LiveSlice.Columns.encode(points, id: :uint32, lon: :float32, lat: :float32, kind: :dict))
      end

  ## Column types

    * `:float64`, `:float32` - IEEE 754 floats (integers are accepted). A
      `:float32` value is rounded to the nearest float32; one beyond its range
      is refused rather than turned into an infinity.
    * `:int32`, `:uint32`, `:int16`, `:uint16`, `:uint8` - integers in the
      range of the type. The 16-bit types halve the size of columns whose
      values fit (levels, small counts, a coordinate quantized to 65,536
      steps).
    * `:dict` - strings stored once each in a dictionary, plus one index per
      record. For columns with few distinct values (categories, kinds).
      Only strings: a numeric column with few distinct values is smaller as
      `:uint8` or `:uint16` codes (no dictionary to send), mapped by the
      client.
    * `:utf8` - strings stored one after the other, with offsets. For columns
      whose values are mostly distinct (names, labels).

  Values cannot be `nil`: every record has a value in every column. Strings
  must be valid UTF-8.

  ## Byte layout

  All integers are little-endian. The decoder refuses anything that does not
  follow this layout exactly, including trailing bytes and non-zero padding.

      offset  size  field
      0       4     magic "LSCF"
      4       1     format version, 1
      5       3     reserved, zero
      8       4     record count N (uint32)
      12      4     column count C (uint32)
      16      ...   C column descriptors, each:
                      type (uint8): 1 float64, 2 float32, 3 int32, 4 uint32,
                                    5 uint8, 6 dict, 7 utf8, 8 int16, 9 uint16
                      name length L (uint8, 1 to 255)
                      name (L bytes of UTF-8, unique among the columns)
              ...   zero padding to a multiple of 8

  Then one data section per column, in descriptor order. Each section starts
  at a multiple of 8 from the start of the data (zero padding before it), so
  every numeric array is aligned for a typed-array view:

    * float64: N x 8 bytes; float32, int32, uint32: N x 4 bytes; int16,
      uint16: N x 2 bytes; uint8: N bytes.
    * dict: the entry count D (uint32); D + 1 offsets (uint32) into the string
      bytes, starting at 0 and never decreasing; the UTF-8 bytes of the
      entries (`offsets[D]` bytes); zero padding to a multiple of 4; then N
      indexes into the entries, of 1 byte when D <= 256, 2 bytes (uint16) when
      D <= 65536, 4 bytes (uint32) otherwise.
    * utf8: N + 1 offsets (uint32), starting at 0 and never decreasing; then
      the UTF-8 bytes of the values (`offsets[N]` bytes).

  The data ends right after the last section.
  """

  import Bitwise

  @magic "LSCF"
  @format 1
  @codes %{
    float64: 1,
    float32: 2,
    int32: 3,
    uint32: 4,
    uint8: 5,
    dict: 6,
    utf8: 7,
    int16: 8,
    uint16: 9
  }
  @types Map.new(@codes, fn {type, code} -> {code, type} end)
  @widths %{float64: 8, float32: 4, int32: 4, uint32: 4, int16: 2, uint16: 2, uint8: 1}
  @max_float32 3.4028234663852886e38

  @typedoc "A column type."
  @type column_type ::
          :float64 | :float32 | :int32 | :uint32 | :int16 | :uint16 | :uint8 | :dict | :utf8

  @typedoc "Column names and types, in the order of the columns."
  @type schema :: [{atom() | String.t(), column_type()}]

  @typedoc "Decoded columns: the record count and a list of values per column name."
  @type decoded :: %{count: non_neg_integer(), columns: %{String.t() => list()}}

  @doc "The media type to send encoded columns with: `application/octet-stream`."
  @spec content_type() :: String.t()
  def content_type, do: "application/octet-stream"

  @doc """
  Encodes `data` as described in the moduledoc, returning iodata.

  `data` is either a list of records (maps holding a value for every column
  name of `schema`, with the same keys as the schema, atoms or strings) or a
  map of column name to a list of values, all of the same length. In the map
  form, a numeric column may also be a binary that already holds its values
  little-endian (for example a slice of a larger column kept in memory); it is
  passed through without copying, and its size must be the record count times
  the width of the type.

  Raises `ArgumentError` for an invalid schema, a missing column or key, a
  value out of the range of its type, an invalid string, or columns of
  different lengths.

      iex> [%{id: 1, kind: "a"}, %{id: 2, kind: "a"}]
      ...> |> LiveSlice.Columns.encode(id: :uint32, kind: :dict)
      ...> |> IO.iodata_to_binary()
      ...> |> LiveSlice.Columns.decode()
      {:ok, %{count: 2, columns: %{"id" => [1, 2], "kind" => ["a", "a"]}}}
  """
  @spec encode([map()] | map(), schema()) :: iodata()
  def encode(data, schema) do
    columns = schema!(schema)
    {count, values} = values!(data, columns)

    descriptors =
      Enum.map(columns, fn {_key, name, type} ->
        [Map.fetch!(@codes, type), byte_size(name), name]
      end)

    header_size =
      16 + Enum.sum(Enum.map(columns, fn {_key, name, _type} -> 2 + byte_size(name) end))

    header = [
      @magic,
      <<@format, 0, 0, 0, count::little-32, length(columns)::little-32>>,
      descriptors
    ]

    {sections, _size} =
      columns
      |> Enum.zip(values)
      |> Enum.reduce({[], header_size}, fn {{_key, name, type}, column}, {acc, size} ->
        {section, section_size} = section!(type, name, column)
        padding = padding(size, 8)
        {[acc, zeros(padding), section], size + padding + section_size}
      end)

    [header, sections]
  end

  @doc """
  Decodes data produced by `encode/2`. Numeric values come back as integers
  or floats (a `:float32` value as the float it was rounded to), strings as
  binaries. Returns `{:error, message}` for data that does not follow the
  layout exactly, or that holds a float that is not a finite number.
  """
  @spec decode(binary()) :: {:ok, decoded()} | {:error, String.t()}
  def decode(binary) when is_binary(binary) do
    {count, column_count} = header!(binary)
    {descriptors, offset} = descriptors!(binary, column_count, 16, [])

    {columns, offset} =
      Enum.reduce(descriptors, {%{}, offset}, fn {type, name}, {columns, offset} ->
        offset = skip_padding!(binary, offset, 8)
        {values, offset} = read_section!(type, name, binary, offset, count)
        {Map.put(columns, name, values), offset}
      end)

    if offset != byte_size(binary), do: invalid!("#{byte_size(binary) - offset} trailing bytes")
    {:ok, %{count: count, columns: columns}}
  catch
    {:invalid_columns, message} -> {:error, "invalid columns data: " <> message}
  end

  def decode(_data), do: {:error, "invalid columns data: expected a binary"}

  # encoding

  defp schema!(schema) when is_list(schema) do
    columns =
      Enum.map(schema, fn
        {key, type} when (is_atom(key) or is_binary(key)) and is_map_key(@codes, type) ->
          name = if is_atom(key), do: Atom.to_string(key), else: key

          unless String.valid?(name) and byte_size(name) in 1..255 do
            raise ArgumentError,
                  "column names must be 1 to 255 bytes of UTF-8, got: #{inspect(key)}"
          end

          {key, name, type}

        entry ->
          raise ArgumentError,
                "expected {name, type} with a name (atom or string) and a type among " <>
                  "#{inspect(Map.keys(@codes))}, got: #{inspect(entry)}"
      end)

    names = Enum.map(columns, fn {_key, name, _type} -> name end)

    if length(Enum.uniq(names)) != length(names) do
      raise ArgumentError, "duplicate column names in #{inspect(schema)}"
    end

    columns
  end

  defp schema!(schema) do
    raise ArgumentError, "expected a schema, a list of {name, type}, got: #{inspect(schema)}"
  end

  defp values!(records, columns) when is_list(records) do
    values =
      Enum.map(columns, fn {key, name, _type} ->
        records
        |> Enum.with_index()
        |> Enum.map(fn
          {%{^key => value}, _index} ->
            value

          {_record, index} ->
            raise ArgumentError,
                  "column #{inspect(name)}: record #{index} has no #{inspect(name)} key"
        end)
      end)

    {length(records), values}
  end

  defp values!(data, columns) when is_map(data) do
    values =
      Enum.map(columns, fn {key, name, type} ->
        case data do
          %{^key => column} when is_list(column) ->
            column

          %{^key => column} when is_binary(column) and is_map_key(@widths, type) ->
            if rem(byte_size(column), @widths[type]) != 0 do
              raise ArgumentError,
                    "column #{inspect(name)}: #{byte_size(column)} bytes are not a whole number " <>
                      "of #{type} values"
            end

            column

          %{^key => _column} ->
            raise ArgumentError,
                  "column #{inspect(name)} must be a list of values" <>
                    if(is_map_key(@widths, type), do: " or an encoded binary", else: "")

          _missing ->
            raise ArgumentError,
                  "column #{inspect(name)} is missing from #{inspect(Map.keys(data))}"
        end
      end)

    counts =
      columns
      |> Enum.zip(values)
      |> Enum.map(fn
        {{_key, _name, type}, column} when is_binary(column) ->
          div(byte_size(column), @widths[type])

        {_column, column} ->
          length(column)
      end)
      |> Enum.uniq()

    case counts do
      [] ->
        {0, values}

      [count] ->
        {count, values}

      _different ->
        raise ArgumentError,
              "every column must hold the same number of values; got #{inspect(counts)} " <>
                "(an encoded binary counts its bytes divided by the width of its type)"
    end
  end

  defp values!(data, _columns) do
    raise ArgumentError, "expected a list of records or a map of columns, got: #{inspect(data)}"
  end

  defp section!(_type, _name, column) when is_binary(column), do: {column, byte_size(column)}

  defp section!(:float64, name, values) do
    binary = for value <- values, into: <<>>, do: <<float!(name, value)::float-64-little>>
    {binary, byte_size(binary)}
  end

  defp section!(:float32, name, values) do
    binary = for value <- values, into: <<>>, do: <<float32!(name, value)::float-32-little>>
    {binary, byte_size(binary)}
  end

  defp section!(:int32, name, values) do
    binary =
      for value <- values,
          into: <<>>,
          do: <<integer!(name, value, -2_147_483_648, 2_147_483_647, :int32)::signed-little-32>>

    {binary, byte_size(binary)}
  end

  defp section!(:uint32, name, values) do
    binary =
      for value <- values,
          into: <<>>,
          do: <<integer!(name, value, 0, 4_294_967_295, :uint32)::unsigned-little-32>>

    {binary, byte_size(binary)}
  end

  defp section!(:int16, name, values) do
    binary =
      for value <- values,
          into: <<>>,
          do: <<integer!(name, value, -32_768, 32_767, :int16)::signed-little-16>>

    {binary, byte_size(binary)}
  end

  defp section!(:uint16, name, values) do
    binary =
      for value <- values,
          into: <<>>,
          do: <<integer!(name, value, 0, 65_535, :uint16)::unsigned-little-16>>

    {binary, byte_size(binary)}
  end

  defp section!(:uint8, name, values) do
    binary = for value <- values, into: <<>>, do: <<integer!(name, value, 0, 255, :uint8)>>
    {binary, byte_size(binary)}
  end

  # A string is checked for UTF-8 once, when it enters the dictionary: the
  # values that repeat it are only looked up.
  defp section!(:dict, name, values) do
    {indexes, entries, entry_count} =
      Enum.reduce(values, {[], %{}, 0}, fn
        value, {indexes, entries, entry_count} when is_binary(value) ->
          case entries do
            %{^value => index} ->
              {[index | indexes], entries, entry_count}

            _new ->
              string!(name, value)
              {[entry_count | indexes], Map.put(entries, value, entry_count), entry_count + 1}
          end

        value, _acc ->
          bad_value!(name, value, :string)
      end)

    strings = entries |> Enum.sort_by(fn {_string, index} -> index end) |> Enum.map(&elem(&1, 0))
    {offsets, bytes} = offsets(strings)
    bits = index_bits(entry_count)

    index_data =
      for index <- Enum.reverse(indexes), into: <<>>, do: <<index::unsigned-little-size(bits)>>

    padding = padding(bytes, 4)

    section = [<<entry_count::little-32>>, offsets, strings, zeros(padding), index_data]
    {section, 4 + 4 * (entry_count + 1) + bytes + padding + byte_size(index_data)}
  end

  defp section!(:utf8, name, values) do
    strings = Enum.map(values, &string!(name, &1))
    {offsets, bytes} = offsets(strings)
    {[offsets, strings], 4 * (length(strings) + 1) + bytes}
  end

  # The offsets (uint32) of `strings` laid end to end, and their total size.
  defp offsets(strings) do
    {offsets, total} =
      Enum.reduce(strings, {[<<0::little-32>>], 0}, fn string, {offsets, total} ->
        total = total + byte_size(string)
        {[<<total::little-32>> | offsets], total}
      end)

    if total > 4_294_967_295, do: raise(ArgumentError, "the strings of a column exceed 4 GiB")
    {Enum.reverse(offsets), total}
  end

  defp float!(_name, value) when is_float(value) or is_integer(value), do: value
  defp float!(name, value), do: bad_value!(name, value, :float64)

  defp float32!(name, value) when is_float(value) or is_integer(value) do
    if abs(value) > @max_float32, do: bad_value!(name, value, :float32)
    value
  end

  defp float32!(name, value), do: bad_value!(name, value, :float32)

  defp integer!(_name, value, low, high, _type)
       when is_integer(value) and value >= low and value <= high,
       do: value

  defp integer!(name, value, _low, _high, type), do: bad_value!(name, value, type)

  defp string!(name, value) when is_binary(value) do
    if String.valid?(value), do: value, else: bad_value!(name, value, :string)
  end

  defp string!(name, value), do: bad_value!(name, value, :string)

  defp bad_value!(name, value, type) do
    raise ArgumentError, "column #{inspect(name)}: #{inspect(value)} is not a valid #{type} value"
  end

  # decoding

  defp header!(binary) do
    case binary do
      <<@magic, @format, 0, 0, 0, count::little-32, columns::little-32, _rest::binary>> ->
        {count, columns}

      <<@magic, @format, _reserved::binary-size(3), _rest::binary-size(8), _::binary>> ->
        invalid!("reserved header bytes must be zero")

      <<@magic, version, _::binary>> when version != @format ->
        invalid!("unsupported format version #{version}")

      <<magic::binary-size(4), _::binary>> when magic != @magic ->
        invalid!("wrong magic #{inspect(magic)}")

      _short ->
        invalid!("the header is truncated")
    end
  end

  defp descriptors!(_binary, 0, offset, acc), do: {Enum.reverse(acc), offset}

  defp descriptors!(binary, left, offset, acc) do
    # Each descriptor takes at least 3 bytes.
    if left * 3 > byte_size(binary) - offset,
      do: invalid!("the column count #{left} exceeds the data")

    case binary do
      <<_::binary-size(offset), code, length, name::binary-size(length), _::binary>>
      when length > 0 ->
        type = Map.get(@types, code) || invalid!("unknown column type #{code}")
        unless String.valid?(name), do: invalid!("a column name is not UTF-8")
        if List.keymember?(acc, name, 1), do: invalid!("duplicate column name #{inspect(name)}")
        descriptors!(binary, left - 1, offset + 2 + length, [{type, name} | acc])

      <<_::binary-size(offset), _code, 0, _::binary>> ->
        invalid!("a column name is empty")

      _short ->
        invalid!("the column descriptors are truncated")
    end
  end

  defp read_section!(type, name, binary, offset, count) when is_map_key(@widths, type) do
    part = take!(binary, offset, count * @widths[type], name)
    values = numbers(type, part)

    if length(values) != count,
      do: invalid!("column #{inspect(name)} holds a float that is not finite")

    {values, offset + byte_size(part)}
  end

  defp read_section!(:dict, name, binary, offset, count) do
    <<entry_count::little-32>> = take!(binary, offset, 4, name)
    {entries, offset} = strings!(binary, offset + 4, entry_count, name)
    offset = skip_padding!(binary, offset, 4)
    bits = index_bits(entry_count)
    part = take!(binary, offset, div(count * bits, 8), name)
    dictionary = List.to_tuple(entries)

    values =
      for <<index::unsigned-little-size(bits) <- part>> do
        if index >= entry_count,
          do: invalid!("column #{inspect(name)} has a dictionary index out of range")

        elem(dictionary, index)
      end

    {values, offset + byte_size(part)}
  end

  defp read_section!(:utf8, name, binary, offset, count),
    do: strings!(binary, offset, count, name)

  # `count` strings stored as offsets then bytes, starting at `offset`.
  defp strings!(binary, offset, count, name) do
    offsets_part = take!(binary, offset, 4 * (count + 1), name)
    offsets = for <<value::little-32 <- offsets_part>>, do: value

    unless hd(offsets) == 0 and Enum.sort(offsets) == offsets do
      invalid!("column #{inspect(name)} has string offsets that do not start at 0 or go down")
    end

    bytes = take!(binary, offset + byte_size(offsets_part), List.last(offsets), name)

    strings =
      offsets
      |> Enum.chunk_every(2, 1, :discard)
      |> Enum.map(fn [from, to] ->
        string = binary_part(bytes, from, to - from)

        if String.valid?(string),
          do: string,
          else: invalid!("column #{inspect(name)} holds invalid UTF-8")
      end)

    {strings, offset + byte_size(offsets_part) + byte_size(bytes)}
  end

  defp numbers(:float64, part), do: for(<<value::float-64-little <- part>>, do: value)
  defp numbers(:float32, part), do: for(<<value::float-32-little <- part>>, do: value)
  defp numbers(:int32, part), do: for(<<value::signed-little-32 <- part>>, do: value)
  defp numbers(:uint32, part), do: for(<<value::unsigned-little-32 <- part>>, do: value)
  defp numbers(:int16, part), do: for(<<value::signed-little-16 <- part>>, do: value)
  defp numbers(:uint16, part), do: for(<<value::unsigned-little-16 <- part>>, do: value)
  defp numbers(:uint8, part), do: :binary.bin_to_list(part)

  defp take!(binary, offset, size, name) do
    if offset + size > byte_size(binary) do
      invalid!("column #{inspect(name)} needs #{size} bytes at #{offset}; the data is truncated")
    end

    binary_part(binary, offset, size)
  end

  defp skip_padding!(binary, offset, alignment) do
    padding = padding(offset, alignment)

    case binary do
      <<_::binary-size(offset), zeros::binary-size(padding), _::binary>> ->
        if zeros != zeros(padding), do: invalid!("padding bytes must be zero")
        offset + padding

      _short ->
        invalid!("the data is truncated")
    end
  end

  defp invalid!(message), do: throw({:invalid_columns, message})

  # shared

  defp index_bits(entry_count) when entry_count <= 256, do: 8
  defp index_bits(entry_count) when entry_count <= 65_536, do: 16
  defp index_bits(_entry_count), do: 32

  defp padding(size, alignment), do: band(alignment - band(size, alignment - 1), alignment - 1)

  defp zeros(0), do: <<>>
  defp zeros(size), do: :binary.copy(<<0>>, size)
end
