if Code.ensure_loaded?(Yex) do
  defmodule LiveSlice.CRDT.LiveView do
    @moduledoc false
    # The LiveView side of collaborative keys: the `live_slice:crdt` events of
    # a LiveView that declares `:collaborative` keys (through the handle_event
    # hook of `LiveSlice`), and the messages of the document processes it
    # subscribed to (through a handle_info hook).
    #
    # The subscriptions live in the socket's private data, by key:
    # `%{doc: name, pid: pid, ref: monitor, sync2: boolean,
    # generation: generation}` (`sync2` is true from a sync1
    # until the client's sync2; `generation` is the document's generation the
    # client synced at). Client-sent keys and steps are looked up, never
    # turned into atoms.
    #
    # A key whose sync1 was refused because crdt_document/2 named another
    # document or none (`wrong_document`, `no_document`), or whose document
    # was left for that reason, waits for that name, also in the private
    # data (`%{key => doc_name}`, the last name per key): after each render
    # (the assigns changed), a name that crdt_document/2 now gives is
    # announced to the client with `step: "resync"`, once, and the client
    # syncs it. A client that sends a sync1 that passes the check stops
    # waiting.

    require Logger

    alias LiveSlice.CRDT.Document
    alias Phoenix.LiveView

    @event "live_slice:crdt"
    @private :live_slice_crdt
    @awaiting :live_slice_crdt_awaiting
    # Background deliveries by key: `%{doc: name | nil, generation: g}`.
    @deliveries :live_slice_crdt_deliveries
    # The rate-limit window of each key, `{started_at, count}`: updates,
    # sync2s and background deliveries of the key count in it, whatever
    # document they are for.
    @windows :live_slice_crdt_windows
    @deliver_steps ["deliver1", "deliver2"]
    @not_named ["wrong_document", "no_document"]
    @max_doc_name_bytes 1024
    @max_generation_bytes 64

    def handle_event(config, params, socket) do
      case parse(config, params) do
        {:ok, entry, key, doc_name, step} when step in @deliver_steps ->
          deliver(socket, entry, key, doc_name, params, step)

        {:ok, entry, key, doc_name, step} ->
          case check_document(socket, entry, doc_name) do
            :ok ->
              run_step(socket, entry, key, doc_name, params, step)

            {:error, reason} ->
              socket |> await(key, doc_name, reason, step) |> refuse(config, params, reason)
          end

        {:error, reason} ->
          refuse(socket, config, params, reason)
      end
    end

    defp run_step(socket, entry, key, doc_name, params, "sync1"),
      do: socket |> stop_awaiting(key) |> sync1(entry, key, doc_name, params)

    defp run_step(socket, entry, key, doc_name, params, "sync2"),
      do: update(socket, entry, key, doc_name, params, :sync2)

    defp run_step(socket, entry, key, doc_name, params, "update"),
      do: update(socket, entry, key, doc_name, params, :update)

    # A sync1 (or a subscription) refused because crdt_document/2 does not
    # name `doc_name` yet waits for it; see after_render/2.
    defp await(socket, key, doc_name, reason, step)
         when reason in @not_named and step in ["sync1", :left],
         do: LiveView.put_private(socket, @awaiting, Map.put(awaiting(socket), key, doc_name))

    defp await(socket, _key, _doc_name, _reason, _step), do: socket

    defp stop_awaiting(socket, key) do
      case awaiting(socket) do
        %{^key => _doc_name} = awaiting ->
          LiveView.put_private(socket, @awaiting, Map.delete(awaiting, key))

        _other ->
          socket
      end
    end

    defp awaiting(socket), do: socket.private[@awaiting] || %{}

    # After each render: a key waiting for a name that crdt_document/2 gives
    # now is told to sync again, once.
    def after_render(config, socket) do
      case awaiting(socket) do
        none when map_size(none) == 0 ->
          socket

        awaiting ->
          Enum.reduce(awaiting, socket, fn {key, doc_name}, socket ->
            if check_document(socket, Map.fetch!(config.collaborative, key), doc_name) == :ok do
              socket
              |> stop_awaiting(key)
              |> LiveView.push_event(@event, %{
                store: config.store,
                key: key,
                doc: doc_name,
                step: "resync"
              })
            else
              socket
            end
          end)
      end
    end

    defp parse(%{store: store, collaborative: keys}, params) do
      case params do
        %{"store" => ^store, "key" => key, "doc" => doc_name, "step" => step}
        when is_binary(key) and is_binary(doc_name) and doc_name != "" and
               byte_size(doc_name) <= @max_doc_name_bytes and
               step in ["sync1", "sync2", "update" | @deliver_steps] ->
          case Map.fetch(keys, key) do
            {:ok, entry} -> {:ok, entry, key, doc_name, step}
            :error -> {:error, "unknown_key"}
          end

        %{"store" => other} when is_binary(other) and other != store ->
          {:error, "unknown_store"}

        _malformed ->
          {:error, "invalid_payload"}
      end
    end

    # The client names the document it holds; the LiveView says which one
    # this key may sync, so a client cannot pick any document.
    defp check_document(socket, %{key: key}, doc_name) do
      case socket.view.crdt_document(key, socket) do
        ^doc_name ->
          :ok

        nil ->
          {:error, "no_document"}

        name when is_binary(name) and name != "" ->
          {:error, "wrong_document"}

        other ->
          raise ArgumentError,
                "expected #{inspect(socket.view)}.crdt_document/2 to return a non-empty string or nil " <>
                  "for #{inspect(key)}, got: #{inspect(other)}"
      end
    end

    # A client whose copy belongs to another generation of the document (it
    # was deleted since) is answered `{ok: false, reason: "reset",
    # generation}` and not subscribed: none of its content is taken, and it
    # syncs again once it dropped its copy.
    defp sync1(socket, entry, key, doc_name, params) do
      config = LiveSlice.CRDT.config!(entry.server)

      with {:ok, sv} <- decode(params["sv"], config.max_update_bytes),
           {:ok, generation} <- generation(params),
           :ok <- authorize(socket, doc_name, :read),
           {:ok, pid, update, server_sv, current} <-
             sync(socket, entry.server, doc_name, sv, generation) do
        socket = subscribe(socket, key, doc_name, pid, current)

        reply = %{
          ok: true,
          update: Base.encode64(update),
          sv: Base.encode64(server_sv),
          writable: authorized?(socket, doc_name, :write),
          generation: current
        }

        {reply, socket}
      else
        {:reset, current, meta} ->
          {%{ok: false, reason: "reset", generation: current, meta: meta}, socket}

        {:error, reason} ->
          {%{ok: false, reason: reason}, socket}
      end
    end

    # The generation of the client's copy: absent or null for none.
    defp generation(params) do
      case params["generation"] do
        nil ->
          {:ok, nil}

        generation
        when is_binary(generation) and generation != "" and
               byte_size(generation) <= @max_generation_bytes ->
          {:ok, generation}

        _other ->
          {:error, "invalid_payload"}
      end
    end

    # A client's changes: `:update` as they happen, bounded by
    # `max_update_bytes`, and `:sync2`, what the server lacked after a sync1,
    # accepted once per sync1 and bounded by `max_document_bytes`, so that a
    # document larger than one update (restored from a client, or edited
    # offline for long) reaches the server. A sync2 counts against the rate
    # limit by its size, in updates of `max_update_bytes`; the window allows
    # it when it is not used up yet, so one legitimate sync is never refused.
    defp update(socket, entry, key, doc_name, params, step) do
      config = LiveSlice.CRDT.config!(entry.server)

      with {:ok, subscription} <- subscription(socket, key, doc_name),
           :ok <- authorize(socket, doc_name, :write),
           {:ok, subscription} <- take_step(subscription, step) do
        {max_bytes, weight} =
          case step do
            :update ->
              {config.max_update_bytes, 1}

            :sync2 ->
              {config.max_document_bytes, weight(params["update"], config.max_update_bytes)}
          end

        socket =
          LiveView.put_private(
            socket,
            @private,
            Map.put(subscriptions(socket), key, subscription)
          )

        # Every update counts, also one refused afterwards.
        {wait, socket} = count(socket, key, config.rate_limit, weight)

        result =
          with :ok <- if(wait == 0, do: :ok, else: {:error, "rate_limited"}),
               {:ok, update} <- decode(params["update"], max_bytes) do
            apply_update(
              subscription.pid,
              update,
              if(step == :sync2, do: :document, else: :update)
            )
          end

        case result do
          :ok ->
            {%{ok: true}, socket}

          # How long until the window allows updates again, in milliseconds.
          {:error, "rate_limited"} ->
            {%{ok: false, reason: "rate_limited", retry_after: wait}, socket}

          {:error, reason} ->
            {%{ok: false, reason: reason}, socket}
        end
      else
        {:error, reason} -> {%{ok: false, reason: reason}, socket}
      end
    end

    # Background delivery (see LiveSlice.accept_crdt_delivery/3): the changes
    # a client made offline to a document this LiveView does not show, sent
    # without subscribing. `deliver1` checks the generation as a sync1 does
    # and answers the server's state vector; `deliver2`, accepted once per
    # `deliver1` and only while the document keeps that generation, carries
    # what the server lacks, bounded and counted as a sync2. Both count in
    # the key's window with its updates: `deliver1` as one update, before it
    # starts the document's process.
    defp deliver(socket, entry, key, doc_name, params, "deliver1") do
      config = LiveSlice.CRDT.config!(entry.server)
      socket = put_delivery(socket, key, doc: nil)

      with :ok <- deliverable(socket, entry, doc_name),
           {0, socket} <- count(socket, key, config.rate_limit, 1),
           {:ok, sv} <- decode(params["sv"], config.max_update_bytes),
           {:ok, generation} <- generation(params),
           {:ok, server_sv, current} <- peek(entry.server, doc_name, sv, generation) do
        socket = put_delivery(socket, key, doc: doc_name, generation: current)
        {%{ok: true, sv: Base.encode64(server_sv), generation: current}, socket}
      else
        {:reset, current, meta} ->
          {%{ok: false, reason: "reset", generation: current, meta: meta}, socket}

        {wait, socket} when is_integer(wait) ->
          {%{ok: false, reason: "rate_limited", retry_after: wait}, socket}

        {:error, reason} ->
          {%{ok: false, reason: reason}, socket}
      end
    end

    defp deliver(socket, entry, key, doc_name, params, "deliver2") do
      config = LiveSlice.CRDT.config!(entry.server)
      delivery = deliveries(socket)[key]
      socket = put_delivery(socket, key, doc: nil)

      with %{doc: ^doc_name, generation: generation} <- delivery || :not_synced,
           :ok <- deliverable(socket, entry, doc_name),
           {0, socket} <-
             count(
               socket,
               key,
               config.rate_limit,
               weight(params["update"], config.max_update_bytes)
             ),
           {:ok, update} <- decode(params["update"], config.max_document_bytes),
           {:ok, pid} <- document(entry.server, doc_name),
           :ok <- apply_update_at(pid, update, generation) do
        {%{ok: true}, socket}
      else
        :not_synced ->
          {%{ok: false, reason: "not_synced"}, socket}

        %{} ->
          {%{ok: false, reason: "not_synced"}, socket}

        {wait, socket} when is_integer(wait) ->
          {%{ok: false, reason: "rate_limited", retry_after: wait}, socket}

        {:error, reason} ->
          {%{ok: false, reason: reason}, socket}
      end
    end

    defp deliverable(socket, %{key: key}, doc_name) do
      view = socket.view

      if function_exported?(view, :accept_crdt_delivery, 3) and
           view.accept_crdt_delivery(key, doc_name, socket) == true do
        with :ok <- authorize(socket, doc_name, :read), do: authorize(socket, doc_name, :write)
      else
        {:error, "not_deliverable"}
      end
    end

    defp deliveries(socket), do: socket.private[@deliveries] || %{}

    defp put_delivery(socket, key, fields) do
      delivery =
        deliveries(socket)
        |> Map.get(key, %{doc: nil, generation: nil})
        |> Map.merge(Map.new(fields))

      LiveView.put_private(socket, @deliveries, Map.put(deliveries(socket), key, delivery))
    end

    defp peek(server, doc_name, sv, generation) do
      with {:ok, pid} <- document(server, doc_name) do
        case Document.peek(pid, sv, generation) do
          {:ok, server_sv, current} -> {:ok, server_sv, current}
          {:reset, current, meta} -> {:reset, current, meta}
          {:error, :invalid_state_vector} -> {:error, "invalid_payload"}
        end
      end
    catch
      :exit, _reason -> {:error, "unavailable"}
    end

    defp apply_update_at(pid, update, generation) do
      case Document.apply_update_at(pid, self(), update, :document, generation) do
        :ok -> :ok
        {:error, reason} -> {:error, Atom.to_string(reason)}
      end
    catch
      :exit, _reason -> {:error, "unavailable"}
    end

    defp take_step(subscription, :update), do: {:ok, subscription}

    defp take_step(%{sync2: true} = subscription, :sync2),
      do: {:ok, %{subscription | sync2: false}}

    defp take_step(_subscription, :sync2), do: {:error, "not_synced"}

    # How many updates of `max_update_bytes` a base64 text holds, at least one.
    defp weight(text, max_update_bytes) when is_binary(text) do
      max(1, div(div(byte_size(text) * 3, 4) + max_update_bytes - 1, max_update_bytes))
    end

    defp weight(_text, _max_update_bytes), do: 1

    defp refuse(socket, config, params, reason) do
      Logger.debug(fn ->
        "LiveSlice refused #{@event} for store #{inspect(config.store)} in #{inspect(socket.view)} " <>
          "(#{reason}): #{inspect(Map.drop(params, ["sv", "update"]))}"
      end)

      {%{ok: false, reason: reason}, socket}
    end

    defp authorize(socket, doc_name, access) do
      if authorized?(socket, doc_name, access), do: :ok, else: {:error, "forbidden"}
    end

    defp authorized?(socket, doc_name, access),
      do: socket.view.authorize_crdt(doc_name, access, socket) == true

    # Base64 is checked for size before it is decoded.
    defp decode(text, max_bytes) when is_binary(text) do
      cond do
        byte_size(text) > div(max_bytes + 2, 3) * 4 -> {:error, "too_large"}
        true -> with :error <- Base.decode64(text), do: {:error, "invalid_payload"}
      end
    end

    defp decode(_text, _max_bytes), do: {:error, "invalid_payload"}

    defp document(server, doc_name) do
      case LiveSlice.CRDT.document(server, doc_name) do
        {:ok, pid} ->
          {:ok, pid}

        {:error, reason} ->
          Logger.error("LiveSlice.CRDT could not start #{inspect(doc_name)}: #{inspect(reason)}")
          {:error, "unavailable"}
      end
    end

    # A document that stops while it is called (its idle timeout) is started
    # again once, as LiveSlice.CRDT.get/3 and change/4 do.
    defp sync(socket, server, doc_name, sv, generation, retry? \\ true) do
      with {:ok, pid} <- document(server, doc_name) do
        try do
          case Document.sync(pid, self(), sv, generation) do
            {:ok, update, server_sv, current} -> {:ok, pid, update, server_sv, current}
            {:reset, current, meta} -> {:reset, current, meta}
            {:error, :invalid_state_vector} -> {:error, "invalid_payload"}
          end
        catch
          :exit, {reason, _call} when retry? and reason in [:noproc, :normal, :shutdown] ->
            sync(socket, server, doc_name, sv, generation, false)

          # A document busy for longer than the call timeout (a slow save)
          # may still run the sync later and subscribe this LiveView, which
          # holds no subscription for it: the unsubscribe, sent after the
          # call, reaches the document after it. A LiveView whose other key
          # syncs that document stays subscribed.
          :exit, {:timeout, _call} ->
            leave(subscriptions(socket), pid)
            {:error, "unavailable"}

          :exit, _reason ->
            {:error, "unavailable"}
        end
      end
    catch
      # Starting the document failed: the server is shutting down.
      :exit, _reason -> {:error, "unavailable"}
    end

    defp apply_update(pid, update, limit) do
      case Document.apply_update(pid, self(), update, limit) do
        :ok ->
          :ok

        {:error, reason} when reason in [:too_large, :document_too_large, :invalid_update] ->
          {:error, Atom.to_string(reason)}
      end
    catch
      :exit, _reason -> {:error, "unavailable"}
    end

    defp subscriptions(socket), do: socket.private[@private] || %{}

    defp subscription(socket, key, doc_name) do
      case subscriptions(socket) do
        %{^key => %{doc: ^doc_name} = subscription} -> {:ok, subscription}
        _ -> {:error, "not_synced"}
      end
    end

    # One subscription per key: syncing another document (the LiveView now
    # shows another one) leaves the previous one, unless another key still
    # syncs it.
    defp subscribe(socket, key, doc_name, pid, generation) do
      subscriptions = subscriptions(socket)

      subscription =
        case subscriptions[key] do
          %{doc: ^doc_name, pid: ^pid} = current ->
            %{current | sync2: true, generation: generation}

          previous ->
            if previous do
              Process.demonitor(previous.ref, [:flush])
              leave(Map.delete(subscriptions, key), previous.pid)
            end

            %{
              doc: doc_name,
              pid: pid,
              ref: Process.monitor(pid),
              sync2: true,
              generation: generation
            }
        end

      LiveView.put_private(socket, @private, Map.put(subscriptions, key, subscription))
    end

    # A fixed window per key: `count` updates per `window` milliseconds. Each
    # update adds its `weight`, and one is allowed while the window is not
    # used up yet. Returns 0 for an update the window allows, otherwise the
    # milliseconds until the window ends (at least 1).
    defp count(socket, key, {max, window}, weight) do
      windows = socket.private[@windows] || %{}
      now = now()

      {started, count} =
        case Map.get(windows, key) do
          {started, count} when now - started < window -> {started, count}
          _none_or_over -> {now, 0}
        end

      socket =
        LiveView.put_private(socket, @windows, Map.put(windows, key, {started, count + weight}))

      {if(count < max, do: 0, else: max(started + window - now, 1)), socket}
    end

    defp now, do: System.monotonic_time(:millisecond)

    # A document process subscribes the LiveView process, not a key: it is
    # left only when none of the `remaining` subscriptions still syncs it.
    defp leave(remaining, pid) do
      unless Enum.any?(remaining, fn {_key, subscription} -> subscription.pid == pid end) do
        Document.unsubscribe(pid, self())
      end
    end

    # Access is checked again before every update is pushed: the LiveView may
    # show another document now, or its client may have lost read access.
    def handle_info(config, {LiveSlice.CRDT, doc_name, {:update, update}}, socket) do
      encoded = Base.encode64(update)

      socket =
        Enum.reduce(subscriptions(socket), socket, fn
          {key, %{doc: ^doc_name}}, socket ->
            case still_allowed(config, socket, key, doc_name) do
              :ok ->
                LiveView.push_event(socket, @event, %{
                  store: config.store,
                  key: key,
                  doc: doc_name,
                  step: "update",
                  update: encoded
                })

              {:error, reason} ->
                drop(socket, config, key, reason)
            end

          _other, socket ->
            socket
        end)

      {:halt, socket}
    end

    # The document was deleted: the LiveView leaves it (its process stops),
    # and a client that may still read it is told to drop its copy and sync
    # the new generation; one that may not is refused as for an update. A
    # subscription already at that generation (the client synced the new
    # document first) stays.
    def handle_info(config, {LiveSlice.CRDT, doc_name, {:reset, generation, meta}}, socket) do
      socket =
        Enum.reduce(subscriptions(socket), socket, fn
          {key, %{doc: ^doc_name, generation: current}}, socket when current != generation ->
            case still_allowed(config, socket, key, doc_name) do
              :ok -> reset(socket, config, key, generation, meta)
              {:error, reason} -> drop(socket, config, key, reason)
            end

          _other, socket ->
            socket
        end)

      {:halt, socket}
    end

    # The document process is gone (it crashed): the client syncs again,
    # which starts it again and gives it back what it lost.
    def handle_info(config, {:DOWN, ref, :process, _pid, _reason}, socket) do
      case Enum.find(subscriptions(socket), fn {_key, subscription} -> subscription.ref == ref end) do
        {key, %{doc: doc_name}} ->
          socket =
            socket
            |> LiveView.put_private(@private, Map.delete(subscriptions(socket), key))
            |> LiveView.push_event(@event, %{
              store: config.store,
              key: key,
              doc: doc_name,
              step: "resync"
            })

          {:halt, socket}

        nil ->
          {:cont, socket}
      end
    end

    def handle_info(_config, _message, socket), do: {:cont, socket}

    # See LiveSlice.CRDT.reauthorize/1.
    def reauthorize(%LiveView.Socket{} = socket) do
      case subscriptions(socket) do
        none when map_size(none) == 0 ->
          socket

        subscriptions ->
          config = socket.view.__live_slice__()

          Enum.reduce(subscriptions, socket, fn {key, %{doc: doc_name}}, socket ->
            case still_allowed(config, socket, key, doc_name) do
              :ok -> socket
              {:error, reason} -> drop(socket, config, key, reason)
            end
          end)
      end
    end

    # Whether the key still syncs `doc_name` here and its client may read it.
    defp still_allowed(config, socket, key, doc_name) do
      with :ok <- check_document(socket, Map.fetch!(config.collaborative, key), doc_name) do
        authorize(socket, doc_name, :read)
      end
    end

    # Leaves the deleted document of `key` and tells the client its new generation.
    defp reset(socket, config, key, generation, meta) do
      {subscription, subscriptions} = Map.pop(subscriptions(socket), key)
      Process.demonitor(subscription.ref, [:flush])

      socket
      |> LiveView.put_private(@private, subscriptions)
      |> LiveView.push_event(@event, %{
        store: config.store,
        key: key,
        doc: subscription.doc,
        step: "reset",
        generation: generation,
        meta: meta
      })
    end

    # Leaves the document of `key` and tells the client, which stops syncing
    # the key until its next connection, as after a refused sync1, or, when
    # crdt_document/2 no longer names it, until it is named again.
    defp drop(socket, config, key, reason) do
      {subscription, subscriptions} = Map.pop(subscriptions(socket), key)
      Process.demonitor(subscription.ref, [:flush])
      leave(subscriptions, subscription.pid)

      socket
      |> LiveView.put_private(@private, subscriptions)
      |> await(key, subscription.doc, reason, :left)
      |> LiveView.push_event(@event, %{
        store: config.store,
        key: key,
        doc: subscription.doc,
        step: "refused",
        reason: reason
      })
    end
  end
end
