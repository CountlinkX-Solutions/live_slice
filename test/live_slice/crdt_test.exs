defmodule LiveSlice.CRDTTest do
  use ExUnit.Case, async: true

  alias LiveSlice.CRDT
  alias LiveSlice.CRDT.Document
  alias LiveSlice.TestYjs

  # Every test gets its own server. `@tag crdt: [...]` adds options;
  # `@tag stored: %{name => update}` seeds the test persistence.
  setup context do
    server = Module.concat(__MODULE__, "Server#{System.unique_integer([:positive])}")

    persistence =
      {LiveSlice.TestPersistence,
       test: self(),
       stored: context[:stored] || %{},
       fail_load: context[:fail_load] || false,
       fail_save: context[:fail_save] || false,
       block_load: context[:block_load] || []}

    opts = Keyword.merge([name: server, persistence: persistence], context[:crdt] || [])
    start_supervised!({CRDT, opts})
    %{server: server}
  end

  # A process that subscribes to `doc_name` and forwards what it receives.
  defp subscriber(server, doc_name) do
    test = self()

    pid =
      spawn_link(fn ->
        {:ok, doc} = CRDT.document(server, doc_name)
        {:ok, _update, _sv, _generation} = Document.sync(doc, self(), <<0>>)
        send(test, {:subscribed, self()})

        Stream.repeatedly(fn ->
          receive(do: (message -> send(test, {:forwarded, self(), message})))
        end)
        |> Stream.run()
      end)

    assert_receive {:subscribed, ^pid}
    pid
  end

  defp wait_registered(server, doc_name) do
    case Registry.lookup(Module.concat(server, Registry), doc_name) do
      [_] -> :ok
      [] -> wait_registered(server, doc_name)
    end
  end

  # Waits until `name`'s mailbox holds a message: a call made while it is suspended.
  defp wait_queued(name) do
    case Process.info(Process.whereis(name), :message_queue_len) do
      {:message_queue_len, 0} -> wait_queued(name)
      {:message_queue_len, _} -> :ok
    end
  end

  # A process registered as `doc_name`'s document, still loading: on the
  # first caller that waits for its load, it runs `before_exit` and exits
  # with `reason` instead of answering.
  defp loading_process(server, doc_name, reason, before_exit \\ fn -> :ok end) do
    test = self()

    pid =
      spawn(fn ->
        {:ok, _owner} = Registry.register(Module.concat(server, Registry), doc_name, nil)
        send(test, {:registered, self()})

        receive do
          {Document, :await_load, _waiter} ->
            Registry.unregister(Module.concat(server, Registry), doc_name)
            before_exit.()
            exit(reason)
        end
      end)

    assert_receive {:registered, ^pid}
    pid
  end

  defp count_loaded_messages(count) do
    receive do
      {Document, :loaded, _pid, _result} -> count_loaded_messages(count + 1)
    after
      0 -> count
    end
  end

  describe "sync" do
    test "subscribes the caller and answers the update it lacks and the server's state vector", %{
      server: server
    } do
      :ok = CRDT.change(server, "d", :map, &Yex.Map.set(&1, "title", "Hello"))
      client = TestYjs.doc()
      {:ok, doc} = CRDT.document(server, "d")

      assert {:ok, update, server_sv, nil} =
               Document.sync(doc, self(), TestYjs.state_vector(client))

      :ok = Yex.apply_update(client, update)
      assert TestYjs.root_json(client) == %{"title" => "Hello"}
      assert server_sv == TestYjs.state_vector(client)
    end

    test "refuses a state vector it cannot read", %{server: server} do
      {:ok, doc} = CRDT.document(server, "d")
      assert {:error, :invalid_state_vector} = Document.sync(doc, self(), <<255, 255>>)
    end
  end

  describe "updates" do
    test "an update from one subscriber reaches the others, not itself", %{server: server} do
      other = subscriber(server, "d")
      {:ok, doc} = CRDT.document(server, "d")
      {:ok, _, _, _} = Document.sync(doc, self(), <<0>>)

      assert :ok = Document.apply_update(doc, self(), TestYjs.map_update("from", "me"))

      assert_receive {:forwarded, ^other, {CRDT, "d", {:update, update}}}
      assert TestYjs.json_of(update) == %{"from" => "me"}
      refute_receive {CRDT, "d", {:update, _}}, 50
    end

    test "a server change reaches every subscriber and get/3 reads it", %{server: server} do
      other = subscriber(server, "d")

      assert :ok = CRDT.change(server, "d", :map, &Yex.Map.set(&1, "count", 2))
      assert_receive {:forwarded, ^other, {CRDT, "d", {:update, update}}}
      assert TestYjs.json_of(update) == %{"count" => 2.0}
      assert CRDT.get(server, "d", :map) == {:ok, %{"count" => 2.0}}
    end

    test "a corrupt update is refused and the document keeps working", %{server: server} do
      {:ok, doc} = CRDT.document(server, "d")

      assert {:error, :invalid_update} = Document.apply_update(doc, self(), <<1, 2, 3, 250>>)
      assert :ok = Document.apply_update(doc, self(), TestYjs.map_update("ok", true))
      assert CRDT.get(server, "d", :map) == {:ok, %{"ok" => true}}
    end

    @tag crdt: [max_update_bytes: 16]
    test "an update over max_update_bytes is refused", %{server: server} do
      {:ok, doc} = CRDT.document(server, "d")
      large = TestYjs.map_update("text", String.duplicate("x", 50))

      assert {:error, :too_large} = Document.apply_update(doc, self(), large)
      assert CRDT.get(server, "d", :map) == {:ok, %{}}
    end

    @tag crdt: [max_document_bytes: 300]
    test "a document over max_document_bytes refuses further updates", %{server: server} do
      {:ok, doc} = CRDT.document(server, "d")

      results =
        for i <- 1..10 do
          Document.apply_update(
            doc,
            self(),
            TestYjs.map_update("k#{i}", String.duplicate("x", 40))
          )
        end

      assert :ok in results
      assert {:error, :document_too_large} in results
      {:ok, json} = CRDT.get(server, "d", :map)
      assert map_size(json) == Enum.count(results, &(&1 == :ok))
    end
  end

  describe "server-side access" do
    test "get/3 and change/4 take a shape of root types", %{server: server} do
      shape = [body: :text, items: :array]
      assert CRDT.get(server, "d", shape) == {:ok, %{"body" => "", "items" => []}}

      :ok =
        CRDT.change(server, "d", shape, fn %{body: body, items: items} ->
          Yex.Text.insert(body, 0, "Hi")
          Yex.Array.push(items, Yex.MapPrelim.from(%{"text" => "milk"}))
        end)

      assert CRDT.get(server, "d", shape) ==
               {:ok, %{"body" => "Hi", "items" => [%{"text" => "milk"}]}}
    end

    test "a change that raises returns an error and the document keeps working", %{server: server} do
      assert {:error, %RuntimeError{message: "boom"}} =
               CRDT.change(server, "d", :map, fn _root -> raise "boom" end)

      assert :ok = CRDT.change(server, "d", :map, &Yex.Map.set(&1, "after", true))
      assert CRDT.get(server, "d", :map) == {:ok, %{"after" => true}}
    end

    # A document busy for longer than the call timeout of 5 seconds (a save to
    # a slow persistence, say; here it is suspended) answers no call meanwhile.
    test "a call that the document does not answer in 5 seconds returns a timeout error, and may still run later",
         %{server: server} do
      :ok = CRDT.change(server, "d", :map, &Yex.Map.set(&1, "first", true))
      {:ok, doc} = CRDT.document(server, "d")
      :sys.suspend(doc)

      try do
        assert CRDT.change(server, "d", :map, &Yex.Map.set(&1, "late", true)) ==
                 {:error, :timeout}
      after
        :sys.resume(doc)
      end

      # The document ran the change once it was free again, and its late
      # reply (sent before the reply to get/3) never reached the caller.
      assert CRDT.get(server, "d", :map) == {:ok, %{"first" => true, "late" => true}}
      refute_received {[:alias | _ref], :ok}
    end

    test "rejects an unknown type", %{server: server} do
      assert_raise ArgumentError, ~r/type/, fn -> CRDT.get(server, "d", :xml) end
      assert_raise ArgumentError, ~r/type/, fn -> CRDT.get(server, "d", body: :rich) end
    end
  end

  describe "persistence" do
    @tag stored: %{"d" => TestYjs.map_update("stored", true)}
    test "loads the document on start", %{server: server} do
      assert CRDT.get(server, "d", :map) == {:ok, %{"stored" => true}}
      assert_received {:load, "d"}
    end

    @tag crdt: [save_delay: 30]
    test "saves the whole document once per burst of changes, after save_delay", %{server: server} do
      for i <- 1..3, do: :ok = CRDT.change(server, "d", :map, &Yex.Map.set(&1, "k#{i}", i))

      assert_receive {:saved, "d", snapshot, nil}, 500
      assert TestYjs.json_of(snapshot) == %{"k1" => 1.0, "k2" => 2.0, "k3" => 3.0}
      refute_receive {:saved, "d", _, _}, 100
    end

    @tag stored: %{"slow" => TestYjs.map_update("stored", true)}, block_load: ["slow"]
    test "a slow load holds the calls of its document only, which then see what it loaded", %{
      server: server
    } do
      slow = Task.async(fn -> CRDT.get(server, "slow", :map) end)
      assert_receive {:loading, "slow", loader}

      # Another document starts and answers while the first one is still loading.
      fast = Task.async(fn -> CRDT.get(server, "fast", :map) end)
      assert {:ok, {:ok, %{}}} = Task.yield(fast, 1_000)

      # A sync during the load waits for it and gets the stored content.
      [{doc, _}] = Registry.lookup(Module.concat(server, Registry), "slow")
      sync = Task.async(fn -> Document.sync(doc, self(), <<0>>) end)
      refute Task.yield(sync, 50)

      send(loader, :go)
      assert {:ok, %{"stored" => true}} = Task.await(slow)
      assert {:ok, update, _sv, nil} = Task.await(sync)
      assert TestYjs.json_of(update) == %{"stored" => true}
    end

    @tag stored: %{"slow" => TestYjs.map_update("stored", true)},
         block_load: ["slow"],
         crdt: [load_timeout: 100]
    test "a load that outlasts load_timeout is an error for the caller that started it and for later callers",
         %{server: server} do
      starter = Task.async(fn -> CRDT.get(server, "slow", :map) end)
      assert_receive {:loading, "slow", loader}

      # A caller that finds the document still loading waits load_timeout too, then gets an error, not an exit.
      started_at = System.monotonic_time(:millisecond)

      assert CRDT.change(server, "slow", :map, &Yex.Map.set(&1, "late", true)) ==
               {:error, :load_timeout}

      assert System.monotonic_time(:millisecond) - started_at < 1_000
      assert Task.await(starter) == {:error, :load_timeout}

      # Once loaded, the document answers, and the change that gave up was never applied.
      send(loader, :go)
      assert CRDT.get(server, "slow", :map) == {:ok, %{"stored" => true}}
    end

    # A load that ends as its caller gives up sends its result just after the
    # timeout; it must not reach the caller's mailbox, where a LiveView
    # without a catch-all handle_info/2 would crash on it. The moment is hit
    # only now and then, so it is tried many times with load times around the
    # timeout, by the caller that starts the document and by one that finds it
    # loading. The test can miss a regression in a run, never fail without one.
    @tag timeout: 60_000
    test "the result of a load that ends as its caller gives up never reaches the caller" do
      strays =
        for {sleep, timeout} <- [{3, 3}, {4, 3}, {3, 4}] do
          server = Module.concat(__MODULE__, "Race#{System.unique_integer([:positive])}")
          persistence = {LiveSlice.TestPersistence, test: self(), load_sleep: sleep}

          start_supervised!(
            {CRDT, name: server, persistence: persistence, load_timeout: timeout},
            id: server
          )

          for i <- 1..50 do
            CRDT.get(server, "started-#{i}", :map)

            name = "found-#{i}"
            spawn(fn -> CRDT.get(server, name, :map) end)
            wait_registered(server, name)
            CRDT.get(server, name, :map)
          end

          {sleep, timeout, count_loaded_messages(0)}
        end

      assert Enum.filter(strays, fn {_sleep, _timeout, count} -> count > 0 end) == []
    end

    @tag fail_load: true, block_load: ["slow"]
    test "a caller waiting for a load that fails gets the reason", %{server: server} do
      log =
        ExUnit.CaptureLog.capture_log(fn ->
          starter = Task.async(fn -> CRDT.get(server, "slow", :map) end)
          assert_receive {:loading, "slow", loader}

          waiter =
            Task.async(fn -> CRDT.change(server, "slow", :map, &Yex.Map.set(&1, "k", 1)) end)

          refute Task.yield(waiter, 50)

          send(loader, :go)
          assert Task.await(starter) == {:error, {:load_failed, :unreachable}}
          assert Task.await(waiter) == {:error, {:load_failed, :unreachable}}
        end)

      assert log =~ ~s(could not load "slow")
    end

    test "a caller whose start finds the document started by another one starts it again when that one stops before it is loaded",
         %{server: server} do
      # The supervisor waits, so that the caller looks the name up (nothing
      # there yet) before another process registers it; its start then finds
      # that process, which stops instead of telling it the document is loaded
      # (as one does when a delete held during its load runs).
      documents = Module.concat(server, Documents)
      :sys.suspend(documents)
      caller = Task.async(fn -> CRDT.get(server, "d", :map) end)
      wait_queued(documents)
      stopping = loading_process(server, "d", :normal)
      :sys.resume(documents)

      assert Task.await(caller) == {:ok, %{}}
      refute Process.alive?(stopping)
    end

    test "a document that stops before it is loaded twice in a row is a load_failed error", %{
      server: server
    } do
      documents = Module.concat(server, Documents)
      :sys.suspend(documents)
      caller = Task.async(fn -> CRDT.get(server, "d", :map) end)
      wait_queued(documents)
      # The second one registers as the first stops, so the start again finds it.
      loading_process(server, "d", :normal, fn -> loading_process(server, "d", :normal) end)
      :sys.resume(documents)

      assert Task.await(caller) == {:error, {:load_failed, :normal}}
    end

    test "a document that crashes while it loads is a load_failed error with the exit reason", %{
      server: server
    } do
      loading_process(server, "d", :boom)
      assert CRDT.get(server, "d", :map) == {:error, {:load_failed, :boom}}
    end

    @tag block_load: ["slow"]
    test "a document killed during its load is a load_failed error for every caller", %{
      server: server
    } do
      starter = Task.async(fn -> CRDT.get(server, "slow", :map) end)
      assert_receive {:loading, "slow", _loader}
      waiter = Task.async(fn -> CRDT.change(server, "slow", :map, &Yex.Map.set(&1, "k", 1)) end)
      refute Task.yield(waiter, 50)

      [{doc, _}] = Registry.lookup(Module.concat(server, Registry), "slow")
      Process.exit(doc, :kill)

      assert Task.await(starter) == {:error, {:load_failed, :killed}}
      assert Task.await(waiter) == {:error, {:load_failed, :killed}}
    end

    test "a stopped document whose name the registry has not removed yet is started again", %{
      server: server
    } do
      registry = Module.concat(server, Registry)
      {:ok, doc} = CRDT.document(server, "d")
      # The registry removes the name of a process that stopped a moment later,
      # in its partition process; keep it busy so the name stays.
      partition = Module.concat(registry, "PIDPartition0")
      :sys.suspend(partition)

      try do
        GenServer.stop(doc)
        assert [{^doc, _}] = Registry.lookup(registry, "d")

        assert CRDT.get(server, "d", :map) == {:ok, %{}}
        assert {:ok, started} = CRDT.document(server, "d")
        assert started != doc
      after
        :sys.resume(partition)
      end
    end

    @tag fail_load: true
    test "a document that cannot be loaded answers no call and saves nothing", %{server: server} do
      log =
        ExUnit.CaptureLog.capture_log(fn ->
          assert {:error, {:load_failed, :unreachable}} = CRDT.get(server, "d", :map)
          assert {:error, {:load_failed, :unreachable}} = CRDT.document(server, "d")

          assert {:error, {:load_failed, :unreachable}} =
                   CRDT.change(server, "d", :map, &Yex.Map.set(&1, "lost", true))
        end)

      assert log =~ ~s(could not load "d")
      refute_received {:saved, "d", _, _}
    end

    test "the default memory persistence keeps documents across their processes" do
      server = Module.concat(__MODULE__, "Memory#{System.unique_integer([:positive])}")
      start_supervised!({CRDT, name: server, idle_timeout: 20, save_delay: 5}, id: :memory)
      :ok = CRDT.change(server, "d", :map, &Yex.Map.set(&1, "kept", true))
      {:ok, doc} = CRDT.document(server, "d")
      ref = Process.monitor(doc)

      assert_receive {:DOWN, ^ref, :process, ^doc, :normal}, 500
      assert CRDT.get(server, "d", :map) == {:ok, %{"kept" => true}}
    end
  end

  describe "idle shutdown" do
    @tag crdt: [idle_timeout: 30, save_delay: 60_000]
    test "stops once no subscriber is left for idle_timeout, saving first", %{server: server} do
      other = subscriber(server, "d")
      :ok = CRDT.change(server, "d", :map, &Yex.Map.set(&1, "last", true))
      {:ok, doc} = CRDT.document(server, "d")
      ref = Process.monitor(doc)
      refute_receive {:DOWN, ^ref, _, _, _}, 80

      Process.unlink(other)
      Process.exit(other, :kill)
      assert_receive {:DOWN, ^ref, :process, ^doc, :normal}, 500
      assert_received {:saved, "d", snapshot, nil}
      assert TestYjs.json_of(snapshot) == %{"last" => true}
    end

    @tag crdt: [idle_timeout: 30]
    test "a document nobody subscribed to stops after idle_timeout", %{server: server} do
      {:ok, doc} = CRDT.document(server, "d")
      ref = Process.monitor(doc)
      assert_receive {:DOWN, ^ref, :process, ^doc, :normal}, 500
      refute_received {:saved, "d", _, _}
    end
  end

  # The state vector of a client document that holds something.
  defp client_sv(key \\ "mine") do
    client = TestYjs.doc()
    Yex.Map.set(Yex.Doc.get_map(client, "root"), key, true)
    TestYjs.state_vector(client)
  end

  describe "generations" do
    @tag stored: %{"d" => {TestYjs.map_update("kept", true), "5-aa"}}
    test "a client of the stored generation syncs as before", %{server: server} do
      {:ok, doc} = CRDT.document(server, "d")

      assert {:ok, update, _sv, "5-aa"} = Document.sync(doc, self(), client_sv(), "5-aa")
      assert TestYjs.json_of(update) == %{"kept" => true}
    end

    @tag stored: %{"d" => {TestYjs.map_update("kept", true), "5-aa"}}
    test "a client holding content of another generation is told to reset, and not subscribed",
         %{server: server} do
      {:ok, doc} = CRDT.document(server, "d")

      for generation <- [nil, "4-ff", "6-bb"] do
        assert {:reset, "5-aa", nil} = Document.sync(doc, self(), client_sv(), generation)
      end

      :ok = CRDT.change(server, "d", :map, &Yex.Map.set(&1, "after", true))
      refute_receive {CRDT, "d", _}, 50
    end

    @tag stored: %{"d" => {TestYjs.map_update("kept", true), "5-aa"}}
    test "a client that holds nothing takes the server's generation instead", %{server: server} do
      {:ok, doc} = CRDT.document(server, "d")

      assert {:ok, update, _sv, "5-aa"} = Document.sync(doc, self(), <<0>>, "4-ff")
      assert TestYjs.json_of(update) == %{"kept" => true}
    end

    @tag stored: %{"d" => TestYjs.map_update("legacy", true)}
    test "a stored document without a generation merges every copy", %{server: server} do
      {:ok, doc} = CRDT.document(server, "d")

      for generation <- [nil, "5-aa"] do
        assert {:ok, update, _sv, nil} = Document.sync(doc, self(), client_sv(), generation)
        assert TestYjs.json_of(update) == %{"legacy" => true}
      end
    end

    @tag crdt: [save_delay: 10]
    test "a server with no record restores every copy, whatever its generation, and takes none",
         %{server: server} do
      {:ok, doc} = CRDT.document(server, "d")
      client = TestYjs.doc()
      Yex.Map.set(Yex.Doc.get_map(client, "root"), "restored", true)

      assert {:ok, _update, server_sv, nil} =
               Document.sync(doc, self(), TestYjs.state_vector(client), "7-cc")

      {:ok, missing} = Yex.encode_state_as_update(client, server_sv)
      assert :ok = Document.apply_update(doc, self(), missing, :document)
      assert_receive {:saved, "d", snapshot, nil}, 500
      assert TestYjs.json_of(snapshot) == %{"restored" => true}

      for generation <- [nil, "6-aa", "12-dd"] do
        assert {:ok, _, _, nil} = Document.sync(doc, self(), client_sv(), generation)
      end
    end
  end

  describe "delete/2" do
    @tag crdt: [save_delay: 60_000]
    test "empties the document under a new generation, saved at once, and tells its subscribers",
         %{server: server} do
      other = subscriber(server, "d")
      :ok = CRDT.change(server, "d", :map, &Yex.Map.set(&1, "secret", true))
      {:ok, doc} = CRDT.document(server, "d")
      ref = Process.monitor(doc)

      assert {:ok, generation} = CRDT.delete(server, "d")
      assert_received {:saved, "d", snapshot, ^generation}
      assert TestYjs.json_of(snapshot) == %{}
      assert generation =~ ~r/^\d+-[0-9a-f]{12}$/
      assert_receive {:forwarded, ^other, {CRDT, "d", {:reset, ^generation, nil}}}
      assert_receive {:DOWN, ^ref, :process, ^doc, :normal}
      # The deleted content is never saved afterwards.
      refute_received {:saved, "d", _, _}

      # The next process loads the new generation: a client that still holds
      # the old content is told to reset.
      assert CRDT.get(server, "d", :map) == {:ok, %{}}
      {:ok, again} = CRDT.document(server, "d")
      assert {:reset, ^generation, nil} = Document.sync(again, self(), client_sv("secret"), nil)
    end

    @tag crdt: [save_delay: 60_000]
    test "delete/3 returns the new generation, and its metadata travels and is stored with it",
         %{server: server} do
      other = subscriber(server, "d")
      :ok = CRDT.change(server, "d", :map, &Yex.Map.set(&1, "secret", true))

      assert {:ok, generation} = CRDT.delete(server, "d", meta: %{by: "Ana", at: 1_700_000_000})
      assert generation =~ ~r/^\d+-[0-9a-f]{12}$/
      meta = %{"by" => "Ana", "at" => 1_700_000_000}
      assert_received {:saved, "d", _snapshot, ^generation}
      assert_receive {:forwarded, ^other, {CRDT, "d", {:reset, ^generation, ^meta}}}

      # A client that comes back later is told who deleted it too, from the
      # stored record (a new document process).
      {:ok, again} = CRDT.document(server, "d")
      assert {:reset, ^generation, ^meta} = Document.sync(again, self(), client_sv("secret"), nil)

      # Without metadata the generation is returned all the same.
      assert {:ok, next} = CRDT.delete(server, "d", [])
      assert next != generation
      {:ok, third} = CRDT.document(server, "d")
      assert {:reset, ^next, nil} = Document.sync(third, self(), client_sv("secret"), nil)
    end

    test "delete/3 takes only a small JSON object as metadata", %{server: server} do
      for meta <- [[1], "who", %{pid: self()}, %{text: String.duplicate("x", 5_000)}] do
        assert_raise ArgumentError, ~r/meta/, fn -> CRDT.delete(server, "d", meta: meta) end
      end

      assert_raise ArgumentError, ~r/unknown option/, fn -> CRDT.delete(server, "d", by: "x") end
    end

    test "a persistence without save/5 keeps the generation; the metadata reaches live clients only" do
      server = Module.concat(__MODULE__, "NoMeta#{System.unique_integer([:positive])}")
      persistence = {LiveSlice.TestGenerationPersistence, test: self()}
      start_supervised!({CRDT, name: server, persistence: persistence}, id: :no_meta)
      other = subscriber(server, "d")
      :ok = CRDT.change(server, "d", :map, &Yex.Map.set(&1, "secret", true))

      assert {:ok, generation} = CRDT.delete(server, "d", meta: %{"by" => "Ana"})
      assert_receive {:saved4, "d", _snapshot, ^generation}
      assert_receive {:forwarded, ^other, {CRDT, "d", {:reset, ^generation, %{"by" => "Ana"}}}}

      {:ok, again} = CRDT.document(server, "d")
      assert {:reset, ^generation, nil} = Document.sync(again, self(), client_sv("secret"), nil)
    end

    test "each delete makes a newer generation", %{server: server} do
      {:ok, first} = CRDT.delete(server, "d")
      assert_received {:saved, "d", _, ^first}
      {:ok, second} = CRDT.delete(server, "d")
      assert_received {:saved, "d", _, ^second}

      assert first != second
      assert elem(Integer.parse(second), 0) > elem(Integer.parse(first), 0)
    end

    @tag fail_save: true, crdt: [save_delay: 60_000]
    test "a delete that cannot be saved changes nothing", %{server: server} do
      other = subscriber(server, "d")
      :ok = CRDT.change(server, "d", :map, &Yex.Map.set(&1, "kept", true))

      log =
        ExUnit.CaptureLog.capture_log(fn ->
          assert {:error, {:save_failed, :disk_full}} = CRDT.delete(server, "d")
        end)

      assert log =~ ~s(could not delete "d")
      assert CRDT.get(server, "d", :map) == {:ok, %{"kept" => true}}
      refute_receive {:forwarded, ^other, {CRDT, "d", {:reset, _, _}}}, 50

      # Stopping saves the changed document, which fails here too.
      ExUnit.CaptureLog.capture_log(fn -> stop_supervised!(server) end)
    end

    @tag stored: %{"slow" => {TestYjs.map_update("old", true), nil}}, block_load: ["slow"]
    test "a delete that arrives during the load is answered once loaded", %{server: server} do
      slow = Task.async(fn -> CRDT.document(server, "slow") end)
      assert_receive {:loading, "slow", loader}

      deleting = Task.async(fn -> CRDT.delete(server, "slow") end)
      refute Task.yield(deleting, 50)

      send(loader, :go)
      assert {:ok, _pid} = Task.await(slow)
      assert {:ok, _generation} = Task.await(deleting)

      # The next process loads the empty document (its load blocks as well).
      getting = Task.async(fn -> CRDT.get(server, "slow", :map) end)
      assert_receive {:loading, "slow", loader}
      send(loader, :go)
      assert Task.await(getting) == {:ok, %{}}
    end

    test "the default memory persistence remembers a delete across processes" do
      server = Module.concat(__MODULE__, "MemoryDelete#{System.unique_integer([:positive])}")
      start_supervised!({CRDT, name: server, save_delay: 5}, id: :memory_delete)
      :ok = CRDT.change(server, "d", :map, &Yex.Map.set(&1, "gone", true))

      assert {:ok, generation} = CRDT.delete(server, "d")
      {:ok, doc} = CRDT.document(server, "d")
      assert {:reset, ^generation, nil} = Document.sync(doc, self(), client_sv("gone"), nil)
      assert CRDT.get(server, "d", :map) == {:ok, %{}}
    end

    test "a persistence that keeps no generation still works, and delete/2 is refused" do
      server = Module.concat(__MODULE__, "Legacy#{System.unique_integer([:positive])}")
      persistence = {LiveSlice.TestLegacyPersistence, test: self()}

      start_supervised!({CRDT, name: server, save_delay: 5, persistence: persistence},
        id: :legacy
      )

      :ok = CRDT.change(server, "d", :map, &Yex.Map.set(&1, "kept", true))
      assert_receive {:saved_legacy, "d", snapshot}, 500
      assert TestYjs.json_of(snapshot) == %{"kept" => true}

      assert CRDT.delete(server, "d") == {:error, :generations_not_supported}
      assert CRDT.get(server, "d", :map) == {:ok, %{"kept" => true}}
    end
  end

  describe "compatibility" do
    test "delete/2 with options deletes on the default server" do
      start_supervised!({CRDT, save_delay: 5}, id: :default_server)
      :ok = CRDT.change("compat:d", :map, &Yex.Map.set(&1, "gone", true))

      assert {:ok, generation} = CRDT.delete("compat:d", meta: %{by: "Ana"})
      assert is_binary(generation)
      assert CRDT.get("compat:d", :map) == {:ok, %{}}
    end

    test "MemoryPersistence.save/4 is still there for persistences that wrap it" do
      table = CRDT.MemoryPersistence.init([])
      assert :ok = CRDT.MemoryPersistence.save("d", "snapshot", "g1", table)
      assert CRDT.MemoryPersistence.load("d", table) == {:ok, "snapshot", "g1", nil}

      server = Module.concat(__MODULE__, "Wrapping#{System.unique_integer([:positive])}")
      persistence = {LiveSlice.TestWrappingPersistence, []}
      start_supervised!({CRDT, name: server, save_delay: 5, persistence: persistence}, id: :wrap)
      :ok = CRDT.change(server, "d", :map, &Yex.Map.set(&1, "k", 1))
      assert {:ok, _generation} = CRDT.delete(server, "d", [])
      assert CRDT.get(server, "d", :map) == {:ok, %{}}
    end
  end

  describe "configuration" do
    test "rejects unknown or invalid options" do
      for opts <- [
            [unknown: true],
            [idle_timeout: -1],
            [save_delay: :soon],
            [max_update_bytes: 0],
            [max_document_bytes: "10"],
            [rate_limit: {0, 1000}],
            [load_timeout: 0],
            [persistence: "memory"]
          ] do
        assert_raise ArgumentError, fn -> CRDT.child_spec(opts) end
      end
    end
  end
end
