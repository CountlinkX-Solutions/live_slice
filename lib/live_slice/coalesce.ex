defmodule LiveSlice.Coalesce do
  @moduledoc false
  # Coalesced patches (see "Coalescing patches" in the Patch, invalidate and
  # DOM bindings guide, and `LiveSlice.patch/4`): per store, the first patch
  # after a quiet time leads: it and every other patch of the store that the
  # same callback makes go out together at the end of that callback. The patches of later
  # callbacks wait together until `quiet` ms pass without another, but never
  # more than `max_wait` ms after the first of them. What waits is merged in
  # order into one `live_slice:patch` payload: whole keys (`state`) and entry
  # operations (`ops`), which the client applies state first, then ops. A
  # key named in `keep` is never collapsed: a patch that writes it again
  # starts a new payload, and the payloads go out together, in order.
  #
  # The end of a callback. LiveView runs no hook after a callback, so the
  # leading payload is due (`leading: true` on the store's entry) until the
  # LiveView starts handling its next message: the `:handle_event`,
  # `:handle_info` and `:handle_async` hooks send what is due and end the
  # leading callback first. A message to self (`:wake`), sent when a
  # callback leads, makes sure a next message comes. A push that goes out at
  # once in the leading callback (a patch that does not coalesce, the reply
  # to a server action, `invalidate/4`, `flush_patches/2`) sends what is due
  # before it, so pushes keep the order of the calls that made them; the
  # callback still leads, and its later patches are due again.
  #
  # The state lives in the socket's private data; the hooks are attached the
  # first time a LiveView coalesces, and receive the timers too.

  alias Phoenix.LiveView
  alias Phoenix.LiveView.Socket

  @private :live_slice_coalesce
  # The socket's private state: whether the hooks are attached, whether a
  # `:wake` message is on its way, and the entries by store.
  @state %{hooked: false, waking: false, stores: %{}}
  @patch_event "live_slice:patch"
  @defaults %{quiet: 200, max_wait: 1_000}

  @doc false
  def defaults, do: @defaults

  # `:coalesce` given to `use LiveSlice` or to a patch: nil (do not coalesce)
  # or `%{quiet: ms, max_wait: ms}`, plus `keep: MapSet` of string keys when
  # given. `true` takes `default`; a keyword list overrides its fields.
  @doc false
  def timing!(value, default \\ @defaults)
  def timing!(value, _default) when value in [nil, false], do: nil
  def timing!(true, default), do: default || @defaults

  def timing!(opts, default) when is_list(opts) do
    if Keyword.keyword?(opts) and
         Enum.all?(Keyword.keys(opts), &(&1 in [:quiet, :max_wait, :keep])) do
      Enum.reduce(opts, default || @defaults, fn
        {:keep, keys}, acc -> Map.put(acc, :keep, keep!(keys, opts))
        {key, ms}, acc when is_integer(ms) and ms >= 0 -> Map.put(acc, key, ms)
        _invalid, _acc -> invalid!(opts)
      end)
    else
      invalid!(opts)
    end
  end

  def timing!(other, _default), do: invalid!(other)

  defp keep!(keys, opts) when is_list(keys) do
    MapSet.new(keys, fn
      key when is_binary(key) and key != "" -> key
      key when is_atom(key) and not is_nil(key) and not is_boolean(key) -> Atom.to_string(key)
      _invalid -> invalid!(opts)
    end)
  end

  defp keep!(_keys, opts), do: invalid!(opts)

  defp invalid!(value) do
    raise ArgumentError,
          "LiveSlice :coalesce expects true, false or [quiet: ms, max_wait: ms, keep: keys] with " <>
            "non-negative integers and a list of keys, got: #{inspect(value)}"
  end

  defp keep(nil), do: MapSet.new()
  defp keep(timing), do: Map.get(timing, :keep, MapSet.new())

  @doc false
  # Pushes `payload` (`%{state: map}` or `%{ops: [op]}`) for `store`, now or
  # coalesced, as `opts[:coalesce]` or the LiveView's `use LiveSlice,
  # coalesce: ...` say.
  def push(%Socket{} = socket, store, payload, opts) do
    view_default = view_timing(socket)

    timing =
      case Keyword.fetch(opts, :coalesce) do
        {:ok, value} -> timing!(value, view_default)
        :error -> view_default
      end

    # A static render has no client to wait for, nor a process to time. A
    # LiveComponent's socket cannot hold patches for its LiveView (its
    # private data and hooks are its own), so its patches go out at once.
    if timing && LiveView.connected?(socket) && not component?(socket) do
      hold(socket, store, payload, timing)
    else
      push_now(socket, store, payload, keep(timing || view_default))
    end
  end

  # Without coalescing, what waits for the store goes out with this patch,
  # so the client gets them in order; what is due for other stores goes
  # first (see "The end of a callback").
  defp push_now(socket, store, payload, keep) do
    socket = flush_due(socket, store)

    case entry(socket, store) do
      %{pending: nil} ->
        LiveView.push_event(socket, @patch_event, Map.put(payload, :store, store))

      entry ->
        socket
        |> put_entry(store, %{entry | pending: merge(entry.pending, payload, keep)})
        |> flush_store(store)
    end
  end

  defp hold(socket, store, payload, %{quiet: quiet, max_wait: max_wait} = timing) do
    socket = ensure_hook(socket)
    entry = entry(socket, store)
    pending = merge(entry.pending || [new_segment()], payload, keep(timing))
    now = now()

    cond do
      # A later patch of the leading callback: due with the others.
      entry.leading ->
        put_entry(socket, store, %{entry | pending: pending})

      # The first patch after a quiet time leads.
      entry.pending == nil and (entry.pushed_at == nil or now - entry.pushed_at >= quiet) ->
        socket
        |> put_entry(store, %{entry | pending: pending, leading: true})
        |> wake()

      true ->
        since = entry.since || now
        if entry.timer, do: Process.cancel_timer(entry.timer)
        token = make_ref()
        delay = max(min(now + quiet, since + max_wait) - now, 0)
        timer = Process.send_after(self(), {__MODULE__, store, token}, delay)

        put_entry(socket, store, %{
          entry
          | pending: pending,
            since: since,
            token: token,
            timer: timer
        })
    end
  end

  @doc false
  # Pushes what waits for `store` now, after what is due for other stores.
  def flush(%Socket{} = socket, store) do
    socket |> flush_due(store) |> flush_store(store)
  end

  defp flush_store(socket, store) do
    case entry(socket, store) do
      %{pending: nil} ->
        socket

      entry ->
        if entry.timer, do: Process.cancel_timer(entry.timer)

        # Segments are held newest first.
        entry.pending
        |> Enum.reverse()
        |> Enum.reduce(socket, &LiveView.push_event(&2, @patch_event, to_payload(store, &1)))
        |> put_entry(store, %{
          entry
          | pending: nil,
            since: nil,
            token: nil,
            timer: nil,
            pushed_at: now()
        })
    end
  end

  @doc false
  # Pushes what waits for every store now.
  def flush_all(%Socket{} = socket) do
    socket |> stores() |> Map.keys() |> Enum.reduce(socket, &flush_store(&2, &1))
  end

  # Pushes what the leading callback made for the stores it leads, but
  # `except`; they still lead.
  defp flush_due(socket, except) do
    socket
    |> stores()
    |> Enum.reduce(socket, fn
      {store, %{leading: true, pending: [_ | _]}}, socket when store != except ->
        flush_store(socket, store)

      _entry, socket ->
        socket
    end)
  end

  # The LiveView starts handling a message: the callback that led, if any,
  # is over. What it made goes out, and the next patches wait.
  defp next_callback(socket) do
    socket
    |> stores()
    |> Enum.reduce(socket, fn
      {store, %{leading: true}}, socket ->
        socket
        |> flush_store(store)
        |> then(&put_entry(&1, store, %{entry(&1, store) | leading: false}))

      _entry, socket ->
        socket
    end)
  end

  # Makes sure the LiveView handles a message after the current callback,
  # which ends it.
  defp wake(socket) do
    case socket.private[@private] do
      %{waking: true} ->
        socket

      state ->
        send(self(), {__MODULE__, :wake})
        LiveView.put_private(socket, @private, %{state | waking: true})
    end
  end

  @doc false
  def handle_info({__MODULE__, :wake}, socket) do
    socket = next_callback(socket)
    state = socket.private[@private]
    {:halt, LiveView.put_private(socket, @private, %{state | waking: false})}
  end

  def handle_info({__MODULE__, store, token}, socket) do
    socket = next_callback(socket)

    case entry(socket, store) do
      %{token: ^token} -> {:halt, flush_store(socket, store)}
      _stale -> {:halt, socket}
    end
  end

  def handle_info(_message, socket), do: {:cont, next_callback(socket)}

  @doc false
  def handle_event(_event, _params, socket), do: {:cont, next_callback(socket)}

  @doc false
  def handle_async(_name, _result, socket), do: {:cont, next_callback(socket)}

  # Merging. Whole keys are held by their JSON name (`state`: name =>
  # {key, value}), so a later one replaces an earlier one whatever their type,
  # and drop the operations on them that wait (the client applies the state
  # first). They go out with the key the latest patch gave, atom or string,
  # as a patch pushed at once does: on the wire both are the same JSON, and a
  # server-side test sees the keys it patched whether they waited or not.
  # Fields of combined merges keep their keys the same way. Operations are
  # appended; one is combined with the latest operation on the same key when
  # the result is the same (operations on other keys in between commute with
  # both).
  #
  # What waits is a list of segments, newest first, each pushed as one
  # payload. A patch that writes a key named in `keep` that the newest
  # segment already writes starts a new segment, so the client writes every
  # value of that key in turn (its `reducers` and listeners see each).
  #
  # Held operations are numbered in arrival order (`ops`, by number) and
  # indexed by key (`by_key`, newest number first), and lists grow at their
  # head, so holding n operations costs time linear in n.

  defp new_segment, do: %{state: %{}, ops: %{}, by_key: %{}, next: 0}

  defp merge([newest | older] = segments, payload, keep) do
    if Enum.any?(written_keys(payload), &(MapSet.member?(keep, &1) and writes?(newest, &1))),
      do: [merge_segment(new_segment(), payload) | segments],
      else: [merge_segment(newest, payload) | older]
  end

  defp written_keys(payload) do
    state_keys = payload |> Map.get(:state, %{}) |> Map.keys() |> Enum.map(&string_key/1)
    state_keys ++ Enum.map(Map.get(payload, :ops, []), fn [_name, key | _] -> key end)
  end

  defp writes?(segment, key),
    do: Map.has_key?(segment.state, key) or Map.has_key?(segment.by_key, key)

  defp merge_segment(segment, payload) do
    segment
    |> merge_state(Map.get(payload, :state))
    |> merge_ops(Map.get(payload, :ops, []))
  end

  defp merge_state(pending, nil), do: pending

  defp merge_state(pending, new) do
    new = Map.new(new, fn {key, value} -> {string_key(key), {key, value}} end)
    {replaced, by_key} = Map.split(pending.by_key, Map.keys(new))
    dropped = replaced |> Map.values() |> List.flatten()

    %{
      pending
      | state: Map.merge(pending.state, new),
        ops: Map.drop(pending.ops, dropped),
        by_key: by_key
    }
  end

  defp merge_ops(pending, ops) do
    Enum.reduce(ops, pending, fn op, pending ->
      op = held_op(op)
      key = elem(op, 1)

      with [latest | _] <- Map.get(pending.by_key, key, []),
           {:ok, combined} <- combine(Map.fetch!(pending.ops, latest), op) do
        %{pending | ops: Map.put(pending.ops, latest, combined)}
      else
        _ ->
          number = pending.next

          %{
            pending
            | ops: Map.put(pending.ops, number, op),
              by_key: Map.update(pending.by_key, key, [number], &[number | &1]),
              next: number + 1
          }
      end
    end)
  end

  # The held form of a wire operation: deleted keys and appended items are
  # kept newest first, so more of them are added in time linear in their
  # number (`wire_op/1` turns them back).
  defp held_op(["put", key, entries]), do: {:put, key, entries}
  defp held_op(["merge", key, entries]), do: {:merge, key, entries}
  defp held_op(["delete", key, keys]), do: {:delete, key, Enum.reverse(keys)}

  defp held_op(["append", key, items | limit]),
    do: {:append, key, Enum.reverse(items), length(items), List.first(limit)}

  defp held_op(["prepend", key, items | limit]), do: {:prepend, key, items, List.first(limit)}

  defp wire_op({:put, key, entries}), do: ["put", key, entries]
  defp wire_op({:merge, key, entries}), do: ["merge", key, entries]
  defp wire_op({:delete, key, keys}), do: ["delete", key, keys |> Enum.reverse() |> Enum.uniq()]
  defp wire_op({:append, key, items, _count, nil}), do: ["append", key, Enum.reverse(items)]

  defp wire_op({:append, key, items, _count, limit}),
    do: ["append", key, Enum.reverse(items), limit]

  defp wire_op({:prepend, key, items, nil}), do: ["prepend", key, items]
  defp wire_op({:prepend, key, items, limit}), do: ["prepend", key, items, limit]

  defp combine({:put, key, a}, {:put, key, b}), do: {:ok, {:put, key, Map.merge(a, b)}}

  defp combine({:delete, key, a}, {:delete, key, b}),
    do: {:ok, {:delete, key, b ++ a}}

  # The last `limit` items of a list that grew by both are the last `limit`
  # of what both appended; the held ones are cut back now and then, keeping
  # at least `limit`.
  defp combine({:append, key, a, count, limit}, {:append, key, b, more, limit}) do
    items = b ++ a
    count = count + more

    if limit != nil and count > 2 * limit + 64,
      do: {:ok, {:append, key, Enum.take(items, limit), limit, limit}},
      else: {:ok, {:append, key, items, count, limit}}
  end

  defp combine({:prepend, key, a, limit}, {:prepend, key, b, limit}),
    do: {:ok, {:prepend, key, keep_first(b ++ a, limit), limit}}

  # Two merges are one when every entry they share is a plain map in both
  # (merged field by field, as the client does) or is replaced by a value
  # that is no map at all. A struct may encode as a JSON object, which the
  # client merges into the entry: combining it here would replace instead.
  defp combine({:merge, key, a}, {:merge, key, b}) do
    combinable =
      Enum.all?(b, fn {entry, fields} ->
        not Map.has_key?(a, entry) or not is_map(fields) or
          (plain_map?(fields) and plain_map?(a[entry]))
      end)

    if combinable do
      {:ok, {:merge, key, Map.merge(a, b, fn _entry, old, new -> merge_fields(old, new) end)}}
    else
      :error
    end
  end

  defp combine(_previous, _op), do: :error

  defp merge_fields(old, new) do
    if plain_map?(old) and plain_map?(new) do
      # A field of `new` replaces the one of `old` with the same JSON name.
      names = MapSet.new(Map.keys(new), &string_key/1)

      old
      |> Map.reject(fn {field, _value} -> MapSet.member?(names, string_key(field)) end)
      |> Map.merge(new)
    else
      new
    end
  end

  defp keep_first(items, nil), do: items
  defp keep_first(items, limit), do: Enum.take(items, limit)

  defp to_payload(store, %{state: held, ops: ops}) do
    payload = %{store: store}
    state = Map.new(held, fn {_name, {key, value}} -> {key, value} end)
    ops = ops |> Enum.sort() |> Enum.map(fn {_number, op} -> wire_op(op) end)

    payload =
      if map_size(state) > 0 or ops == [], do: Map.put(payload, :state, state), else: payload

    if ops == [], do: payload, else: Map.put(payload, :ops, ops)
  end

  defp plain_map?(value), do: is_map(value) and not is_struct(value)

  defp string_key(key) when is_binary(key), do: key
  defp string_key(key) when is_atom(key), do: Atom.to_string(key)
  defp string_key(key) when is_integer(key), do: Integer.to_string(key)
  defp string_key(key), do: key

  # Socket state.

  defp component?(%Socket{assigns: assigns}),
    do: match?(%{myself: %Phoenix.LiveComponent.CID{}}, assigns)

  defp view_timing(%Socket{view: view}) when is_atom(view) and not is_nil(view) do
    if function_exported?(view, :__live_slice__, 0), do: Map.get(view.__live_slice__(), :coalesce)
  end

  defp view_timing(_socket), do: nil

  defp stores(socket), do: get_in(socket.private, [@private, :stores]) || %{}

  defp entry(socket, store) do
    Map.get(stores(socket), store, %{
      pending: nil,
      since: nil,
      pushed_at: nil,
      token: nil,
      timer: nil,
      leading: false
    })
  end

  defp put_entry(socket, store, entry) do
    state = Map.get(socket.private, @private, @state)
    LiveView.put_private(socket, @private, %{state | stores: Map.put(state.stores, store, entry)})
  end

  # The hooks see every message the LiveView handles, except calls and casts
  # and `handle_params/3` (see "The end of a callback").
  defp ensure_hook(socket) do
    case socket.private do
      %{@private => %{hooked: true}} ->
        socket

      private ->
        state = Map.get(private, @private, @state)

        socket
        |> LiveView.attach_hook(__MODULE__, :handle_info, &__MODULE__.handle_info/2)
        |> LiveView.attach_hook(__MODULE__, :handle_event, &__MODULE__.handle_event/3)
        |> LiveView.attach_hook(__MODULE__, :handle_async, &__MODULE__.handle_async/3)
        |> LiveView.put_private(@private, %{state | hooked: true})
    end
  end

  defp now, do: System.monotonic_time(:millisecond)
end
