defmodule LiveSlice.CoalesceTest do
  # Coalesced patches: the first at once, the next ones together after a quiet
  # time, never later than the maximum wait.
  use ExUnit.Case, async: true

  import Phoenix.ConnTest
  import Phoenix.LiveViewTest

  alias LiveSlice.TestLive

  @endpoint LiveSlice.TestEndpoint

  defp mount(view \\ TestLive.Coalesced) do
    {:ok, view, _html} = live_isolated(build_conn(), view)
    view
  end

  defp run(view, fun), do: send(view.pid, {:run, fun})

  # The live_slice:patch payloads pushed so far, after waiting `ms`.
  defp pushes(view, ms) do
    Process.sleep(ms)
    sync(view)
    %{proxy: {ref, _topic, _}} = view
    collect(ref, [])
  end

  # Waits until the LiveView handled what the test sent so far, and the end
  # of its last callback: a render pings the LiveView, and the leading
  # patches of a callback go out when it handles the message to itself that
  # the callback sent, which the second ping follows.
  defp sync(view) do
    _ = render(view)
    _ = render(view)
  end

  defp collect(ref, acc) do
    receive do
      {^ref, {:push_event, "live_slice:patch", payload}} -> collect(ref, [payload | acc])
    after
      0 -> Enum.reverse(acc)
    end
  end

  # What the client holds after the pushes, for put ops and whole keys.
  defp client_state(pushes) do
    Enum.reduce(pushes, %{}, fn payload, acc ->
      acc =
        Map.merge(acc, Map.new(Map.get(payload, :state, %{}), fn {k, v} -> {to_string(k), v} end))

      Enum.reduce(Map.get(payload, :ops, []), acc, fn ["put", key, entries], acc ->
        Map.update(acc, key, entries, &Map.merge(&1, entries))
      end)
    end)
  end

  test "20 patches in a burst become two pushes: the first at once, the rest together after the quiet time" do
    view = mount()

    for n <- 1..20 do
      run(view, &LiveSlice.put_entries(&1, :board, :counts, %{"k#{rem(n, 3)}" => n}))
    end

    pushes = pushes(view, 200)

    assert length(pushes) in 2..3
    assert hd(pushes) == %{store: "board", ops: [["put", "counts", %{"k1" => 1}]]}
    # The held ones went out as one compact operation, in order.
    assert List.last(pushes) == %{
             store: "board",
             ops: [["put", "counts", %{"k0" => 18, "k1" => 19, "k2" => 20}]]
           }

    assert client_state(pushes) == %{"counts" => %{"k0" => 18, "k1" => 19, "k2" => 20}}
  end

  test "a held patch goes out after the quiet time" do
    view = mount()
    run(view, &LiveSlice.patch(&1, :board, %{a: 1}))
    run(view, &LiveSlice.patch(&1, :board, %{b: 2}))

    assert [%{state: %{a: 1}}] = pushes(view, 5)
    assert [%{store: "board", state: %{b: 2}}] = pushes(view, 150)
  end

  test "never later than the maximum wait, however often patches come" do
    view = mount()
    opts = [coalesce: [quiet: 1_000, max_wait: 60]]
    run(view, &LiveSlice.patch(&1, :board, %{n: 0}, opts))

    for n <- 1..5 do
      Process.sleep(10)
      run(view, &LiveSlice.patch(&1, :board, %{n: n}, opts))
    end

    # Well before the quiet time of 1 s: the maximum wait sent them.
    pushes = pushes(view, 200)
    assert [%{state: %{n: 0}}, %{state: %{n: 5}}] = pushes
  end

  test "whole keys replace the operations on them that wait, and operations after them follow" do
    view = mount()
    run(view, &LiveSlice.patch(&1, :board, %{lead: true}))
    run(view, &LiveSlice.put_entries(&1, :board, :counts, %{"a" => 1}))
    run(view, &LiveSlice.prepend_items(&1, :board, :feed, [1], limit: 2))
    run(view, &LiveSlice.patch(&1, :board, %{counts: %{"b" => 2}}))
    run(view, &LiveSlice.put_entries(&1, :board, :counts, %{"c" => 3}))
    run(view, &LiveSlice.prepend_items(&1, :board, :feed, [3, 2], limit: 2))

    assert [_lead, held] = pushes(view, 200)

    assert held == %{
             store: "board",
             state: %{counts: %{"b" => 2}},
             ops: [["prepend", "feed", [3, 2], 2], ["put", "counts", %{"c" => 3}]]
           }
  end

  test "a patch that does not coalesce sends what waits with it, in order, at once" do
    view = mount()
    run(view, &LiveSlice.patch(&1, :board, %{a: 1}))
    run(view, &LiveSlice.patch(&1, :board, %{b: 1}))
    run(view, &LiveSlice.patch(&1, :board, %{b: 2, c: 3}, coalesce: false))

    assert [_lead, %{state: %{b: 2, c: 3}}] = pushes(view, 5)
    assert [] = pushes(view, 100)
  end

  test "what waits for a store goes out before the reply to one of its server actions" do
    view = mount()
    run(view, &LiveSlice.patch(&1, :board, %{a: 1}))
    run(view, &LiveSlice.patch(&1, :board, %{b: 1}))
    _ = render(view)

    assert render_hook(view, "live_slice:action", %{
             "store" => "board",
             "action" => "touch",
             "args" => [],
             "id" => "m1"
           })

    assert [_lead, %{state: %{b: 1}}] = pushes(view, 0)
  end

  test "flush_patches/1 sends what waits at once" do
    view = mount()
    run(view, &LiveSlice.patch(&1, :board, %{a: 1}))
    run(view, &LiveSlice.patch(&1, :board, %{b: 1}))
    run(view, &LiveSlice.patch(&1, :other, %{c: 1}, coalesce: true))
    run(view, &LiveSlice.patch(&1, :other, %{d: 1}, coalesce: true))
    _ = render(view)

    render_click(view, "flush", %{})
    pushes = pushes(view, 0)
    assert length(pushes) == 4
    assert Enum.any?(pushes, &(&1 == %{store: "other", state: %{d: 1}}))
  end

  test "works per call in a LiveView that does not use LiveSlice; without the option, nothing waits" do
    view = mount(TestLive.Plain)
    run(view, &LiveSlice.patch(&1, :board, %{a: 1}))
    run(view, &LiveSlice.patch(&1, :board, %{a: 2}))
    assert length(pushes(view, 5)) == 2

    for n <- 1..10, do: run(view, &LiveSlice.patch(&1, :board, %{a: n}, coalesce: [quiet: 30]))
    assert [%{state: %{a: 1}}, %{state: %{a: 10}}] = pushes(view, 150)
  end

  # What the client holds after applying the pushes as JSON, for whole keys
  # and every entry operation, in order (the bridge's semantics).
  defp client_json(pushes) do
    pushes
    |> Enum.map(&(&1 |> Jason.encode!() |> Jason.decode!()))
    |> Enum.reduce(%{}, fn payload, acc ->
      acc = Map.merge(acc, Map.get(payload, "state", %{}))
      Enum.reduce(Map.get(payload, "ops", []), acc, &apply_op/2)
    end)
  end

  defp apply_op(["put", key, entries], acc),
    do: Map.update(acc, key, entries, &Map.merge(&1, entries))

  defp apply_op(["merge", key, entries], acc) do
    Map.update(acc, key, entries, fn current ->
      Map.merge(current, entries, fn _entry, old, new ->
        if is_map(old) and is_map(new), do: Map.merge(old, new), else: new
      end)
    end)
  end

  defp apply_op(["delete", key, keys], acc), do: Map.update(acc, key, %{}, &Map.drop(&1, keys))
  defp apply_op(["append", key, items], acc), do: Map.update(acc, key, items, &(&1 ++ items))

  defp apply_op(["append", key, items, limit], acc),
    do: Map.update(acc, key, Enum.take(items, -limit), &Enum.take(&1 ++ items, -limit))

  test "merges are combined only when both sides are plain maps, so a struct encoded as an object still merges" do
    view = mount()
    run(view, &LiveSlice.merge_entries(&1, :board, :team, %{"m" => %{z: 0}}))
    run(view, &LiveSlice.merge_entries(&1, :board, :team, %{"m" => %{a: 1}}))

    run(
      view,
      &LiveSlice.merge_entries(&1, :board, :team, %{"m" => Jason.OrderedObject.new(b: 2)})
    )

    assert client_json(pushes(view, 200)) == %{
             "team" => %{"m" => %{"z" => 0, "a" => 1, "b" => 2}}
           }
  end

  test "holding many operations costs time linear in their number" do
    view = mount(TestLive.Plain)
    opts = [coalesce: [quiet: 60_000, max_wait: 60_000]]
    run(view, &LiveSlice.patch(&1, :log, %{lead: true}, opts))
    _ = render(view)

    {micros, _} =
      :timer.tc(fn ->
        for n <- 1..10_000 do
          run(view, &LiveSlice.delete_entries(&1, :log, :gone, ["k#{n}"], opts))
          run(view, &LiveSlice.append_items(&1, :log, :lines, [n], opts))
          run(view, &LiveSlice.prepend_items(&1, :log, :feed, [n], Keyword.put(opts, :limit, 3)))
          run(view, &LiveSlice.put_entries(&1, :log, "key#{rem(n, 2_000)}", %{"e" => n}, opts))
        end

        _ = render(view)
      end)

    # Quadratic combination took over 13 s for the deletes alone.
    assert micros < 4_000_000, "took #{div(micros, 1000)} ms"

    run(view, &LiveSlice.flush_patches/1)
    assert [_lead, %{ops: ops}] = pushes(view, 0)
    assert ["delete", "gone", gone] = Enum.find(ops, &match?(["delete" | _], &1))
    assert gone == Enum.map(1..10_000, &"k#{&1}")
    assert ["append", "lines", lines] = Enum.find(ops, &match?(["append" | _], &1))
    assert lines == Enum.to_list(1..10_000)

    assert ["prepend", "feed", [10_000, 9_999, 9_998], 3] =
             Enum.find(ops, &match?(["prepend" | _], &1))

    # One operation per key, in the order of each key's first one.
    assert length(ops) == 3 + 2_000
  end

  test "appends under a limit end where the separate appends would have left the list" do
    view = mount()
    run(view, &LiveSlice.append_items(&1, :board, :lines, [0], limit: 5))
    for n <- 1..500, do: run(view, &LiveSlice.append_items(&1, :board, :lines, [n, -n], limit: 5))

    assert client_json(pushes(view, 200)) == %{"lines" => [-498, 499, -499, 500, -500]}
  end

  # The values of `key` the client writes, push by push: whole keys and keys
  # that entry operations change.
  defp writes_of(pushes, key) do
    Enum.flat_map(pushes, fn payload ->
      state = Map.new(Map.get(payload, :state, %{}), fn {k, v} -> {to_string(k), v} end)
      ops = Enum.filter(Map.get(payload, :ops, []), &match?([_, ^key | _], &1))

      cond do
        Map.has_key?(state, key) -> [state[key]]
        ops != [] -> [ops]
        true -> []
      end
    end)
  end

  test "without :keep, the held values of a whole key collapse into the last one" do
    view = mount(TestLive.Plain)
    c = [coalesce: [quiet: 40, max_wait: 1_000]]

    for v <- ["a", "b", "c"],
        do: run(view, &LiveSlice.patch(&1, :assets, %{latest: %{v => 1}}, c))

    assert writes_of(pushes(view, 200), "latest") == [%{"a" => 1}, %{"c" => 1}]
  end

  test "a key in :keep reaches the client once per value, in order, when the held patches go out" do
    view = mount(TestLive.Plain)
    c = [coalesce: [quiet: 40, max_wait: 1_000, keep: [:latest]]]
    run(view, &LiveSlice.patch(&1, :assets, %{latest: %{"a" => 1}}, c))
    run(view, &LiveSlice.patch(&1, :assets, %{latest: %{"b" => 1}, other: 1}, c))
    run(view, &LiveSlice.patch(&1, :assets, %{other: 2}, c))
    run(view, &LiveSlice.put_entries(&1, :assets, :totals, %{"x" => 1}, c))
    run(view, &LiveSlice.patch(&1, :assets, %{latest: %{"c" => 1}}, c))
    run(view, &LiveSlice.put_entries(&1, :assets, :latest, %{"d" => 1}, c))
    run(view, &LiveSlice.put_entries(&1, :assets, :totals, %{"y" => 1}, c))

    assert [_lead | held] = pushes = pushes(view, 200)

    assert writes_of(pushes, "latest") == [
             %{"a" => 1},
             %{"b" => 1},
             %{"c" => 1},
             [["put", "latest", %{"d" => 1}]]
           ]

    # The other keys still merge: what the client ends with is unchanged.
    assert length(held) == 3

    assert client_json(pushes) == %{
             "latest" => %{"c" => 1, "d" => 1},
             "other" => 2,
             "totals" => %{"x" => 1, "y" => 1}
           }
  end

  test "use LiveSlice, coalesce: [keep: keys] keeps them for every patch of the LiveView" do
    config = LiveSlice.__config__!(store: :board, coalesce: [quiet: 10, keep: [:latest, "feed"]])
    assert config.coalesce == %{quiet: 10, max_wait: 1_000, keep: MapSet.new(["latest", "feed"])}

    # A call's own timing keeps the LiveView's keys unless it names its own.
    assert LiveSlice.Coalesce.timing!([quiet: 5], config.coalesce).keep == config.coalesce.keep
    assert LiveSlice.Coalesce.timing!([keep: []], config.coalesce).keep == MapSet.new()

    assert_raise ArgumentError, ~r/keep/, fn ->
      LiveSlice.Coalesce.timing!(keep: :latest)
    end
  end

  # Every message the client got so far, in order: pushed events and replies.
  defp messages(view) do
    sync(view)
    %{proxy: {ref, _topic, _}} = view
    collect_messages(ref, [])
  end

  defp collect_messages(ref, acc) do
    receive do
      {^ref, {:push_event, event, payload}} -> collect_messages(ref, [{event, payload} | acc])
      {^ref, {:reply, payload}} -> collect_messages(ref, [{:reply, payload} | acc])
    after
      0 -> Enum.reverse(acc)
    end
  end

  test "a patch made inside handle_action goes out before the reply" do
    view = mount()
    run(view, &LiveSlice.patch(&1, :board, %{x: 1}))
    assert [{"live_slice:patch", _lead}] = messages(view)

    render_hook(view, "live_slice:action", %{
      "store" => "board",
      "action" => "bump",
      "args" => [5],
      "id" => "m1"
    })

    assert [
             {"live_slice:patch", %{store: "board", state: %{count: 5}}},
             {:reply, %{ok: true, state: %{count: 105}}}
           ] = messages(view)

    assert [] = pushes(view, 100)
  end

  test "invalidate/4 goes out after the patches of its store that wait" do
    view = mount()
    run(view, &LiveSlice.patch(&1, :board, %{x: 1}))
    run(view, &LiveSlice.patch(&1, :board, %{products: []}))
    run(view, &LiveSlice.invalidate(&1, :board, :products, url: "/products"))

    assert [
             {"live_slice:patch", %{state: %{x: 1}}},
             {"live_slice:patch", %{state: %{products: []}}},
             {"live_slice:invalidate", %{key: "products"}}
           ] = messages(view)
  end

  test "a patch from a LiveComponent is pushed at once" do
    view = mount()
    view |> element("#patching") |> render_click()
    view |> element("#patching") |> render_click()

    assert [
             {"live_slice:patch", %{store: "board", state: %{from_component: true}}},
             {"live_slice:patch", %{store: "board", state: %{from_component: true}}}
           ] = messages(view)
  end

  test "flush_patches/1 before push_navigate/2 sends what waits with the navigation; without it, it is lost" do
    for flush? <- [true, false] do
      view = mount()
      run(view, &LiveSlice.patch(&1, :board, %{x: 1}))
      assert [{"live_slice:patch", _lead}] = messages(view)

      assert {:error, {:live_redirect, %{to: "/elsewhere"}}} =
               render_click(view, "navigate", %{"flush" => flush?})

      %{proxy: {ref, _topic, _}} = view
      sent = collect_messages(ref, [])

      if flush?,
        do: assert([{"live_slice:patch", %{state: %{left: true}}}] = sent),
        else: assert([] = sent)
    end
  end

  test "the patches one callback makes after a quiet time go out together, as one leading push" do
    view = mount()

    run(view, fn socket ->
      socket
      |> LiveSlice.prepend_items(:board, :feed, [%{"id" => 1}], limit: 50)
      |> LiveSlice.put_entries(:board, :districts, %{"North" => 1})
      |> LiveSlice.put_entries(:board, :team, %{"m1" => 4})
      |> LiveSlice.patch(:board, %{asOf: 100})
    end)

    # Well before the quiet time (40 ms): nothing of that callback was held.
    assert pushes(view, 5) == [
             %{
               store: "board",
               state: %{asOf: 100},
               ops: [
                 ["prepend", "feed", [%{"id" => 1}], 50],
                 ["put", "districts", %{"North" => 1}],
                 ["put", "team", %{"m1" => 4}]
               ]
             }
           ]

    # Holding starts with the next callback.
    run(view, &LiveSlice.patch(&1, :board, %{asOf: 101}))
    assert pushes(view, 5) == []
    assert pushes(view, 150) == [%{store: "board", state: %{asOf: 101}}]
  end

  test "a callback handled before the leading one's message to itself still waits: it is a later callback" do
    view = mount()

    run(view, fn socket ->
      # Queued before the message the leading callback sends itself.
      send(self(), {:run, &LiveSlice.patch(&1, :board, %{later: true})})
      LiveSlice.patch(socket, :board, %{first: true})
    end)

    assert pushes(view, 5) == [%{store: "board", state: %{first: true}}]
    assert pushes(view, 150) == [%{store: "board", state: %{later: true}}]
  end

  test "an event ends the leading callback too" do
    view = mount()
    run(view, &LiveSlice.patch(&1, :board, %{first: true}))
    render_click(view, "patch", %{"value" => "x"})

    assert pushes(view, 5) == [%{store: "board", state: %{first: true}}]
    assert pushes(view, 150) == [%{store: "board", state: %{clicked: "x"}}]
  end

  test "a callback that navigates sends its leading patches only with flush_patches/2" do
    for flush? <- [true, false] do
      view = mount()

      assert {:error, {:live_redirect, %{to: "/elsewhere"}}} =
               render_click(view, "navigate", %{"flush" => flush?})

      %{proxy: {ref, _topic, _}} = view
      sent = collect_messages(ref, [])

      if flush?,
        do: assert([{"live_slice:patch", %{state: %{left: true}}}] = sent),
        else: assert([] = sent)
    end
  end

  test "a leading push keeps its place before what the same callback pushes at once after it" do
    view = mount()

    run(view, fn socket ->
      socket
      |> LiveSlice.patch(:board, %{a: 1})
      |> LiveSlice.patch(:board, %{b: 1})
      |> LiveSlice.patch(:other, %{c: 1}, coalesce: false)
      |> LiveSlice.patch(:board, %{d: 1})
      |> LiveSlice.invalidate(:other, :products, url: "/products")
    end)

    assert [
             {"live_slice:patch", %{store: "board", state: %{a: 1, b: 1}}},
             {"live_slice:patch", %{store: "other", state: %{c: 1}}},
             {"live_slice:patch", %{store: "board", state: %{d: 1}}},
             {"live_slice:invalidate", %{store: "other", key: "products"}}
           ] = messages(view)
  end

  test "a held whole key keeps the keys the patch gave, as a patch pushed at once does" do
    view = mount()
    run(view, &LiveSlice.patch(&1, :board, %{a: 1, nested: %{deep: true}}))
    run(view, &LiveSlice.patch(&1, :board, %{b: 2, nested: %{deep: false}}))
    run(view, &LiveSlice.patch(&1, :board, %{"c" => 3}))
    # The same key given as a string after an atom: the later one replaces it.
    run(view, &LiveSlice.patch(&1, :board, %{"b" => 4}))

    assert [lead, held] = pushes(view, 200)
    assert lead == %{store: "board", state: %{a: 1, nested: %{deep: true}}}
    assert held == %{store: "board", state: %{"b" => 4, "c" => 3, nested: %{deep: false}}}
  end

  test "combined merges keep the field keys they were given" do
    view = mount()
    run(view, &LiveSlice.merge_entries(&1, :board, :team, %{"lead" => %{n: 0}}))
    run(view, &LiveSlice.merge_entries(&1, :board, :team, %{"m" => %{z: 0, y: 0}}))
    run(view, &LiveSlice.merge_entries(&1, :board, :team, %{"m" => %{"y" => 1, a: 1}}))

    assert [_lead, held] = pushes(view, 200)
    assert held == %{store: "board", ops: [["merge", "team", %{"m" => %{"y" => 1, z: 0, a: 1}}]]}
  end

  test "refuses malformed options" do
    socket = %Phoenix.LiveView.Socket{}

    assert_raise ArgumentError, ~r/coalesce/, fn ->
      LiveSlice.patch(socket, :board, %{a: 1}, coalesce: [quiet: -1])
    end

    assert_raise ArgumentError, ~r/coalesce/, fn ->
      LiveSlice.__config__!(store: :board, coalesce: [wait: 3])
    end
  end
end
