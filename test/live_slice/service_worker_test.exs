defmodule LiveSlice.ServiceWorkerTest do
  use ExUnit.Case, async: true

  import Plug.Test
  import Plug.Conn

  alias LiveSlice.ServiceWorker

  @script "assets/js/sw.js"

  defp write(dir, path, content) do
    full = Path.join(dir, path)
    File.mkdir_p!(Path.dirname(full))
    File.write!(full, content)
    full
  end

  # A static directory like `priv/static` after `mix assets.build`.
  defp undigested(dir) do
    write(dir, @script, "/* worker */")
    write(dir, "assets/js/app.js", "console.log(1)")
    write(dir, "assets/js/app.js.map", "{}")
    write(dir, "assets/css/app.css", "body{}")
    write(dir, "images/logo.svg", "<svg/>")
    write(dir, "favicon.ico", "ico")
    write(dir, "robots.txt.gz", "gz")
    dir
  end

  # The same after `mix phx.digest`, which also leaves the originals.
  defp digested(dir) do
    undigested(dir)

    latest = %{
      "assets/js/app.js" => "assets/js/app-0123456789abcdef0123456789abcdef.js",
      "assets/css/app.css" => "assets/css/app-fedcba9876543210fedcba9876543210.css",
      "favicon.ico" => "favicon-00112233445566778899aabbccddeeff.ico",
      @script => "assets/js/sw-ffeeddccbbaa99887766554433221100.js"
    }

    write(dir, "cache_manifest.json", Jason.encode!(%{"latest" => latest, "version" => 1}))
    dir
  end

  defp serve(conn, opts), do: ServiceWorker.call(conn, ServiceWorker.init(opts))

  describe "manifest/2 without a cache manifest" do
    @describetag :tmp_dir

    test "lists every static file as a root-relative URL, without source maps and gzip copies", %{
      tmp_dir: dir
    } do
      %{precache: precache, version: version} = ServiceWorker.manifest(undigested(dir))

      assert precache == [
               "/assets/css/app.css",
               "/assets/js/app.js",
               "/assets/js/sw.js",
               "/favicon.ico",
               "/images/logo.svg"
             ]

      assert version =~ ~r/^[0-9a-f]{16}$/
    end

    test "honours :only and :except", %{tmp_dir: dir} do
      %{precache: precache} =
        ServiceWorker.manifest(undigested(dir), only: ~w(assets favicon.ico), except: [@script])

      assert precache == ["/assets/css/app.css", "/assets/js/app.js", "/favicon.ico"]
    end

    test "the version changes when a file changes, and only then", %{tmp_dir: dir} do
      undigested(dir)
      %{version: first} = ServiceWorker.manifest(dir)
      %{version: same} = ServiceWorker.manifest(dir)

      write(dir, "assets/js/app.js", "console.log(2); // a rebuild")
      %{version: changed} = ServiceWorker.manifest(dir)

      assert first == same
      refute first == changed
    end
  end

  describe "manifest/2 with a cache manifest" do
    @describetag :tmp_dir

    test "lists both names of each file of `latest` and versions them by their digests", %{
      tmp_dir: dir
    } do
      %{precache: precache, version: version} =
        ServiceWorker.manifest(digested(dir), except: [@script])

      # Pages ask for the digested names; code asks for plain ones (a worker
      # script, a lazily loaded chunk), which Plug.Static serves as well.
      assert precache == [
               "/assets/css/app-fedcba9876543210fedcba9876543210.css",
               "/assets/css/app.css",
               "/assets/js/app-0123456789abcdef0123456789abcdef.js",
               "/assets/js/app.js",
               "/favicon-00112233445566778899aabbccddeeff.ico",
               "/favicon.ico"
             ]

      # Touching a file without a new digest is no new version.
      write(dir, "assets/js/app.js", "changed but not digested again")
      assert ServiceWorker.manifest(dir, except: [@script]).version == version
    end

    test "lists a name only when :only or :only_matching lets Plug.Static serve it, as Plug.Static decides",
         %{tmp_dir: dir} do
      digested(dir)
      digested_favicon = "/favicon-00112233445566778899aabbccddeeff.ico"

      # `only: ["favicon.ico"]` serves the plain name only: Plug.Static matches
      # the first path segment exactly, so the digested one would answer 404.
      %{precache: precache} =
        ServiceWorker.manifest(dir, only: ~w(assets favicon.ico), except: [@script])

      assert "/favicon.ico" in precache
      refute digested_favicon in precache
      assert "/assets/js/app-0123456789abcdef0123456789abcdef.js" in precache

      # `only_matching` matches a prefix of the first segment, both names.
      %{precache: precache} =
        ServiceWorker.manifest(dir,
          only: ~w(assets),
          only_matching: ~w(favicon),
          except: [@script]
        )

      assert "/favicon.ico" in precache
      assert digested_favicon in precache

      # Only :only_matching, as for Plug.Static: what does not match is left out.
      %{precache: precache} =
        ServiceWorker.manifest(dir, only_matching: ~w(fav), except: [@script])

      assert precache == [digested_favicon, "/favicon.ico"]
    end

    test "every URL it lists answers 200 through Plug.Static given the same :only and :only_matching",
         %{tmp_dir: dir} do
      undigested(dir)
      write(dir, "robots.txt", "User-agent: *")
      :ok = Phoenix.Digester.compile(dir, dir, true)

      for filters <- [
            [only: ~w(assets images favicon.ico)],
            [only: ~w(assets images), only_matching: ~w(favicon robots)],
            []
          ] do
        %{precache: precache} = ServiceWorker.manifest(dir, [except: [@script]] ++ filters)
        static = Plug.Static.init([at: "/", from: dir] ++ filters)

        for url <- precache do
          conn = Plug.Static.call(conn(:get, url), static)

          assert conn.status == 200,
                 "#{url} is precached but Plug.Static answers #{inspect(conn.status)}"
        end
      end
    end

    test "empty :only and :only_matching serve everything, as they do for Plug.Static", %{
      tmp_dir: dir
    } do
      digested(dir)
      %{precache: all} = ServiceWorker.manifest(dir, except: [@script])
      assert all != []

      for filters <- [[only: []], [only_matching: []], [only: [], only_matching: []]] do
        assert ServiceWorker.manifest(dir, [except: [@script]] ++ filters).precache == all
        static = Plug.Static.init([at: "/", from: dir] ++ filters)
        assert Plug.Static.call(conn(:get, "/favicon.ico"), static).status == 200
      end
    end

    test "after a real Phoenix.Digester run, lists files that exist, under both names, without source maps",
         %{tmp_dir: dir} do
      undigested(dir)
      write(dir, "assets/js/maplibre-gl-worker.mjs", "self.onmessage = () => {}")
      :ok = Phoenix.Digester.compile(dir, dir, true)

      %{precache: precache} = ServiceWorker.manifest(dir, except: [@script])

      for plain <- ~w(/assets/js/app.js /assets/js/maplibre-gl-worker.mjs /assets/css/app.css) do
        assert plain in precache
        digested = ~r"^#{Path.rootname(plain)}-[0-9a-f]{32}#{Path.extname(plain)}$"
        assert Enum.any?(precache, &(&1 =~ digested)), "no digested copy of #{plain}"
      end

      for url <- precache, do: assert(File.regular?(Path.join(dir, url)), "#{url} does not exist")
      refute Enum.any?(precache, &String.ends_with?(&1, [".map", ".gz"]))
      refute Enum.any?(precache, &String.starts_with?(&1, "/assets/js/sw"))
      refute "/cache_manifest.json" in precache
    end
  end

  describe "the plug" do
    @describetag :tmp_dir

    test "serves the worker with its manifest, uncached, from the root scope", %{tmp_dir: dir} do
      conn = serve(conn(:get, "/sw.js"), from: undigested(dir), script: @script)

      assert conn.halted
      assert conn.status == 200
      assert get_resp_header(conn, "content-type") == ["text/javascript; charset=utf-8"]
      assert get_resp_header(conn, "cache-control") == ["no-cache"]
      assert get_resp_header(conn, "service-worker-allowed") == []

      assert ["self.LIVE_SLICE_SW = " <> json, "/* worker */"] =
               String.split(conn.resp_body, ";\n", parts: 2)

      manifest = Jason.decode!(json)
      assert manifest["version"] == ServiceWorker.manifest(dir, except: [@script]).version
      assert "/assets/js/app.js" in manifest["precache"]
      refute "/assets/js/sw.js" in manifest["precache"]
    end

    test "passes :only on to the manifest and answers HEAD", %{tmp_dir: dir} do
      conn =
        serve(conn(:head, "/sw.js"), from: undigested(dir), script: @script, only: ~w(images))

      assert conn.status == 200
      conn = serve(conn(:get, "/sw.js"), from: dir, script: @script, only: ~w(images))
      assert conn.resp_body =~ ~s("precache":["/images/logo.svg"])
    end

    test "passes :only_matching on, and logs once per version the names it leaves out", %{
      tmp_dir: dir
    } do
      digested(dir)
      opts = [from: dir, script: @script, only: ~w(assets favicon.ico)]

      log =
        ExUnit.CaptureLog.capture_log(fn ->
          for _request <- 1..3 do
            conn = serve(conn(:get, "/sw.js"), opts)
            refute conn.resp_body =~ "favicon-00112233445566778899aabbccddeeff.ico"
          end
        end)

      # One warning for three requests, naming the file and the fix.
      assert length(Regex.scan(~r/favicon-00112233445566778899aabbccddeeff\.ico/, log)) == 1
      assert log =~ "only_matching"

      conn = serve(conn(:get, "/sw.js"), opts ++ [only_matching: ~w(favicon)])
      assert conn.resp_body =~ "/favicon-00112233445566778899aabbccddeeff.ico"
    end

    test "the warning names the :only_matching entries that would serve the files it leaves out",
         %{
           tmp_dir: dir
         } do
      undigested(dir)
      write(dir, "robots.txt", "User-agent: *")
      write(dir, "site.webmanifest", "{}")
      :ok = Phoenix.Digester.compile(dir, dir, true)
      opts = [from: dir, script: @script, only: ~w(assets robots.txt site.webmanifest)]

      log = ExUnit.CaptureLog.capture_log(fn -> serve(conn(:get, "/sw.js"), opts) end)
      assert log =~ "only_matching: ~w(robots site)"

      entries = [only: ~w(assets robots.txt site.webmanifest), only_matching: ~w(robots site)]
      %{precache: precache} = ServiceWorker.manifest(dir, [except: [@script]] ++ entries)
      assert Enum.any?(precache, &String.starts_with?(&1, "/robots-"))
      assert Enum.any?(precache, &String.starts_with?(&1, "/site-"))
    end

    test "allows the root scope when served from below it", %{tmp_dir: dir} do
      conn =
        serve(conn(:get, "/assets/sw.js"),
          at: "/assets/sw.js",
          from: undigested(dir),
          script: @script
        )

      assert conn.status == 200
      assert get_resp_header(conn, "service-worker-allowed") == ["/"]
    end

    test "leaves every other request alone", %{tmp_dir: dir} do
      opts = [from: undigested(dir), script: @script]

      for conn <- [conn(:get, "/sw.js.map"), conn(:post, "/sw.js"), conn(:get, "/tasks")] do
        served = serve(conn, opts)
        refute served.halted
        assert served.state == :unset
      end
    end

    test "answers 404 while the worker is not built", %{tmp_dir: dir} do
      conn = serve(conn(:get, "/sw.js"), from: dir, script: @script)

      assert conn.halted
      assert conn.status == 404
      assert get_resp_header(conn, "cache-control") == ["no-cache"]
      assert conn.resp_body =~ "assets/js/sw.js"
      refute conn.resp_body =~ dir
    end

    test "requires :from and :script" do
      assert_raise KeyError, fn -> ServiceWorker.init(script: @script) end
      assert_raise KeyError, fn -> ServiceWorker.init(from: "priv/static") end
    end
  end
end
