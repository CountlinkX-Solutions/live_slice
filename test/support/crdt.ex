defmodule LiveSlice.TestPersistence do
  @moduledoc false
  # Reports every call to the test process given as `:test`, and keeps
  # documents in an ETS table, seeded with what `:stored` holds by document
  # name: a snapshot (a record of a persistence that keeps no generation) or
  # `{snapshot, generation}`. `fail_load: true` makes loads fail and
  # `fail_save: true` saves. The load of a name listed in `:block_load` sends
  # `{:loading, name, pid}` and waits for `:go` (5 seconds at most);
  # `load_sleep: ms` makes every load take that long.
  @behaviour LiveSlice.CRDT.Persistence

  @impl true
  def init(opts) do
    table = :ets.new(__MODULE__, [:set, :public])
    for {name, value} <- opts[:stored] || %{}, do: :ets.insert(table, {name, value})
    opts |> Map.new() |> Map.put(:table, table)
  end

  @impl true
  def load(doc_name, %{test: test, table: table} = opts) do
    send(test, {:load, doc_name})
    if opts[:load_sleep], do: Process.sleep(opts[:load_sleep])

    if doc_name in (opts[:block_load] || []) do
      send(test, {:loading, doc_name, self()})

      receive do
        :go -> :ok
      after
        5_000 -> :ok
      end
    end

    case {opts[:fail_load], :ets.lookup(table, doc_name)} do
      {true, _} -> {:error, :unreachable}
      {_, [{^doc_name, {snapshot, generation, meta}}]} -> {:ok, snapshot, generation, meta}
      {_, [{^doc_name, {snapshot, generation}}]} -> {:ok, snapshot, generation}
      {_, [{^doc_name, snapshot}]} -> {:ok, snapshot}
      {_, []} -> {:ok, nil}
    end
  end

  # Keeps the metadata of the last delete with the generation (save/5).
  @impl true
  def save(doc_name, snapshot, generation, meta, %{test: test, table: table} = opts) do
    send(test, {:saved, doc_name, snapshot, generation})

    if opts[:fail_save] do
      {:error, :disk_full}
    else
      :ets.insert(table, {doc_name, {snapshot, generation, meta}})
      :ok
    end
  end
end

defmodule LiveSlice.TestGenerationPersistence do
  @moduledoc false
  # A persistence that keeps generations (`save/4`) but not the metadata of
  # a delete. Reports saves to the test process as `{:saved4, ...}`.
  @behaviour LiveSlice.CRDT.Persistence

  @impl true
  def init(opts), do: opts |> Map.new() |> Map.put(:table, :ets.new(__MODULE__, [:public]))

  @impl true
  def load(doc_name, %{table: table}) do
    case :ets.lookup(table, doc_name) do
      [{^doc_name, snapshot, generation}] -> {:ok, snapshot, generation}
      [] -> {:ok, nil}
    end
  end

  @impl true
  def save(doc_name, snapshot, generation, %{test: test, table: table}) do
    send(test, {:saved4, doc_name, snapshot, generation})
    :ets.insert(table, {doc_name, snapshot, generation})
    :ok
  end
end

defmodule LiveSlice.TestLegacyPersistence do
  @moduledoc false
  # A persistence written before generations: `save/3` only, and `load/2`
  # returns a snapshot alone. Reports saves to the test process.
  @behaviour LiveSlice.CRDT.Persistence

  @impl true
  def init(opts), do: Map.new(opts)

  @impl true
  def load(_doc_name, _opts), do: {:ok, nil}

  @impl true
  def save(doc_name, snapshot, %{test: test}) do
    send(test, {:saved_legacy, doc_name, snapshot})
    :ok
  end
end

defmodule LiveSlice.TestYjs do
  @moduledoc false
  # A client's document, as Yjs in the browser holds it, for tests.

  def doc, do: Yex.Doc.with_options(%Yex.Doc.Options{offset_kind: :utf16})

  # An update that sets `key` to `value` in the "root" map, from a new client.
  def map_update(key, value) do
    doc = doc()
    Yex.Map.set(Yex.Doc.get_map(doc, "root"), key, value)
    {:ok, update} = Yex.encode_state_as_update(doc)
    update
  end

  def state_vector(doc) do
    {:ok, sv} = Yex.encode_state_vector(doc)
    sv
  end

  def root_json(doc), do: Yex.Map.to_json(Yex.Doc.get_map(doc, "root"))

  # The document that `updates` build, as the "root" map's JSON.
  def json_of(updates) do
    doc = doc()
    for update <- List.wrap(updates), do: :ok = Yex.apply_update(doc, update)
    root_json(doc)
  end
end

defmodule LiveSlice.TestWrappingPersistence do
  @moduledoc false
  # A persistence written against the 4-arity save of MemoryPersistence.
  @behaviour LiveSlice.CRDT.Persistence

  @impl true
  def init(opts), do: LiveSlice.CRDT.MemoryPersistence.init(opts)

  @impl true
  def load(doc_name, table), do: LiveSlice.CRDT.MemoryPersistence.load(doc_name, table)

  @impl true
  def save(doc_name, snapshot, generation, table),
    do: apply(LiveSlice.CRDT.MemoryPersistence, :save, [doc_name, snapshot, generation, table])
end
