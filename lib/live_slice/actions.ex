defmodule LiveSlice.Actions do
  @moduledoc """
  The server actions of a store, defined once and handled in every LiveView
  that attaches the module, so a store's queued actions drain on every page
  that renders its bridge, not only on the pages whose LiveView declares the
  store with `use LiveSlice`.

      defmodule MyAppWeb.TaskActions do
        use LiveSlice.Actions, store: :tasks, actions: [:add_task, :rename_task]

        @impl LiveSlice.Actions
        def handle_action(:add_task, [title], %{id: mutation_id}, socket) do
          # as LiveSlice.handle_action/4
        end
      end

  Attach it with one line, in each LiveView:

      on_mount MyAppWeb.TaskActions

  or for every LiveView of a `live_session` in the router:

      live_session :default, on_mount: [MyAppWeb.TaskActions] do
        # ...
      end

  and render its bridge in every LiveView that attaches it, so the client
  sends the queue on those pages:

      <LiveSlice.bridge id="tasks-store" module={MyAppWeb.TaskActions} />

  A layout is a good place only when every LiveView that renders it attaches
  the module (the `live_session` above, with its own `layout:`). A connected
  LiveView that renders the bridge without attaching the module raises an
  `ArgumentError` naming the fix, at its first render: without it, every
  queued action would be refused. Elsewhere render `<LiveSlice.bridge
  id="tasks-store" store={:tasks} />`, which leaves the queue waiting.

  A LiveView that uses `use LiveSlice` for the same store (to mirror its
  keys) without declaring its actions leaves them to the module; its bridge
  names the module so it sends the queue too:

      <LiveSlice.bridge id="tasks-store" module={__MODULE__} actions={MyAppWeb.TaskActions} />

  `handle_action/4` receives the same arguments and returns the same replies
  as `c:LiveSlice.handle_action/4`, in the LiveView that rendered the bridge
  (its socket and assigns). The attached LiveView may `use LiveSlice` for
  another store (its mirror, actions and collaborative keys keep working),
  or not use it at all; actions for a store no attached module or `use
  LiveSlice` handles are refused with `"unknown_store"`, as before. A
  LiveView that declares the same store's actions with `use LiveSlice` and
  attaches the module raises at mount. Attaching the module twice (from the
  `live_session` and the LiveView) attaches it once.

  ## Options

    * `:store` (required) - the store name, an atom or a string.
    * `:actions` (required) - the action names, as atoms.
  """

  alias Phoenix.LiveView
  alias Phoenix.LiveView.Socket

  @action_event "live_slice:action"
  # By store name: the module that handles the store's actions in this
  # LiveView (an attached module, or the LiveView for `use LiveSlice`).
  @handlers :live_slice_action_handlers

  @doc "Runs a server action of the store; see `c:LiveSlice.handle_action/4`."
  @callback handle_action(
              action :: atom(),
              args :: list(),
              meta :: LiveSlice.action_meta(),
              socket :: Socket.t()
            ) ::
              {:ok, Socket.t()}
              | {:ok, map(), Socket.t()}
              | {:error, term(), Socket.t()}
              | {:conflict, map(), Socket.t()}
              | {:conflict, map(), term(), Socket.t()}

  defmacro __using__(opts) do
    quote bind_quoted: [opts: opts] do
      @behaviour LiveSlice.Actions
      @live_slice_config LiveSlice.Actions.__config__!(opts)
      @before_compile LiveSlice.Actions

      @doc false
      def __live_slice__, do: @live_slice_config

      @doc false
      def on_mount(:default, _params, _session, socket),
        do: {:cont, LiveSlice.Actions.__attach__(__MODULE__, socket)}
    end
  end

  @doc false
  defmacro __before_compile__(env) do
    unless Module.defines?(env.module, {:handle_action, 4}, :def) do
      raise CompileError,
        file: env.file,
        line: env.line,
        description:
          "#{inspect(env.module)} uses LiveSlice.Actions but does not define handle_action/4"
    end

    :ok
  end

  @doc false
  def __config__!(opts) do
    unless Keyword.keyword?(opts) do
      raise ArgumentError, "use LiveSlice.Actions expects a keyword list, got: #{inspect(opts)}"
    end

    case Keyword.keys(opts) -- [:store, :actions] do
      [] ->
        :ok

      unknown ->
        raise ArgumentError,
              "unknown options for use LiveSlice.Actions: #{inspect(unknown)}. Expected :store and :actions"
    end

    unless Keyword.has_key?(opts, :store) and Keyword.has_key?(opts, :actions) do
      raise ArgumentError, "use LiveSlice.Actions needs :store and :actions"
    end

    opts
    |> Keyword.put(:actions, opts[:actions])
    |> LiveSlice.__config__!()
  end

  @doc false
  # Attaches the module's event hook to the socket, once.
  def __attach__(module, socket) do
    %{store: store} = module.__live_slice__()

    case handlers(socket) do
      %{^store => ^module} ->
        socket

      %{^store => other} ->
        raise ArgumentError,
              "the server actions of store #{inspect(store)} are already handled by #{inspect(other)} " <>
                "in #{inspect(socket.view)}; attach #{inspect(module)} or declare them with " <>
                "use LiveSlice, not both"

      _none ->
        socket
        |> register(store, module)
        |> LiveView.attach_hook(module, :handle_event, &handle_event(module, &1, &2, &3))
    end
  end

  @doc false
  # Records that `module` handles the actions of `store` in this LiveView,
  # in the socket and, for a connected LiveView, in its process, where its
  # bridges check it while they render (see `check_attached!/2`).
  def register(socket, store, module) do
    handlers = Map.put(handlers(socket), store, module)
    if LiveView.connected?(socket), do: Process.put(@handlers, handlers)
    LiveView.put_private(socket, @handlers, handlers)
  end

  @doc false
  # Raises when a bridge rendered by a connected LiveView would send the
  # actions of `store` to `module`, but the LiveView does not attach it: its
  # actions would all be refused. A static render is not checked (it has no
  # LiveView process to look at); the connected render right after is.
  def check_attached!(module, store) do
    with {Phoenix.LiveView, view, _topic} <- Process.get(:"$process_label"),
         handlers
         when not is_map_key(handlers, store) or :erlang.map_get(store, handlers) != module <-
           Process.get(@handlers, %{}) do
      raise ArgumentError,
            # {store}" in LiveViews that do not handle the store's actions"
            "LiveSlice.bridge/1 of store #{inspect(store)} sends the store's server actions to " <>
              "#{inspect(module)}, but #{inspect(view)} does not attach it, so every action would be " <>
              "refused. Add `on_mount #{inspect(module)}` to #{inspect(view)} or to its live_session " <>
              "(`live_session :name, on_mount: [#{inspect(module)}]`), or render this bridge with " <>
              "store="
    end

    :ok
  end

  @doc false
  # The module that handles the actions of `store` here, or nil.
  def handler(socket, store), do: Map.get(handlers(socket), store)

  defp handlers(socket), do: socket.private[@handlers] || %{}

  defp handle_event(module, @action_event, params, socket) do
    config = module.__live_slice__()
    store = config.store

    case params do
      %{"store" => ^store} ->
        {reply, socket} = LiveSlice.__run_action__(config, module, params, socket)
        {:halt, reply, socket}

      %{"store" => other} when is_binary(other) ->
        if handler(socket, other) || uses_live_slice?(socket),
          do: {:cont, socket},
          else: {:halt, %{ok: false, reason: "unknown_store"}, socket}

      _malformed ->
        if uses_live_slice?(socket),
          do: {:cont, socket},
          else: {:halt, %{ok: false, reason: "invalid_payload"}, socket}
    end
  end

  defp handle_event(_module, _event, _params, socket), do: {:cont, socket}

  # A LiveView that uses LiveSlice answers the events no module handles.
  defp uses_live_slice?(socket), do: function_exported?(socket.view, :__live_slice__, 0)
end
