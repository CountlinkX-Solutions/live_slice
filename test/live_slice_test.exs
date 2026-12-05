defmodule LiveSliceTest do
  use ExUnit.Case, async: true

  import ExUnit.CaptureLog
  import Phoenix.ConnTest
  import Phoenix.LiveViewTest

  alias LiveSlice.TestLive

  @endpoint LiveSlice.TestEndpoint

  defp mount_map do
    {:ok, view, _html} = live_isolated(build_conn(), TestLive.Map)
    view
  end

  defp text(view, id) do
    view |> element("##{id}") |> render() |> LazyHTML.from_fragment() |> LazyHTML.text()
  end

  defp mirror(view, payload), do: render_hook(view, "live_slice:mirror", payload)

  describe "mirror events" do
    test "route a declared key to handle_store/3 with the key as an atom" do
      view = mount_map()

      mirror(view, %{"store" => "map", "key" => "viewport", "value" => %{"zoom" => 4}})

      assert text(view, "viewport") == ~s(%{"zoom" => 4})
      assert text(view, "store-calls") == "1"
    end

    test "accept keys declared without options" do
      view = mount_map()

      mirror(view, %{"store" => "map", "key" => "selected_id", "value" => 7})

      assert text(view, "selected") == "7"
    end

    test "treat a missing value as nil, since JSON drops undefined values" do
      view = mount_map()
      mirror(view, %{"store" => "map", "key" => "selected_id", "value" => 7})

      mirror(view, %{"store" => "map", "key" => "selected_id"})

      assert text(view, "selected") == "nil"
    end

    test "coexist with the LiveView's own handle_event/3 clauses" do
      view = mount_map()

      render_click(view, "click", %{})
      mirror(view, %{"store" => "map", "key" => "selected_id", "value" => 1})
      render_click(view, "click", %{})

      assert text(view, "clicks") == "2"
      assert text(view, "selected") == "1"
    end

    test "ignore an undeclared key without creating an atom for it" do
      view = mount_map()
      key = "live_slice_never_an_atom_#{System.unique_integer([:positive])}"

      mirror(view, %{"store" => "map", "key" => key, "value" => 1})

      assert text(view, "store-calls") == "0"
      assert_raise ArgumentError, fn -> String.to_existing_atom(key) end
    end

    test "ignore an event addressed to another store" do
      view = mount_map()

      mirror(view, %{"store" => "table", "key" => "selected_id", "value" => 1})

      assert text(view, "store-calls") == "0"
    end

    test "ignore malformed payloads" do
      view = mount_map()

      mirror(view, %{"store" => "map"})
      mirror(view, %{"key" => "selected_id", "value" => 1})
      mirror(view, %{"store" => "map", "key" => 1, "value" => 1})

      assert text(view, "store-calls") == "0"
    end

    @tag :capture_log
    test "fail loudly when handle_store/3 does not return {:noreply, socket}" do
      Process.flag(:trap_exit, true)
      {:ok, view, _html} = live_isolated(build_conn(), TestLive.BadReturn)

      {{exception, _stacktrace}, _} =
        catch_exit(mirror(view, %{"store" => "map", "key" => "selected_id", "value" => 1}))

      assert %ArgumentError{message: message} = exception
      assert message =~ "handle_store/3"
      assert message =~ "{:noreply, socket}"
    end
  end

  describe "action events" do
    defp mount_cart(view \\ TestLive.Cart) do
      {:ok, view, _html} = live_isolated(build_conn(), view)
      view
    end

    defp action(view, name, args, id \\ "mutation-1") do
      render_hook(view, "live_slice:action", %{
        "store" => "cart",
        "action" => name,
        "args" => args,
        "id" => id
      })
    end

    defp edit(view, text, id, base, attempt \\ 1) do
      render_hook(view, "live_slice:action", %{
        "store" => "note",
        "action" => "edit",
        "args" => [text],
        "id" => id,
        "attempt" => attempt,
        "base" => base
      })
    end

    test "call handle_action/4 with the action as an atom, the args and the mutation id" do
      view = mount_cart()

      action(view, "add_item", ["tea"], "f4b0c7d2")

      assert_reply(view, reply)
      assert reply == %{ok: true}
      assert text(view, "items") == "tea"
      assert text(view, "last-meta") == ~s(%{id: "f4b0c7d2"})
    end

    test "pass the attempt number the client sent in meta" do
      view = mount_cart()

      render_hook(view, "live_slice:action", %{
        "store" => "cart",
        "action" => "add_item",
        "args" => ["tea"],
        "id" => "f4b0c7d2",
        "attempt" => 2
      })

      assert_reply(view, %{ok: true})
      {meta, []} = view |> text("last-meta") |> Code.eval_string()
      assert meta == %{id: "f4b0c7d2", attempt: 2}
    end

    test "pass the base the client sent in meta, and leave it out when it sent none" do
      view = mount_cart()

      for base <- [%{"version" => 3}, 7, nil] do
        render_hook(view, "live_slice:action", %{
          "store" => "cart",
          "action" => "add_item",
          "args" => ["tea"],
          "id" => "f4b0c7d2",
          "base" => base
        })

        assert_reply(view, %{ok: true})
        {meta, []} = view |> text("last-meta") |> Code.eval_string()
        assert meta == %{id: "f4b0c7d2", base: base}
      end

      action(view, "add_item", ["tea"], "e1")
      assert_reply(view, %{ok: true})
      {meta, []} = view |> text("last-meta") |> Code.eval_string()
      assert meta == %{id: "e1"}
    end

    test "reply to a conflict with the server's state and its reason" do
      {:ok, view, _html} = live_isolated(build_conn(), TestLive.Versioned)

      edit(view, "Hello", "m1", 0)

      assert_reply(view, reply)

      assert reply == %{
               ok: false,
               conflict: true,
               reason: "stale",
               state: %{note: %{text: "", version: 1}}
             }

      assert text(view, "note") == "@1"
    end

    test "reply to a conflict without a reason with the reason \"conflict\"" do
      {:ok, view, _html} = live_isolated(build_conn(), TestLive.Versioned)

      render_hook(view, "live_slice:action", %{
        "store" => "note",
        "action" => "always_stale",
        "args" => [],
        "id" => "m1"
      })

      assert_reply(view, reply)

      assert reply == %{
               ok: false,
               conflict: true,
               reason: "conflict",
               state: %{note: %{text: "", version: 1}}
             }
    end

    test "a retried call that the handler already applied is answered as the first time, not as a conflict" do
      {:ok, view, _html} = live_isolated(build_conn(), TestLive.Versioned)

      edit(view, "Hello", "m1", 1)
      assert_reply(view, %{ok: true, state: %{note: %{text: "Hello", version: 2}}})

      # The reply was lost: the client sends the call again, with the same base.
      edit(view, "Hello", "m1", 1, 2)
      assert_reply(view, %{ok: true, state: %{note: %{text: "Hello", version: 2}}})

      # Another call based on the same, now stale, version conflicts.
      edit(view, "Hi", "m2", 1)
      assert_reply(view, %{ok: false, conflict: true, state: %{note: %{version: 2}}})
      assert text(view, "note") == "Hello@2"
    end

    test "reject an attempt that is not a positive integer" do
      view = mount_cart()

      for attempt <- [0, -1, 1.5, "2", nil] do
        render_hook(view, "live_slice:action", %{
          "store" => "cart",
          "action" => "add_item",
          "args" => ["tea"],
          "id" => "m",
          "attempt" => attempt
        })

        assert_reply(view, %{ok: false, reason: "invalid_payload"})
      end

      assert text(view, "items") == ""
    end

    test "reply with the state returned by handle_action/4" do
      view = mount_cart()
      action(view, "add_item", ["tea"])
      assert_reply(view, %{ok: true})

      action(view, "remove_item", ["tea"], "mutation-2")

      assert_reply(view, %{ok: true, state: %{items: [], count: 0}})
      assert text(view, "items") == ""
    end

    test "reply ok: false with the reason of an error, keeping the socket changes" do
      view = mount_cart()

      action(view, "remove_item", ["milk"])

      assert_reply(view, %{ok: false, reason: %{code: "not_in_cart", sku: "milk"}})
      assert text(view, "refusals") == "1"
    end

    test "reject an undeclared action without creating an atom for it" do
      view = mount_cart()
      name = "live_slice_never_an_atom_#{System.unique_integer([:positive])}"

      action(view, name, [])

      assert_reply(view, %{ok: false, reason: "unknown_action"})
      assert_raise ArgumentError, fn -> String.to_existing_atom(name) end
    end

    test "reject every action in a LiveView that declares none" do
      view = mount_map()

      render_hook(view, "live_slice:action", %{
        "store" => "map",
        "action" => "select",
        "args" => [],
        "id" => "mutation-1"
      })

      assert_reply(view, %{ok: false, reason: "unknown_action"})
    end

    test "reject an action addressed to another store" do
      view = mount_cart()

      render_hook(view, "live_slice:action", %{
        "store" => "wishlist",
        "action" => "add_item",
        "args" => ["tea"],
        "id" => "mutation-1"
      })

      assert_reply(view, %{ok: false, reason: "unknown_store"})
      assert text(view, "items") == ""
    end

    test "reject malformed payloads, so a client waiting for a reply always gets one" do
      view = mount_cart()
      valid = %{"store" => "cart", "action" => "add_item", "args" => ["tea"], "id" => "m"}

      for payload <- [
            Map.delete(valid, "store"),
            Map.delete(valid, "args"),
            Map.delete(valid, "id"),
            %{valid | "args" => "tea"},
            %{valid | "action" => 1},
            %{valid | "id" => ""},
            %{valid | "id" => 1}
          ] do
        render_hook(view, "live_slice:action", payload)
        assert_reply(view, %{ok: false, reason: "invalid_payload"})
      end

      assert text(view, "items") == ""
    end

    test "accept without state a call whose state is a struct, keeping its effect, and log it" do
      view = mount_cart(TestLive.Unencodable)

      log =
        capture_log(fn ->
          action(view, "struct_state", [])
          assert_reply(view, reply)
          assert reply == %{ok: true}
        end)

      assert text(view, "calls") == "1"
      assert log =~ "LiveSlice.TestLive.Unencodable"
      assert log =~ ":struct_state"
    end

    test "accept without state a call whose state cannot be encoded as JSON" do
      view = mount_cart(TestLive.Unencodable)

      log =
        capture_log(fn ->
          action(view, "pid_state", [])
          assert_reply(view, reply)
          assert reply == %{ok: true}
        end)

      assert text(view, "calls") == "1"
      assert log =~ ":pid_state"
    end

    test "refuse with invalid_reason a call whose reason cannot be encoded as JSON" do
      view = mount_cart(TestLive.Unencodable)

      log =
        capture_log(fn ->
          action(view, "tuple_reason", [])
          assert_reply(view, %{ok: false, reason: "invalid_reason"})
        end)

      assert text(view, "calls") == "1"
      assert log =~ ":tuple_reason"
    end

    @tag :capture_log
    test "fail loudly when handle_action/4 returns something else" do
      Process.flag(:trap_exit, true)
      view = mount_cart(TestLive.BadAction)

      {{exception, _stacktrace}, _} = catch_exit(action(view, "bad_return", []))

      assert %ArgumentError{message: message} = exception
      assert message =~ "handle_action/4"
      assert message =~ "{:error, reason, socket}"
      assert message =~ "{:conflict, state, socket}"
    end

    @tag :capture_log
    test "let a raising handle_action/4 crash the LiveView" do
      Process.flag(:trap_exit, true)
      view = mount_cart(TestLive.BadAction)

      {{exception, _stacktrace}, _} = catch_exit(action(view, "explode", []))

      assert %RuntimeError{message: "handle_action exploded"} = exception
    end
  end

  describe "action replies" do
    # LiveViewTest does not encode replies as JSON, but the channel does, so
    # the reply is checked here as the client would receive it.
    defp encoded_reply(result) do
      {reply, _socket} = LiveSlice.__action_reply__(TestLive.Cart, :add_item, result)
      reply |> Jason.encode!() |> Jason.decode!()
    end

    test "carry an encodable state or reason as given" do
      socket = %Phoenix.LiveView.Socket{}

      assert encoded_reply({:ok, socket}) == %{"ok" => true}

      assert encoded_reply({:ok, %{items: ["tea"]}, socket}) == %{
               "ok" => true,
               "state" => %{"items" => ["tea"]}
             }

      assert encoded_reply({:error, %{code: "x"}, socket}) == %{
               "ok" => false,
               "reason" => %{"code" => "x"}
             }

      assert encoded_reply({:error, ~D[2026-11-30], socket}) == %{
               "ok" => false,
               "reason" => "2026-11-30"
             }
    end

    @tag :capture_log
    test "leave out a state that is a struct or cannot be encoded, and replace such a reason" do
      socket = %Phoenix.LiveView.Socket{}

      for state <- [
            ~D[2026-11-30],
            %{owner: self()},
            %{tuple: {1, 2}},
            %{nested: %{ref: make_ref()}}
          ] do
        assert encoded_reply({:ok, state, socket}) == %{"ok" => true}
      end

      for reason <- [{:invalid, "title"}, self(), %{at: {1, 2}}, URI.parse("https://example.com")] do
        assert encoded_reply({:error, reason, socket}) == %{
                 "ok" => false,
                 "reason" => "invalid_reason"
               }
      end
    end

    test "carry a conflict with the server's state and its reason, \"conflict\" by default" do
      socket = %Phoenix.LiveView.Socket{}

      assert encoded_reply({:conflict, %{note: %{version: 2}}, socket}) == %{
               "ok" => false,
               "conflict" => true,
               "reason" => "conflict",
               "state" => %{"note" => %{"version" => 2}}
             }

      assert encoded_reply({:conflict, %{note: %{version: 2}}, %{code: "stale"}, socket}) == %{
               "ok" => false,
               "conflict" => true,
               "reason" => %{"code" => "stale"},
               "state" => %{"note" => %{"version" => 2}}
             }
    end

    test "leave out a conflict state that is a struct or cannot be encoded, and replace such a reason" do
      socket = %Phoenix.LiveView.Socket{}

      log =
        capture_log(fn ->
          for state <- [~D[2026-11-30], %{owner: self()}] do
            assert encoded_reply({:conflict, state, socket}) == %{
                     "ok" => false,
                     "conflict" => true,
                     "reason" => "conflict"
                   }
          end

          assert encoded_reply({:conflict, %{a: 1}, {:stale, 1}, socket}) == %{
                   "ok" => false,
                   "conflict" => true,
                   "reason" => "invalid_reason",
                   "state" => %{"a" => 1}
                 }
        end)

      assert log =~ ":add_item"
    end

    test "keep the socket the handler returned in every case" do
      socket = %Phoenix.LiveView.Socket{assigns: %{__changed__: %{}, marker: 1}}

      for result <- [
            {:ok, socket},
            {:ok, %{a: self()}, socket},
            {:error, self(), socket},
            {:conflict, %{a: self()}, socket},
            {:conflict, %{}, self(), socket}
          ] do
        {_reply, returned} =
          ExUnit.CaptureLog.with_log(fn ->
            LiveSlice.__action_reply__(TestLive.Cart, :add_item, result)
          end)
          |> elem(0)

        assert returned == socket
      end
    end
  end

  describe "patch/3" do
    test "pushes the state for the store as live_slice:patch" do
      view = mount_map()

      render_click(view, "select", %{"id" => 3})

      assert_push_event(view, "live_slice:patch", %{store: "map", state: %{selected_id: 3}})
    end

    test "accepts the store name as a string" do
      socket = %Phoenix.LiveView.Socket{}

      assert LiveSlice.patch(socket, "map", %{a: 1}) ==
               LiveSlice.patch(socket, :map, %{a: 1})
    end
  end

  describe "invalidate/4" do
    test "pushes the store, key and URL as live_slice:invalidate" do
      view = mount_map()

      render_click(view, "reload", %{"version" => "2"})

      assert_push_event(view, "live_slice:invalidate", %{
        store: "map",
        key: "features",
        url: "/features?v=2"
      })
    end

    test "requires a URL" do
      assert_raise ArgumentError, ~r/:url/, fn ->
        LiveSlice.invalidate(%Phoenix.LiveView.Socket{}, :map, :features, [])
      end
    end
  end

  describe "bridge/1" do
    defp bridge_attrs(html) do
      node = LazyHTML.from_fragment(html)

      for name <- ~w(id phx-hook data-store data-mirror data-actions), into: %{} do
        {name, node |> LazyHTML.attribute(name) |> List.first()}
      end
    end

    test "renders the hook element from the LiveView's use LiveSlice options" do
      html = render_component(&LiveSlice.bridge/1, id: "map-store", module: TestLive.Map)
      attrs = bridge_attrs(html)

      assert attrs["id"] == "map-store"
      assert attrs["phx-hook"] == "LiveSlice"
      assert attrs["data-store"] == "map"

      assert Jason.decode!(attrs["data-mirror"]) == %{
               "selected_id" => %{},
               "viewport" => %{"debounce" => 300}
             }
    end

    test "marks the element of a LiveView that declares server actions, so its bridge sends them" do
      attrs =
        render_component(&LiveSlice.bridge/1, id: "cart-store", module: TestLive.Cart)
        |> bridge_attrs()

      assert attrs["data-store"] == "cart"
      assert attrs["data-actions"] == ""
    end

    test "does not mark the element of a LiveView without server actions" do
      attrs =
        render_component(&LiveSlice.bridge/1, id: "map-store", module: TestLive.Map)
        |> bridge_attrs()

      assert attrs["data-actions"] == nil
    end

    test "renders a store without mirror or server actions when only a store is given" do
      attrs = render_component(&LiveSlice.bridge/1, id: "s", store: "selection") |> bridge_attrs()

      assert attrs["data-store"] == "selection"
      assert Jason.decode!(attrs["data-mirror"]) == %{}
      assert attrs["data-actions"] == nil
    end

    test "rejects mirror, which only reaches a LiveView that declares it with use LiveSlice" do
      assert_raise ArgumentError, ~r/does not accept :mirror.*module=\{__MODULE__\}/s, fn ->
        render_component(&LiveSlice.bridge/1,
          id: "table-store",
          store: :table,
          mirror: [page: [debounce: 50]]
        )
      end
    end

    test "rejects a module that does not use LiveSlice" do
      assert_raise ArgumentError, ~r/does not use LiveSlice/, fn ->
        render_component(&LiveSlice.bridge/1, id: "s", module: LiveSlice.TestEndpoint)
      end
    end

    test "requires a module or a store" do
      assert_raise ArgumentError, ~r/:module or :store/, fn ->
        render_component(&LiveSlice.bridge/1, id: "s")
      end
    end
  end

  describe "use LiveSlice validation" do
    defp compile(body) do
      name = Module.concat(LiveSliceTest.Compiled, "M#{System.unique_integer([:positive])}")

      quote do
        defmodule unquote(name) do
          use Phoenix.LiveView
          unquote(body)
          def render(_assigns), do: ""
        end
      end
      |> Code.eval_quoted([], file: "live_slice_validation_test.exs")
    end

    test "requires handle_store/3 when keys are mirrored" do
      assert_raise CompileError, ~r/handle_store\/3/, fn ->
        compile(quote do: use(LiveSlice, store: :map, mirror: [:selected_id]))
      end
    end

    test "does not require handle_store/3 without mirrored keys" do
      assert {{:module, _, _, _}, _} = compile(quote do: use(LiveSlice, store: :map))
    end

    test "requires handle_action/4 when actions are declared" do
      assert_raise CompileError, ~r/handle_action\/4/, fn ->
        compile(quote do: use(LiveSlice, store: :cart, actions: [:add_item]))
      end
    end

    test "accepts declared actions with handle_action/4 and without handle_store/3" do
      assert {{:module, _, _, _}, _} =
               compile(
                 quote do
                   use LiveSlice, store: :cart, actions: [:add_item]
                   def handle_action(_action, _args, _meta, socket), do: {:ok, socket}
                 end
               )
    end

    test "requires crdt_document/2 and authorize_crdt/3 when collaborative keys are declared" do
      assert_raise CompileError, ~r/crdt_document\/2/, fn ->
        compile(
          quote do
            use LiveSlice, store: :notes, collaborative: [:notes]
            def authorize_crdt(_doc, _access, _socket), do: true
          end
        )
      end

      assert_raise CompileError, ~r/authorize_crdt\/3/, fn ->
        compile(
          quote do
            use LiveSlice, store: :notes, collaborative: [:notes]
            def crdt_document(_key, _socket), do: "notes"
          end
        )
      end
    end

    test "accepts collaborative keys with both callbacks" do
      assert {{:module, module, _, _}, _} =
               compile(
                 quote do
                   use LiveSlice, store: :notes, collaborative: [:notes, drafts: [server: MyCRDT]]
                   def crdt_document(_key, _socket), do: "notes"
                   def authorize_crdt(_doc, _access, _socket), do: true
                 end
               )

      assert module.__live_slice__().collaborative == %{
               "notes" => %{key: :notes, server: LiveSlice.CRDT},
               "drafts" => %{key: :drafts, server: MyCRDT}
             }
    end

    test "rejects invalid collaborative options" do
      for opts <- [
            [store: :notes, collaborative: :notes],
            [store: :notes, collaborative: ["notes"]],
            [store: :notes, collaborative: [notes: [server: "crdt"]]],
            [store: :notes, collaborative: [notes: [type: :map]]],
            [store: :notes, collaborative: [:notes, :notes]],
            [store: :notes, mirror: [:notes], collaborative: [:notes]]
          ] do
        assert_raise ArgumentError, fn ->
          compile(quote do: use(LiveSlice, unquote(opts)))
        end
      end
    end

    test "rejects invalid options" do
      for opts <- [
            [],
            [store: :map, unknown: true],
            [store: "map.table"],
            [store: ""],
            [store: :map, mirror: [viewport: [debounce: -1]]],
            [store: :map, mirror: [viewport: [throttle: 10]]],
            [store: :map, mirror: ["viewport"]],
            [store: :map, mirror: [:viewport, :viewport]],
            [store: :map, mirror: :viewport],
            [store: :cart, actions: :add_item],
            [store: :cart, actions: ["add_item"]],
            [store: :cart, actions: [nil]],
            [store: :cart, actions: [add_item: []]],
            [store: :cart, actions: [:add_item, :add_item]]
          ] do
        assert_raise ArgumentError, fn ->
          compile(quote do: use(LiveSlice, unquote(opts)))
        end
      end
    end

    test "must come after use Phoenix.LiveView" do
      name = Module.concat(LiveSliceTest.Compiled, "Plain#{System.unique_integer([:positive])}")

      assert_raise ArgumentError, ~r/after use Phoenix.LiveView/, fn ->
        Code.eval_quoted(
          quote do
            defmodule unquote(name) do
              use LiveSlice, store: :map
            end
          end
        )
      end
    end

    test "can only be used once per LiveView" do
      assert_raise ArgumentError, ~r/once/, fn ->
        compile(
          quote do
            use LiveSlice, store: :map
            use LiveSlice, store: :table
          end
        )
      end
    end
  end
end
