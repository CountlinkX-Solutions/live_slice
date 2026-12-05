defmodule DemoWeb.LogControllerTest do
  use DemoWeb.ConnCase, async: true

  alias Demo.Logs

  describe "GET /api/logs?page=n" do
    test "returns one page of log entries as JSON", %{conn: conn} do
      conn = get(conn, ~p"/api/logs?page=0")
      entries = json_response(conn, 200)

      assert length(entries) == Logs.page_size()
      assert Enum.map(entries, & &1["id"]) == Enum.to_list(1..Logs.page_size())
      assert %{"id" => 1, "at" => _, "level" => _, "service" => _, "message" => _} = hd(entries)
      assert get_resp_header(conn, "cache-control") == ["public, max-age=3600"]
    end

    test "the last page ends at the last entry", %{conn: conn} do
      last = div(Logs.total() - 1, Logs.page_size())

      entries = conn |> get(~p"/api/logs?page=#{last}") |> json_response(200)

      assert List.last(entries)["id"] == Logs.total()
    end

    test "rejects a page that does not exist or is not an integer with 400", %{conn: conn} do
      pages = div(Logs.total() + Logs.page_size() - 1, Logs.page_size())

      for page <- ["#{pages}", "-1", "1.5", "x", ""] do
        body = conn |> get(~p"/api/logs?#{[page: page]}") |> json_response(400)
        assert body["error"] =~ "page", "expected a 400 for #{inspect(page)}"
      end

      assert conn |> get(~p"/api/logs") |> json_response(400)
    end
  end
end
