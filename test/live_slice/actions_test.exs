defmodule LiveSlice.ActionsTest do
  use ExUnit.Case, async: true

  import Phoenix.ConnTest
  import Phoenix.LiveViewTest

  alias LiveSlice.TestLive

  @endpoint LiveSlice.TestEndpoint

  defp action(view, store, name, args, id \\ "m-1") do
    render_hook(view, "live_slice:action", %{
      "store" => store,
      "action" => name,
      "args" => args,
      "id" => id
    })
  end

  test "a LiveView of another store handles the actions of the attached module" do
    {:ok, view, _html} = live_isolated(build_conn(), TestLive.MapWithTasks)

    action(view, "tasks", "add_task", ["Tea"])
    assert_reply(view, %{ok: true, state: %{tasks: ["Tea"], id: "m-1"}})
    assert view |> element("#tasks") |> render() =~ "Tea"

    action(view, "tasks", "refuse", [])
    assert_reply(view, %{ok: false, reason: "refused"})
    action(view, "tasks", "unknown", [])
    assert_reply(view, %{ok: false, reason: "unknown_action"})
    action(view, "other", "add_task", ["x"])
    assert_reply(view, %{ok: false, reason: "unknown_store"})

    # The LiveView's own store keeps working.
    render_hook(view, "live_slice:mirror", %{
      "store" => "map",
      "key" => "selected_id",
      "value" => 7
    })

    assert view |> element("#selected") |> render() =~ "7"
  end

  test "a LiveView that does not use LiveSlice handles them too, attached once even when named twice" do
    {:ok, view, html} = live_isolated(build_conn(), TestLive.OnlyTasks)
    assert html =~ ~s(data-store="tasks")
    assert html =~ "data-actions"

    action(view, "tasks", "add_task", ["Tea"])
    assert_reply(view, %{ok: true, state: %{tasks: ["Tea"]}})
    action(view, "other", "add_task", ["x"])
    assert_reply(view, %{ok: false, reason: "unknown_store"})
    assert render_hook(view, "other", %{})
  end

  test "a LiveView that uses LiveSlice for the same store without actions leaves them to the module" do
    {:ok, view, html} = live_isolated(build_conn(), TestLive.TasksMirror)
    # One bridge: the LiveView's mirror and the module's actions.
    assert html =~ ~s(data-store="tasks")
    assert html =~ "data-actions"
    assert html =~ "filter"

    action(view, "tasks", "add_task", ["Tea"])
    assert_reply(view, %{ok: true, state: %{tasks: ["Tea"]}})

    render_hook(view, "live_slice:mirror", %{
      "store" => "tasks",
      "key" => "filter",
      "value" => "open"
    })
  end

  test "the bridge's actions module must be one of its store" do
    assert_raise ArgumentError, ~r/store/, fn ->
      render_component(&LiveSlice.bridge/1,
        id: "x",
        store: :other,
        actions: LiveSlice.TestActions
      )
    end

    assert_raise ArgumentError, ~r/LiveSlice.Actions/, fn ->
      render_component(&LiveSlice.bridge/1, id: "x", store: :tasks, actions: TestLive.Cart)
    end
  end

  test "attaching it to a LiveView that declares the same store's actions raises" do
    assert_raise ArgumentError, ~r/already handled/, fn ->
      live_isolated(build_conn(), TestLive.TasksTwice)
    end
  end

  # The connected mount of `view`: the error it fails with, or :ok.
  defp connected_mount(view) do
    Process.flag(:trap_exit, true)

    {result, _log} =
      ExUnit.CaptureLog.with_log(fn ->
        try do
          {:ok, _view, html} = live_isolated(build_conn(), view)
          refute html =~ ~s(data-actions="ok")
          :ok
        catch
          :exit, {{%ArgumentError{} = error, _stack}, _call} -> error
        end
      end)

    result
  end

  test "a bridge that sends a module's actions in a LiveView that does not attach it raises, naming the fix" do
    for view <- [TestLive.LayoutBridgeNotAttached, TestLive.MirrorBridgeNotAttached] do
      assert %ArgumentError{message: message} = connected_mount(view)
      assert message =~ "LiveSlice.TestActions"
      assert message =~ inspect(view)
      assert message =~ "on_mount LiveSlice.TestActions"
    end

    # The LiveViews that attach it still mount.
    for view <- [TestLive.MapWithTasks, TestLive.OnlyTasks, TestLive.TasksMirror] do
      assert connected_mount(view) == :ok
    end
  end

  test "a module without handle_action/4 does not compile" do
    assert_raise CompileError, ~r/handle_action\/4/, fn ->
      Code.compile_string("""
      defmodule LiveSlice.ActionsTest.Missing do
        use LiveSlice.Actions, store: :x, actions: [:a]
      end
      """)
    end
  end

  test "rejects invalid options" do
    for opts <- [[actions: [:a]], [store: :x], [store: :x, actions: [:a], mirror: [:k]]] do
      assert_raise ArgumentError, fn -> LiveSlice.Actions.__config__!(opts) end
    end
  end
end
