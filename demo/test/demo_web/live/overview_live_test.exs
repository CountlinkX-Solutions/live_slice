defmodule DemoWeb.OverviewLiveTest do
  use DemoWeb.ConnCase, async: true

  import Phoenix.LiveViewTest

  # In the order of the navigation: grouped by Maps, State and Data.
  @pages ["/", "/map-client", "/maplibrex", "/tasks", "/notes", "/logs"]

  defp query(html, selector), do: html |> LazyHTML.from_document() |> LazyHTML.query(selector)

  defp texts(html, selector),
    do: html |> query(selector) |> Enum.map(&String.trim(LazyHTML.text(&1)))

  test "lists every page of the demo, grouped as in the navigation, with a live link and what it shows",
       %{conn: conn} do
    {:ok, _view, html} = live(conn, ~p"/overview")

    assert texts(html, "#demo-pages h2") == ["Maps", "State", "Data"]

    entries = query(html, "#demo-pages li")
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

  describe "the navigation" do
    test "links to the overview and to every page, in labelled groups", %{conn: conn} do
      {:ok, _view, html} = live(conn, ~p"/tasks")

      assert texts(html, "header #page-nav h2") == ["Start", "Maps", "State", "Data"]

      hrefs = html |> query("header #page-nav a") |> LazyHTML.attribute("href")
      assert hrefs == ["/overview" | @pages]
    end

    test "marks the current page", %{conn: conn} do
      for path <- ["/overview" | @pages] do
        {:ok, _view, html} = live(conn, path)

        assert html |> query(~s(#page-nav a[aria-current="page"])) |> LazyHTML.attribute("href") ==
                 [path],
               "#{path} is not marked as the current page"
      end
    end

    test "shows the version of live_slice", %{conn: conn} do
      {:ok, _view, html} = live(conn, ~p"/notes")

      version = to_string(Application.spec(:live_slice, :vsn))
      assert version =~ ~r/^\d+\.\d+\.\d+/
      assert texts(html, "header #site-version") == ["v#{version}"]
    end

    test "is the panel that the menu button opens below the sidebar breakpoint", %{conn: conn} do
      {:ok, _view, html} = live(conn, ~p"/logs")

      assert html |> query("header button[popovertarget=site-menu]") |> Enum.count() == 1
      assert html |> query("header #site-menu[popover] #page-nav") |> Enum.count() == 1
    end

    test "links to the guides and the repository", %{conn: conn} do
      {:ok, _view, html} = live(conn, ~p"/overview")

      hrefs = html |> query("#site-menu a[href^=https]") |> LazyHTML.attribute("href")

      assert hrefs == [
               "https://github.com/CountlinkX-Solutions/live_slice/tree/main/guides",
               "https://github.com/CountlinkX-Solutions/live_slice"
             ]
    end
  end
end
