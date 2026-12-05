defmodule DemoWeb.TasksLiveTest do
  # The task list is application state shared by every LiveView process.
  use DemoWeb.ConnCase, async: false

  import Phoenix.LiveViewTest

  alias Demo.Tasks

  setup do
    Tasks.reset()
    on_exit(&Tasks.reset/0)
  end

  defp action(view, name, args, id, extra \\ %{}) do
    render_hook(
      view,
      "live_slice:action",
      Map.merge(
        %{"store" => "tasks", "action" => name, "args" => args, "id" => id, "attempt" => 1},
        extra
      )
    )
  end

  defp attribute(html, selector, name) do
    html |> LazyHTML.from_document() |> LazyHTML.query(selector) |> LazyHTML.attribute(name)
  end

  test "renders the bridge for the tasks store and the client-owned hooks", %{conn: conn} do
    {:ok, _view, html} = live(conn, ~p"/tasks")

    assert attribute(html, "#tasks-store", "phx-hook") == ["LiveSlice"]
    assert attribute(html, "#tasks-store", "data-store") == ["tasks"]
    # The marker that makes this bridge send the server actions.
    assert attribute(html, "#tasks-store", "data-actions") == [""]

    for {id, hook} <- [
          "task-form": "TaskForm",
          "task-status": "TaskStatus",
          "task-list": "TaskList"
        ] do
      assert attribute(html, "##{id}", "phx-hook") == [hook]
      assert attribute(html, "##{id}", "phx-update") == ["ignore"]
    end
  end

  test "links the map page and the tasks page", %{conn: conn} do
    {:ok, _view, html} = live(conn, ~p"/tasks")

    hrefs = attribute(html, "header a", "href")
    assert "/" in hrefs
    assert "/tasks" in hrefs
  end

  test "sends the authoritative list on mount", %{conn: conn} do
    {:ok, tasks} = Tasks.add("m0", "t0", "Water the plants")

    {:ok, view, _html} = live(conn, ~p"/tasks")

    assert_push_event(view, "live_slice:patch", %{store: "tasks", state: %{tasks: ^tasks}})
  end

  test "add_task, toggle_task and remove_task reply with the server's list", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/tasks")

    action(view, "add_task", ["t1", " Buy tea "], "m1")
    assert_reply(view, %{ok: true, state: %{tasks: [%{id: "t1", title: "Buy tea", done: false}]}})

    action(view, "toggle_task", ["t1", true], "m2")
    assert_reply(view, %{ok: true, state: %{tasks: [%{id: "t1", done: true}]}})

    action(view, "remove_task", ["t1"], "m3")
    assert_reply(view, %{ok: true, state: %{tasks: []}})
  end

  test "rename_task renames a task based on its version and replies with the new version", %{
    conn: conn
  } do
    {:ok, _tasks} = Tasks.add("m0", "t1", "Buy tea")
    {:ok, view, _html} = live(conn, ~p"/tasks")

    action(view, "rename_task", ["t1", "Buy green tea"], "m1", %{"base" => 1})

    assert_reply(view, %{
      ok: true,
      state: %{tasks: [%{id: "t1", title: "Buy green tea", version: 2}]}
    })
  end

  test "a stale rename is answered with a conflict carrying the current task", %{conn: conn} do
    {:ok, _tasks} = Tasks.add("m0", "t1", "Buy tea")
    {:ok, _tasks} = Tasks.rename("m1", "t1", "Buy green tea", 1)
    {:ok, view, _html} = live(conn, ~p"/tasks")

    action(view, "rename_task", ["t1", "Buy black tea"], "m2", %{"base" => 1})

    assert_reply(view, %{
      ok: false,
      conflict: true,
      reason: "conflict",
      state: %{tasks: [%{id: "t1", title: "Buy green tea", version: 2}]}
    })

    assert [%{title: "Buy green tea"}] = Tasks.list()
  end

  test "a stale toggle is answered with a conflict, so the client can send it again", %{
    conn: conn
  } do
    {:ok, _tasks} = Tasks.add("m0", "t1", "Buy tea")
    {:ok, _tasks} = Tasks.rename("m1", "t1", "Buy green tea", 1)
    {:ok, view, _html} = live(conn, ~p"/tasks")

    action(view, "toggle_task", ["t1", true], "m2", %{"base" => 1})
    assert_reply(view, %{ok: false, conflict: true, state: %{tasks: [%{done: false}]}})

    action(view, "toggle_task", ["t1", true], "m3", %{"base" => 2})
    assert_reply(view, %{ok: true, state: %{tasks: [%{done: true, version: 3}]}})
  end

  test "a rename whose reply was lost is answered again as accepted, not as a conflict", %{
    conn: conn
  } do
    {:ok, _tasks} = Tasks.add("m0", "t1", "Buy tea")
    {:ok, view, _html} = live(conn, ~p"/tasks")
    action(view, "rename_task", ["t1", "Buy green tea"], "m1", %{"base" => 1})
    assert_reply(view, %{ok: true})

    action(view, "rename_task", ["t1", "Buy green tea"], "m1", %{"base" => 1, "attempt" => 2})

    assert_reply(view, %{ok: true, state: %{tasks: [%{title: "Buy green tea", version: 2}]}})
  end

  # The tasks store keeps a failed call (keepFailed, the default) and sends it
  # again when the user retries it: same id and base, the next attempt, maybe
  # from another LiveView after a reload. A first push that had landed must
  # not turn it into a conflict.
  test "a failed rename retried later with the same id is answered as the first time", %{
    conn: conn
  } do
    {:ok, _tasks} = Tasks.add("m0", "t1", "Buy tea")
    {:ok, first, _html} = live(conn, ~p"/tasks")
    action(first, "rename_task", ["t1", "Buy green tea"], "m1", %{"base" => 1, "attempt" => 3})
    assert_reply(first, %{ok: true})

    {:ok, second, _html} = live(build_conn(), ~p"/tasks")
    action(second, "rename_task", ["t1", "Buy green tea"], "m1", %{"base" => 1, "attempt" => 4})

    assert_reply(second, %{ok: true, state: %{tasks: [%{title: "Buy green tea", version: 2}]}})
    assert [%{version: 2}] = Tasks.list()
  end

  test "a call delivered twice with the same id runs once", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/tasks")

    action(view, "add_task", ["t1", "Buy tea"], "m1")
    assert_reply(view, %{ok: true})
    action(view, "add_task", ["t1", "Buy tea"], "m1")
    assert_reply(view, %{ok: true, state: %{tasks: [%{id: "t1"}]}})

    assert length(Tasks.list()) == 1
  end

  test "refuses a duplicate title, so the client rolls the task back", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/tasks")
    action(view, "add_task", ["t1", "Buy tea"], "m1")
    assert_reply(view, %{ok: true})

    action(view, "add_task", ["t2", "buy tea"], "m2")

    assert_reply(view, %{ok: false, reason: "duplicate_title"})
    assert [%{id: "t1"}] = Tasks.list()
  end

  test "refuses arguments of the wrong shape", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/tasks")

    for {name, args} <- [
          {"add_task", ["t1"]},
          {"toggle_task", ["t1", "yes"]},
          {"remove_task", [1]}
        ] do
      action(view, name, args, "m-#{name}")
      assert_reply(view, %{ok: false, reason: "invalid_arguments"})
    end
  end

  test "a change made in another LiveView arrives as a patch", %{conn: conn} do
    {:ok, watcher, _html} = live(conn, ~p"/tasks")
    {:ok, editor, _html} = live(build_conn(), ~p"/tasks")

    action(editor, "add_task", ["t1", "Buy tea"], "m1")
    assert_reply(editor, %{ok: true})

    assert_push_event(watcher, "live_slice:patch", %{state: %{tasks: [%{id: "t1"}]}})
  end
end
