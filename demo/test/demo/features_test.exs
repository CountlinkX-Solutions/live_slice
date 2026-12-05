defmodule Demo.FeaturesTest do
  use ExUnit.Case, async: true

  alias Demo.Features

  # Every feature as a map, built once for the brute-force comparisons.
  setup_all do
    %{all: Features.all()}
  end

  # The tile of zoom `z` that holds a point, with the client's formula
  # (tileChunks in live_slice/maplibre).
  defp tile_of(%{lon: lon, lat: lat}, z) do
    n = Integer.pow(2, z)
    phi = lat * :math.pi() / 180
    x = floor((lon + 180) / 360 * n) |> min(n - 1) |> max(0)
    y = floor((1 - :math.log(:math.tan(phi) + 1 / :math.cos(phi)) / :math.pi()) / 2 * n)
    {x, y |> min(n - 1) |> max(0)}
  end

  describe "the dataset" do
    test "holds 200,000 features with ids 1 to 200,000", %{all: all} do
      assert Features.count() == 200_000
      assert length(all) == 200_000
      assert Enum.map(all, & &1.id) == Enum.to_list(1..200_000)
    end

    test "is deterministic" do
      assert Features.generate() == Features.generate()
    end

    test "has valid coordinates, known categories and cities, and names made of both", %{all: all} do
      for feature <- all do
        assert feature.lon >= -180 and feature.lon <= 180
        assert feature.lat >= -85 and feature.lat <= 85
        assert feature.category in Features.categories()
        assert feature.city in Features.cities()
        assert feature.name == "#{feature.city} ##{feature.id}"
        assert feature.value in 0..999
      end
    end

    test "is stored as columns, not maps" do
      assert %{lon: lon, lat: lat, category: category} = Features.generate()
      assert byte_size(lon) == 200_000 * 8
      assert byte_size(lat) == 200_000 * 8
      assert byte_size(category) == 200_000
    end

    test "has the categories of the map store's layers, in its order" do
      # Must match CATEGORIES in assets/js/map_store.js.
      assert Features.categories() == ["sensor", "camera", "beacon"]
    end

    test "feature/1 returns one feature by id, or nil", %{all: all} do
      assert Features.feature(1) == hd(all)
      assert Features.feature(200_000) == List.last(all)
      assert Features.feature(0) == nil
      assert Features.feature(200_001) == nil
    end
  end

  describe "tiles" do
    test "the features of a tile are those whose position falls in it, as an id range", %{
      all: all
    } do
      for {z, x, y} <- [{0, 0, 0}, {2, 2, 1}, {3, 4, 2}, {6, 32, 22}, {10, 518, 352}, {5, 0, 0}] do
        expected = all |> Enum.filter(&(tile_of(&1, z) == {x, y})) |> Enum.map(& &1.id)

        assert Enum.to_list(Features.tile_range(z, x, y)) == expected,
               "tile #{z}/#{x}/#{y}"
      end
    end

    test "the tiles of a zoom partition the dataset" do
      ranges = for x <- 0..3, y <- 0..3, do: Features.tile_range(2, x, y)

      assert ranges |> Enum.map(&Range.size/1) |> Enum.sum() == 200_000
      assert ranges |> Enum.flat_map(&Enum.to_list/1) |> Enum.sort() == Enum.to_list(1..200_000)
    end

    test "encode_tile/3 encodes the features of the tile as binary columns", %{all: all} do
      {:ok, decoded} =
        3 |> Features.encode_tile(4, 2) |> IO.iodata_to_binary() |> LiveSlice.Columns.decode()

      range = Features.tile_range(3, 4, 2)
      expected = Enum.slice(all, (range.first - 1)..(range.last - 1))

      assert decoded.count == Range.size(range)
      assert decoded.count > 1000
      assert decoded.columns["id"] == Enum.to_list(range)
      assert decoded.columns["category"] == Enum.map(expected, & &1.category)
      assert decoded.columns["city"] == Enum.map(expected, & &1.city)
      assert decoded.columns["value"] == Enum.map(expected, & &1.value)

      for {lon, feature} <- Enum.zip(decoded.columns["lon"], expected) do
        assert_in_delta lon, feature.lon, 1.0e-4
      end

      for {lat, feature} <- Enum.zip(decoded.columns["lat"], expected) do
        assert_in_delta lat, feature.lat, 1.0e-4
      end
    end

    test "an empty tile encodes no record" do
      {:ok, decoded} =
        8 |> Features.encode_tile(0, 0) |> IO.iodata_to_binary() |> LiveSlice.Columns.decode()

      assert decoded.count == 0
    end
  end

  describe "versions" do
    test "the dataset version is a positive integer" do
      assert is_integer(Features.version()) and Features.version() >= 1
    end
  end

  describe "parse_bbox/1" do
    test "parses west,south,east,north" do
      assert Features.parse_bbox("-10.5,35,5,44.25") == {:ok, [-10.5, 35.0, 5.0, 44.25]}
      assert Features.parse_bbox(" -10 , 35 , 5 , 44 ") == {:ok, [-10.0, 35.0, 5.0, 44.0]}
    end

    test "clamps longitudes to [-180, 180] and latitudes to [-90, 90]" do
      assert Features.parse_bbox("-540,-95,200,91") == {:ok, [-180.0, -90.0, 180.0, 90.0]}
    end

    test "rejects malformed input" do
      for input <- [
            "",
            "1,2,3",
            "1,2,3,4,5",
            "a,b,c,d",
            "1,2,3,4x",
            "NaN,0,1,1",
            "inf,0,1,1",
            "10,0,0,10",
            "0,10,10,0",
            nil,
            ["1", "2", "3", "4"]
          ] do
        assert Features.parse_bbox(input) == :error, "expected :error for #{inspect(input)}"
      end
    end
  end

  describe "normalize_bbox/1" do
    test "accepts a list of four numbers and clamps it" do
      assert Features.normalize_bbox([-10, 35.5, 5, 44]) == {:ok, [-10.0, 35.5, 5.0, 44.0]}

      assert Features.normalize_bbox([-200, -100, 200, 100]) ==
               {:ok, [-180.0, -90.0, 180.0, 90.0]}
    end

    test "rejects anything else" do
      for value <- [nil, "1,2,3,4", [1, 2, 3], [1, 2, 3, "4"], [10, 0, 0, 10], %{"w" => 1}] do
        assert Features.normalize_bbox(value) == :error, "expected :error for #{inspect(value)}"
      end
    end
  end

  describe "in_bbox/1 and window/2" do
    test "in_bbox returns exactly the features inside the box, in id order", %{all: all} do
      bbox = [-10.0, 35.0, 5.0, 44.0]
      [w, s, e, n] = bbox

      expected = Enum.filter(all, &(&1.lon >= w and &1.lon <= e and &1.lat >= s and &1.lat <= n))

      assert expected != []
      assert Features.in_bbox(bbox) == expected
    end

    test "window returns the first features inside the box and how many there are", %{all: all} do
      bbox = [-10.0, 35.0, 5.0, 44.0]
      inside = Features.in_bbox(bbox)

      assert Features.window(bbox, 50) == {Enum.take(inside, 50), length(inside)}
      assert Features.window([-180.0, -90.0, 180.0, 90.0], 3) == {Enum.take(all, 3), 200_000}
      assert Features.window([0.0, 0.0, 0.0, 0.0], 50) == {[], 0}
    end
  end

  describe "window/3" do
    @bbox [-10.0, 35.0, 5.0, 44.0]

    test "returns the first features of the given categories inside the box and how many there are" do
      inside = Features.in_bbox(@bbox)

      for categories <- [["camera"], ["sensor", "beacon"], ["beacon", "sensor"]] do
        expected = Enum.filter(inside, &(&1.category in categories))

        assert expected != []

        assert Features.window(@bbox, 50, categories) ==
                 {Enum.take(expected, 50), length(expected)},
               "categories #{inspect(categories)}"
      end
    end

    test "with every category, is window/2" do
      assert Features.window(@bbox, 50, Features.categories()) == Features.window(@bbox, 50)
    end

    test "with no category, finds nothing" do
      assert Features.window(@bbox, 50, []) == {[], 0}
      assert Features.window([-180.0, -90.0, 180.0, 90.0], 50, []) == {[], 0}
    end

    test "names that are not categories match nothing" do
      assert Features.window(@bbox, 50, ["nope"]) == {[], 0}

      assert Features.window(@bbox, 50, ["camera", "nope"]) ==
               Features.window(@bbox, 50, ["camera"])
    end
  end

  describe "to_geojson/1" do
    test "builds a FeatureCollection of points with the id at the top level", %{
      all: [feature | _]
    } do
      assert %{type: "FeatureCollection", features: [geojson]} = Features.to_geojson([feature])

      assert geojson == %{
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
    end
  end

  describe "bbox_param/1" do
    test "formats a bbox that parse_bbox/1 reads back" do
      bbox = [-9.12345, 38.5, 12.0, 52.98765]

      assert Features.bbox_param(bbox) == "-9.12345,38.5,12.0,52.98765"
      assert Features.parse_bbox(Features.bbox_param(bbox)) == {:ok, bbox}
    end
  end
end
