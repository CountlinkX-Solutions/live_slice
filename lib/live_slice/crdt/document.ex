if Code.ensure_loaded?(Yex) do
  defmodule LiveSlice.CRDT.Document do
    @moduledoc false
    # One collaborative document: a `Yex.DocServer` process (y_ex's generic
    # document process, which owns the `Yex.Doc`, runs other processes'
    # document calls and reports every committed change through
    # `handle_update_v1/4`), with what LiveSlice.CRDT adds on top:
    #
    #   * subscribers: the LiveView processes that synced, monitored; every
    #     change is sent to each of them except the one it came from, as
    #     `{LiveSlice.CRDT, doc_name, {:update, update}}`;
    #   * the sync steps of `Yex.Sync` (`read_sync_step1/2`, `get_sync_step1/1`,
    #     `read_sync_message/3`), called from `handle_call/3` so that refusals
    #     reach the caller (y_ex's own cast-based message path logs them);
    #   * limits: update size, an estimate of the document size checked
    #     exactly when it is over the maximum, and a refused corrupt update
    #     instead of a crash;
    #   * persistence: loaded right after init, calls held until then (a failed
    #     load stops the process before it answers any), saved `save_delay`
    #     after the first change of a burst and on termination;
    #   * the generation (see "Generations" below), and delete;
    #   * an idle timeout once no subscriber is left.
    #
    # Generations. A document's generation is nil until its first delete;
    # each delete makes a new one, "<number>-<12 hex digits>", whose number is
    # larger than the previous one's (and at least the time in milliseconds,
    # so it is also larger than those made before a persistence forgot the
    # document). It is loaded and saved with the document, and only a delete
    # changes it: a client's generation is never taken. A sync names the
    # client's generation:
    #
    #   * the same one, or the document's is nil (it was never deleted, or the
    #     persistence has no record of it: a new document, or the in-memory
    #     persistence after a restart): the client syncs as before, and a
    #     server without a record gets the document back from the clients;
    #   * another one: the client is told to reset (`{:reset, generation, meta}`),
    #     is not subscribed, and none of its content is taken; a client that
    #     holds nothing (an empty state vector) syncs instead and takes the
    #     server's generation.
    #
    # A delete saves an empty document under a new generation and the
    # metadata the caller gave (`meta`, nil by default; kept with the
    # generation and sent with every reset), tells the subscribers
    # (`{LiveSlice.CRDT, doc_name, {:reset, generation, meta}}`), and
    # stops the process: the next call starts a new one, which loads the
    # empty document and its generation. Nothing a client sends can delete.
    #
    # `Yex.Sync.SharedDoc` is not used: it exits as soon as its last observer
    # leaves, has no clause for other messages (no timers), and applies client
    # messages with casts that swallow errors.
    use Yex.DocServer

    require Logger

    # Transaction origins that are not a subscriber.
    @persisted :live_slice_persisted
    @server :live_slice_server

    def child_spec(opts) do
      config = Keyword.fetch!(opts, :config)
      doc_name = Keyword.fetch!(opts, :doc_name)

      arg = [
        config: config,
        doc_name: doc_name,
        # Where the result of the load goes (see init/2), or nil.
        starter: Keyword.get(opts, :starter),
        # Text offsets in UTF-16 code units, as JavaScript counts them.
        doc_option: %Yex.Doc.Options{offset_kind: :utf16}
      ]

      %{
        id: {__MODULE__, doc_name},
        start:
          {__MODULE__, :start_link, [arg, [name: {:via, Registry, {config.registry, doc_name}}]]},
        # A crashed document is started again by the next sync, not here.
        restart: :temporary
      }
    end

    @doc """
    Subscribes `subscriber`, a client of `generation` (see "Generations"),
    and returns what a client with `sv` lacks, the state vector and the
    server's generation; or `{:reset, generation, meta}` for a client whose copy
    belongs to another generation.
    """
    def sync(pid, subscriber, sv, generation \\ nil),
      do: GenServer.call(pid, {:sync, subscriber, sv, generation})

    @doc """
    Applies a client's update; `origin` (its LiveView) does not get it back.
    `limit` is the size bound: `:update` (`max_update_bytes`) or `:document`
    (`max_document_bytes`, for what the server lacked after a sync).
    """
    def apply_update(pid, origin, update, limit \\ :update),
      do: GenServer.call(pid, {:apply, origin, update, limit})

    def unsubscribe(pid, subscriber), do: GenServer.cast(pid, {:unsubscribe, subscriber})

    @doc """
    For a background delivery: the server's state vector and generation for
    a client of `generation` holding `sv`, without subscribing it, or
    `{:reset, generation, meta}` as `sync/4` would answer.
    """
    def peek(pid, sv, generation), do: GenServer.call(pid, {:peek, sv, generation})

    @doc """
    Applies a client's update as `apply_update/4` does, only while the
    document is still of `generation`; `{:error, :reset}` otherwise.
    """
    def apply_update_at(pid, origin, update, limit, generation),
      do: GenServer.call(pid, {:apply_at, origin, update, limit, generation})

    @impl true
    def init(arg, state) do
      # So that a shutdown of the supervisor still saves the document.
      Process.flag(:trap_exit, true)

      # The document is loaded right after init rather than in it, so that a
      # slow persistence keeps neither the DynamicSupervisor (which starts
      # documents one at a time) nor the callers of other documents waiting.
      # Calls that arrive meanwhile are held and answered once it is loaded
      # (Yex.DocServer has no handle_continue). The result of the load is
      # sent to `starter` as `{LiveSlice.CRDT.Document, :loaded, pid, result}`:
      # a load that fails stops the process, possibly before the starter's
      # first call reached it.
      send(self(), :load)

      {:ok,
       assign(state, %{
         config: Keyword.fetch!(arg, :config),
         doc_name: Keyword.fetch!(arg, :doc_name),
         subscribers: %{},
         generation: nil,
         meta: nil,
         size: 0,
         dirty: false,
         save_timer: nil,
         idle: nil,
         loaded?: false,
         held: [],
         starter: Keyword.get(arg, :starter)
       })}
    end

    # Returns the assigns the stored document sets: its size and its generation.
    defp load(%{persistence: {module, persistence}}, doc_name, doc) do
      case safely(fn -> module.load(doc_name, persistence) end) do
        {:ok, snapshot} when is_nil(snapshot) or is_binary(snapshot) ->
          restore(doc, snapshot, nil)

        {:ok, snapshot, generation}
        when (is_nil(snapshot) or is_binary(snapshot)) and
               (is_nil(generation) or is_binary(generation)) ->
          restore(doc, snapshot, generation)

        {:ok, snapshot, generation, meta}
        when (is_nil(snapshot) or is_binary(snapshot)) and
               (is_nil(generation) or is_binary(generation)) and (is_nil(meta) or is_map(meta)) ->
          with {:ok, stored} <- restore(doc, snapshot, generation),
               do: {:ok, Map.put(stored, :meta, meta)}

        {:error, reason} ->
          {:error, reason}

        other ->
          {:error, {:invalid_load_result, other}}
      end
    end

    defp restore(_doc, nil, generation), do: {:ok, %{size: 0, generation: generation}}

    defp restore(doc, snapshot, generation) do
      case Yex.Doc.transaction(doc, @persisted, fn -> Yex.apply_update(doc, snapshot) end) do
        :ok -> {:ok, %{size: byte_size(snapshot), generation: generation}}
        {:error, reason} -> {:error, {:unreadable, reason}}
      end
    end

    @impl true
    def handle_call(request, from, %{assigns: %{loaded?: false, held: held}} = state) do
      {:noreply, assign(state, :held, [{request, from} | held])}
    end

    def handle_call({:sync, subscriber, sv, generation}, _from, %{doc: doc} = state) do
      %{generation: current} = state.assigns

      with {:ok, {:sync_step2, update}} <- Yex.Sync.read_sync_step1(sv, doc),
           {:ok, {:sync_step1, server_sv}} <- Yex.Sync.get_sync_step1(doc) do
        if syncs?(current, sv, generation) do
          {:reply, {:ok, update, server_sv, current}, subscribe(state, subscriber)}
        else
          {:reply, {:reset, current, state.assigns.meta}, state}
        end
      else
        _error -> {:reply, {:error, :invalid_state_vector}, state}
      end
    end

    def handle_call({:peek, sv, generation}, _from, %{doc: doc} = state) do
      %{generation: current, meta: meta} = state.assigns

      case Yex.Sync.get_sync_step1(doc) do
        {:ok, {:sync_step1, server_sv}} ->
          if syncs?(current, sv, generation),
            do: {:reply, {:ok, server_sv, current}, state},
            else: {:reply, {:reset, current, meta}, state}

        _error ->
          {:reply, {:error, :invalid_state_vector}, state}
      end
    end

    def handle_call({:apply_at, origin, update, limit, generation}, from, state) do
      if state.assigns.generation == generation,
        do: handle_call({:apply, origin, update, limit}, from, state),
        else: {:reply, {:error, :reset}, state}
    end

    # A delete is saved before anything else changes, so a failed save leaves
    # the document as it was. The process then stops without saving again,
    # out of the registry first, so that the next caller starts a new process
    # (which loads the empty document) instead of finding this one.
    def handle_call({:delete, meta}, _from, %{assigns: assigns} = state) do
      %{config: %{persistence: {module, persistence}, registry: registry}, doc_name: doc_name} =
        assigns

      generation = new_generation(assigns.generation)
      {:ok, empty} = Yex.encode_state_as_update(Yex.Doc.new())

      case safely(fn -> store(module, doc_name, empty, generation, meta, persistence) end) do
        :ok ->
          for {pid, _ref} <- assigns.subscribers do
            send(pid, {LiveSlice.CRDT, doc_name, {:reset, generation, meta}})
          end

          if assigns.save_timer, do: Process.cancel_timer(assigns.save_timer)
          Registry.unregister(registry, doc_name)
          {:stop, :normal, {:ok, generation}, assign(state, dirty: false, save_timer: nil)}

        error ->
          reason = with {:error, reason} <- error, do: reason
          Logger.error("LiveSlice.CRDT could not delete #{inspect(doc_name)}: #{inspect(reason)}")
          {:reply, {:error, {:save_failed, reason}}, state}
      end
    end

    def handle_call({:apply, origin, update, limit}, _from, state) do
      %{max_update_bytes: max_update, max_document_bytes: max_document} = state.assigns.config

      cond do
        byte_size(update) > if(limit == :document, do: max_document, else: max_update) ->
          {:reply, {:error, :too_large}, state}

        not room_for?(state, byte_size(update)) ->
          {:reply, {:error, :document_too_large}, measure(state)}

        true ->
          apply_client_update(state, origin, update)
      end
    end

    def handle_call({:json, spec}, _from, %{doc: doc} = state) do
      {:reply, safely(fn -> {:ok, json(doc, spec)} end), state}
    end

    def handle_call({:change, spec, fun}, _from, %{doc: doc} = state) do
      reply =
        safely(fn ->
          Yex.Doc.transaction(doc, @server, fn -> fun.(roots(doc, spec)) end)
          :ok
        end)

      {:reply, reply, state}
    end

    defp apply_client_update(%{doc: doc} = state, origin, update) do
      case safely(fn -> Yex.Sync.read_sync_message({:sync_update, update}, doc, origin) end) do
        :ok ->
          {:reply, :ok, assign(state, :size, state.assigns.size + byte_size(update))}

        {:error, reason} ->
          Logger.debug(fn ->
            "LiveSlice.CRDT refused an update of #{inspect(state.assigns.doc_name)}: #{inspect(reason)}"
          end)

          {:reply, {:error, :invalid_update}, state}
      end
    end

    # The size is estimated by adding update sizes; only when the estimate is
    # over the maximum is the document encoded to measure it.
    defp room_for?(state, bytes) do
      %{max_document_bytes: max} = state.assigns.config
      state.assigns.size + bytes <= max or measured_size(state) + bytes <= max
    end

    defp measure(state), do: assign(state, :size, measured_size(state))

    defp measured_size(%{doc: doc}) do
      case Yex.encode_state_as_update(doc) do
        {:ok, snapshot} -> byte_size(snapshot)
        {:error, _} -> 0
      end
    end

    @impl true
    def handle_cast({:unsubscribe, subscriber}, state) do
      {:noreply, unsubscribe_pid(state, subscriber)}
    end

    @impl true
    def handle_update_v1(_doc, _update, @persisted, state), do: {:noreply, state}

    def handle_update_v1(_doc, update, origin, state) do
      %{doc_name: doc_name, subscribers: subscribers} = state.assigns

      for {pid, _ref} <- subscribers, pid != origin do
        send(pid, {LiveSlice.CRDT, doc_name, {:update, update}})
      end

      {:noreply, mark_dirty(state)}
    end

    # A failed load stops the process before it answered any call: the held
    # callers exit with the reason (LiveSlice.CRDT.get/3 and change/4 return
    # `{:error, {:load_failed, reason}}`, a sync is answered "unavailable"),
    # and nothing is saved over the stored copy.
    @impl true
    def handle_info(:load, %{doc: doc, assigns: %{loaded?: false} = assigns} = state) do
      case load(assigns.config, assigns.doc_name, doc) do
        {:ok, stored} ->
          # From now on LiveSlice.CRDT.document/2 hands this process out without waiting.
          Registry.update_value(assigns.config.registry, assigns.doc_name, fn _ -> :loaded end)
          loaded(assigns.starter, :ok)
          state = state |> assign(stored) |> assign(loaded?: true, held: []) |> schedule_idle()
          assigns.held |> Enum.reverse() |> answer_held(state)

        {:error, reason} ->
          Logger.error(
            "LiveSlice.CRDT could not load #{inspect(assigns.doc_name)}: #{inspect(reason)}"
          )

          # Gone from the registry before anyone learns of the failure, so the
          # next caller starts a new process instead of finding this one.
          Registry.unregister(assigns.config.registry, assigns.doc_name)
          loaded(assigns.starter, {:error, reason})
          {:stop, {:shutdown, {:load_failed, reason}}, state}
      end
    end

    # A caller of LiveSlice.CRDT.document/2 waits for the load: it is told
    # once the document is loaded. The registry hands this process out before
    # `init/2` sends `:load`, so a request can come first; it is sent again,
    # behind `:load`. A load that fails stops the process, which the waiter
    # monitors.
    def handle_info(
          {__MODULE__, :await_load, _waiter} = message,
          %{assigns: %{loaded?: false}} = state
        ) do
      send(self(), message)
      {:noreply, state}
    end

    def handle_info({__MODULE__, :await_load, waiter}, state) do
      loaded(waiter, :ok)
      {:noreply, state}
    end

    def handle_info(:save, state), do: {:noreply, save(assign(state, :save_timer, nil))}

    def handle_info({:DOWN, _ref, :process, pid, _reason}, state) do
      {:noreply, unsubscribe_pid(state, pid)}
    end

    def handle_info({:idle, token}, %{assigns: %{idle: token, subscribers: subscribers}} = state)
        when map_size(subscribers) == 0 do
      {:stop, :normal, state}
    end

    def handle_info(_message, state), do: {:noreply, state}

    @impl true
    def terminate(_reason, state) do
      if state.assigns.dirty, do: save(state)
      :ok
    end

    defp loaded(nil, _result), do: :ok
    defp loaded(starter, result), do: send(starter, {__MODULE__, :loaded, self(), result})

    # Answers the calls held during the load, in order. One that stops the
    # process (a delete) leaves the calls after it unanswered: their callers
    # exit and, through LiveSlice.CRDT, start the document again.
    defp answer_held([], state), do: {:noreply, state}

    defp answer_held([{request, from} | rest], state) do
      case handle_call(request, from, state) do
        {:reply, reply, state} ->
          GenServer.reply(from, reply)
          answer_held(rest, state)

        {:stop, reason, reply, state} ->
          GenServer.reply(from, reply)
          {:stop, reason, state}
      end
    end

    defp subscribe(state, pid) do
      subscribers = state.assigns.subscribers

      if Map.has_key?(subscribers, pid) do
        state
      else
        state
        |> assign(:subscribers, Map.put(subscribers, pid, Process.monitor(pid)))
        |> assign(:idle, nil)
      end
    end

    defp unsubscribe_pid(state, pid) do
      case Map.pop(state.assigns.subscribers, pid) do
        {nil, _subscribers} ->
          state

        {ref, subscribers} ->
          Process.demonitor(ref, [:flush])
          state = assign(state, :subscribers, subscribers)
          if subscribers == %{}, do: schedule_idle(state), else: state
      end
    end

    defp schedule_idle(state) do
      token = make_ref()
      Process.send_after(self(), {:idle, token}, state.assigns.config.idle_timeout)
      assign(state, :idle, token)
    end

    defp mark_dirty(%{assigns: %{save_timer: nil}} = state) do
      timer = Process.send_after(self(), :save, state.assigns.config.save_delay)
      assign(state, dirty: true, save_timer: timer)
    end

    defp mark_dirty(state), do: assign(state, :dirty, true)

    # A failed save is logged and tried again after save_delay.
    defp save(%{doc: doc, assigns: %{dirty: true} = assigns} = state) do
      %{config: %{persistence: {module, persistence}}, doc_name: doc_name} = assigns

      result =
        with {:ok, snapshot} <- Yex.encode_state_as_update(doc) do
          safely(fn ->
            store(module, doc_name, snapshot, assigns.generation, assigns.meta, persistence)
          end)
        end

      case result do
        :ok ->
          assign(state, dirty: false, size: measured_size(state))

        error ->
          Logger.error("LiveSlice.CRDT could not save #{inspect(doc_name)}: #{inspect(error)}")
          mark_dirty(state)
      end
    end

    defp save(state), do: state

    # The richest save the persistence implements (see LiveSlice.CRDT.Persistence).
    defp store(module, doc_name, snapshot, generation, meta, persistence) do
      cond do
        function_exported?(module, :save, 5) ->
          module.save(doc_name, snapshot, generation, meta, persistence)

        function_exported?(module, :save, 4) ->
          module.save(doc_name, snapshot, generation, persistence)

        true ->
          module.save(doc_name, snapshot, persistence)
      end
    end

    # Whether a client of `generation` that holds `sv` syncs with a document
    # of generation `current`, or must reset (see "Generations").
    defp syncs?(current, _sv, current), do: true
    defp syncs?(nil, _sv, _generation), do: true
    defp syncs?(_current, <<0>>, _generation), do: true
    defp syncs?(_current, _sv, _generation), do: false

    @doc false
    def new_generation(previous) do
      number = max(generation_number(previous) + 1, System.os_time(:millisecond))
      "#{number}-#{Base.encode16(:crypto.strong_rand_bytes(6), case: :lower)}"
    end

    # A generation's number; -1 for nil, 0 for one that does not start with a number.
    defp generation_number(nil), do: -1

    defp generation_number(generation) do
      case Integer.parse(generation) do
        {number, _rest} when number >= 0 -> number
        _ -> 0
      end
    end

    defp safely(fun) do
      fun.()
    rescue
      exception -> {:error, exception}
    catch
      kind, reason -> {:error, {kind, reason}}
    end

    @doc false
    def roots(doc, {:single, kind}), do: root(doc, "root", kind)

    def roots(doc, {:shape, shape}) do
      Map.new(shape, fn {field, kind} -> {field, root(doc, Atom.to_string(field), kind)} end)
    end

    defp root(doc, name, :map), do: Yex.Doc.get_map(doc, name)
    defp root(doc, name, :array), do: Yex.Doc.get_array(doc, name)
    defp root(doc, name, :text), do: Yex.Doc.get_text(doc, name)

    defp json(doc, {:single, _kind} = spec), do: to_json(roots(doc, spec))

    defp json(doc, {:shape, shape} = spec) do
      roots = roots(doc, spec)
      Map.new(shape, fn {field, _kind} -> {Atom.to_string(field), to_json(roots[field])} end)
    end

    defp to_json(%Yex.Map{} = map), do: Yex.Map.to_json(map)
    defp to_json(%Yex.Array{} = array), do: Yex.Array.to_json(array)
    defp to_json(%Yex.Text{} = text), do: Yex.Text.to_string(text)
  end
end
