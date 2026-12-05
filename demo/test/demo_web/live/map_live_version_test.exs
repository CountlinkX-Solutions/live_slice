defmodule DemoWeb.MapLiveVersionTest do
  # Not async: publishing a version changes it for every test.
  use DemoWeb.ConnCase, async: false

  import Phoenix.LiveViewTest

  alias Demo.Features

  test "publishing a new dataset version patches it into every open map page", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/")
    {:ok, other, _html} = live(conn, ~p"/")
    before = Features.version()

    view |> element("button[phx-click=publish_version]") |> render_click()

    version = Features.version()
    assert version == before + 1

    for page <- [view, other] do
      assert_push_event(page, "live_slice:patch", %{
        store: "map",
        state: %{featuresVersion: ^version}
      })

      assert page |> element("#dataset-version") |> render() =~ "#{version}"
    end
  end

  test "a new version reaches the client table page too, and the other way round", %{conn: conn} do
    {:ok, server_table, _html} = live(conn, ~p"/")
    {:ok, client_table, _html} = live(conn, ~p"/map-client")

    for {from, _to} = pages <- [{server_table, client_table}, {client_table, server_table}] do
      from |> element("button[phx-click=publish_version]") |> render_click()
      version = Features.version()

      for page <- Tuple.to_list(pages) do
        assert_push_event(page, "live_slice:patch", %{
          store: "map",
          state: %{featuresVersion: ^version}
        })

        assert page |> element("#dataset-version") |> render() =~ "#{version}"
      end
    end
  end
end
