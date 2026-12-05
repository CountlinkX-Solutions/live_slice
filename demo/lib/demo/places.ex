defmodule Demo.Places do
  @moduledoc """
  A small deterministic dataset for the maplibrex page: 300 places scattered
  around a few European cities by a seeded random generator, with integer
  ids, so MapLibre can address each feature's state by its top-level `id`.

  It is small on purpose: the whole set goes to the map in the `data` assign
  of a `<.geojson_layer>`, so every change of it travels over the LiveView
  channel. Large data is fetched over HTTP instead (see `Demo.Features`).

  A place's score depends on a "round" that the page bumps, to show a patch
  of the layer data that keeps the feature ids.
  """

  @count 300
  @kinds ~w(cafe museum park)
  @seed {2026, 11, 30}
  @spread_degrees 1.5

  @cities [
    {"Lisbon", -9.14, 38.72},
    {"Madrid", -3.70, 40.42},
    {"Barcelona", 2.17, 41.39},
    {"Paris", 2.35, 48.86},
    {"Rome", 12.50, 41.90},
    {"Vienna", 16.37, 48.21}
  ]

  @type place :: %{
          id: pos_integer(),
          name: String.t(),
          kind: String.t(),
          lon: float(),
          lat: float()
        }

  @doc "The kinds of place."
  def kinds, do: @kinds

  @doc "Every place, in id order. Pure and deterministic."
  @spec all() :: [place()]
  def all do
    cities = List.to_tuple(@cities)

    {places, _state} =
      Enum.map_reduce(1..@count, :rand.seed_s(:exsss, @seed), fn id, state ->
        {city, state} = :rand.uniform_s(tuple_size(cities), state)
        {name, lon, lat} = elem(cities, city - 1)
        {dlon, state} = :rand.normal_s(state)
        {dlat, state} = :rand.normal_s(state)
        {kind, state} = :rand.uniform_s(length(@kinds), state)

        place = %{
          id: id,
          name: "#{name} place #{id}",
          kind: Enum.at(@kinds, kind - 1),
          lon: Float.round(lon + dlon * @spread_degrees, 5),
          lat: Float.round(lat + dlat * @spread_degrees, 5)
        }

        {place, state}
      end)

    places
  end

  @doc "The places inside `[west, south, east, north]`, edges included, in id order."
  @spec in_bbox([place()], [float()]) :: [place()]
  def in_bbox(places, [w, s, e, n]) do
    Enum.filter(places, fn %{lon: lon, lat: lat} ->
      lon >= w and lon <= e and lat >= s and lat <= n
    end)
  end

  @doc "The score of a place in a round, from 0 to 99."
  @spec score(place(), non_neg_integer()) :: 0..99
  def score(%{id: id}, round), do: :erlang.phash2({id, round}, 100)

  @doc "The places as a GeoJSON FeatureCollection of points with top-level ids."
  @spec to_geojson([place()], non_neg_integer()) :: map()
  def to_geojson(places, round) do
    %{
      type: "FeatureCollection",
      features:
        Enum.map(places, fn place ->
          %{
            type: "Feature",
            id: place.id,
            geometry: %{type: "Point", coordinates: [place.lon, place.lat]},
            properties: %{name: place.name, kind: place.kind, score: score(place, round)}
          }
        end)
    }
  end
end
