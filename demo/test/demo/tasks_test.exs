defmodule Demo.TasksTest do
  use ExUnit.Case, async: true

  alias Demo.Tasks

  setup do
    server = start_supervised!({Tasks, name: nil})
    {:ok, server: server}
  end

  test "starts with no tasks", %{server: server} do
    assert Tasks.list(server) == []
  end

  describe "add/4" do
    test "appends a task that is not done, with its title trimmed", %{server: server} do
      assert {:ok, [_]} = Tasks.add(server, "m1", "t1", "  Buy tea ")
      assert {:ok, tasks} = Tasks.add(server, "m2", "t2", "Call Ana")

      assert tasks == [
               %{id: "t1", title: "Buy tea", done: false, version: 1},
               %{id: "t2", title: "Call Ana", done: false, version: 1}
             ]

      assert Tasks.list(server) == tasks
    end

    test "refuses a blank, too long or duplicate title and keeps the list", %{server: server} do
      {:ok, tasks} = Tasks.add(server, "m1", "t1", "Buy tea")

      assert Tasks.add(server, "m2", "t2", "   ") == {:error, "blank_title", tasks}

      assert Tasks.add(server, "m3", "t3", String.duplicate("a", 81)) ==
               {:error, "title_too_long", tasks}

      assert Tasks.add(server, "m4", "t4", " buy TEA ") == {:error, "duplicate_title", tasks}
      assert Tasks.add(server, "m5", "t1", "Something else") == {:error, "duplicate_id", tasks}
      assert Tasks.list(server) == tasks
    end

    test "runs a mutation id once: a second delivery gets the first outcome", %{server: server} do
      {:ok, tasks} = Tasks.add(server, "m1", "t1", "Buy tea")

      assert Tasks.add(server, "m1", "t1", "Buy tea") == {:ok, tasks}
      assert length(Tasks.list(server)) == 1
    end

    test "a refused mutation id stays refused", %{server: server} do
      assert {:error, "blank_title", []} = Tasks.add(server, "m1", "t1", "")

      assert Tasks.add(server, "m1", "t1", "") == {:error, "blank_title", []}
    end
  end

  describe "set_done/4" do
    test "sets the done flag to the given value", %{server: server} do
      Tasks.add(server, "m1", "t1", "Buy tea")

      assert {:ok, [%{done: true}]} = Tasks.set_done(server, "m2", "t1", true)
      assert {:ok, [%{done: true}]} = Tasks.set_done(server, "m3", "t1", true)
      assert {:ok, [%{done: false}]} = Tasks.set_done(server, "m4", "t1", false)
    end

    test "refuses an unknown task", %{server: server} do
      assert Tasks.set_done(server, "m1", "missing", true) == {:error, "not_found", []}
    end

    test "runs a mutation id once", %{server: server} do
      Tasks.add(server, "m1", "t1", "Buy tea")
      Tasks.set_done(server, "m2", "t1", true)
      Tasks.set_done(server, "m3", "t1", false)

      assert {:ok, [%{done: false}]} = Tasks.set_done(server, "m2", "t1", true)
    end
  end

  describe "set_done/5" do
    test "bumps the version of a task whose flag changed, and only then", %{server: server} do
      Tasks.add(server, "m1", "t1", "Buy tea")

      assert {:ok, [%{done: true, version: 2}]} = Tasks.set_done(server, "m2", "t1", true, 1)
      assert {:ok, [%{done: true, version: 2}]} = Tasks.set_done(server, "m3", "t1", true, 2)
    end

    test "answers a stale version with a conflict and the current list", %{server: server} do
      Tasks.add(server, "m1", "t1", "Buy tea")
      {:ok, tasks} = Tasks.rename(server, "m2", "t1", "Buy green tea", 1)

      assert Tasks.set_done(server, "m3", "t1", true, 1) == {:conflict, tasks}
      assert Tasks.list(server) == tasks
    end
  end

  describe "rename/5" do
    test "renames the task, trimmed, and bumps its version", %{server: server} do
      Tasks.add(server, "m1", "t1", "Buy tea")

      assert {:ok, [%{id: "t1", title: "Buy green tea", version: 2}]} =
               Tasks.rename(server, "m2", "t1", " Buy green tea ", 1)
    end

    test "answers a stale version with a conflict and the current list, and changes nothing", %{
      server: server
    } do
      Tasks.add(server, "m1", "t1", "Buy tea")
      {:ok, tasks} = Tasks.rename(server, "m2", "t1", "Buy green tea", 1)

      assert Tasks.rename(server, "m3", "t1", "Buy black tea", 1) == {:conflict, tasks}
      assert [%{title: "Buy green tea", version: 2}] = Tasks.list(server)
    end

    test "a nil version skips the check", %{server: server} do
      Tasks.add(server, "m1", "t1", "Buy tea")
      Tasks.rename(server, "m2", "t1", "Buy green tea", 1)

      assert {:ok, [%{title: "Buy black tea", version: 3}]} =
               Tasks.rename(server, "m3", "t1", "Buy black tea", nil)
    end

    test "refuses an unknown task, and a blank, too long or duplicate title", %{server: server} do
      Tasks.add(server, "m1", "t1", "Buy tea")
      {:ok, tasks} = Tasks.add(server, "m2", "t2", "Call Ana")

      assert Tasks.rename(server, "m3", "missing", "Tea", nil) == {:error, "not_found", tasks}
      assert Tasks.rename(server, "m4", "t1", "  ", 1) == {:error, "blank_title", tasks}

      assert Tasks.rename(server, "m5", "t1", String.duplicate("a", 81), 1) ==
               {:error, "title_too_long", tasks}

      assert Tasks.rename(server, "m6", "t1", "call ana", 1) == {:error, "duplicate_title", tasks}
      assert {:ok, [%{title: "BUY TEA"}, _]} = Tasks.rename(server, "m7", "t1", "BUY TEA", 1)
    end

    test "a rename delivered again is answered as the first time, not as a conflict", %{
      server: server
    } do
      Tasks.add(server, "m1", "t1", "Buy tea")
      {:ok, tasks} = Tasks.rename(server, "m2", "t1", "Buy green tea", 1)

      # Its own first run moved the version past the base it carries.
      assert Tasks.rename(server, "m2", "t1", "Buy green tea", 1) == {:ok, tasks}
    end

    test "a conflict is remembered like any outcome", %{server: server} do
      Tasks.add(server, "m1", "t1", "Buy tea")
      Tasks.rename(server, "m2", "t1", "Buy green tea", 1)
      {:conflict, _tasks} = Tasks.rename(server, "m3", "t1", "Buy black tea", 1)

      assert {:conflict, _tasks} = Tasks.rename(server, "m3", "t1", "Buy black tea", 2)
    end
  end

  describe "remove/3" do
    test "removes the task, and accepts a task that is already gone", %{server: server} do
      Tasks.add(server, "m1", "t1", "Buy tea")
      Tasks.add(server, "m2", "t2", "Call Ana")

      assert {:ok, [%{id: "t2"}]} = Tasks.remove(server, "m3", "t1")
      assert {:ok, [%{id: "t2"}]} = Tasks.remove(server, "m4", "t1")
    end

    test "a removed title can be added again", %{server: server} do
      Tasks.add(server, "m1", "t1", "Buy tea")
      Tasks.remove(server, "m2", "t1")

      assert {:ok, [%{id: "t3", title: "Buy tea"}]} = Tasks.add(server, "m3", "t3", "Buy tea")
    end
  end

  test "remembers a bounded number of mutation ids" do
    server = start_supervised!({Tasks, name: nil, remember: 2}, id: :small)
    Tasks.add(server, "m1", "t1", "One")
    Tasks.remove(server, "m2", "t1")
    Tasks.add(server, "m3", "t3", "Three")

    # "m1" was forgotten, so it runs again (and the task id is free again).
    assert {:ok, [%{id: "t3"}, %{id: "t1"}]} = Tasks.add(server, "m1", "t1", "One")
  end

  test "reset/1 removes every task and forgets every mutation id", %{server: server} do
    Tasks.add(server, "m1", "t1", "Buy tea")

    assert Tasks.reset(server) == :ok
    assert Tasks.list(server) == []
    assert {:ok, [_]} = Tasks.add(server, "m1", "t1", "Buy tea")
  end
end
