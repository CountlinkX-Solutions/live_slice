defmodule LiveSlice.CRDT do
  @moduledoc """
  The server side of collaborative keys: one process per document, holding a
  Yjs document (`Yex.Doc`, from the optional dependency `y_ex`) that the
  clients of every LiveView showing it sync with. See "Collaborative keys" in
  `LiveSlice` and the Collaborative keys guide.

  Add `{:y_ex, "~> 0.13"}` to the app's dependencies (it ships precompiled
  NIFs), and the server to its supervision tree:

      children = [
        # ...
        {LiveSlice.CRDT, name: MyApp.CRDT, persistence: MyApp.NotesPersistence},
        MyAppWeb.Endpoint
      ]

  ## Options

    * `:name` - the server's name, `LiveSlice.CRDT` by default. LiveViews
      name it with `collaborative: [notes: [server: MyApp.CRDT]]`.
    * `:persistence` - a module implementing `LiveSlice.CRDT.Persistence`,
      or `{module, opts}`. `LiveSlice.CRDT.MemoryPersistence` by default,
      which loses every document when the server stops: for demos only.
    * `:idle_timeout` - how long a document process stays up without
      subscribed LiveViews, in milliseconds (30 seconds by default). It saves
      the document and stops then.
    * `:save_delay` - how long after the first change of a burst the document
      is saved, in milliseconds (2 seconds by default).
    * `:max_update_bytes` - the largest update a client may send as it
      edits, and the largest state vector (1 MB by default). Larger ones are
      refused with `"too_large"`; the client then sends the change with its
      next sync.
    * `:max_document_bytes` - updates that would make the document larger
      than this are refused with `"document_too_large"` (10 MB by default;
      the size is an estimate, checked exactly when the estimate is over).
      It also bounds what a client sends right after a sync, what the server
      lacks (once per sync, counted against `:rate_limit` as that many
      updates of `:max_update_bytes`), so a document larger than one update
      can be restored from a client.
    * `:rate_limit` - `{count, milliseconds}`: a LiveView may push `count`
      updates of a key per window of that many milliseconds, `{200, 10_000}`
      by default; more are refused with `"rate_limited"` and `retry_after`,
      the milliseconds left in the window (the client sends them in its next
      sync, once the window is over). The window is the key's, whatever
      document is synced: a sync2 and a background delivery count in it too
      (a `deliver1` as one update, a `deliver2` by its size).
    * `:load_timeout` - how long a caller waits for a document that is
      loading from the persistence, in milliseconds (5 seconds by default),
      whether its call started the document or found it loading. A caller
      that waits longer gets `{:error, :load_timeout}` and has sent the
      document nothing; the load goes on, and later callers find the loaded
      document. A sync is then answered `"unavailable"`, and the client
      tries again.

  A document process is started on demand, under the server's
  `DynamicSupervisor`, registered by document name in its `Registry`; it is
  not restarted when it crashes: the next sync starts it again from the
  persistence, and the clients send back what it lost. Registry and
  supervisor are local, so a document is shared by the LiveViews of one node
  only (see the Known limits guide).

  ## Reading and changing documents on the server

  `get/3` returns a document's JSON and `change/4` changes it like a client
  would, and broadcasts the change. Both take the root type of the document as
  the client declares it: `:map`, `:array` or `:text` for the single root
  named "root", or a keyword list such as `[body: :text, items: :array]` for
  a shape of roots. Both start the document when it is not running, and
  return `{:error, :load_timeout}` when its load takes longer than
  `:load_timeout` and `{:error, {:load_failed, reason}}` when it could not
  be loaded: the persistence returned `{:error, reason}` (see
  `c:LiveSlice.CRDT.Persistence.load/2`), or the document process stopped
  before it was loaded, for `reason` (it crashed, or it stopped twice in a
  row; once, it is started again). Nothing was read or changed then.

  A document process runs one request at a time, its persistence's loads and
  saves included. A call it does not answer within 5 seconds (a save to a
  slow persistence, say) returns `{:error, :timeout}`; the document may still
  run it afterwards, so a change or a delete that timed out may be applied.

      {:ok, %{"body" => body}} = LiveSlice.CRDT.get(MyApp.CRDT, "notes:42", body: :text, items: :array)

      LiveSlice.CRDT.change(MyApp.CRDT, "notes:42", [body: :text, items: :array], fn %{items: items} ->
        Yex.Array.push(items, Yex.MapPrelim.from(%{"text" => "From the server", "done" => false}))
      end)

  Numbers come back as floats, as Yjs keeps them.

  ## Deleting documents

  `delete/2` drops a document's content and starts it over under a new
  generation, so that clients discard their copies instead of restoring
  them; see `delete/2` and "Generations" in `LiveSlice.CRDT.Persistence`.
  """

  @missing "LiveSlice.CRDT needs the optional dependency :y_ex. " <>
             "Add {:y_ex, \"~> 0.13\"} to the deps of your mix.exs."

  # The largest metadata of a delete, as JSON.
  @max_meta_bytes 2048

  @typedoc "The server's name."
  @type server :: atom()

  @typedoc "A root type, or a shape of root types by name."
  @type root_type :: :map | :array | :text | [{atom(), :map | :array | :text}]

  if Code.ensure_loaded?(Yex) do
    use Supervisor

    @defaults [
      name: __MODULE__,
      persistence: LiveSlice.CRDT.MemoryPersistence,
      idle_timeout: 30_000,
      save_delay: 2_000,
      max_update_bytes: 1_000_000,
      max_document_bytes: 10_000_000,
      rate_limit: {200, 10_000},
      load_timeout: 5_000
    ]

    @doc false
    def child_spec(opts) do
      opts = options!(opts)
      %{id: opts[:name], start: {__MODULE__, :start_link, [opts]}, type: :supervisor}
    end

    @doc "Starts the server; see the module documentation for the options."
    @spec start_link(keyword()) :: Supervisor.on_start()
    def start_link(opts \\ []) do
      opts = options!(opts)
      Supervisor.start_link(__MODULE__, opts, name: opts[:name])
    end

    @impl Supervisor
    def init(opts) do
      name = opts[:name]
      {module, persistence_opts} = opts[:persistence]

      persistence_state =
        if function_exported?(module, :init, 1),
          do: module.init(persistence_opts),
          else: persistence_opts

      config =
        opts
        |> Map.new()
        |> Map.merge(%{
          registry: Module.concat(name, Registry),
          documents: Module.concat(name, Documents),
          persistence: {module, persistence_state},
          # Whether the persistence keeps generations (save/4 or save/5), which delete/2 needs.
          save_generations:
            function_exported?(module, :save, 4) or function_exported?(module, :save, 5)
        })

      children = [
        {Registry, keys: :unique, name: config.registry, meta: [config: config]},
        {DynamicSupervisor, name: config.documents, strategy: :one_for_one}
      ]

      Supervisor.init(children, strategy: :one_for_all)
    end

    @doc """
    Returns the JSON of a document's root (`root_type`, see the module
    documentation), starting its process when needed.

    Returns `{:error, :load_timeout}` when the document is still loading
    after `:load_timeout`, `{:error, {:load_failed, reason}}` when it could
    not be loaded, and `{:error, :timeout}` when it did not answer in time
    (see "Reading and changing documents on the server" in the module
    documentation).
    """
    @spec get(server(), String.t(), root_type()) :: {:ok, term()} | {:error, term()}
    def get(server \\ __MODULE__, doc_name, type) when is_binary(doc_name) do
      call(server, doc_name, {:json, root_spec!(type)})
    end

    @doc """
    Runs `fun` with the document's root (or a map of roots for a shape) in one
    transaction, and sends the change to every subscribed client.

    Returns `{:error, exception}` when `fun` raises; what it changed before is
    kept, as with Yjs transactions (there is no rollback). Returns
    `{:error, :load_timeout}` when the document is still loading after
    `:load_timeout` and `{:error, {:load_failed, reason}}` when it could not
    be loaded; `fun` did not run then. Returns `{:error, :timeout}` when the
    document did not answer in time: `fun` may still run afterwards, and its
    change reach the clients.
    """
    @spec change(server(), String.t(), root_type(), (term() -> term())) :: :ok | {:error, term()}
    def change(server \\ __MODULE__, doc_name, type, fun)
        when is_binary(doc_name) and is_function(fun, 1) do
      call(server, doc_name, {:change, root_spec!(type), fun})
    end

    @doc """
    Deletes a document: its content is dropped, and it starts over, empty,
    under a new generation, which is saved at once (`c:LiveSlice.CRDT.Persistence.save/5`,
    or `save/4` for a persistence without it).
    Returns `{:ok, generation}`, the generation the document starts over
    with (a string such as `"1764612345678-3fa94c2b1d07"`); `delete/3` does
    the same and takes metadata.

    Clients that sync the document at that moment are told at once (a
    `live_slice:crdt` event of step `"reset"`, after the same checks as any
    change pushed to them): they discard their local copy, the changes they
    had not sent yet included, and sync the new, empty document (a client
    key with `carryOver` writes those unsent changes again as new changes
    of the new generation, which reach the server as ordinary updates; see
    "Carrying unsent changes over" in the Collaborative keys guide). A
    client that held a copy while away is told the same when it syncs
    again, so its copy never brings the deleted content back. The
    application decides who may delete (this is a server call; no client
    message can delete a document) and may fill the new document afterwards
    with `change/4`.

    Returns `{:error, :generations_not_supported}` when the persistence keeps
    no generation (it implements `save/3` only), and `{:error, {:save_failed,
    reason}}` when the delete could not be saved; the document is then left
    as it was. Like `get/3`, it returns `{:error, :load_timeout}` or
    `{:error, {:load_failed, reason}}` when the document could not be loaded
    first, and deletes nothing then, and `{:error, :timeout}` when the
    document did not answer in time: the delete may still happen afterwards.
    A deleted document is remembered as
    long as the persistence keeps its record:
    `LiveSlice.CRDT.MemoryPersistence` forgets it when the server stops, and
    then the first client that syncs a copy restores it.
    """
    @spec delete(server(), String.t()) :: {:ok, String.t()} | {:error, term()}
    @spec delete(String.t(), keyword()) :: {:ok, String.t()} | {:error, term()}
    def delete(server \\ __MODULE__, doc_name)

    # The default server with options: as delete/3.
    def delete(doc_name, opts) when is_binary(doc_name) and is_list(opts),
      do: delete(__MODULE__, doc_name, opts)

    def delete(server, doc_name) when is_binary(doc_name), do: delete(server, doc_name, [])

    @doc """
    Deletes a document as `delete/2` does, returns the same `{:ok,
    generation}` (the errors are those of `delete/2`), and takes options.

    ## Options

      * `:meta` - a small JSON object (a map with string or atom keys whose
        JSON is at most #{@max_meta_bytes} bytes) that says something about
        the delete, such as who made it and when: `meta: %{by: user.name, at:
        System.os_time(:millisecond)}`. It travels in the reset notice to every
        client that syncs the document (`onReset` receives it as `meta`, with
        string keys) and is stored with the generation, so a client that comes
        back later is told too, when the persistence implements
        `c:LiveSlice.CRDT.Persistence.save/5`; with `save/4` only, the clients
        told at once get it and later ones get `nil`. Raises `ArgumentError`
        for anything else.

    `delete(doc_name, opts)` deletes on the default server as
    `delete(LiveSlice.CRDT, doc_name, opts)` does.
    """
    @spec delete(server(), String.t(), keyword()) :: {:ok, String.t()} | {:error, term()}
    def delete(server, doc_name, opts) when is_binary(doc_name) and is_list(opts) do
      meta = delete_meta!(opts)

      if config!(server).save_generations,
        do: call(server, doc_name, {:delete, meta}),
        else: {:error, :generations_not_supported}
    end

    defp delete_meta!(opts) do
      case Keyword.keys(opts) -- [:meta] do
        [] ->
          :ok

        unknown ->
          raise ArgumentError, "unknown options for LiveSlice.CRDT.delete/3: #{inspect(unknown)}"
      end

      case Keyword.get(opts, :meta) do
        nil ->
          nil

        meta when is_map(meta) and not is_struct(meta) ->
          json_meta!(meta)

        other ->
          raise ArgumentError,
                "LiveSlice.CRDT.delete/3 :meta must be a map, got: #{inspect(other)}"
      end
    end

    # The metadata as the clients will read it: string keys, JSON values.
    defp json_meta!(meta) do
      json =
        case Jason.encode(meta) do
          {:ok, json} ->
            json

          {:error, _} ->
            raise ArgumentError,
                  "LiveSlice.CRDT.delete/3 :meta must be JSON, got: #{inspect(meta)}"
        end

      if byte_size(json) > @max_meta_bytes do
        raise ArgumentError,
              "LiveSlice.CRDT.delete/3 :meta must be at most #{@max_meta_bytes} bytes of JSON, got #{byte_size(json)}"
      end

      Jason.decode!(json)
    end

    @doc """
    Checks the collaborative keys this LiveView's client synced again:
    `c:LiveSlice.crdt_document/2` must still name the same document and
    `c:LiveSlice.authorize_crdt/3` must still allow `:read`. A key that fails
    leaves its document, and its client is told with a `live_slice:crdt`
    event of step `"refused"` (reason `"forbidden"`, `"wrong_document"` or
    `"no_document"`): it stops syncing the key until its next connection,
    with the status "offline".

    The same checks run before every change of the document is pushed to the
    client, so a revoked client never receives one; call this after changing
    what the callbacks read to make the change take effect at once instead of
    at the next change of the document:

        def handle_info({:membership_removed, _note_id}, socket) do
          {:noreply, socket |> assign(member?: false) |> LiveSlice.CRDT.reauthorize()}
        end

    A LiveView without collaborative keys is returned unchanged.
    """
    @spec reauthorize(Phoenix.LiveView.Socket.t()) :: Phoenix.LiveView.Socket.t()
    def reauthorize(socket), do: LiveSlice.CRDT.LiveView.reauthorize(socket)

    @doc false
    # The process of `doc_name`, loaded: started when needed (it loads the
    # document right after it starts, before it answers any call), and waited
    # for while it loads, at most `:load_timeout` milliseconds. Returns
    # `{:error, :load_timeout}` when the load takes longer and
    # `{:error, {:load_failed, reason}}` when it fails (see again/4). A
    # caller that gives up has sent the document nothing, so nothing it asked
    # for happens later. The registry removes the name of a process that
    # stopped a moment later, so a dead one is started again too (registering
    # replaces its entry).
    def document(server, doc_name) when is_binary(doc_name) do
      config = config!(server)

      case Registry.lookup(config.registry, doc_name) do
        [{pid, loaded}] ->
          cond do
            not Process.alive?(pid) -> start_document(config, doc_name, true)
            loaded == :loaded -> {:ok, pid}
            true -> await_running(config, doc_name, pid, true)
          end

        [] ->
          start_document(config, doc_name, true)
      end
    end

    # The process that starts a document waits for its load, so that a failed
    # load is reported to it with its reason even when the document stopped
    # before a call could reach it. The result comes to an alias (see
    # await_load/4). Another caller may have started the document since the
    # lookup: this one then waits for that load instead.
    defp start_document(config, doc_name, retry?) do
      starter = :erlang.alias()

      result =
        try do
          case DynamicSupervisor.start_child(
                 config.documents,
                 {LiveSlice.CRDT.Document, config: config, doc_name: doc_name, starter: starter}
               ) do
            {:ok, pid} -> await_load(pid, Process.monitor(pid), starter, config.load_timeout)
            {:error, {:already_started, pid}} -> {:already_started, pid}
            {:error, reason} -> {:error, {:load_failed, reason}}
          end
        after
          :erlang.unalias(starter)
        end

      case result do
        {:already_started, pid} -> await_running(config, doc_name, pid, retry?)
        result -> again(result, config, doc_name, retry?)
      end
    end

    # Waits for the load of a document that another caller started: the
    # document answers `await_load` once it is loaded (at once if it already
    # is). The caller's request goes out only then, so one that gave up after
    # `:load_timeout` leaves nothing behind for the document to run later.
    defp await_running(config, doc_name, pid, retry?) do
      waiter = :erlang.alias()

      result =
        try do
          # Monitored before it is asked, so that its exit reason is known
          # even when it stops right after the request.
          ref = Process.monitor(pid)
          send(pid, {LiveSlice.CRDT.Document, :await_load, waiter})
          await_load(pid, ref, waiter, config.load_timeout)
        after
          :erlang.unalias(waiter)
        end

      again(result, config, doc_name, retry?)
    end

    # A document that stopped before it told the caller it was loaded (a
    # delete held during its load stops it once loaded; its idle timeout or a
    # shutdown may stop one the caller found) is started again, once, as
    # call/4 does. When it stops so twice in a row, the caller gets
    # `{:error, {:load_failed, reason}}`, the reason it stopped.
    defp again({:stopped, _reason}, config, doc_name, true),
      do: start_document(config, doc_name, false)

    defp again({:stopped, reason}, _config, _doc_name, false),
      do: {:error, {:load_failed, reason}}

    defp again(result, _config, _doc_name, _retry?), do: result

    # Waits for the result of the load of `pid` (monitored with `ref`), which
    # it sends to `alias`. The result must never be left in the caller's
    # mailbox, where a LiveView without a catch-all handle_info/2 would crash
    # on it. On a timeout the alias is dropped first, so a result sent from
    # then on is discarded; one that reached the mailbox after the timeout
    # fired but before that (the load ended just then) is taken out; then the
    # monitor goes.
    defp await_load(pid, ref, alias, timeout) do
      receive do
        {LiveSlice.CRDT.Document, :loaded, ^pid, :ok} ->
          Process.demonitor(ref, [:flush])
          {:ok, pid}

        {LiveSlice.CRDT.Document, :loaded, ^pid, {:error, reason}} ->
          Process.demonitor(ref, [:flush])
          {:error, {:load_failed, reason}}

        {:DOWN, ^ref, :process, ^pid, {:shutdown, {:load_failed, reason}}} ->
          {:error, {:load_failed, reason}}

        {:DOWN, ^ref, :process, ^pid, reason} when reason in [:noproc, :normal, :shutdown] ->
          {:stopped, reason}

        # It crashed (or was killed) while it loaded.
        {:DOWN, ^ref, :process, ^pid, reason} ->
          {:error, {:load_failed, reason}}
      after
        timeout ->
          :erlang.unalias(alias)

          receive do
            {LiveSlice.CRDT.Document, :loaded, ^pid, _result} -> :ok
          after
            0 -> :ok
          end

          Process.demonitor(ref, [:flush])
          {:error, :load_timeout}
      end
    end

    # A document that stops while it is called (its idle timeout) is started
    # again once. One whose persistence could not load it stops before it
    # answers (see LiveSlice.CRDT.Document). A call the document does not
    # answer in time is still in its mailbox, and may run later; its late
    # reply is dropped (GenServer.call waits on an alias).
    defp call(server, doc_name, request, retry? \\ true) do
      with {:ok, pid} <- document(server, doc_name) do
        try do
          GenServer.call(pid, request)
        catch
          :exit, {reason, _call} when retry? and reason in [:noproc, :normal, :shutdown] ->
            call(server, doc_name, request, false)

          :exit, {{:shutdown, {:load_failed, reason}}, _call} ->
            {:error, {:load_failed, reason}}

          :exit, {:timeout, _call} ->
            {:error, :timeout}
        end
      end
    end

    @doc false
    def config!(server) do
      case Registry.meta(Module.concat(server, Registry), :config) do
        {:ok, config} -> config
        :error -> raise ArgumentError, not_started(server)
      end
    rescue
      ArgumentError -> raise ArgumentError, not_started(server)
    end

    defp not_started(server) do
      "the LiveSlice.CRDT server #{inspect(server)} is not running; add " <>
        "{LiveSlice.CRDT, name: #{inspect(server)}} to your application's supervision tree"
    end

    @doc false
    def __handle_event__(config, params, socket),
      do: LiveSlice.CRDT.LiveView.handle_event(config, params, socket)

    @doc false
    def __handle_info__(config, message, socket),
      do: LiveSlice.CRDT.LiveView.handle_info(config, message, socket)

    @doc false
    def __after_render__(config, socket),
      do: LiveSlice.CRDT.LiveView.after_render(config, socket)

    defp options!(opts) do
      unless Keyword.keyword?(opts),
        do: raise(ArgumentError, "LiveSlice.CRDT expects a keyword list")

      case Keyword.keys(opts) -- Keyword.keys(@defaults) do
        [] -> :ok
        unknown -> raise ArgumentError, "unknown options for LiveSlice.CRDT: #{inspect(unknown)}"
      end

      opts = Keyword.merge(@defaults, opts)

      for key <- [
            :idle_timeout,
            :save_delay,
            :max_update_bytes,
            :max_document_bytes,
            :load_timeout
          ] do
        value = opts[key]

        minimum =
          if key in [:max_update_bytes, :max_document_bytes, :load_timeout], do: 1, else: 0

        unless is_integer(value) and value >= minimum do
          raise ArgumentError,
                "LiveSlice.CRDT #{inspect(key)} must be an integer >= #{minimum}, got: #{inspect(value)}"
        end
      end

      case opts[:rate_limit] do
        {count, window}
        when is_integer(count) and count > 0 and is_integer(window) and window > 0 ->
          :ok

        other ->
          raise ArgumentError,
                "LiveSlice.CRDT :rate_limit must be {count, milliseconds}, got: #{inspect(other)}"
      end

      unless is_atom(opts[:name]) and not is_nil(opts[:name]) do
        raise ArgumentError, "LiveSlice.CRDT :name must be an atom, got: #{inspect(opts[:name])}"
      end

      Keyword.put(opts, :persistence, persistence!(opts[:persistence]))
    end

    defp persistence!({module, opts}) when is_atom(module),
      do: {persistence_module!(module), opts}

    defp persistence!(module) when is_atom(module), do: {persistence_module!(module), []}

    defp persistence!(other),
      do:
        raise(
          ArgumentError,
          "LiveSlice.CRDT :persistence must be a module or {module, opts}, got: #{inspect(other)}"
        )

    defp persistence_module!(module) do
      unless Code.ensure_loaded?(module) and function_exported?(module, :load, 2) and
               Enum.any?(3..5, &function_exported?(module, :save, &1)) do
        raise ArgumentError,
              "LiveSlice.CRDT :persistence #{inspect(module)} must implement LiveSlice.CRDT.Persistence"
      end

      module
    end
  else
    @doc false
    def child_spec(_opts), do: raise(@missing)

    @doc false
    def start_link(_opts \\ []), do: raise(@missing)

    @doc false
    def get(_server \\ __MODULE__, _doc_name, _type), do: raise(@missing)

    @doc false
    def change(_server \\ __MODULE__, _doc_name, _type, _fun), do: raise(@missing)

    @doc false
    def delete(_server \\ __MODULE__, _doc_name), do: raise(@missing)

    @doc false
    def delete(_server, _doc_name, _opts), do: raise(@missing)

    @doc false
    def reauthorize(_socket), do: raise(@missing)

    @doc false
    def document(_server, _doc_name), do: raise(@missing)

    @doc false
    def __handle_event__(_config, _params, _socket), do: raise(@missing)

    @doc false
    def __handle_info__(_config, _message, _socket), do: raise(@missing)

    @doc false
    def __after_render__(_config, _socket), do: raise(@missing)
  end

  @doc false
  def missing_dependency_message, do: @missing

  @doc false
  # `{:single, kind}` or `{:shape, [{field, kind}]}`.
  def root_spec!(type) when type in [:map, :array, :text], do: {:single, type}

  def root_spec!([_ | _] = shape) do
    if Keyword.keyword?(shape) and
         Enum.all?(shape, fn {_field, kind} -> kind in [:map, :array, :text] end) and
         length(Keyword.keys(shape)) == length(Enum.uniq(Keyword.keys(shape))) do
      {:shape, shape}
    else
      raise ArgumentError, invalid_type(shape)
    end
  end

  def root_spec!(type), do: raise(ArgumentError, invalid_type(type))

  defp invalid_type(type) do
    "expected a document root type: :map, :array, :text, or a keyword list of them " <>
      "such as [body: :text, items: :array], got: #{inspect(type)}"
  end
end
