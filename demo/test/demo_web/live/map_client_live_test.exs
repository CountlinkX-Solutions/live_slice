defmodule DemoWeb.MapClientLiveTest do
  use DemoWeb.ConnCase, async: true

  import Phoenix.LiveViewTest

  alias Demo.Features

  @bbox [-10.0, 35.0, 5.0, 44.0]

  defp query(html, selector), do: html |> LazyHTML.from_document() |> LazyHTML.query(selector)

  defp attribute(html, selector, name), do: html |> query(selector) |> LazyHTML.attribute(name)

  defp text(html, selector), do: html |> query(selector) |> Enum.map(&LazyHTML.text/1)

  test "renders the bridge for the map store, mirroring nothing and sending no server actions",
       %{conn: conn} do
    {:ok, _view, html} = live(conn, ~p"/map-client")

    assert attribute(html, "#map-store", "phx-hook") == ["LiveSlice"]
    assert attribute(html, "#map-store", "data-store") == ["map"]
    assert [mirror] = attribute(html, "#map-store", "data-mirror")
    assert Jason.decode!(mirror) == %{}
    assert attribute(html, "#map-store", "data-actions") == []
  end

  test "renders the same client-owned hooks as /, and the table as one of them", %{conn: conn} do
    {:ok, _view, html} = live(conn, ~p"/map-client")

    for {id, hook} <- [
          map: "FeatureMap",
          "detail-panel": "DetailPanel",
          "layer-toggles": "LayerToggles",
          traffic: "TrafficCounter",
          "loader-status": "LoaderStatus",
          "client-table": "ClientFeatureTable"
        ] do
      assert attribute(html, "##{id}", "phx-hook") == [hook]
      assert attribute(html, "##{id}", "phx-update") == ["ignore"]
    end

    assert html |> query("#layer-toggles input[type=checkbox]") |> LazyHTML.attribute("name") ==
             Features.categories()
  end

  test "renders no rows: the hook computes them in the browser", %{conn: conn} do
    {:ok, _view, html} = live(conn, ~p"/map-client")

    assert text(html, "#client-table [data-role=summary]") == ["Waiting for the map viewport."]
    assert html |> query("#client-table [data-role=timing]") |> Enum.count() == 1
    assert html |> query("#client-table tbody[data-role=rows]") |> Enum.count() == 1
    assert html |> query("#client-table tbody tr") |> Enum.count() == 0
    assert text(html, "#client-table thead th") == ~w(Id Name Category Value)
    refute html =~ "feature-table"
  end

  test "patches the dataset version into the store when connected, for the tile loader", %{
    conn: conn
  } do
    {:ok, view, _html} = live(conn, ~p"/map-client")
    version = Features.version()

    assert_push_event(view, "live_slice:patch", %{
      store: "map",
      state: %{featuresVersion: ^version}
    })

    assert view |> element("#dataset-version") |> render() =~ "#{version}"
    assert view |> element("button[phx-click=publish_version]") |> has_element?()
  end

  test "says what the page sends to the server, against the server table page", %{conn: conn} do
    {:ok, _view, html} = live(conn, ~p"/map-client")

    assert [note] = text(html, "#client-table-note")
    assert note =~ "sends nothing to the server"
    assert note =~ "pan"
    assert note =~ "Map (server table)"
  end

  test "a mirror event for the store changes nothing: the page declares no mirrored key", %{
    conn: conn
  } do
    {:ok, view, _html} = live(conn, ~p"/map-client")
    before = render(view)

    for key <- ["viewport", "layers"] do
      render_hook(view, "live_slice:mirror", %{"store" => "map", "key" => key, "value" => @bbox})
    end

    assert render(view) == before
  end

  test "the header links both map pages, named after where each renders its table", %{
    conn: conn
  } do
    for path <- [~p"/", ~p"/map-client"] do
      {:ok, _view, html} = live(conn, path)

      assert text(html, "header a[href='/']") == ["Map (server table)"]
      assert text(html, "header a[href='/map-client']") == ["Map (client table)"]
    end
  end
end
