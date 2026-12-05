defmodule DemoWeb.TasksLive do
  @moduledoc """
  A task list with optimistic server actions that keeps working offline.

  The list lives in the browser store `tasks` (see `assets/js/tasks_store.js`),
  persisted in IndexedDB together with the actions that were not saved yet.
  Adding, renaming, ticking and removing a task change the store at once and
  reach this LiveView as the server actions `add_task`, `rename_task`,
  `toggle_task` and `remove_task`, which `Demo.Tasks` runs once per mutation
  id. The server refuses duplicate, blank or too long titles, and the client
  rolls those tasks back.

  Every task has a version. A rename or a tick carries the version the client
  last saw confirmed (`meta.base`); when another tab or person changed the
  task since, the server answers with a conflict and the current list. The
  client then shows the server's task: a conflicting rename is reported to the
  user, while a conflicting tick is sent again on the new version by its
  `onConflict` resolver.

  The list is drawn by a client hook, not by this template: tasks that were
  added offline, or that are still waiting for the server, exist only in the
  client store. On mount, and whenever another LiveView changes the list, the
  server sends the authoritative list with `LiveSlice.patch/3`; pending actions
  stay applied on top of it.
  """
  use DemoWeb, :live_view
  use LiveSlice, store: :tasks, actions: [:add_task, :rename_task, :toggle_task, :remove_task]

  alias Demo.Tasks

  @impl Phoenix.LiveView
  def mount(_params, _session, socket) do
    socket = assign(socket, page_title: "Tasks", max_title_length: Tasks.max_title_length())

    if connected?(socket) do
      Phoenix.PubSub.subscribe(Demo.PubSub, Tasks.topic())
      {:ok, LiveSlice.patch(socket, :tasks, %{tasks: Tasks.list()})}
    else
      {:ok, socket}
    end
  end

  @impl LiveSlice
  def handle_action(:add_task, [task_id, title], %{id: id}, socket)
      when is_binary(task_id) and task_id != "" and is_binary(title) do
    reply(Tasks.add(id, task_id, title), socket)
  end

  # Demo.Tasks looks the mutation id up before it compares meta.base with the
  # task's version, so a call delivered again is answered as the first time.
  def handle_action(:rename_task, [task_id, title], %{id: id} = meta, socket)
      when is_binary(task_id) and is_binary(title) do
    reply(Tasks.rename(id, task_id, title, meta[:base]), socket)
  end

  def handle_action(:toggle_task, [task_id, done], %{id: id} = meta, socket)
      when is_binary(task_id) and is_boolean(done) do
    reply(Tasks.set_done(Tasks, id, task_id, done, meta[:base]), socket)
  end

  def handle_action(:remove_task, [task_id], %{id: id}, socket) when is_binary(task_id) do
    reply(Tasks.remove(id, task_id), socket)
  end

  def handle_action(_action, _args, _meta, socket), do: {:error, "invalid_arguments", socket}

  # The reply carries the whole list, which wins over the client's optimistic
  # one. Other LiveViews get it as a patch.
  defp reply({:ok, tasks}, socket) do
    Phoenix.PubSub.broadcast_from(Demo.PubSub, self(), Tasks.topic(), {:tasks_changed, tasks})
    {:ok, %{tasks: tasks}, socket}
  end

  defp reply({:error, reason, _tasks}, socket), do: {:error, reason, socket}

  # Nothing changed, so the other LiveViews need no patch.
  defp reply({:conflict, tasks}, socket), do: {:conflict, %{tasks: tasks}, socket}

  @impl Phoenix.LiveView
  def handle_info({:tasks_changed, tasks}, socket) do
    {:noreply, LiveSlice.patch(socket, :tasks, %{tasks: tasks})}
  end

  @impl Phoenix.LiveView
  def render(assigns) do
    ~H"""
    <Layouts.app flash={@flash} active={:tasks}>
      <LiveSlice.bridge id="tasks-store" module={__MODULE__} />

      <Layouts.intro page={:tasks}>
        <:step>
          Add, rename, tick and remove a few tasks: each change shows at once, and the server
          saves it in the background.
        </:step>
        <:step>
          Press <strong>Simulate offline</strong> and make a few changes; reload if you like.
        </:step>
        <:step>
          Press <strong>Reconnect</strong> and watch the changes reach the server once each, in order.
        </:step>
        <:step>Add the same title twice: titles must be unique, so the second one rolls back.</:step>
        <:step>
          Rename a task that another tab changed first: a conflict shows with that tab's title,
          while a tick is sent again on top of the other change.
        </:step>
        <:note>
          A change the server never answers, after three attempts, is marked "not sent", with
          Retry and Discard.
        </:note>
      </Layouts.intro>

      <Layouts.example>
        <%!-- One hook for the connection, in the header row, and the changes,
             beside the list (under it on a phone): `contents` places both. --%>
        <div id="task-status" phx-hook="TaskStatus" phx-update="ignore" class="contents">
          <div class="example-controls">
            <span data-status="connection" data-state="connecting" class="state-label">
              Connecting…
            </span>
            <button type="button" data-action="toggle-offline" class="btn btn-sm btn-line" disabled>
              Simulate offline
            </button>
          </div>
          <aside class="example-state" aria-label="Sync state">
            <section class="state-section">
              <h3 class="state-heading">Changes</h3>
              <%!-- Filled by the hook, or by its offline instance before the LiveView joins. --%>
              <p data-status="saving" class="tabular-nums"></p>
              <div class="notice notice-error">
                <.icon name="hero-x-circle-mini" class="notice-icon" />
                <p data-status="rejection" role="status" hidden></p>
              </div>
              <div class="notice notice-warning">
                <.icon name="hero-arrows-right-left-mini" class="notice-icon" />
                <p data-status="conflict" role="status" hidden></p>
              </div>
            </section>
          </aside>
        </div>

        <section class="example-main" aria-label="Task list">
          <form
            id="task-form"
            phx-hook="TaskForm"
            phx-update="ignore"
            autocomplete="off"
            class="example-form"
          >
            <%!-- Enabled by the hook, which owns the submit. --%>
            <fieldset class="flex gap-2" disabled>
              <input
                type="text"
                name="title"
                maxlength={@max_title_length + 20}
                placeholder="What needs doing?"
                aria-label="New task"
                class="input input-sm min-w-0 flex-1"
              />
              <button type="submit" class="btn btn-sm btn-primary">Add</button>
            </fieldset>
          </form>

          <ul id="task-list" phx-hook="TaskList" phx-update="ignore" class="example-rows">
            <li class="px-4 py-3 text-sm text-base-content/65">Loading…</li>
          </ul>
        </section>
      </Layouts.example>

      <Layouts.calls page={:tasks} />
    </Layouts.app>
    """
  end
end
