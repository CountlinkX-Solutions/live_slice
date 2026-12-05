defmodule Demo.PlacesTest do
  use ExUnit.Case, async: true

  alias Demo.Places

  test "holds a few hundred deterministic places with unique integer ids" do
    places = Places.all()

    assert length(places) == 300
    assert Places.all() == places
    assert places |> Enum.map(& &1.id) |> Enum.uniq() |> length() == 300
    assert Enum.all?(places, &(is_integer(&1.id) and &1.id > 0))
    assert Enum.all?(places, &(&1.kind in Places.kinds()))
  end

  test "in_bbox/2 keeps the places inside the bbox, edges included, in id order" do
    places = Places.all()
    bbox = [-10.0, 35.0, 5.0, 44.0]

    inside = Places.in_bbox(places, bbox)

    assert inside != []
    assert length(inside) < length(places)
    assert Enum.map(inside, & &1.id) == Enum.sort(Enum.map(inside, & &1.id))

    assert Enum.all?(inside, fn %{lon: lon, lat: lat} ->
             lon >= -10 and lon <= 5 and lat >= 35 and lat <= 44
           end)
  end

  test "score/2 depends on the place and the round only" do
    [first, second | _] = Places.all()

    assert Places.score(first, 0) == Places.score(first, 0)
    assert Places.score(first, 0) in 0..99
    assert Enum.any?(1..5, &(Places.score(first, &1) != Places.score(first, 0)))
    assert Enum.any?(0..5, &(Places.score(first, &1) != Places.score(second, &1)))
  end

  test "to_geojson/2 gives every feature a top-level id, for feature state" do
    places = Places.all()

    %{type: "FeatureCollection", features: features} = Places.to_geojson(places, 3)

    assert length(features) == length(places)
    [feature | _] = features
    [place | _] = places
    assert feature.id == place.id
    assert feature.geometry == %{type: "Point", coordinates: [place.lon, place.lat]}

    assert feature.properties == %{
             name: place.name,
             kind: place.kind,
             score: Places.score(place, 3)
           }
  end
end
