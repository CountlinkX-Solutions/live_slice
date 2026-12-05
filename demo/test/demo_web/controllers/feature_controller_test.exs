defmodule DemoWeb.FeatureControllerTest do
  use DemoWeb.ConnCase, async: true

  alias Demo.Features

  describe "GET /api/features" do
    test "returns the features inside the bbox as a GeoJSON FeatureCollection", %{conn: conn} do
      body = conn |> get(~p"/api/features?bbox=-10,35,5,44") |> json_response(200)

      assert %{"type" => "FeatureCollection", "features" => features} = body
      assert length(features) == length(Features.in_bbox([-10.0, 35.0, 5.0, 44.0]))
      assert features != []

      for %{"type" => "Feature", "geometry" => %{"coordinates" => [lon, lat]}} <- features do
        assert lon >= -10 and lon <= 5
        assert lat >= 35 and lat <= 44
      end

      assert %{"id" => id, "properties" => %{"name" => _, "category" => _, "value" => _}} =
               hd(features)

      assert is_integer(id)
    end

    test "clamps an out-of-range bbox instead of rejecting it", %{conn: conn} do
      body = conn |> get(~p"/api/features?bbox=-500,-100,-170,100") |> json_response(200)

      assert length(body["features"]) == length(Features.in_bbox([-180.0, -90.0, -170.0, 90.0]))
    end

    test "rejects a malformed bbox with 400", %{conn: conn} do
      for bbox <- ["1,2,3", "a,b,c,d", "1,2,3,4,5", "", "NaN,0,1,1", "10,0,0,10"] do
        body = conn |> get(~p"/api/features?#{[bbox: bbox]}") |> json_response(400)

        assert body["error"] =~ "bbox", "expected a 400 for #{inspect(bbox)}"
      end
    end

    test "rejects a missing or repeated bbox with 400", %{conn: conn} do
      assert conn |> get(~p"/api/features") |> json_response(400)
      assert conn |> get("/api/features?bbox[]=1&bbox[]=2") |> json_response(400)
    end
  end

  describe "GET /api/features/tile/:z/:x/:y" do
    test "returns the features of the tile in the binary columnar format", %{conn: conn} do
      conn = get(conn, "/api/features/tile/3/4/2?v=#{Features.version()}")

      assert conn.status == 200
      assert [content_type] = get_resp_header(conn, "content-type")
      assert content_type =~ "application/octet-stream"
      assert {:ok, decoded} = LiveSlice.Columns.decode(conn.resp_body)
      assert decoded.columns["id"] == Enum.to_list(Features.tile_range(3, 4, 2))

      assert Map.keys(decoded.columns) |> Enum.sort() ==
               ~w(category city id lat lon value)
    end

    test "answers an accept header for binary data, not only JSON", %{conn: conn} do
      conn =
        conn
        |> put_req_header("accept", "application/octet-stream")
        |> get("/api/features/tile/0/0/0")

      assert conn.status == 200
    end

    test "is cacheable forever under the current version, and has an ETag", %{conn: conn} do
      version = Features.version()
      conn = get(conn, "/api/features/tile/2/2/1?v=#{version}")

      assert get_resp_header(conn, "cache-control") == ["public, max-age=31536000, immutable"]
      assert get_resp_header(conn, "etag") == [~s("features-#{version}-2-2-1")]
    end

    test "is not cached without a version", %{conn: conn} do
      conn = get(conn, "/api/features/tile/2/2/1")

      assert conn.status == 200
      assert get_resp_header(conn, "cache-control") == ["no-cache"]
    end

    test "refuses another version with 409, since the client keeps a tile under the version it asked for",
         %{conn: conn} do
      version = Features.version()

      for requested <- [version + 1000, max(version - 1, 1)], requested != version do
        conn = get(conn, "/api/features/tile/2/2/1?v=#{requested}")

        body = json_response(conn, 409)
        assert body["version"] == version
        assert body["error"] =~ "version"
        assert get_resp_header(conn, "cache-control") == ["no-store"]
      end
    end

    test "answers 304 Not Modified to a matching If-None-Match", %{conn: conn} do
      etag = ~s("features-#{Features.version()}-2-2-1")

      conn = conn |> put_req_header("if-none-match", etag) |> get("/api/features/tile/2/2/1")

      assert conn.status == 304
      assert conn.resp_body == ""
    end

    test "rejects coordinates that are not integers of the tile grid with 400", %{conn: conn} do
      for path <- [
            "/api/features/tile/17/0/0",
            "/api/features/tile/-1/0/0",
            "/api/features/tile/2/4/0",
            "/api/features/tile/2/0/4",
            "/api/features/tile/2/-1/0",
            "/api/features/tile/a/0/0",
            "/api/features/tile/2/1.5/0",
            "/api/features/tile/2/1/0x",
            "/api/features/tile/2/1/1?v=abc",
            "/api/features/tile/2/1/1?v=0"
          ] do
        body = conn |> get(path) |> json_response(400)
        assert body["error"] =~ "tile", "expected a 400 for #{path}"
      end
    end
  end
end
