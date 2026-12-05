defmodule Demo.Tasks do
  @moduledoc """
  The task list of the `/tasks` demo page, kept in memory by an Agent that the
  application starts. Every LiveView process shares it, and it outlives
  reconnects and reloads (not a restart of the server).

  Each change carries the client's mutation id (`meta.id` of
  `c:LiveSlice.handle_action/4`). live_slice delivers a call at least once, so
  a change whose id was already handled returns the outcome it had the first
  time, with the current list, and changes nothing. The last `:remember` ids
  (1000 by default) are kept.

  Every task carries a `version`, 1 when it is added and one more on every
  rename or change of its done flag. `rename/5` and `set_done/5` take the
  version the client based the change on (`meta.base`): when the task has
  another version, the change is refused as a conflict. The mutation id is
  looked up first, so a change delivered again after its first run moved the
  version gets its first outcome, not a conflict.

  Every function returns `{:ok, tasks}`, `{:error, reason, tasks}` or
  `{:conflict, tasks}`, where `tasks` is the whole list in insertion order
  and `reason` is one of `"blank_title"`, `"title_too_long"`,
  `"duplicate_title"`, `"duplicate_id"` and `"not_found"`.
  """
  use Agent

  @max_title_length 80
  @remember 1000
  @topic "demo:tasks"

  @type task :: %{id: String.t(), title: String.t(), done: boolean(), version: pos_integer()}
  @type result :: {:ok, [task()]} | {:error, String.t(), [task()]} | {:conflict, [task()]}

  @doc """
  Starts the list. Options: `:name` (`#{inspect(__MODULE__)}` by default, `nil`
  for none) and `:remember`, how many mutation ids to keep.
  """
  def start_link(opts \\ []) do
    remember = Keyword.get(opts, :remember, @remember)
    initial = fn -> %{tasks: [], outcomes: %{}, ids: :queue.new(), remember: remember} end

    case Keyword.get(opts, :name, __MODULE__) do
      nil -> Agent.start_link(initial)
      name -> Agent.start_link(initial, name: name)
    end
  end

  @doc "The PubSub topic on which the LiveViews share changes."
  def topic, do: @topic

  @doc "The longest title accepted."
  def max_title_length, do: @max_title_length

  @spec list(Agent.agent()) :: [task()]
  def list(server \\ __MODULE__), do: Agent.get(server, & &1.tasks)

  @doc "Appends a task that is not done. The title is trimmed and must be unique, ignoring case."
  @spec add(Agent.agent(), String.t(), String.t(), String.t()) :: result()
  def add(server \\ __MODULE__, mutation_id, task_id, title) do
    title = String.trim(title)

    change(server, mutation_id, fn tasks ->
      cond do
        title == "" -> {:error, "blank_title"}
        String.length(title) > @max_title_length -> {:error, "title_too_long"}
        Enum.any?(tasks, &(&1.id == task_id)) -> {:error, "duplicate_id"}
        Enum.any?(tasks, &same_title?(&1.title, title)) -> {:error, "duplicate_title"}
        true -> {:ok, tasks ++ [%{id: task_id, title: title, done: false, version: 1}]}
      end
    end)
  end

  @doc """
  Renames a task that has the version `base` (`nil` skips the check). The
  title is trimmed and must be unique, ignoring case.
  """
  @spec rename(Agent.agent(), String.t(), String.t(), String.t(), term()) :: result()
  def rename(server \\ __MODULE__, mutation_id, task_id, title, base) do
    title = String.trim(title)

    change(server, mutation_id, fn tasks ->
      with {:ok, task} <- fetch(tasks, task_id, base) do
        cond do
          title == "" ->
            {:error, "blank_title"}

          String.length(title) > @max_title_length ->
            {:error, "title_too_long"}

          Enum.any?(tasks, &(&1.id != task_id and same_title?(&1.title, title))) ->
            {:error, "duplicate_title"}

          title == task.title ->
            {:ok, tasks}

          true ->
            {:ok, update(tasks, task_id, &%{&1 | title: title})}
        end
      end
    end)
  end

  @doc """
  Sets the done flag of a task that has the version `base` to `done` (`nil`,
  the default, skips the check). Setting it twice is harmless.
  """
  @spec set_done(Agent.agent(), String.t(), String.t(), boolean(), term()) :: result()
  def set_done(server \\ __MODULE__, mutation_id, task_id, done, base \\ nil) do
    change(server, mutation_id, fn tasks ->
      with {:ok, task} <- fetch(tasks, task_id, base) do
        if task.done == done,
          do: {:ok, tasks},
          else: {:ok, update(tasks, task_id, &%{&1 | done: done})}
      end
    end)
  end

  @doc "Removes a task. Removing a task that is already gone succeeds."
  @spec remove(Agent.agent(), String.t(), String.t()) :: result()
  def remove(server \\ __MODULE__, mutation_id, task_id) do
    change(server, mutation_id, fn tasks -> {:ok, Enum.reject(tasks, &(&1.id == task_id))} end)
  end

  @doc "Removes every task and forgets every mutation id. For tests."
  def reset(server \\ __MODULE__) do
    Agent.update(server, &%{&1 | tasks: [], outcomes: %{}, ids: :queue.new()})
  end

  # The mutation id is looked up before `fun` runs, and so before any version
  # check: a change delivered again gets its first outcome.
  defp change(server, mutation_id, fun) do
    Agent.get_and_update(server, fn state ->
      case Map.fetch(state.outcomes, mutation_id) do
        {:ok, outcome} ->
          {result(outcome, state.tasks), state}

        :error ->
          {outcome, tasks} =
            case fun.(state.tasks) do
              {:ok, tasks} -> {:ok, tasks}
              {:error, reason} -> {{:error, reason}, state.tasks}
              :conflict -> {:conflict, state.tasks}
            end

          {result(outcome, tasks), remember(%{state | tasks: tasks}, mutation_id, outcome)}
      end
    end)
  end

  defp result(:ok, tasks), do: {:ok, tasks}
  defp result({:error, reason}, tasks), do: {:error, reason, tasks}
  defp result(:conflict, tasks), do: {:conflict, tasks}

  # The task, or :conflict when `base` is a version and the task has another.
  defp fetch(tasks, task_id, base) do
    case Enum.find(tasks, &(&1.id == task_id)) do
      nil -> {:error, "not_found"}
      %{version: version} when base != nil and base != version -> :conflict
      task -> {:ok, task}
    end
  end

  # Changes one task with `fun` and moves it to the next version.
  defp update(tasks, task_id, fun) do
    Enum.map(tasks, fn
      %{id: ^task_id} = task -> %{fun.(task) | version: task.version + 1}
      task -> task
    end)
  end

  defp remember(state, mutation_id, outcome) do
    ids = :queue.in(mutation_id, state.ids)
    outcomes = Map.put(state.outcomes, mutation_id, outcome)

    if :queue.len(ids) > state.remember do
      {{:value, oldest}, ids} = :queue.out(ids)
      %{state | ids: ids, outcomes: Map.delete(outcomes, oldest)}
    else
      %{state | ids: ids, outcomes: outcomes}
    end
  end

  defp same_title?(a, b), do: String.downcase(a) == String.downcase(b)
end
