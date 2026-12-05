defmodule DemoWeb.FeatureController do
  @moduledoc """
  Serves the features over plain HTTP, never over the LiveView websocket.

    * `tile/2` - the features of one Web Mercator tile in the binary columnar
      format of `LiveSlice.Columns`: what the map's chunk loader fetches.
    * `index/2` - the features inside a bbox as GeoJSON, the format the map
      used before it loaded tiles, kept for comparison.
  """
  use DemoWeb, :controller

  alias Demo.Features

  def index(conn, params) do
    case Features.parse_bbox(params["bbox"]) do
      {:ok, bbox} ->
        json(conn, bbox |> Features.in_bbox() |> Features.to_geojson())

      :error ->
        conn
        |> put_status(:bad_request)
        |> json(%{
          error:
            "bbox must be four comma-separated numbers west,south,east,north " <>
              "with west <= east and south <= north"
        })
    end
  end

  @doc """
  `GET /api/features/tile/:z/:x/:y?v=version`. The coordinates must be
  integers of the tile grid (z up to `Demo.Features.max_tile_zoom/0`), and `v`,
  when given, a positive integer. Under the current dataset version the
  response is cacheable forever, since a new version gets new URLs; without a
  version, it must be revalidated. Another version is refused with 409
  Conflict, naming the current one: only the current dataset is kept, and the
  chunk loader caches a tile under the version it asked for, so current bytes
  under an old version would stay in its cache as that version. The ETag names
  the version and the tile, and a matching `If-None-Match` gets a 304.
  """
  def tile(conn, params) do
    with {:ok, z} <- grid_integer(params["z"], 0..Features.max_tile_zoom()),
         {:ok, x} <- grid_integer(params["x"], 0..(Integer.pow(2, z) - 1)),
         {:ok, y} <- grid_integer(params["y"], 0..(Integer.pow(2, z) - 1)),
         {:ok, requested} <- requested_version(params["v"]),
         version = Features.version(),
         :ok <- served_version(requested, version) do
      etag = ~s("features-#{version}-#{z}-#{x}-#{y}")

      cache_control =
        if requested == version, do: "public, max-age=31536000, immutable", else: "no-cache"

      conn =
        conn
        |> put_resp_header("cache-control", cache_control)
        |> put_resp_header("etag", etag)

      if etag in get_req_header(conn, "if-none-match") do
        send_resp(conn, :not_modified, "")
      else
        conn
        |> put_resp_content_type(LiveSlice.Columns.content_type(), nil)
        |> send_resp(:ok, Features.encode_tile(z, x, y))
      end
    else
      {:other_version, version} ->
        conn
        |> put_resp_header("cache-control", "no-store")
        |> put_status(:conflict)
        |> json(%{error: "this server only serves the current dataset version", version: version})

      :error ->
        conn
        |> put_status(:bad_request)
        |> json(%{
          error:
            "a tile is /api/features/tile/z/x/y with integers 0 <= z <= #{Features.max_tile_zoom()} " <>
              "and 0 <= x, y < 2^z, and an optional positive integer version v"
        })
    end
  end

  defp grid_integer(param, range) when is_binary(param) do
    case Integer.parse(param) do
      {value, ""} -> if value in range, do: {:ok, value}, else: :error
      _ -> :error
    end
  end

  defp grid_integer(_param, _range), do: :error

  defp served_version(requested, version) when requested in [nil, version], do: :ok
  defp served_version(_requested, version), do: {:other_version, version}

  defp requested_version(nil), do: {:ok, nil}

  defp requested_version(param) when is_binary(param) do
    case Integer.parse(param) do
      {version, ""} when version >= 1 -> {:ok, version}
      _ -> :error
    end
  end

  defp requested_version(_param), do: :error
end
