defmodule DemoWeb.MapLiveTest do
  use DemoWeb.ConnCase, async: true

  import Phoenix.LiveViewTest

  alias Demo.Features

  @bbox [-10.0, 35.0, 5.0, 44.0]

  defp mirror_viewport(view, value), do: mirror(view, "viewport", value)

  defp mirror_layers(view, value), do: mirror(view, "layers", value)

  defp mirror(view, key, value) do
    render_hook(view, "live_slice:mirror", %{"store" => "map", "key" => key, "value" => value})
  end

  defp attribute(html, selector, name) do
    html |> LazyHTML.from_document() |> LazyHTML.query(selector) |> LazyHTML.attribute(name)
  end

  defp row_ids(view) do
    view
    |> render()
    |> attribute("#feature-rows tr[data-feature-id]", "data-feature-id")
    |> Enum.map(&String.to_integer/1)
  end

  defp summary(view), do: view |> element("#row-summary") |> render()

  # The features of the bbox in the given categories, as the table lists them.
  defp expected(bbox, categories) do
    Enum.filter(Features.in_bbox(bbox), &(&1.category in categories))
  end

  test "renders the bridge element for the map store and the client-owned hooks", %{conn: conn} do
    {:ok, _view, html} = live(conn, ~p"/")

    assert attribute(html, "#map-store", "phx-hook") == ["LiveSlice"]
    assert attribute(html, "#map-store", "data-store") == ["map"]

    assert [mirror] = attribute(html, "#map-store", "data-mirror")
    assert Jason.decode!(mirror) == %{"layers" => %{}, "viewport" => %{"debounce" => 300}}

    for {id, hook} <- [
          map: "FeatureMap",
          "detail-panel": "DetailPanel",
          "layer-toggles": "LayerToggles",
          traffic: "TrafficCounter",
          "loader-status": "LoaderStatus"
        ] do
      assert attribute(html, "##{id}", "phx-hook") == [hook]
      assert attribute(html, "##{id}", "phx-update") == ["ignore"]
    end

    assert attribute(html, "#feature-table", "phx-hook") == ["FeatureTable"]
  end

  test "shows no rows until the client reports a viewport", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/")

    assert row_ids(view) == []
    assert view |> element("#row-summary") |> render() =~ "Waiting for the map viewport"
  end

  test "a mirrored viewport fills the rows for the bbox; the features load by tiles, not invalidate",
       %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/")

    mirror_viewport(view, @bbox)

    inside = Features.in_bbox(@bbox)
    assert row_ids(view) == inside |> Enum.take(50) |> Enum.map(& &1.id)
    assert view |> element("#row-summary") |> render() =~ "50 of #{length(inside)}"
    refute_push_event(view, "live_slice:invalidate", %{})
  end

  test "patches the dataset version into the store when connected, for the tile loader", %{
    conn: conn
  } do
    {:ok, view, html} = live(conn, ~p"/")
    version = Features.version()

    assert_push_event(view, "live_slice:patch", %{
      store: "map",
      state: %{featuresVersion: ^version}
    })

    assert html =~ "Dataset version"
    assert view |> element("#dataset-version") |> render() =~ "#{version}"
    assert view |> element("button[phx-click=publish_version]") |> has_element?()
  end

  test "rows select through DOM bindings and carry no phx-click", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/")
    mirror_viewport(view, @bbox)
    html = render(view)

    ids = attribute(html, "#feature-rows tr", "data-feature-id")
    assert attribute(html, "#feature-rows tr", "data-store-value") == ids

    assert attribute(html, "#feature-rows tr", "data-store-match") |> Enum.uniq() == [
             "map.selectedId"
           ]

    assert [classes] = attribute(html, "#feature-rows tr", "data-store-class") |> Enum.uniq()
    assert classes != ""
    assert attribute(html, "#feature-rows [phx-click]", "phx-click") == []
  end

  test "a malformed viewport is ignored", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/")
    mirror_viewport(view, @bbox)
    rows = row_ids(view)
    summary = view |> element("#row-summary") |> render()

    for value <- [nil, "garbage", [1, 2, 3], [10, 0, 0, 10]] do
      mirror_viewport(view, value)
    end

    assert row_ids(view) == rows
    assert view |> element("#row-summary") |> render() == summary
  end

  describe "layers" do
    test "every layer is visible until the client says otherwise, as in the store's initial state",
         %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/")
      mirror_viewport(view, @bbox)

      listed = Features.in_bbox(@bbox)

      assert listed |> Enum.map(& &1.category) |> Enum.uniq() |> Enum.sort() ==
               ~w(beacon camera sensor)

      assert row_ids(view) == listed |> Enum.take(50) |> Enum.map(& &1.id)
    end

    test "a layer turned off removes its rows and its features from the count", %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/")
      mirror_viewport(view, @bbox)

      mirror_layers(view, %{"sensor" => true, "camera" => false, "beacon" => true})

      listed = expected(@bbox, ~w(sensor beacon))
      assert row_ids(view) == listed |> Enum.take(50) |> Enum.map(& &1.id)
      assert summary(view) =~ "50 of #{length(listed)}"
      assert length(listed) < length(Features.in_bbox(@bbox))

      html = render(view)

      categories =
        html |> LazyHTML.from_document() |> LazyHTML.query("#feature-rows td:nth-child(3)")

      refute "camera" in Enum.map(categories, &LazyHTML.text/1)

      # Turned back on, the layer's rows come back.
      mirror_layers(view, %{"sensor" => true, "camera" => true, "beacon" => true})
      inside = Features.in_bbox(@bbox)
      assert row_ids(view) == inside |> Enum.take(50) |> Enum.map(& &1.id)
      assert summary(view) =~ "50 of #{length(inside)}"
    end

    test "layers that arrive before the viewport filter the rows once it does", %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/")

      mirror_layers(view, %{"sensor" => false, "camera" => true, "beacon" => false})
      assert summary(view) =~ "Waiting for the map viewport"

      mirror_viewport(view, @bbox)
      listed = expected(@bbox, ["camera"])
      assert row_ids(view) == listed |> Enum.take(50) |> Enum.map(& &1.id)
      assert summary(view) =~ "50 of #{length(listed)}"
    end

    test "a layer missing from the value stays visible, as on the map", %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/")
      mirror_viewport(view, @bbox)

      mirror_layers(view, %{"camera" => false})

      listed = expected(@bbox, ~w(sensor beacon))
      assert row_ids(view) == listed |> Enum.take(50) |> Enum.map(& &1.id)
    end

    test "with every layer off, the table shows an empty state instead of rows", %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/")
      mirror_viewport(view, @bbox)

      mirror_layers(view, %{"sensor" => false, "camera" => false, "beacon" => false})

      assert row_ids(view) == []
      assert summary(view) =~ "No layer is visible"
      refute summary(view) =~ "Showing"
      assert view |> element("#feature-rows-empty") |> render() =~ "Turn a layer on"
    end

    test "a viewport without features of the visible layers shows an empty state", %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/")

      mirror_viewport(view, [0.0, 0.0, 0.0, 0.0])

      assert row_ids(view) == []
      assert summary(view) =~ "No features of the visible layers in view"
      assert view |> element("#feature-rows-empty") |> has_element?()
    end

    test "no empty state is shown before the viewport or while rows are listed", %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/")
      refute view |> element("#feature-rows-empty") |> has_element?()

      mirror_viewport(view, @bbox)
      refute view |> element("#feature-rows-empty") |> has_element?()
    end

    test "a malformed layers value is ignored and creates no atom", %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/")
      mirror_viewport(view, @bbox)
      mirror_layers(view, %{"sensor" => true, "camera" => false, "beacon" => true})
      rows = row_ids(view)
      before = summary(view)

      unknown = "not_a_category_#{System.unique_integer([:positive])}"

      for value <- [
            nil,
            "garbage",
            [true, false, true],
            42,
            %{"camera" => "yes"},
            %{"camera" => nil},
            %{"sensor" => 1},
            %{unknown => false},
            %{"camera" => true, unknown => false},
            %{"camera" => %{"nested" => true}}
          ] do
        mirror_layers(view, value)
        assert row_ids(view) == rows, "expected #{inspect(value)} to be ignored"
        assert summary(view) == before
      end

      assert_raise ArgumentError, fn -> String.to_existing_atom(unknown) end
    end
  end
end
