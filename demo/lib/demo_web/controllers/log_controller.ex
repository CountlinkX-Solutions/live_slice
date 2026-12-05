defmodule DemoWeb.LogController do
  @moduledoc """
  Serves the log entries of the /logs page, one page of `Demo.Logs.page_size/0`
  entries per request, as JSON. The chunk loader of the page fetches the
  pages its window of rows needs.
  """
  use DemoWeb, :controller

  alias Demo.Logs

  def index(conn, params) do
    with {page, ""} <- Integer.parse(params["page"] || ""),
         {:ok, entries} <- Logs.page(page) do
      conn
      |> put_resp_header("cache-control", "public, max-age=3600")
      |> json(entries)
    else
      _ ->
        pages = div(Logs.total() + Logs.page_size() - 1, Logs.page_size())

        conn
        |> put_status(:bad_request)
        |> json(%{error: "page must be an integer from 0 to #{pages - 1}"})
    end
  end
end
