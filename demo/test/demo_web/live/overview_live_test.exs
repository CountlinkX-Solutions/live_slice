defmodule DemoWeb.OverviewLiveTest do
  use DemoWeb.ConnCase, async: true

  import Phoenix.LiveViewTest

  @pages ["/", "/map-client", "/tasks", "/notes", "/maplibrex", "/logs"]

  defp query(html, selector), do: html |> LazyHTML.from_document() |> LazyHTML.query(selector)

  test "lists every page of the demo with a live link and what it shows", %{conn: conn} do
    {:ok, _view, html} = live(conn, ~p"/overview")

    entries = query(html, "#demo-pages > li")
    assert Enum.count(entries) == length(@pages)

    links = entries |> LazyHTML.query("a[data-phx-link=redirect]") |> LazyHTML.attribute("href")
    assert links == @pages

    for entry <- entries do
      assert entry |> LazyHTML.query("p") |> LazyHTML.text() |> String.trim() != ""
    end
  end

  test "tells how to try the pages offline", %{conn: conn} do
    {:ok, _view, html} = live(conn, ~p"/overview")

    assert html =~ "DEMO_SERVICE_WORKER=1"
  end

  describe "the page header" do
    test "links to the overview and to every page", %{conn: conn} do
      {:ok, _view, html} = live(conn, ~p"/tasks")

      hrefs = html |> query("header nav a") |> LazyHTML.attribute("href")
      assert hrefs == ["/overview" | @pages]
    end

    test "marks the current page", %{conn: conn} do
      for path <- ["/overview" | @pages] do
        {:ok, _view, html} = live(conn, path)

        assert html |> query(~s(header nav a[aria-current="page"])) |> LazyHTML.attribute("href") ==
                 [path],
               "#{path} is not marked as the current page"
      end
    end
  end
end
