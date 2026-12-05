defmodule LiveSlice.ServiceWorker do
  @moduledoc """
  Serves the service worker of `live_slice/sw` and tells it what to precache.

  The worker is the app's own small file that imports `live_slice/sw`, bundled
  by its own esbuild profile into the static directory (for example
  `priv/static/assets/js/sw.js`). This plug serves it at the root of the site,
  so its scope is the whole origin, and writes the cache version and the
  precache list in front of it:

      self.LIVE_SLICE_SW = {"version":"…","precache":["/assets/js/app-….js", …]};
      …the bundled worker…

  The worker passes them to `installServiceWorker(self, {...self.LIVE_SLICE_SW, ...})`.
  Since the version is part of the script, a new asset build changes the
  served bytes, which is how browsers notice a new worker version.

      # lib/my_app_web/endpoint.ex, before Plug.Static, which gets the same
      # :only and :only_matching
      plug LiveSlice.ServiceWorker,
        at: "/sw.js",
        from: :my_app,
        script: "assets/js/sw.js",
        only: ~w(assets fonts images favicon.ico),
        only_matching: ~w(favicon)

  Options:

    * `:from` (required) - the static directory, as for `Plug.Static`: an OTP
      app (its `priv/static`), `{app, path}` or a directory path.
    * `:script` (required) - the bundled worker, relative to `:from`.
    * `:at` - the URL path of the worker, `"/sw.js"` by default. Served below
      the root, the response also allows the root scope with
      `Service-Worker-Allowed: /`.
    * `:only` and `:only_matching` - what to precache, as the options of the
      same names of `Plug.Static`: a URL is listed only when its first path
      segment is one of `:only` or starts with one of `:only_matching`.
      Everything by default. Give both plugs the same values: the worker
      fetches every listed URL when it installs, and one `Plug.Static` does
      not serve cannot be precached.

  The worker is sent with `Cache-Control: no-cache`, so the browser checks it
  on every update check. Only `GET` and `HEAD` requests for `:at` are
  answered; every other request goes on through the pipeline. Before the
  worker is built, `:at` answers 404.

  After `mix phx.digest`, a file at the top of the static directory, such as
  `favicon.ico`, also has a digested name, `favicon-<digest>.ico`, and pages
  that use `~p"/favicon.ico"` ask for that one. `Plug.Static` serves it only
  when `:only_matching` matches it (`only_matching: ~w(favicon)`): `:only`
  compares the whole first segment. A name the filters leave out although the
  other name of its file is listed is logged once per version with
  `Logger.warning/1`, naming the file and the option that would serve it.
  """
  @behaviour Plug

  import Plug.Conn

  require Logger

  @doc """
  The cache version and the precache list of the static directory `static_dir`.

  After `mix phx.digest`, it reads `cache_manifest.json`: the precache list
  holds both names of every entry, the digested one (which pages ask for) and
  the plain one (which code may ask for: a worker script, a lazily loaded
  chunk; `mix phx.digest` keeps the originals and `Plug.Static` serves them),
  and the version is derived from the digested names, so it changes with any
  digest. Without a cache manifest (development), it lists the files of the
  directory and derives the version from their paths, sizes and modification
  times. Source maps and gzip copies are left out in both cases.

  Options: `:only` and `:only_matching` (which URLs `Plug.Static` serves, with
  the meaning they have there: each name is listed only when its first path
  segment is in `:only` or starts with one of `:only_matching`), and
  `:except` (paths to leave out, relative to `static_dir` and undigested, such
  as the worker itself; both names of such a file are left out). For example,
  `manifest("priv/static", except: ["assets/js/sw.js"])` may return
  `%{version: "3f1c0b2a9d4e5f60", precache: ["/assets/css/app.css", "/assets/js/app.js"]}`.
  """
  @spec manifest(Path.t(), keyword()) :: %{version: String.t(), precache: [String.t()]}
  def manifest(static_dir, opts \\ []) do
    {manifest, _unserved} = build(static_dir, opts)
    manifest
  end

  # The manifest, and the names of the cache manifest that the :only and
  # :only_matching filters leave out although the other name of their file is
  # listed (a digested top-level file under `only: ["favicon.ico"]`).
  defp build(static_dir, opts) do
    except = Keyword.get(opts, :except, [])
    keep? = fn path -> precached?(path) and path not in except end
    served? = served_filter(Keyword.get(opts, :only), Keyword.get(opts, :only_matching))

    {files, fingerprint, unserved} =
      case read_cache_manifest(static_dir) do
        {:ok, latest} -> digested_files(latest, keep?, served?)
        :error -> undigested_files(static_dir, &(keep?.(&1) and served?.(&1)))
      end

    {%{version: version(fingerprint), precache: Enum.map(files, &("/" <> &1))}, unserved}
  end

  # Plug.Static's test: without either option (or with both empty) every
  # path is served; otherwise a path whose first segment is in `only` or
  # starts with one of `only_matching`.
  defp served_filter(only, only_matching) do
    case {only || [], only_matching || []} do
      {[], []} ->
        fn _path -> true end

      {full, prefixes} ->
        fn path ->
          [top | _] = Path.split(path)
          top in full or Enum.any?(prefixes, &String.starts_with?(top, &1))
        end
    end
  end

  defp read_cache_manifest(static_dir) do
    with {:ok, json} <- File.read(Path.join(static_dir, "cache_manifest.json")),
         {:ok, %{"latest" => latest}} when is_map(latest) <- Jason.decode(json) do
      {:ok, latest}
    else
      _ -> :error
    end
  end

  defp precached?(path) do
    path != "cache_manifest.json" and Path.extname(path) not in [".gz", ".map"]
  end

  # Both names of each file that Plug.Static serves; the digested names change
  # with the content, so they are the fingerprint. A name left out comes with
  # the :only_matching entry that would serve both names of its file: the
  # plain name without its extension (`favicon` for `favicon.ico`).
  defp digested_files(latest, keep?, served?) do
    named =
      for {path, digested} <- latest, keep?.(path) do
        {listed, left_out} = Enum.split_with([path, digested], served?)
        {digested, listed, Enum.map(left_out, &{&1, Path.rootname(path)})}
      end
      |> Enum.reject(fn {_digested, listed, _left_out} -> listed == [] end)

    files = named |> Enum.flat_map(&elem(&1, 1)) |> Enum.sort()
    fingerprint = named |> Enum.map(&elem(&1, 0)) |> Enum.sort()
    unserved = named |> Enum.flat_map(&elem(&1, 2)) |> Enum.sort()
    {files, fingerprint, unserved}
  end

  defp undigested_files(static_dir, keep?) do
    files =
      static_dir
      |> list_files("")
      |> Enum.filter(keep?)
      |> Enum.sort()

    fingerprint =
      for path <- files do
        %File.Stat{size: size, mtime: mtime} =
          File.stat!(Path.join(static_dir, path), time: :posix)

        "#{path}:#{size}:#{mtime}"
      end

    {files, fingerprint, []}
  end

  # The regular files under `dir`, relative to the static directory, without
  # hidden ones. A missing directory has none.
  defp list_files(static_dir, dir) do
    case File.ls(Path.join(static_dir, dir)) do
      {:ok, names} ->
        for name <- names, not String.starts_with?(name, "."), reduce: [] do
          files ->
            path = if dir == "", do: name, else: Path.join(dir, name)
            full = Path.join(static_dir, path)

            cond do
              File.dir?(full) -> list_files(static_dir, path) ++ files
              File.regular?(full) -> [path | files]
              true -> files
            end
        end

      {:error, _reason} ->
        []
    end
  end

  defp version(fingerprint) do
    :sha256
    |> :crypto.hash(Enum.join(fingerprint, "\n"))
    |> Base.encode16(case: :lower)
    |> binary_part(0, 16)
  end

  @impl Plug
  def init(opts) do
    at = Keyword.get(opts, :at, "/sw.js")

    %{
      path_info: String.split(at, "/", trim: true),
      below_root?: Path.dirname(at) != "/",
      from: Keyword.fetch!(opts, :from),
      script: Keyword.fetch!(opts, :script),
      only: Keyword.get(opts, :only),
      only_matching: Keyword.get(opts, :only_matching)
    }
  end

  @impl Plug
  def call(
        %Plug.Conn{method: method, path_info: path_info} = conn,
        %{path_info: path_info} = opts
      )
      when method in ["GET", "HEAD"] do
    static_dir = static_dir(opts.from)
    conn = put_resp_header(conn, "cache-control", "no-cache")

    case File.read(Path.join(static_dir, opts.script)) do
      {:ok, script} ->
        {manifest, unserved} =
          build(static_dir,
            only: opts.only,
            only_matching: opts.only_matching,
            except: [opts.script]
          )

        warn_unserved(static_dir, manifest.version, unserved)

        conn
        |> put_resp_content_type("text/javascript")
        |> allow_root_scope(opts.below_root?)
        |> send_resp(200, ["self.LIVE_SLICE_SW = ", Jason.encode!(manifest), ";\n", script])
        |> halt()

      {:error, _reason} ->
        conn
        |> put_resp_content_type("text/plain")
        |> send_resp(404, "live_slice: the service worker #{opts.script} is not built yet")
        |> halt()
    end
  end

  def call(conn, _opts), do: conn

  # Once per static directory and version: the worker is requested on every
  # navigation, and the names stay the same until the next build.
  defp warn_unserved(_static_dir, _version, []), do: :ok

  defp warn_unserved(static_dir, version, unserved) do
    key = {__MODULE__, :unserved_warned, static_dir, version}

    unless :persistent_term.get(key, false) do
      :persistent_term.put(key, true)

      names = Enum.map_join(unserved, ", ", fn {name, _entry} -> "/" <> name end)
      entries = unserved |> Enum.map(&elem(&1, 1)) |> Enum.uniq() |> Enum.join(" ")

      Logger.warning(
        "LiveSlice.ServiceWorker does not precache #{names}: the other name of each file is " <>
          "listed, but this one is not under :only or :only_matching, so Plug.Static with the same " <>
          "options does not serve it either. To serve and precache it, add " <>
          "only_matching: ~w(#{entries}) to both plugs (LiveSlice.ServiceWorker and Plug.Static)."
      )
    end

    :ok
  end

  # A worker's scope defaults to the directory of its script.
  defp allow_root_scope(conn, true), do: put_resp_header(conn, "service-worker-allowed", "/")
  defp allow_root_scope(conn, false), do: conn

  defp static_dir(app) when is_atom(app), do: Application.app_dir(app, "priv/static")
  defp static_dir({app, path}) when is_atom(app), do: Application.app_dir(app, path)
  defp static_dir(path) when is_binary(path), do: path
end
