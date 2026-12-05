defmodule LiveSlice do
  @moduledoc """
  Server side of live_slice: binds a LiveView to a client-side store.

  The store lives in the browser (see `assets/js/live_slice`) and is shared by
  plain LiveView hooks without a server round trip. This module connects it to
  the LiveView in four ways:

    * **mirror** (client to server): keys declared in `:mirror` are pushed by
      the bridge hook, debounced per key, and delivered to the LiveView's
      `c:handle_store/3` callback. Keys that are not declared never reach it.
      The LiveView is expected to mount with the store's initial values; keys
      that already differ when the bridge mounts (for example after a live
      navigation) are pushed at once, and every mirrored key is pushed again
      after a reconnect, since the new LiveView process starts from scratch.
    * **server actions** (client to server and back): the client applies a
      store action optimistically and sends it to the LiveView's
      `c:handle_action/4` callback, whose reply confirms or rolls back the
      change on the client. Action names are declared in `:actions`.
    * **patch** (server to client): `patch/3` merges small state into the store,
      and `put_entries/5`, `merge_entries/5`, `delete_entries/5`,
      `append_items/5` and `prepend_items/5` change entries inside one key.
    * **invalidate** (server to client): `invalidate/4` tells the client to
      fetch a URL over HTTP and put the JSON result in the store, which keeps
      large datasets off the LiveView channel.

  Datasets too large for one response are loaded in chunks by the optional
  JavaScript entry `live_slice/data` (`createChunkLoader`), from routes of the
  app that can encode their chunks with `LiveSlice.Columns`. The server tells
  those loaders about a new version of the dataset with `patch/3` of a small
  key that the loader follows (its `versionKey` option), for example
  `LiveSlice.patch(socket, :map, %{featuresVersion: version})`: no other
  server event is needed.

  ## Usage

      defmodule MyAppWeb.CatalogLive do
        use MyAppWeb, :live_view
        use LiveSlice, store: :catalog, mirror: [:selected_id, filters: [debounce: 300]]

        def mount(_params, _session, socket) do
          {:ok, assign(socket, selected_id: nil, filters: %{})}
        end

        def render(assigns) do
          ~H\"\"\"
          <LiveSlice.bridge id="catalog-store" module={__MODULE__} />
          ...
          \"\"\"
        end

        # Called with the key as an atom; must return {:noreply, socket}.
        @impl LiveSlice
        def handle_store(:filters, filters, socket) when is_map(filters) do
          {:noreply, assign(socket, filters: filters)}
        end

        def handle_store(:selected_id, id, socket) do
          {:noreply,
           socket
           |> assign(selected_id: id)
           |> LiveSlice.invalidate(:catalog, :details, url: ~p"/products/\#{id}")}
        end
      end

  On the client, create the store before connecting the LiveSocket and
  register the bridge hook:

      import { createStore, LiveSliceHook } from "live_slice";

      createStore("catalog", {
        state: { selected_id: null, filters: {}, details: null },
        actions: { select: (_state, id) => ({ selected_id: id }) },
      });

      new LiveSocket("/live", Socket, { hooks: { LiveSlice: LiveSliceHook } });

  With `persist`, the store also keeps chosen keys and its pending server
  actions in the browser across reloads; see `createStore` in
  `assets/js/live_slice/store.js`.

  ## Server actions

  A store action written as `{ apply, server }` in JavaScript changes the
  store at once and is sent to the LiveView as the action named `server`:

      createStore("cart", {
        state: { items: [], count: 0 },
        actions: {
          addItem: {
            apply: (state, sku) => ({ items: [...state.items, sku], count: state.count + 1 }),
            server: "add_item",
          },
        },
      });

      // Resolves when the server accepts the call, rejects with the reason
      // when it refuses it (the change is rolled back either way first).
      getStore("cart").actions.addItem("tea").catch((reason) => console.warn(reason));

  The LiveView declares the action and implements `c:handle_action/4`:

      defmodule MyAppWeb.CartLive do
        use MyAppWeb, :live_view
        use LiveSlice, store: :cart, actions: [:add_item]

        @impl LiveSlice
        def handle_action(:add_item, [sku], %{id: mutation_id}, socket) when is_binary(sku) do
          # The mutation id lets MyApp.Carts skip a call it already applied.
          case MyApp.Carts.add_item(socket.assigns.cart, sku, mutation_id) do
            {:ok, cart} ->
              # Accept, with the server's view merged over the client state.
              # Return {:ok, socket} to accept and keep the optimistic change.
              {:ok, %{items: cart.items, count: length(cart.items)}, assign(socket, cart: cart)}

            {:error, :out_of_stock} ->
              # Refuse: the client rolls the change back.
              {:error, "out_of_stock", socket}
          end
        end
      end

  Render the bridge with `module={__MODULE__}`: it then carries a
  `data-actions` marker, and only a bridge with that marker sends the
  store's server actions, to the LiveView that rendered it. To handle a
  store's actions on every page without repeating them, define them once
  with `LiveSlice.Actions` and attach that module with `on_mount`. When two
  LiveViews on one page declare actions for the same store, the bridge
  mounted first sends them and the other one logs an error and waits until
  the first is destroyed.

  Every `"live_slice:action"` event is answered, since the client waits for
  the reply: with `%{ok: true}`, `%{ok: true, state: state}`,
  `%{ok: false, reason: reason}` or, for a conflict (see "Conflicts" below),
  `%{ok: false, conflict: true, reason: reason, state: state}`. The library
  refuses an undeclared action with the reason `"unknown_action"`, an action
  for another store with `"unknown_store"`, and a malformed payload with
  `"invalid_payload"`, and logs those at debug level. A state or reason that
  cannot be sent as JSON is left out or replaced (see `c:handle_action/4`)
  instead of crashing the LiveView after the call took effect. A
  `handle_action/4` that raises crashes the LiveView like any other
  callback, and one that returns anything else raises an `ArgumentError`.

  Delivery is at least once. The client sends one call at a time, in call
  order, and keeps calls made while disconnected (and, for persisted stores,
  across reloads) until the LiveView answers them. A call whose reply was
  lost, for example to a disconnect, is sent again with the same `meta.id`
  and a higher `meta.attempt`, so the server may run it twice: make handlers
  idempotent with `meta.id` where that matters. A call that got no reply
  after the store's `maxAttempts` sends (3 by default) is no longer sent, so
  a call that crashes the LiveView is not replayed forever: the client keeps
  it as failed, and the application may send it again later with the same
  `meta.id` and `meta.base` (and the next `meta.attempt`), so look the id up
  before anything else: a retry must get the answer of a first send that was
  applied, not a conflict with it. A store created with `keepFailed: false`
  rolls such a call back with the reason `"push_failed"` instead.

  ## Conflicts

  `handle_action/4` decides whether a call is accepted. To refuse a call made
  on data that changed since the client saw it, give the action a `base` in
  JavaScript, the version it is based on, read from the store's confirmed
  state when the action is called:

      renameTask: {
        apply: (state, id, title) => ({ tasks: rename(state.tasks, id, title) }),
        server: "rename_task",
        base: (state, id) => state.tasks.find((task) => task.id === id)?.lock_version ?? null,
      },

  It arrives as `meta.base` (present when the client sent one; read it with
  `meta[:base]`, which is `nil` otherwise). Compare it with the current
  version and return `{:conflict, state, socket}` or
  `{:conflict, state, reason, socket}` when they differ: the client rolls
  the call back, merges `state` over its confirmed state (the server wins)
  and reports the conflict, or resubmits the call when the action's
  `onConflict` resolver says so. The reason is `"conflict"` unless given.

  For a record with an integer `lock_version` (or an `updated_at` stamp
  compared the same way), with Ecto:

      def handle_action(:rename_task, [id, title], %{id: mutation_id} = meta, socket) do
        task = Tasks.get_task!(id)

        cond do
          # 1. A call already applied (its reply was lost) gets its first
          #    answer again, before anything else: its own first run moved
          #    the version, which must not turn the retry into a conflict.
          Tasks.applied?(mutation_id) ->
            {:ok, %{tasks: Tasks.list_tasks()}, socket}

          # 2. Then the version check.
          meta[:base] != task.lock_version ->
            {:conflict, %{tasks: Tasks.list_tasks()}, "stale", socket}

          true ->
            changeset =
              task
              |> Task.changeset(%{title: title})
              |> Ecto.Changeset.optimistic_lock(:lock_version)

            case Tasks.update_task(changeset, mutation_id) do
              # 3. Reply with the new version, so the client's next edit of
              #    the same record is based on it.
              {:ok, _task} -> {:ok, %{tasks: Tasks.list_tasks()}, socket}
              # The row changed between the check and the update.
              {:error, :stale} -> {:conflict, %{tasks: Tasks.list_tasks()}, "stale", socket}
              {:error, _changeset} -> {:error, "invalid_title", socket}
            end
        end
      end

  `Tasks.update_task/2` stands for an update that records the mutation id in
  the same transaction and turns `Ecto.StaleEntryError` into
  `{:error, :stale}`. The client moves the base of later calls of its queue
  that were based on the same version when an earlier one is confirmed, so
  return the new version in the reply state (as above): a patch of this
  LiveView that comes after the reply, such as a broadcast to every LiveView
  of the record, arrives too late for that. A conflict merges nothing automatically: the
  client keeps the server's state, and merging concurrent edits is the
  application's choice, in the resolver or in the handler.

  ## Collaborative keys

  A key declared in `:collaborative` holds the JSON of a Yjs document that
  several people edit at once, also offline: their changes merge instead of
  being accepted or refused (see the Collaborative keys guide for when to
  use one). The client binds it with `createCollaborativeKey` from
  `live_slice/crdt`; the server keeps one `LiveSlice.CRDT` process per
  document, which needs the optional dependency `y_ex` and a
  `{LiveSlice.CRDT, name: ...}` child in the supervision tree.

      use LiveSlice, store: :notes, collaborative: [notes: [server: MyApp.CRDT]]

      # Which document the key syncs in this LiveView: the client names the
      # document it holds, and any other name is refused.
      @impl LiveSlice
      def crdt_document(:notes, socket), do: "notes:\#{socket.assigns.note.id}"

      # Who may read (sync and receive changes) and write (send changes).
      @impl LiveSlice
      def authorize_crdt("notes:" <> _id, :read, socket), do: socket.assigns.member?
      def authorize_crdt("notes:" <> _id, :write, socket), do: socket.assigns.editor?

  Both callbacks are required with `:collaborative`. They are called on every
  sync, on every update the client sends, and before every change of the
  document is pushed to the client, so keep them cheap (read assigns). A
  client whose LiveView names another document now, or that may no longer
  read, gets no further change: the LiveView leaves the document and tells the
  client, which stops syncing the key until its next connection. A client
  refused because `c:crdt_document/2` named another document or none (a
  `sync1` that arrived before the assigns it depends on, or a document the
  LiveView left) waits instead: after each render, when the callback names
  that document, the LiveView tells the client to sync it again.
  `LiveSlice.CRDT.reauthorize/1` runs these checks at once, for example right
  after a revocation changed the assigns they read. Authorization is per
  document and direction: the server cannot look into an update and refuse
  part of it, so rules about what the data may contain belong on normal keys
  with server actions. A client may also deliver, in the background, the
  offline changes of documents it does not show when the LiveView accepts
  them with `c:accept_crdt_delivery/3` (refused by default).
  `LiveSlice.CRDT.delete/2` deletes a document: its
  clients discard their copies, told through the same checks, instead of
  restoring it.

  ## Options

    * `:store` (required) - the store name, an atom or a string. It must not
      contain a `.`, since DOM bindings address keys as `"store.key"`.
    * `:mirror` - the keys pushed to the server. Each entry is either a key
      (`:selected_id`) or a key with options (`filters: [debounce: 300]`).
      `:debounce` is in milliseconds and defaults to `0`. Keys are store keys
      as written in JavaScript, so `selectedId` is mirrored as `:selectedId`.
    * `:actions` - the server action names the client may call, as atoms
      (`[:add_item, :remove_item]`). A LiveView that declares actions must
      define `c:handle_action/4`.
    * `:collaborative` - the collaborative keys, each a key (`:notes`, synced
      with the `LiveSlice.CRDT` server named `LiveSlice.CRDT`) or a key with
      options (`notes: [server: MyApp.CRDT]`). A collaborative key cannot also
      be mirrored. Requires `y_ex` and the callbacks above.
    * `:coalesce` - `[quiet: ms, max_wait: ms]` or `true`: every patch this
      LiveView pushes, to any store, waits with the ones that follow it (see
      "Coalescing" in `patch/4`), unless a call says `coalesce: false`. Add
      `keep: [key]` for keys whose every value must reach the client.

  `use LiveSlice` must come after `use Phoenix.LiveView` and can be used once
  per LiveView. It attaches a `:handle_event` lifecycle hook (via `on_mount`)
  that consumes every `"live_slice:mirror"` and `"live_slice:action"` event
  (and `"live_slice:crdt"` with collaborative keys, plus the messages of their
  document processes, through a `:handle_info` hook, and an `:after_render`
  hook for the clients that wait for a document name) before the LiveView's own
  callbacks, so existing `handle_event/3` and `handle_info/2` clauses keep
  working. Mirror events for another store, for undeclared keys
  or with a malformed payload are dropped; action events of that kind are
  refused as described above. Client-sent keys and action names are never
  converted to new atoms.
  """

  use Phoenix.Component

  require Logger

  alias Phoenix.LiveView
  alias Phoenix.LiveView.Socket

  @mirror_event "live_slice:mirror"
  @action_event "live_slice:action"
  @invalidate_event "live_slice:invalidate"
  @crdt_event "live_slice:crdt"

  @typedoc "A store name: an atom or a non-empty string without dots."
  @type store :: atom() | String.t()

  @typedoc """
  Information about a server action call: `:id` is the client-generated
  mutation id, the same on every delivery of the call, and `:attempt` counts
  the client's pushes of it from 1 (present when the client sends it, as the
  live_slice bridge does). `:base` is the decoded JSON value of the version
  the call is based on, present when the client sent one (an action that
  declares `base`; see "Conflicts"), so `meta[:base]` is `nil` otherwise.
  """
  @type action_meta :: %{
          required(:id) => String.t(),
          optional(:attempt) => pos_integer(),
          optional(:base) => term()
        }

  @doc """
  Receives a mirrored store value pushed by the client.

  `key` is one of the atoms declared in `:mirror`; `value` is the decoded
  JSON value (`nil` when the client value was `null` or `undefined`).
  """
  @callback handle_store(key :: atom(), value :: term(), socket :: Socket.t()) ::
              {:noreply, Socket.t()}

  @doc """
  Runs a server action called by the client.

  `action` is one of the atoms declared in `:actions`, `args` is the list of
  arguments the client passed (decoded JSON), and `meta` holds the mutation
  `:id`, which stays the same if the client sends the call again,
  `:attempt`, which counts those sends from 1, and `:base`, the version the
  call is based on, when the client sent one (see `t:action_meta/0`).

  Return `{:ok, socket}` to accept the call, `{:ok, state, socket}` to accept
  it and merge the map `state` over the client's confirmed state (the server
  wins), or `{:error, reason, socket}` to refuse it, which rolls the call back
  on the client. Return `{:conflict, state, socket}` or
  `{:conflict, state, reason, socket}` to refuse a call made on data that
  changed since (see "Conflicts" in the module documentation): the client
  rolls it back, merges the map `state` over its confirmed state and reports
  a conflict with `reason` (`"conflict"` by default), or resubmits it when
  the action's resolver says so. `state` and `reason` are sent to the client
  as JSON: a `state` that is a struct or cannot be encoded is left out of the
  reply (an accepted call is still accepted), and a `reason` that cannot be
  encoded, such as a tuple or an `Ecto.Changeset`, is replaced with
  `"invalid_reason"`. Both are logged with `Logger.error/1`. Socket changes
  are kept in every case.
  """
  @callback handle_action(
              action :: atom(),
              args :: list(),
              meta :: action_meta(),
              socket :: Socket.t()
            ) ::
              {:ok, Socket.t()}
              | {:ok, map(), Socket.t()}
              | {:error, term(), Socket.t()}
              | {:conflict, map(), Socket.t()}
              | {:conflict, map(), term(), Socket.t()}

  @doc """
  Returns the name of the document that the collaborative `key` syncs for
  this LiveView, or `nil` when it has none. A client that names another
  document is refused with `"wrong_document"` (`"no_document"` for `nil`), and
  is told to sync again (`step: "resync"`) after the first render in which
  this callback names the document it asked for. Called on every sync and
  update, before every change of the document is pushed to the client, and
  after each render while a client waits for a name.
  """
  @callback crdt_document(key :: atom(), socket :: Socket.t()) :: String.t() | nil

  @doc """
  Whether this LiveView's client may `:read` the document (sync it and receive
  its changes) or `:write` it (send changes). Called on every sync (both),
  every update the client sends (`:write`) and before every change of the
  document is pushed to the client (`:read`); anything but `true` refuses.
  """
  @callback authorize_crdt(doc_name :: String.t(), access :: :read | :write, socket :: Socket.t()) ::
              boolean()

  @doc """
  Whether this LiveView's client may deliver, in the background, the changes
  it made to `doc_name` for the collaborative `key` while it did not show it
  (`deliverUnsentDocuments` in `live_slice/crdt`): a document other than the
  one `c:crdt_document/2` names. Optional; without it every background
  delivery is refused with `"not_deliverable"`. A document it accepts still
  needs `c:authorize_crdt/3` to allow both `:read` and `:write`. Called for
  each step of a delivery.

      @impl LiveSlice
      def accept_crdt_delivery(:notes, "notes:" <> _id, _socket), do: true
      def accept_crdt_delivery(_key, _doc_name, _socket), do: false
  """
  @callback accept_crdt_delivery(key :: atom(), doc_name :: String.t(), socket :: Socket.t()) ::
              boolean()

  @optional_callbacks handle_store: 3,
                      handle_action: 4,
                      crdt_document: 2,
                      authorize_crdt: 3,
                      accept_crdt_delivery: 3

  defmacro __using__(opts) do
    quote bind_quoted: [opts: opts] do
      cond do
        not Module.has_attribute?(__MODULE__, :phoenix_live_mount) ->
          raise ArgumentError,
                "use LiveSlice must come after use Phoenix.LiveView in #{inspect(__MODULE__)}"

        Module.has_attribute?(__MODULE__, :live_slice_config) ->
          raise ArgumentError,
                "use LiveSlice can only be used once per LiveView, " <>
                  "but #{inspect(__MODULE__)} uses it more than once"

        true ->
          :ok
      end

      @behaviour LiveSlice
      @live_slice_config LiveSlice.__config__!(opts)
      @before_compile LiveSlice

      require Phoenix.LiveView
      Phoenix.LiveView.on_mount(LiveSlice)

      @doc false
      def __live_slice__, do: @live_slice_config
    end
  end

  @doc false
  defmacro __before_compile__(env) do
    config = Module.get_attribute(env.module, :live_slice_config)

    if config.mirror != [] and not Module.defines?(env.module, {:handle_store, 3}, :def) do
      raise CompileError,
        file: env.file,
        line: env.line,
        description:
          "#{inspect(env.module)} mirrors #{inspect(Keyword.keys(config.mirror))} " <>
            "but does not define handle_store/3"
    end

    if config.collaborative != %{} do
      for {name, arity} <- [crdt_document: 2, authorize_crdt: 3],
          not Module.defines?(env.module, {name, arity}, :def) do
        raise CompileError,
          file: env.file,
          line: env.line,
          description:
            "#{inspect(env.module)} declares the collaborative keys " <>
              "#{inspect(config.collaborative |> Map.keys() |> Enum.sort())} " <>
              "but does not define #{name}/#{arity}"
      end
    end

    if config.actions != %{} and not Module.defines?(env.module, {:handle_action, 4}, :def) do
      raise CompileError,
        file: env.file,
        line: env.line,
        description:
          "#{inspect(env.module)} declares the actions " <>
            "#{inspect(config.actions |> Map.values() |> Enum.sort())} " <>
            "but does not define handle_action/4"
    end

    :ok
  end

  @doc false
  def __config__!(opts) do
    unless Keyword.keyword?(opts) do
      raise ArgumentError, "use LiveSlice expects a keyword list, got: #{inspect(opts)}"
    end

    {store, opts} = Keyword.pop(opts, :store)
    {mirror, opts} = Keyword.pop(opts, :mirror, [])
    {actions, opts} = Keyword.pop(opts, :actions, [])
    {collaborative, opts} = Keyword.pop(opts, :collaborative, [])
    {coalesce, opts} = Keyword.pop(opts, :coalesce)

    if opts != [] do
      raise ArgumentError,
            "unknown options for use LiveSlice: #{inspect(Keyword.keys(opts))}. " <>
              "Expected :store, :mirror, :actions, :collaborative and :coalesce"
    end

    mirror = normalize_mirror!(mirror)
    collaborative = normalize_collaborative!(collaborative, Keyword.keys(mirror))

    %{
      store: store_name!(store),
      mirror: mirror,
      keys: Map.new(mirror, fn {key, _opts} -> {Atom.to_string(key), key} end),
      # Client-sent action names are looked up here, never converted to atoms.
      actions: Map.new(normalize_actions!(actions), &{Atom.to_string(&1), &1}),
      # Client-sent keys are looked up here too.
      collaborative:
        Map.new(collaborative, fn {key, server} ->
          {Atom.to_string(key), %{key: key, server: server}}
        end),
      # Patches of this LiveView wait together (see patch/4), or nil.
      coalesce: LiveSlice.Coalesce.timing!(coalesce)
    }
  end

  @doc false
  def on_mount(:default, _params, _session, socket) do
    view = socket.view

    unless function_exported?(view, :__live_slice__, 0) do
      raise ArgumentError, "#{inspect(view)} must `use LiveSlice` to mount the LiveSlice hook"
    end

    config = view.__live_slice__()
    hook = &handle_event(config, &1, &2, &3)
    socket = LiveView.attach_hook(socket, __MODULE__, :handle_event, hook)
    socket = register_actions(socket, config)

    if config.collaborative == %{} do
      {:cont, socket}
    else
      info = &LiveSlice.CRDT.__handle_info__(config, &1, &2)
      # After each render (the assigns changed): documents a client was
      # refused that crdt_document/2 names now are announced with a resync.
      named = &LiveSlice.CRDT.__after_render__(config, &1)

      {:cont,
       socket
       |> LiveView.attach_hook(__MODULE__, :handle_info, info)
       |> LiveView.attach_hook(__MODULE__, :after_render, named)}
    end
  end

  defp handle_event(config, @mirror_event, params, socket) do
    store = config.store

    with %{"store" => ^store, "key" => key} when is_binary(key) <- params,
         {:ok, key} <- Map.fetch(config.keys, key) do
      {:halt, call_handle_store!(socket, key, Map.get(params, "value"))}
    else
      _ignored ->
        Logger.debug(fn ->
          "LiveSlice ignored #{@mirror_event} for store #{inspect(store)} in " <>
            "#{inspect(socket.view)}: #{inspect(params)}"
        end)

        {:halt, socket}
    end
  end

  # Every action event gets a reply, since the client waits for one to settle
  # its pending mutation. An action of a store that an attached
  # LiveSlice.Actions module handles is left to that module's hook.
  defp handle_event(config, @action_event, params, socket) do
    with %{"store" => store} when is_binary(store) <- params,
         module when not is_nil(module) and module != socket.view <-
           LiveSlice.Actions.handler(socket, store) do
      {:cont, socket}
    else
      _none -> run_action(config, socket.view, params, socket)
    end
  end

  # Only a LiveView with collaborative keys consumes these events; without
  # them, they reach its handle_event/3 as before.
  defp handle_event(%{collaborative: keys} = config, @crdt_event, params, socket)
       when map_size(keys) > 0 do
    {reply, socket} = LiveSlice.CRDT.__handle_event__(config, params, socket)
    {:halt, reply, socket}
  end

  defp handle_event(_config, _event, _params, socket), do: {:cont, socket}

  defp action_call(%{store: store, actions: actions}, params) do
    case params do
      %{"store" => ^store, "action" => name, "args" => args, "id" => id}
      when is_binary(name) and is_list(args) and is_binary(id) and id != "" ->
        with {:ok, meta} <- action_meta(id, params),
             {:ok, action} <- Map.fetch(actions, name) do
          {:ok, action, args, meta}
        else
          {:error, reason} -> {:error, reason}
          :error -> {:error, "unknown_action"}
        end

      %{"store" => other} when is_binary(other) and other != store ->
        {:error, "unknown_store"}

      _malformed ->
        {:error, "invalid_payload"}
    end
  end

  # The bridge counts its pushes of a call from 1; older or other clients may
  # not send the count, so `:attempt` is only present when they do. `:base`
  # is present when the client sent one, as any JSON value.
  defp action_meta(id, params) do
    meta =
      case Map.fetch(params, "base") do
        {:ok, base} -> %{id: id, base: base}
        :error -> %{id: id}
      end

    case Map.fetch(params, "attempt") do
      :error ->
        {:ok, meta}

      {:ok, attempt} when is_integer(attempt) and attempt > 0 ->
        {:ok, Map.put(meta, :attempt, attempt)}

      {:ok, _invalid} ->
        {:error, "invalid_payload"}
    end
  end

  defp call_handle_store!(socket, key, value) do
    case socket.view.handle_store(key, value, socket) do
      {:noreply, %Socket{} = socket} ->
        socket

      other ->
        raise ArgumentError,
              "expected #{inspect(socket.view)}.handle_store/3 to return {:noreply, socket}, " <>
                "got: #{inspect(other)}"
    end
  end

  defp run_action(config, module, params, socket) do
    {reply, socket} = __run_action__(config, module, params, socket)
    {:halt, reply, socket}
  end

  @doc false
  # Runs an action event of `config`'s store with `module.handle_action/4`
  # (the LiveView, or a LiveSlice.Actions module) and returns the reply.
  def __run_action__(config, module, params, socket) do
    case action_call(config, params) do
      {:ok, action, args, meta} ->
        # Coalesced patches of the store that wait were made before the call:
        # they go out first, so the reply's state is applied after them. The
        # ones the handler made go out with the reply too, before it.
        socket = LiveSlice.Coalesce.flush(socket, config.store)
        result = module.handle_action(action, args, meta, socket)
        {reply, socket} = __action_reply__(module, action, result)
        {reply, LiveSlice.Coalesce.flush(socket, config.store)}

      {:error, reason} ->
        Logger.debug(fn ->
          "LiveSlice rejected #{@action_event} for store #{inspect(config.store)} in " <>
            "#{inspect(socket.view)} (#{reason}): #{inspect(params)}"
        end)

        {%{ok: false, reason: reason}, socket}
    end
  end

  # A LiveView that declares actions handles its store's; attaching a
  # LiveSlice.Actions module for the same store raises.
  defp register_actions(socket, %{actions: actions}) when map_size(actions) == 0, do: socket

  defp register_actions(socket, %{store: store}) do
    case LiveSlice.Actions.handler(socket, store) do
      nil ->
        LiveSlice.Actions.register(socket, store, socket.view)

      other ->
        raise ArgumentError,
              "the server actions of store #{inspect(store)} are already handled by #{inspect(other)} " <>
                "in #{inspect(socket.view)}; attach the module or declare them with use LiveSlice, not both"
    end
  end

  # The reply is JSON-encoded by the channel, in this process, after the
  # handler ran: a value that cannot be encoded would crash the LiveView
  # although the call took effect, and the client would send it again. So a
  # state that cannot be encoded (or is a struct) is left out of the reply,
  # and a reason that cannot be encoded is replaced with "invalid_reason";
  # both are logged.
  @doc false
  def __action_reply__(view, action, result) do
    case result do
      {:ok, %Socket{} = socket} ->
        {%{ok: true}, socket}

      {:ok, state, %Socket{} = socket} when is_map(state) ->
        {put_state(%{ok: true}, view, action, state), socket}

      {:error, reason, %Socket{} = socket} ->
        {%{ok: false, reason: encodable_reason(view, action, reason)}, socket}

      {:conflict, state, %Socket{} = socket} when is_map(state) ->
        {conflict_reply(view, action, state, "conflict"), socket}

      {:conflict, state, reason, %Socket{} = socket} when is_map(state) ->
        {conflict_reply(view, action, state, encodable_reason(view, action, reason)), socket}

      other ->
        raise ArgumentError,
              "expected #{inspect(view)}.handle_action/4 to return {:ok, socket}, " <>
                "{:ok, state, socket} with a map state, {:error, reason, socket}, " <>
                "{:conflict, state, socket} or {:conflict, state, reason, socket} " <>
                "with a map state, got: #{inspect(other)}"
    end
  end

  defp conflict_reply(view, action, state, reason) do
    put_state(%{ok: false, conflict: true, reason: reason}, view, action, state)
  end

  defp put_state(reply, view, action, state) do
    cond do
      is_struct(state) ->
        log_unencodable(view, action, "returned a #{inspect(state.__struct__)} struct as state")
        reply

      json_encodable?(state) ->
        Map.put(reply, :state, state)

      true ->
        log_unencodable(view, action, "returned a state that cannot be encoded as JSON")
        reply
    end
  end

  defp encodable_reason(view, action, reason) do
    if json_encodable?(reason) do
      reason
    else
      log_unencodable(view, action, "returned a reason that cannot be encoded as JSON")
      "invalid_reason"
    end
  end

  defp json_encodable?(value) do
    _ = Phoenix.json_library().encode_to_iodata!(value)
    true
  rescue
    _error -> false
  end

  defp log_unencodable(view, action, problem) do
    Logger.error(
      "#{inspect(view)}.handle_action/4 #{problem} for #{inspect(action)}. " <>
        "The socket changes are kept; the reply to the client leaves the state out " <>
        "or replaces the reason with \"invalid_reason\". " <>
        "Return a plain map of JSON values as state and a JSON value as reason."
    )
  end

  @doc """
  Merges `state` into the client store named `store`.

  Meant for small state such as a selection. The client never echoes these
  values back through `:mirror`.

      socket |> LiveSlice.patch(:catalog, %{selected_id: 42})

  ## Coalescing

  A LiveView that patches often (a dashboard fed by every change of a team)
  can let its patches wait together:

      LiveSlice.patch(socket, :dashboard, %{as_of: now}, coalesce: [quiet: 400, max_wait: 2_000])

  The first patch of a store after a quiet time leads: it and every other
  patch of the store that the same callback makes go out together, as one
  `live_slice:patch`, at the end of that callback (when the LiveView starts
  handling its next message; the callback sends one to itself). The patches
  of later callbacks wait until `:quiet` ms pass without another, but never
  more than `:max_wait` ms after the first of them, and go out as one
  `live_slice:patch`, merged in order: a later whole key replaces an earlier
  one and the entry operations on it (`put_entries/5` and the others), and
  operations on one key are combined where the result is the same. The
  store's state ends where the separate patches would have left it, but the
  client writes each key once, so its `reducers` and listeners do not see the
  values in between. A held key goes out with the key (atom or string) the
  latest patch of it gave, as a patch pushed at once does. No timer of the
  application is needed: the first coalesced patch attaches `:handle_info`,
  `:handle_event` and `:handle_async` hooks to the LiveView.

    * `coalesce: true` uses the LiveView's `use LiveSlice, coalesce: [...]`
      timing, or `[quiet: 200, max_wait: 1_000]`; a keyword list sets
      `:quiet` and `:max_wait` (milliseconds); `false` pushes at once.
    * `keep: keys` (in the same keyword list) names keys whose every value
      must reach the client, such as a delta key that a client reducer folds:
      a patch that writes such a key again while an earlier value waits
      starts a new `live_slice:patch`, and the held ones go out together, in
      order. A call's keyword list keeps the LiveView's `:keep` unless it
      gives its own.
    * `use LiveSlice, coalesce: [quiet: ..., max_wait: ...]` (or `true`)
      coalesces every patch of the LiveView, of any store, unless the call
      says `coalesce: false`.
    * A patch that does not coalesce takes what waits for its store along,
      so the client gets everything in order. What waits for a store also
      goes out before the reply to one of its server actions (with the
      patches of that store the handler made), before `invalidate/4` of the
      store, and `flush_patches/2` sends it at once. Each of them first sends
      the leading patches of the current callback, of any store. An event
      the callback pushes itself goes before its leading patches unless it
      calls `flush_patches/2` first.
    * A patch made with a LiveComponent's socket is pushed at once (a
      component cannot hold patches for its LiveView), so it may overtake
      what the LiveView holds for the same store.
    * During the static render nothing waits.
    * What still waits when the LiveView process ends is not sent, also
      when a callback returns with `push_navigate/2` or `redirect/2`, its
      own leading patches included (no hook runs after it, and the client's
      store survives a live navigation). Call `flush_patches/2` before
      navigating in the same callback: LiveView sends the socket's events
      before it navigates.

  The entry functions (`put_entries/5`, `merge_entries/5`,
  `delete_entries/5`, `append_items/5`, `prepend_items/5`) take the same
  `:coalesce` option. An option these functions do not know raises an
  `ArgumentError` that names it.
  """
  @spec patch(Socket.t(), store(), map(), keyword()) :: Socket.t()
  def patch(%Socket{} = socket, store, state, opts \\ []) when is_map(state) and is_list(opts) do
    check_options!("patch/4", opts, [:coalesce])
    LiveSlice.Coalesce.push(socket, store_name!(store), %{state: state}, opts)
  end

  defp check_options!(function, opts, known) do
    unless Keyword.keyword?(opts) do
      raise ArgumentError,
            "LiveSlice.#{function} expects options as a keyword list, got: #{inspect(opts)}"
    end

    case Keyword.keys(opts) -- known do
      [] ->
        :ok

      unknown ->
        raise ArgumentError,
              "LiveSlice.#{function} got unknown options #{Enum.map_join(Enum.uniq(unknown), ", ", &inspect/1)}; " <>
                "expected #{Enum.map_join(known, ", ", &inspect/1)}"
    end
  end

  @doc """
  Pushes the coalesced patches that wait (see `patch/4`), of every store or
  of `store` only, at once.
  """
  @spec flush_patches(Socket.t(), store() | nil) :: Socket.t()
  def flush_patches(%Socket{} = socket, store \\ nil) do
    if is_nil(store),
      do: LiveSlice.Coalesce.flush_all(socket),
      else: LiveSlice.Coalesce.flush(socket, store_name!(store))
  end

  @doc """
  Sets entries of the map under `key` in the client store, leaving its other
  entries as they are: `entries` maps each entry's key to its new value.

  A patch replaces a key whole; this sends only the entries that changed, and
  the client merges them into the confirmed value of the key (see "Patching
  entries" in the Patch, invalidate and DOM bindings guide). Entry keys may
  be atoms, strings or integers and arrive as strings, as JSON object keys do. A key that holds no map on the
  client is treated as an empty one.

      LiveSlice.put_entries(socket, :dashboard, :districts, %{"North" => district})
  """
  @spec put_entries(Socket.t(), store(), atom() | String.t(), map(), keyword()) :: Socket.t()
  def put_entries(%Socket{} = socket, store, key, entries, opts \\ []) do
    check_options!("put_entries/5", opts, [:coalesce])
    push_op(socket, store, ["put", key_name!(key), entry_map!(entries)], opts)
  end

  @doc """
  Merges fields into entries of the map under `key` in the client store:
  `entries` maps each entry's key to a map of fields, merged over the entry's
  fields (an entry that is missing or not a map is set to the given map).

      LiveSlice.merge_entries(socket, :dashboard, :team, %{member.id => %{inspections: 4}})
  """
  @spec merge_entries(Socket.t(), store(), atom() | String.t(), map(), keyword()) :: Socket.t()
  def merge_entries(%Socket{} = socket, store, key, entries, opts \\ []) do
    check_options!("merge_entries/5", opts, [:coalesce])
    push_op(socket, store, ["merge", key_name!(key), entry_map!(entries)], opts)
  end

  @doc """
  Removes entries from the map under `key` in the client store, by their keys.

      LiveSlice.delete_entries(socket, :dashboard, :team, [member.id])
  """
  @spec delete_entries(Socket.t(), store(), atom() | String.t(), list(), keyword()) :: Socket.t()
  def delete_entries(%Socket{} = socket, store, key, entry_keys, opts \\ []) do
    check_options!("delete_entries/5", opts, [:coalesce])

    unless is_list(entry_keys) do
      raise ArgumentError,
            "LiveSlice.delete_entries/5 expects a list of entry keys, got: #{inspect(entry_keys)}"
    end

    push_op(socket, store, ["delete", key_name!(key), Enum.map(entry_keys, &entry_key!/1)], opts)
  end

  @doc """
  Appends `items` to the list under `key` in the client store. With
  `limit: n`, only the last `n` items of the list are kept. A key that holds
  no list on the client is treated as an empty one.

      LiveSlice.append_items(socket, :log, :lines, new_lines, limit: 500)
  """
  @spec append_items(Socket.t(), store(), atom() | String.t(), list(), keyword()) :: Socket.t()
  def append_items(%Socket{} = socket, store, key, items, opts \\ []) do
    push_op(socket, store, list_op("append", key, items, opts), opts)
  end

  @doc """
  Prepends `items` (in their order) to the list under `key` in the client
  store. With `limit: n`, only the first `n` items of the list are kept: a
  feed, newest first.

      LiveSlice.prepend_items(socket, :dashboard, :feed, new_entries, limit: 50)
  """
  @spec prepend_items(Socket.t(), store(), atom() | String.t(), list(), keyword()) :: Socket.t()
  def prepend_items(%Socket{} = socket, store, key, items, opts \\ []) do
    push_op(socket, store, list_op("prepend", key, items, opts), opts)
  end

  defp push_op(socket, store, op, opts) do
    LiveSlice.Coalesce.push(socket, store_name!(store), %{ops: [op]}, opts)
  end

  defp list_op(name, key, items, opts) do
    check_options!("#{name}_items/5", opts, [:coalesce, :limit])

    unless is_list(items) do
      raise ArgumentError,
            "LiveSlice.#{name}_items/5 expects a list of items, got: #{inspect(items)}"
    end

    case Keyword.get(opts, :limit) do
      nil ->
        [name, key_name!(key), items]

      limit when is_integer(limit) and limit >= 0 ->
        [name, key_name!(key), items, limit]

      other ->
        raise ArgumentError,
              "LiveSlice.#{name}_items/5 expects :limit to be a non-negative integer, got: #{inspect(other)}"
    end
  end

  defp entry_map!(entries) when is_map(entries) and not is_struct(entries),
    do: Map.new(entries, fn {entry, value} -> {entry_key!(entry), value} end)

  defp entry_map!(entries) do
    raise ArgumentError,
          "LiveSlice expects the entries as a map of entry key to value, got: #{inspect(entries)}"
  end

  defp entry_key!(key) when is_binary(key), do: key
  defp entry_key!(key) when is_integer(key), do: Integer.to_string(key)

  defp entry_key!(key) when is_atom(key) and not is_nil(key) and not is_boolean(key),
    do: Atom.to_string(key)

  defp entry_key!(key) do
    raise ArgumentError,
          "a LiveSlice entry key must be a string, an atom or an integer, got: #{inspect(key)}"
  end

  @doc """
  Tells the client store named `store` to fetch `url` and put the decoded JSON
  under `key`.

  Use it for data too large for the LiveView channel; the client fetches it
  over plain HTTP. A newer invalidate for the same key supersedes an older one
  still in flight. Coalesced patches of the store that wait (see `patch/4`)
  are pushed first.

  The bridge only fetches `http:` or `https:` URLs of the page's origin
  (relative URLs resolve against the page); it refuses any other URL with a
  console error, unless the client allows it with
  `createLiveSliceHook({ allowUrl })`.

  ## Options

    * `:url` (required) - the URL to fetch, typically a path to a JSON
      controller route.

  ## Examples

      LiveSlice.invalidate(socket, :catalog, :products, url: ~p"/products?version=\#{version}")

  ## Conditional fetches and client parameters

  The bridge remembers the `ETag` of each response and sends it as
  `If-None-Match` the next time it fetches the same URL while the key still
  holds that response's value; a `304 Not Modified` keeps the value. Answer
  with `send_json/3`, which does both sides. The client may add query
  parameters from its store's state (`defineInvalidation` in the JavaScript
  library), and fetches the URL again when they change, so the controller
  reads them to narrow what it sends:

      def index(conn, params) do
        tasks = MyApp.Tasks.list(team: params["team"], status: params["status"])
        LiveSlice.send_json(conn, tasks)
      end
  """
  @spec invalidate(Socket.t(), store(), atom() | String.t(), keyword()) :: Socket.t()
  def invalidate(%Socket{} = socket, store, key, opts) when is_list(opts) do
    url =
      case Keyword.fetch(opts, :url) do
        {:ok, url} when is_binary(url) ->
          url

        _ ->
          raise ArgumentError,
                "LiveSlice.invalidate/4 expects a :url option with a string, got: #{inspect(opts)}"
      end

    store = store_name!(store)

    # Patches of the store that wait were made before: they go out first, so
    # the client does not fetch for a key that a held patch then replaces.
    socket
    |> LiveSlice.Coalesce.flush(store)
    |> LiveView.push_event(@invalidate_event, %{store: store, key: key_name!(key), url: url})
  end

  @doc """
  Sends `data` as JSON with an `ETag`, or `304 Not Modified` without a body
  when the request's `If-None-Match` names that tag: the client already holds
  this data (the bridge sends the tag of the value it holds, see
  `invalidate/4`).

  The tag is a weak one made from a hash of the JSON, or from `:version`
  when given (a string, an integer, a `DateTime`, `NaiveDateTime` or `Date`
  that changes whenever the data does, such as an `updated_at` or a
  counter): then `data` may be a zero-arity function, called only when the
  data is sent, so an unchanged dataset is neither loaded nor encoded. A
  version with characters an entity tag cannot carry as they are (a comma,
  a quote, a space) is hashed into the tag. `If-None-Match` is compared
  weakly, as RFC 9110 requires (`"x"` matches `W/"x"`), and `*` matches.

      def tasks(conn, _params) do
        version = MyApp.Tasks.version()
        LiveSlice.send_json(conn, fn -> MyApp.Tasks.list() end, version: version)
      end
  """
  @spec send_json(Plug.Conn.t(), term() | (-> term()), keyword()) :: Plug.Conn.t()
  def send_json(%Plug.Conn{} = conn, data, opts \\ []) when is_list(opts) do
    {etag, body} =
      case Keyword.fetch(opts, :version) do
        {:ok, version} ->
          {version_tag(version), nil}

        :error ->
          json = Phoenix.json_library().encode_to_iodata!(resolve_data(data))
          {~s(W/"#{hash(json)}"), json}
      end

    conn = Plug.Conn.put_resp_header(conn, "etag", etag)

    if not_modified?(conn, etag) do
      Plug.Conn.send_resp(conn, 304, "")
    else
      body = body || Phoenix.json_library().encode_to_iodata!(resolve_data(data))

      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.send_resp(200, body)
    end
  end

  # A version made only of these characters names the tag as is; any other
  # (a comma, a quote, a space, non-ASCII) is hashed, so the tag stays a
  # valid entity tag that no list parser splits. The prefixes keep the two
  # kinds apart.
  defp version_tag(version) do
    text = version_text(version)

    if text =~ ~r/\A[A-Za-z0-9._:+\-~@=\/]+\z/,
      do: ~s(W/"v#{text}"),
      else: ~s(W/"h#{hash(text)}")
  end

  defp version_text(version) when is_binary(version) and version != "", do: version
  defp version_text(version) when is_integer(version), do: Integer.to_string(version)
  defp version_text(%DateTime{} = at), do: DateTime.to_iso8601(at)
  defp version_text(%NaiveDateTime{} = at), do: NaiveDateTime.to_iso8601(at)
  defp version_text(%Date{} = date), do: Date.to_iso8601(date)

  defp version_text(other) do
    raise ArgumentError,
          "LiveSlice.send_json/3 expects :version to be a non-empty string, an integer, " <>
            "a DateTime, a NaiveDateTime or a Date, got: #{inspect(other)}"
  end

  defp hash(data),
    do: :crypto.hash(:sha256, data) |> binary_part(0, 16) |> Base.encode16(case: :lower)

  defp resolve_data(data) when is_function(data, 0), do: data.()

  defp resolve_data(data) when is_function(data) do
    raise ArgumentError,
          "LiveSlice.send_json/3 expects the data or a zero-arity function that builds it, " <>
            "got: #{inspect(data)}"
  end

  defp resolve_data(data), do: data

  # If-None-Match is `*` or a list of entity tags, compared weakly: `W/"x"`
  # and `"x"` are the same tag (RFC 9110, 13.1.2).
  defp not_modified?(conn, etag) do
    requested = Enum.flat_map(Plug.Conn.get_req_header(conn, "if-none-match"), &entity_tags/1)
    "*" in requested or opaque(etag) in Enum.map(requested, &opaque/1)
  end

  defp entity_tags(header) do
    ~r/\*|(?:W\/)?"[^"]*"/
    |> Regex.scan(header)
    |> List.flatten()
  end

  defp opaque("W/" <> tag), do: tag
  defp opaque(tag), do: tag

  @doc """
  Renders the bridge hook element for a store.

  Pass `module` to render the options of the LiveView that uses `LiveSlice`
  and renders the bridge, so they are declared only once:

      <LiveSlice.bridge id="catalog-store" module={__MODULE__} />

  The element carries the `:store`, the `:mirror` keys and, when the
  LiveView declares `:actions`, a `data-actions` marker: only a bridge with
  that marker sends the store's server actions, and only to this LiveView.
  Collaborative keys are listed in `data-channels` (`{"crdt": ["notes"]}`):
  only a bridge that lists a key syncs its document, with this LiveView.
  Mirror events and server actions reach the LiveView whose template renders
  the bridge, so pass that LiveView's own module.

  When a `LiveSlice.Actions` module attached to the LiveView handles the same
  store's actions, name it with `actions`, so one bridge both mirrors and
  sends the queue: `<LiveSlice.bridge id="map-store" module={__MODULE__}
  actions={MyAppWeb.MapActions} />`.

  Or pass only `store`, for another store whose patches, invalidates and DOM
  bindings this page uses:

      <LiveSlice.bridge id="table-store" store={:table} />

  Such a bridge mirrors nothing and sends no server actions: those need a
  LiveView that declares them with `use LiveSlice`. Passing `mirror` raises.

  The client must register the bridge hook as `LiveSlice`.
  """
  attr :id, :string, required: true

  attr :module, :atom,
    default: nil,
    doc: "the LiveView module that uses LiveSlice and renders this bridge"

  attr :store, :any, default: nil, doc: "the store name, when `module` is not given"

  attr :actions, :atom,
    default: nil,
    doc:
      "a LiveSlice.Actions module of the same store, attached to this LiveView, that sends its actions"

  attr :rest, :global

  def bridge(assigns) do
    config = bridge_config!(assigns)

    assigns =
      assign(assigns,
        store_name: config.store,
        mirror_json: mirror_json(config.mirror),
        actions?:
          (config.actions != %{} and attached!(assigns.module, config.store)) or
            actions_module?(assigns.actions, config.store),
        channels_json: channels_json(config.collaborative)
      )

    ~H"""
    <div
      id={@id}
      phx-hook="LiveSlice"
      data-store={@store_name}
      data-mirror={@mirror_json}
      data-actions={@actions?}
      data-channels={@channels_json}
      {@rest}
    >
    </div>
    """
  end

  defp actions_module?(nil, _store), do: false

  defp actions_module?(module, store) do
    unless actions_module?(module) do
      raise ArgumentError,
            "the actions of LiveSlice.bridge/1 must be a LiveSlice.Actions module, got: #{inspect(module)}"
    end

    unless module.__live_slice__().store == store do
      raise ArgumentError,
            "#{inspect(module)} handles the actions of store #{inspect(module.__live_slice__().store)}, " <>
              "not of the bridge's store #{inspect(store)}"
    end

    LiveSlice.Actions.check_attached!(module, store)
    true
  end

  # A LiveSlice.Actions module, not a LiveView that uses LiveSlice.
  defp actions_module?(module) do
    Code.ensure_loaded?(module) and function_exported?(module, :__live_slice__, 0) and
      function_exported?(module, :on_mount, 4) and not function_exported?(module, :__live__, 0)
  end

  # A bridge of a LiveSlice.Actions module sends its actions: it must be
  # attached to the LiveView that renders it.
  defp attached!(module, store) do
    if actions_module?(module), do: LiveSlice.Actions.check_attached!(module, store)
    true
  end

  # `mirror` is not a declared attribute, so it lands among the global ones
  # (a template that passes it also gets an "undefined attribute" warning).
  defp bridge_config!(%{rest: %{mirror: _mirror}}) do
    raise ArgumentError,
          "LiveSlice.bridge/1 does not accept :mirror. Mirror events only reach a LiveView " <>
            "that declares the keys with `use LiveSlice, mirror: [...]`; render its bridge " <>
            "with module={__MODULE__}"
  end

  defp bridge_config!(%{module: module}) when not is_nil(module) do
    unless Code.ensure_loaded?(module) and function_exported?(module, :__live_slice__, 0) do
      raise ArgumentError, "#{inspect(module)} does not use LiveSlice"
    end

    module.__live_slice__()
  end

  defp bridge_config!(%{store: store}) when not is_nil(store) do
    %{store: store_name!(store), mirror: [], actions: %{}, collaborative: %{}}
  end

  defp bridge_config!(_assigns) do
    raise ArgumentError, "LiveSlice.bridge/1 expects a :module or :store attribute"
  end

  defp mirror_json(mirror) do
    mirror
    |> Map.new(fn {key, opts} -> {Atom.to_string(key), Map.new(opts)} end)
    |> Jason.encode!()
  end

  defp channels_json(collaborative) when map_size(collaborative) == 0, do: nil

  defp channels_json(collaborative),
    do: Jason.encode!(%{crdt: collaborative |> Map.keys() |> Enum.sort()})

  defp normalize_mirror!(mirror) when is_list(mirror) do
    entries = Enum.map(mirror, &mirror_entry!/1)
    keys = Keyword.keys(entries)

    if length(keys) != length(Enum.uniq(keys)) do
      raise ArgumentError, "duplicate keys in LiveSlice :mirror: #{inspect(keys)}"
    end

    entries
  end

  defp normalize_mirror!(mirror) do
    raise ArgumentError, "LiveSlice :mirror expects a list, got: #{inspect(mirror)}"
  end

  defp mirror_entry!(key) when is_atom(key) and not is_nil(key) and not is_boolean(key),
    do: {key, []}

  defp mirror_entry!({key, opts}) when is_atom(key) and is_list(opts) do
    case opts do
      [] ->
        {key, []}

      [debounce: ms] when is_integer(ms) and ms >= 0 ->
        {key, [debounce: ms]}

      _ ->
        raise ArgumentError,
              "invalid LiveSlice :mirror options for #{inspect(key)}: #{inspect(opts)}. " <>
                "Expected [] or [debounce: non_negative_integer]"
    end
  end

  defp mirror_entry!(entry) do
    raise ArgumentError,
          "invalid LiveSlice :mirror entry #{inspect(entry)}. " <>
            "Expected an atom key or {key, [debounce: ms]}"
  end

  defp normalize_collaborative!(collaborative, mirrored) when is_list(collaborative) do
    entries = Enum.map(collaborative, &collaborative_entry!/1)
    keys = Keyword.keys(entries)

    if length(keys) != length(Enum.uniq(keys)) do
      raise ArgumentError, "duplicate keys in LiveSlice :collaborative: #{inspect(keys)}"
    end

    case Enum.filter(keys, &(&1 in mirrored)) do
      [] ->
        :ok

      both ->
        raise ArgumentError,
              "LiveSlice keys #{inspect(both)} are both mirrored and collaborative; " <>
                "a collaborative key syncs its document on its own"
    end

    if entries != [] and not Code.ensure_loaded?(Yex) do
      raise ArgumentError, LiveSlice.CRDT.missing_dependency_message()
    end

    entries
  end

  defp normalize_collaborative!(collaborative, _mirrored) do
    raise ArgumentError, "LiveSlice :collaborative expects a list, got: #{inspect(collaborative)}"
  end

  defp collaborative_entry!(key) when is_atom(key) and not is_nil(key) and not is_boolean(key),
    do: {key, LiveSlice.CRDT}

  defp collaborative_entry!({key, [server: server]})
       when is_atom(key) and is_atom(server) and not is_nil(server) and not is_boolean(server),
       do: {key, server}

  defp collaborative_entry!({key, []}) when is_atom(key), do: {key, LiveSlice.CRDT}

  defp collaborative_entry!(entry) do
    raise ArgumentError,
          "invalid LiveSlice :collaborative entry #{inspect(entry)}. " <>
            "Expected an atom key or {key, [server: server_name]}"
  end

  defp normalize_actions!(actions) when is_list(actions) do
    for action <- actions, not is_atom(action) or is_nil(action) or is_boolean(action) do
      raise ArgumentError, "invalid LiveSlice :actions entry #{inspect(action)}. Expected an atom"
    end

    if length(actions) != length(Enum.uniq(actions)) do
      raise ArgumentError, "duplicate names in LiveSlice :actions: #{inspect(actions)}"
    end

    actions
  end

  defp normalize_actions!(actions) do
    raise ArgumentError, "LiveSlice :actions expects a list of atoms, got: #{inspect(actions)}"
  end

  defp store_name!(store) when is_atom(store) and not is_nil(store) and not is_boolean(store),
    do: store |> Atom.to_string() |> store_name!()

  defp store_name!(store) when is_binary(store) and store != "" do
    if String.contains?(store, ".") do
      raise ArgumentError, "a LiveSlice store name must not contain a dot, got: #{inspect(store)}"
    end

    store
  end

  defp store_name!(store) do
    raise ArgumentError,
          "a LiveSlice store name must be an atom or a non-empty string, got: #{inspect(store)}"
  end

  defp key_name!(key) when is_atom(key) and not is_nil(key) and not is_boolean(key),
    do: Atom.to_string(key)

  defp key_name!(key) when is_binary(key) and key != "", do: key

  defp key_name!(key) do
    raise ArgumentError,
          "a LiveSlice key must be an atom or a non-empty string, got: #{inspect(key)}"
  end
end
