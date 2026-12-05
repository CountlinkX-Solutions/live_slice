defmodule DemoWeb.LogsLiveTest do
  use DemoWeb.ConnCase, async: true

  import Phoenix.LiveViewTest

  alias Demo.Logs

  defp attribute(html, selector, name) do
    html |> LazyHTML.from_document() |> LazyHTML.query(selector) |> LazyHTML.attribute(name)
  end

  test "renders the client-owned paged list with what its loader needs", %{conn: conn} do
    {:ok, _view, html} = live(conn, ~p"/logs")

    assert attribute(html, "#log-list", "phx-hook") == ["LogList"]
    assert attribute(html, "#log-list", "phx-update") == ["ignore"]
    assert attribute(html, "#log-list", "data-total") == ["#{Logs.total()}"]
    assert attribute(html, "#log-list", "data-page-size") == ["#{Logs.page_size()}"]
    assert attribute(html, "#log-list", "data-url") == ["/api/logs"]
    assert attribute(html, "#log-status", "phx-update") == ["ignore"]
  end

  test "is linked from the header", %{conn: conn} do
    {:ok, _view, html} = live(conn, ~p"/")

    assert "/logs" in attribute(html, "header a", "href")
  end
end
