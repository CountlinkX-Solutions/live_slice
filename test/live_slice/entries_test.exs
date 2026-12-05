defmodule LiveSlice.EntriesTest do
  # Patches of entries inside one key: put_entries/5, merge_entries/5,
  # delete_entries/5, append_items/5 and prepend_items/5.
  use ExUnit.Case, async: true

  alias Phoenix.LiveView.Socket
  alias Phoenix.LiveView.Utils

  defp pushed(socket), do: Utils.get_push_events(socket)

  test "put_entries sets entries of a map key, with their keys as strings" do
    socket =
      LiveSlice.put_entries(%Socket{}, :dashboard, :districts, %{
        7 => %{open: 1},
        north: %{open: 3}
      })

    assert pushed(socket) == [
             [
               "live_slice:patch",
               %{
                 store: "dashboard",
                 ops: [["put", "districts", %{"north" => %{open: 3}, "7" => %{open: 1}}]]
               }
             ]
           ]
  end

  test "merge_entries merges fields into entries" do
    socket = LiveSlice.merge_entries(%Socket{}, "dashboard", "team", %{"ana" => %{issues: 2}})

    assert pushed(socket) == [
             [
               "live_slice:patch",
               %{store: "dashboard", ops: [["merge", "team", %{"ana" => %{issues: 2}}]]}
             ]
           ]
  end

  test "delete_entries removes entries by key" do
    socket = LiveSlice.delete_entries(%Socket{}, :dashboard, :team, [:ana, 7, "bo"])

    assert pushed(socket) == [
             [
               "live_slice:patch",
               %{store: "dashboard", ops: [["delete", "team", ["ana", "7", "bo"]]]}
             ]
           ]
  end

  test "append_items and prepend_items add to a list key, with an optional limit" do
    socket =
      %Socket{}
      |> LiveSlice.append_items(:log, :lines, ["a", "b"])
      |> LiveSlice.prepend_items(:log, :feed, [%{id: 9}], limit: 50)

    assert pushed(socket) == [
             ["live_slice:patch", %{store: "log", ops: [["append", "lines", ["a", "b"]]]}],
             ["live_slice:patch", %{store: "log", ops: [["prepend", "feed", [%{id: 9}], 50]]}]
           ]
  end

  test "patch/3 still pushes the whole keys as before" do
    socket = LiveSlice.patch(%Socket{}, :map, %{selected_id: 3})

    assert pushed(socket) == [["live_slice:patch", %{store: "map", state: %{selected_id: 3}}]]
  end

  test "unknown options raise, naming the option" do
    s = %Socket{}

    for call <- [
          fn -> LiveSlice.patch(s, :d, %{a: 1}, coalese: true) end,
          fn -> LiveSlice.put_entries(s, :d, :k, %{"a" => 1}, limt: 3) end,
          fn -> LiveSlice.merge_entries(s, :d, :k, %{"a" => %{}}, limt: 3) end,
          fn -> LiveSlice.delete_entries(s, :d, :k, ["a"], limt: 3) end,
          fn -> LiveSlice.append_items(s, :d, :k, [1], limt: 3) end,
          fn -> LiveSlice.prepend_items(s, :d, :k, [1], limt: 3) end
        ] do
      assert_raise ArgumentError, ~r/unknown option(s)? :(coalese|limt)/, call
    end

    # :limit belongs to the list functions only.
    assert_raise ArgumentError, ~r/:limit/, fn ->
      LiveSlice.put_entries(s, :d, :k, %{"a" => 1}, limit: 3)
    end

    assert_raise ArgumentError, ~r/keyword list/, fn ->
      LiveSlice.patch(s, :d, %{a: 1}, [:coalesce])
    end
  end

  test "refuse malformed arguments" do
    socket = %Socket{}

    assert_raise ArgumentError, ~r/entries/, fn -> LiveSlice.put_entries(socket, :s, :k, a: 1) end

    assert_raise ArgumentError, ~r/entries/, fn ->
      LiveSlice.merge_entries(socket, :s, :k, nil)
    end

    assert_raise ArgumentError, ~r/entry key/, fn ->
      LiveSlice.put_entries(socket, :s, :k, %{{1, 2} => 1})
    end

    assert_raise ArgumentError, ~r/list/, fn -> LiveSlice.delete_entries(socket, :s, :k, "a") end
    assert_raise ArgumentError, ~r/list/, fn -> LiveSlice.append_items(socket, :s, :k, %{}) end

    assert_raise ArgumentError, ~r/:limit/, fn ->
      LiveSlice.prepend_items(socket, :s, :k, [], limit: -1)
    end

    assert_raise ArgumentError, ~r/key/, fn -> LiveSlice.append_items(socket, :s, "", []) end
    assert_raise ArgumentError, ~r/store/, fn -> LiveSlice.append_items(socket, "a.b", :k, []) end
  end
end
