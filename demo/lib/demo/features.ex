defmodule Demo.Features do
  @moduledoc """
  A deterministic, in-memory dataset of 200,000 synthetic points, served by
  map tiles in the binary columnar format of `LiveSlice.Columns`.

  The points are scattered around a fixed list of cities with a seeded random
  generator, so every boot produces the same data. `load/0` generates them
  once and keeps them in `:persistent_term`, where reads do not copy the data.

  The data is kept as columns, one binary per field, not as maps: 200,000
  points take about 7 MB. Points are sorted by their quadkey at zoom 16 (the
  Morton code that interleaves the bits of their tile x and y), and their ids
  follow that order. The points of any tile up to zoom 16 then share a prefix
  of the quadkey, so they are one contiguous range of ids, found by a binary
  search: that is the whole spatial index of the demo.

  A bbox is a list `[west, south, east, north]` of floats in degrees.
  """

  import Bitwise

  @count 200_000
  @categories ~w(sensor camera beacon)
  @seed {2026, 11, 29}
  @spread_degrees 2.5
  @key {__MODULE__, :features}
  @version_key {__MODULE__, :version}
  @index_zoom 16
  @max_latitude 85.0511287798066

  @cities [
    {"Lisbon", -9.14, 38.72},
    {"Madrid", -3.70, 40.42},
    {"Paris", 2.35, 48.86},
    {"Berlin", 13.40, 52.52},
    {"Rome", 12.50, 41.90},
    {"Cairo", 31.24, 30.04},
    {"Nairobi", 36.82, -1.29},
    {"Mumbai", 72.88, 19.08},
    {"Tokyo", 139.69, 35.69},
    {"Sydney", 151.21, -33.87},
    {"Sao Paulo", -46.63, -23.55},
    {"Mexico City", -99.13, 19.43},
    {"New York", -74.01, 40.71},
    {"Vancouver", -123.12, 49.28}
  ]

  @city_names @cities |> Enum.map(&elem(&1, 0)) |> List.to_tuple()
  @category_names List.to_tuple(@categories)

  # The columns of a tile, as the map hook decodes them.
  @tile_schema [
    id: :uint32,
    lon: :float32,
    lat: :float32,
    category: :dict,
    city: :dict,
    value: :uint32
  ]

  @type feature :: %{
          id: pos_integer(),
          name: String.t(),
          category: String.t(),
          city: String.t(),
          value: non_neg_integer(),
          lon: float(),
          lat: float()
        }

  @type bbox :: [float()]

  @typedoc """
  The column store: little-endian binaries in id order (`lon` and `lat` as
  float64, `lon32` and `lat32` as float32 for tiles, `value` and `quadkey` as
  uint32, `category` and `city` as uint8 indexes).
  """
  @type columns :: %{
          count: non_neg_integer(),
          lon: binary(),
          lat: binary(),
          lon32: binary(),
          lat32: binary(),
          value: binary(),
          category: binary(),
          city: binary(),
          quadkey: binary()
        }

  @doc "The feature categories, one map layer each."
  def categories, do: @categories

  @doc "The city names the points are scattered around."
  def cities, do: Tuple.to_list(@city_names)

  @doc "How many features the dataset holds."
  def count, do: @count

  @doc "The highest tile zoom the index resolves."
  def max_tile_zoom, do: @index_zoom

  @doc "The column schema of an encoded tile."
  def tile_schema, do: @tile_schema

  @doc """
  Generates the dataset and stores it in `:persistent_term`, with the dataset
  version (1 at boot). Called once at boot.
  """
  def load do
    :persistent_term.put(@key, generate())

    unless match?({:ok, _}, fetch_version_counter()) do
      counter = :counters.new(1, [:atomics])
      :counters.put(counter, 1, 1)
      :persistent_term.put(@version_key, counter)
    end

    :ok
  end

  @doc "Builds the column store from the fixed seed. Pure and deterministic."
  @spec generate() :: columns()
  def generate do
    cities = List.to_tuple(@cities)

    {points, _state} =
      Enum.map_reduce(1..@count, :rand.seed_s(:exsss, @seed), fn _, state ->
        {city, state} = :rand.uniform_s(tuple_size(cities), state)
        {_name, lon, lat} = elem(cities, city - 1)
        {dlon, state} = :rand.normal_s(state)
        {dlat, state} = :rand.normal_s(state)
        {category, state} = :rand.uniform_s(length(@categories), state)
        {value, state} = :rand.uniform_s(1000, state)

        lon = (lon + dlon * @spread_degrees) |> clamp(-180.0, 180.0) |> Float.round(5)
        lat = (lat + dlat * @spread_degrees) |> clamp(-85.0, 85.0) |> Float.round(5)
        {{quadkey(lon, lat), lon, lat, category - 1, city - 1, value - 1}, state}
      end)

    sorted = List.keysort(points, 0)

    %{
      count: @count,
      lon: for({_q, lon, _, _, _, _} <- sorted, into: <<>>, do: <<lon::float-64-little>>),
      lat: for({_q, _, lat, _, _, _} <- sorted, into: <<>>, do: <<lat::float-64-little>>),
      lon32: for({_q, lon, _, _, _, _} <- sorted, into: <<>>, do: <<lon::float-32-little>>),
      lat32: for({_q, _, lat, _, _, _} <- sorted, into: <<>>, do: <<lat::float-32-little>>),
      category: for({_q, _, _, category, _, _} <- sorted, into: <<>>, do: <<category>>),
      city: for({_q, _, _, _, city, _} <- sorted, into: <<>>, do: <<city>>),
      value: for({_q, _, _, _, _, value} <- sorted, into: <<>>, do: <<value::little-32>>),
      quadkey: for({q, _, _, _, _, _} <- sorted, into: <<>>, do: <<q::little-32>>)
    }
  end

  defp columns, do: :persistent_term.get(@key)

  @doc """
  Every feature as a map, in id order. Builds 200,000 maps: meant for tests
  and small tools, not for requests.
  """
  @spec all() :: [feature()]
  def all, do: Enum.map(1..@count, &build(columns(), &1))

  @doc "The feature with `id`, or `nil`."
  @spec feature(integer()) :: feature() | nil
  def feature(id) when is_integer(id) and id >= 1 and id <= @count, do: build(columns(), id)
  def feature(_id), do: nil

  defp build(columns, id) do
    i = id - 1
    <<lon::float-64-little>> = binary_part(columns.lon, i * 8, 8)
    <<lat::float-64-little>> = binary_part(columns.lat, i * 8, 8)
    <<value::little-32>> = binary_part(columns.value, i * 4, 4)
    city = elem(@city_names, :binary.at(columns.city, i))

    %{
      id: id,
      name: "#{city} ##{id}",
      category: elem(@category_names, :binary.at(columns.category, i)),
      city: city,
      value: value,
      lon: lon,
      lat: lat
    }
  end

  # tiles

  @doc """
  The ids of the features in the Web Mercator tile `z/x/y` (z up to
  `max_tile_zoom/0`), as a range, empty when the tile holds none.
  """
  @spec tile_range(non_neg_integer(), non_neg_integer(), non_neg_integer()) :: Range.t()
  def tile_range(z, x, y) when z in 0..@index_zoom do
    shift = 2 * (@index_zoom - z)
    low = interleave(x, y) <<< shift
    high = (interleave(x, y) + 1) <<< shift
    %{quadkey: quadkeys} = columns()
    first = lower_bound(quadkeys, low, 0, @count)
    last = lower_bound(quadkeys, high, first, @count)
    (first + 1)..last//1
  end

  @doc "The features of tile `z/x/y` encoded with `LiveSlice.Columns` (see `tile_schema/0`)."
  @spec encode_tile(non_neg_integer(), non_neg_integer(), non_neg_integer()) :: iodata()
  def encode_tile(z, x, y) do
    range = tile_range(z, x, y)
    columns = columns()
    i = range.first - 1
    n = Range.size(range)

    LiveSlice.Columns.encode(
      %{
        id: for(id <- range, into: <<>>, do: <<id::little-32>>),
        lon: binary_part(columns.lon32, i * 4, n * 4),
        lat: binary_part(columns.lat32, i * 4, n * 4),
        category: for(<<c <- binary_part(columns.category, i, n)>>, do: elem(@category_names, c)),
        city: for(<<c <- binary_part(columns.city, i, n)>>, do: elem(@city_names, c)),
        value: binary_part(columns.value, i * 4, n * 4)
      },
      @tile_schema
    )
  end

  # The first index in [low, high) whose quadkey is >= target, or high.
  defp lower_bound(_quadkeys, _target, low, high) when low >= high, do: low

  defp lower_bound(quadkeys, target, low, high) do
    middle = div(low + high, 2)
    <<quadkey::little-32>> = binary_part(quadkeys, middle * 4, 4)

    if quadkey < target,
      do: lower_bound(quadkeys, target, middle + 1, high),
      else: lower_bound(quadkeys, target, low, middle)
  end

  # The quadkey of a point at the index zoom: its tile x and y, bits interleaved.
  defp quadkey(lon, lat) do
    n = 1 <<< @index_zoom
    phi = clamp(lat, -@max_latitude, @max_latitude) * :math.pi() / 180
    x = floor((lon + 180) / 360 * n)
    y = floor((1 - :math.log(:math.tan(phi) + 1 / :math.cos(phi)) / :math.pi()) / 2 * n)
    interleave(x |> max(0) |> min(n - 1), y |> max(0) |> min(n - 1))
  end

  defp interleave(x, y), do: spread(x) ||| spread(y) <<< 1

  # Spreads the 16 bits of `v` to the even bits of a 32-bit integer.
  defp spread(v) do
    v = (v ||| v <<< 8) &&& 0x00FF00FF
    v = (v ||| v <<< 4) &&& 0x0F0F0F0F
    v = (v ||| v <<< 2) &&& 0x33333333
    (v ||| v <<< 1) &&& 0x55555555
  end

  # versions

  @doc """
  The dataset version, a positive integer that tile URLs carry. The data
  itself never changes; `bump_version/0` stands for a new import of it.
  """
  @spec version() :: pos_integer()
  def version do
    {:ok, counter} = fetch_version_counter()
    :counters.get(counter, 1)
  end

  @doc "Publishes a new dataset version and returns it."
  @spec bump_version() :: pos_integer()
  def bump_version do
    {:ok, counter} = fetch_version_counter()
    :counters.add(counter, 1, 1)
    version()
  end

  defp fetch_version_counter do
    case :persistent_term.get(@version_key, nil) do
      nil -> :error
      counter -> {:ok, counter}
    end
  end

  # bounding boxes

  @doc """
  Parses a `"west,south,east,north"` query parameter.

  Longitudes are clamped to [-180, 180] and latitudes to [-90, 90]. Returns
  `:error` unless there are exactly four finite numbers with west <= east and
  south <= north.
  """
  @spec parse_bbox(term()) :: {:ok, bbox()} | :error
  def parse_bbox(param) when is_binary(param) do
    with [_, _, _, _] = parts <- String.split(param, ","),
         {:ok, numbers} <- parse_numbers(parts) do
      normalize_bbox(numbers)
    else
      _ -> :error
    end
  end

  def parse_bbox(_param), do: :error

  @doc """
  Validates a bbox sent by the client as a list of four numbers, with the
  same clamping and ordering rules as `parse_bbox/1`.
  """
  @spec normalize_bbox(term()) :: {:ok, bbox()} | :error
  def normalize_bbox([w, s, e, n])
      when is_number(w) and is_number(s) and is_number(e) and is_number(n) do
    bbox = [
      clamp(w * 1.0, -180.0, 180.0),
      clamp(s * 1.0, -90.0, 90.0),
      clamp(e * 1.0, -180.0, 180.0),
      clamp(n * 1.0, -90.0, 90.0)
    ]

    case bbox do
      [w, s, e, n] when w <= e and s <= n -> {:ok, bbox}
      _inverted -> :error
    end
  end

  def normalize_bbox(_value), do: :error

  @doc "Returns the features inside `bbox`, edges included, in id order."
  @spec in_bbox(bbox()) :: [feature()]
  def in_bbox(bbox) do
    {ids, _total} = scan(bbox, :all, @categories)
    Enum.map(ids, &build(columns(), &1))
  end

  @doc """
  Returns the first `limit` features inside `bbox` in id order, and how many
  there are, in one pass over the coordinates.
  """
  @spec window(bbox(), non_neg_integer()) :: {[feature()], non_neg_integer()}
  def window(bbox, limit), do: window(bbox, limit, @categories)

  @doc """
  Like `window/2`, counting only the features whose category is one of
  `categories` (names from `categories/0`; other names match nothing). The
  category column is read in the same pass as the coordinates, and no
  feature map is built except the `limit` returned.
  """
  @spec window(bbox(), non_neg_integer(), [String.t()]) :: {[feature()], non_neg_integer()}
  def window(bbox, limit, categories) when is_list(categories) do
    {ids, total} = scan(bbox, limit, categories)
    {Enum.map(ids, &build(columns(), &1)), total}
  end

  defp scan([w, s, e, n], limit, categories) do
    case category_mask(categories) do
      0 ->
        {[], 0}

      mask ->
        %{lon: lons, lat: lats, category: indexes} = columns()
        {ids, total} = scan(lons, lats, indexes, 1, {w, s, e, n}, mask, limit, [], 0)
        {Enum.reverse(ids), total}
    end
  end

  defp scan(
         <<lon::float-64-little, lons::binary>>,
         <<lat::float-64-little, lats::binary>>,
         <<category, indexes::binary>>,
         id,
         {w, s, e, n} = bbox,
         mask,
         limit,
         ids,
         total
       ) do
    if (mask >>> category &&& 1) == 1 and lon >= w and lon <= e and lat >= s and lat <= n do
      ids = if limit == :all or total < limit, do: [id | ids], else: ids
      scan(lons, lats, indexes, id + 1, bbox, mask, limit, ids, total + 1)
    else
      scan(lons, lats, indexes, id + 1, bbox, mask, limit, ids, total)
    end
  end

  defp scan(<<>>, <<>>, <<>>, _id, _bbox, _mask, _limit, ids, total), do: {ids, total}

  # A bit per category index (the uint8 of the category column), set for the
  # named categories. Names are compared as strings, never made into atoms.
  defp category_mask(categories) do
    @categories
    |> Enum.with_index()
    |> Enum.reduce(0, fn {name, index}, mask ->
      if name in categories, do: mask ||| 1 <<< index, else: mask
    end)
  end

  @doc "Formats `bbox` as the `bbox` query parameter read by `parse_bbox/1`."
  @spec bbox_param(bbox()) :: String.t()
  def bbox_param(bbox) do
    Enum.map_join(bbox, ",", &:erlang.float_to_binary(&1 * 1.0, [:compact, decimals: 5]))
  end

  @doc "Encodes features as a GeoJSON FeatureCollection of points."
  @spec to_geojson([feature()]) :: map()
  def to_geojson(features) do
    %{
      type: "FeatureCollection",
      features:
        Enum.map(features, fn feature ->
          %{
            type: "Feature",
            id: feature.id,
            geometry: %{type: "Point", coordinates: [feature.lon, feature.lat]},
            properties: %{
              name: feature.name,
              category: feature.category,
              city: feature.city,
              value: feature.value
            }
          }
        end)
    }
  end

  defp parse_numbers(parts) do
    Enum.reduce_while(parts, {:ok, []}, fn part, {:ok, numbers} ->
      case Float.parse(String.trim(part)) do
        {number, ""} -> {:cont, {:ok, numbers ++ [number]}}
        _ -> {:halt, :error}
      end
    end)
  end

  defp clamp(value, low, high), do: value |> max(low) |> min(high)
end
