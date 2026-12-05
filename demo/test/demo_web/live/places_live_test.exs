defmodule DemoWeb.PlacesLiveTest do
  use DemoWeb.ConnCase, async: true

  import Phoenix.LiveViewTest

  alias Demo.Places

  @bbox [-10.0, 35.0, 5.0, 44.0]
  @viewport %{
    "center" => [-2.5, 39.5],
    "zoom" => 5,
    "bearing" => 0,
    "pitch" => 0,
    "bounds" => @bbox
  }

  defp mirror_viewport(view, value) do
    render_hook(view, "live_slice:mirror", %{
      "store" => "map:places-map",
      "key" => "viewport",
      "value" => value
    })
  end

  defp query(html, selector), do: html |> LazyHTML.from_document() |> LazyHTML.query(selector)

  defp attribute(html, selector, name), do: html |> query(selector) |> LazyHTML.attribute(name)

  defp config(html, selector), do: decode_attribute(html, selector, "data-config")

  # maplibrex 0.4.0 renders the layer's data in an attribute of its own.
  defp features(html, selector), do: decode_attribute(html, selector, "data-geojson")["features"]

  defp decode_attribute(html, selector, name) do
    [value] = attribute(html, selector, name)
    Jason.decode!(value)
  end

  defp row_ids(view) do
    view
    |> render()
    |> attribute("#place-rows tr", "data-place-id")
    |> Enum.map(&String.to_integer/1)
  end

  test "renders the maplibrex map and layer, with no events pushed to the server", %{conn: conn} do
    {:ok, _view, html} = live(conn, ~p"/maplibrex")

    assert attribute(html, "#places-map", "phx-hook") == ["MapHook"]
    assert attribute(html, "#places-map", "phx-update") == ["ignore"]
    assert %{"events" => [], "center" => center, "zoom" => zoom} = config(html, "#places-map")
    assert is_list(center) and is_number(zoom)

    assert attribute(html, "#places-layer", "phx-hook") == ["GeoJSONLayerHook"]
    layer = config(html, "#places-layer")
    assert layer["events"] == []
    assert layer["mapId"] == "places-map"
    assert layer["layer"]["source"] == "places-layer-source"
    assert length(features(html, "#places-layer")) == length(Places.all())
    assert Enum.all?(features(html, "#places-layer"), &is_integer(&1["id"]))
    # Selection and hover are painted from feature state.
    assert inspect(layer["layer"]["paint"]) =~ "feature-state"
  end

  test "renders the store's hook before its bridge, so the store exists when the bridge mounts",
       %{
         conn: conn
       } do
    {:ok, _view, html} = live(conn, ~p"/maplibrex")

    assert attribute(html, "#places-binding", "phx-hook") == ["PlacesMap"]
    assert attribute(html, "#places-store", "phx-hook") == ["LiveSlice"]
    assert attribute(html, "#places-store", "data-store") == ["map:places-map"]
    assert [mirror] = attribute(html, "#places-store", "data-mirror")
    assert Jason.decode!(mirror) == %{"viewport" => %{"debounce" => 300}}

    ids = html |> query("[phx-hook]") |> LazyHTML.attribute("id")

    assert Enum.find_index(ids, &(&1 == "places-binding")) <
             Enum.find_index(ids, &(&1 == "places-store"))
  end

  test "shows no rows until the client reports a viewport", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/maplibrex")

    assert row_ids(view) == []
    assert view |> element("#place-summary") |> render() =~ "Waiting for the map viewport"
  end

  test "a mirrored viewport fills the rows for its bounds, bound to the store's selection", %{
    conn: conn
  } do
    {:ok, view, _html} = live(conn, ~p"/maplibrex")

    mirror_viewport(view, @viewport)

    inside = Places.in_bbox(Places.all(), @bbox)
    assert row_ids(view) == inside |> Enum.take(25) |> Enum.map(& &1.id)

    assert view |> element("#place-summary") |> render() =~
             "#{min(25, length(inside))} of #{length(inside)}"

    html = render(view)
    ids = attribute(html, "#place-rows tr", "data-place-id")
    assert attribute(html, "#place-rows tr", "data-store-value") == ids

    assert attribute(html, "#place-rows tr", "data-store-match") |> Enum.uniq() == [
             "map:places-map.selectedId"
           ]

    assert attribute(html, "#place-rows [phx-click]", "phx-click") == []
  end

  test "never renders the mirrored camera back into the map", %{conn: conn} do
    {:ok, view, html} = live(conn, ~p"/maplibrex")
    before = config(html, "#places-map")

    mirror_viewport(view, %{@viewport | "center" => [30.0, 10.0], "zoom" => 9})

    assert config(render(view), "#places-map") == before
  end

  test "a malformed viewport is ignored", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/maplibrex")
    mirror_viewport(view, @viewport)
    rows = row_ids(view)

    for value <- [
          nil,
          "garbage",
          %{"bounds" => [1, 2, 3]},
          %{"bounds" => [10, 0, 0, 10]},
          [1, 2, 3, 4]
        ] do
      mirror_viewport(view, value)
    end

    assert row_ids(view) == rows
  end

  test "re-scoring patches the layer data and the rows, ids unchanged", %{conn: conn} do
    {:ok, view, html} = live(conn, ~p"/maplibrex")
    mirror_viewport(view, @viewport)
    data = features(html, "#places-layer")
    layer = config(html, "#places-layer")

    html = view |> element("#rescore") |> render_click()

    rescored = features(html, "#places-layer")
    assert config(html, "#places-layer") == layer
    assert Enum.map(rescored, & &1["id"]) == Enum.map(data, & &1["id"])

    assert Enum.map(rescored, & &1["properties"]["score"]) !=
             Enum.map(data, & &1["properties"]["score"])

    [first | _] = Places.in_bbox(Places.all(), @bbox)

    assert html |> query("#place-#{first.id} td.score") |> LazyHTML.text() ==
             "#{Places.score(first, 1)}"
  end

  test "the header links to the page", %{conn: conn} do
    {:ok, _view, html} = live(conn, ~p"/")

    assert attribute(html, "header a[href='/maplibrex']", "href") == ["/maplibrex"]
  end
end
