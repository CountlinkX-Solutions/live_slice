defmodule DemoWeb.ServiceWorkerTest do
  # Changes the :service_worker flag of the application environment.
  use DemoWeb.ConnCase, async: false

  defp meta(html) do
    html
    |> LazyHTML.from_document()
    |> LazyHTML.query(~s(meta[name="service-worker"]))
    |> LazyHTML.attribute("content")
  end

  describe "the service-worker flag" do
    setup do
      previous = Application.get_env(:demo, :service_worker)
      on_exit(fn -> Application.put_env(:demo, :service_worker, previous) end)
    end

    test "is off in tests, so pages tell app.js not to register the worker", %{conn: conn} do
      Application.put_env(:demo, :service_worker, false)

      assert conn |> get(~p"/tasks") |> html_response(200) |> meta() == ["disabled"]
    end

    test "turned on, pages tell app.js to register it", %{conn: conn} do
      Application.put_env(:demo, :service_worker, true)

      assert conn |> get(~p"/tasks") |> html_response(200) |> meta() == ["enabled"]
      assert build_conn() |> get(~p"/logs") |> html_response(200) |> meta() == ["enabled"]
    end
  end

  test "pages have the offline banner and the update notice outside the LiveView", %{conn: conn} do
    document = conn |> get(~p"/tasks") |> html_response(200) |> LazyHTML.from_document()

    assert LazyHTML.query(document, "body > #offline-banner") |> Enum.count() == 1
    assert LazyHTML.query(document, "body > #sw-update[hidden]") |> Enum.count() == 1
  end

  # A URL the worker cannot fetch at install is a skipped file, or a failed
  # install for a script or a stylesheet, so the endpoint must serve them all.
  test "the endpoint serves every URL the service worker precaches", %{conn: conn} do
    static = Application.app_dir(:demo, "priv/static")

    %{precache: precache} =
      LiveSlice.ServiceWorker.manifest(
        static,
        [except: ["assets/js/sw.js"]] ++ DemoWeb.precached_static()
      )

    assert "/favicon.ico" in precache
    # The self-hosted fonts, so a page opened offline keeps its type.
    assert "/fonts/source-sans-3-latin.woff2" in precache
    assert "/fonts/source-code-pro-latin.woff2" in precache

    for url <- precache do
      assert conn |> recycle() |> get(url) |> Map.fetch!(:status) == 200, "#{url} is not served"
    end
  end

  # The worker itself is built by `mix assets.build` (esbuild service_worker).
  test "/sw.js is served by LiveSlice.ServiceWorker, uncached, with the precache list", %{
    conn: conn
  } do
    conn = get(conn, "/sw.js")

    assert get_resp_header(conn, "cache-control") == ["no-cache"]

    if File.exists?(Application.app_dir(:demo, "priv/static/assets/js/sw.js")) do
      assert conn.status == 200

      assert ["self.LIVE_SLICE_SW = " <> json, _worker] =
               String.split(conn.resp_body, ";\n", parts: 2)

      %{"version" => version, "precache" => precache} = Jason.decode!(json)
      assert is_binary(version)
      assert "/favicon.ico" in precache
      assert "/assets/js/app.js" in precache or Enum.any?(precache, &(&1 =~ ~r"^/assets/js/app-"))
      refute Enum.any?(precache, &String.starts_with?(&1, "/assets/js/sw"))
      refute "/robots.txt" in precache
    else
      assert conn.status == 404
      assert conn.resp_body =~ "assets/js/sw.js is not built"
    end
  end
end
