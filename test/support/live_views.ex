defmodule LiveSlice.TestLive.Map do
  @moduledoc false
  use Phoenix.LiveView
  use LiveSlice, store: :map, mirror: [:selected_id, viewport: [debounce: 300]]

  @impl Phoenix.LiveView
  def mount(_params, _session, socket) do
    {:ok, assign(socket, selected_id: nil, viewport: nil, clicks: 0, store_calls: 0)}
  end

  @impl Phoenix.LiveView
  def render(assigns) do
    ~H"""
    <LiveSlice.bridge id="map-store" module={__MODULE__} />
    <p id="selected">{inspect(@selected_id)}</p>
    <p id="viewport">{inspect(@viewport)}</p>
    <p id="clicks">{@clicks}</p>
    <p id="store-calls">{@store_calls}</p>
    """
  end

  @impl Phoenix.LiveView
  def handle_event("click", _params, socket) do
    {:noreply, update(socket, :clicks, &(&1 + 1))}
  end

  def handle_event("select", %{"id" => id}, socket) do
    {:noreply, LiveSlice.patch(socket, :map, %{selected_id: id})}
  end

  def handle_event("reload", %{"version" => version}, socket) do
    {:noreply, LiveSlice.invalidate(socket, :map, :features, url: "/features?v=#{version}")}
  end

  @impl LiveSlice
  def handle_store(key, value, socket) do
    socket = update(socket, :store_calls, &(&1 + 1))
    {:noreply, assign(socket, key, value)}
  end
end

defmodule LiveSlice.TestLive.Cart do
  @moduledoc false
  use Phoenix.LiveView
  use LiveSlice, store: :cart, actions: [:add_item, :remove_item]

  @impl Phoenix.LiveView
  def mount(_params, _session, socket) do
    {:ok, assign(socket, items: [], last_meta: nil, refusals: 0)}
  end

  @impl Phoenix.LiveView
  def render(assigns) do
    ~H"""
    <LiveSlice.bridge id="cart-store" module={__MODULE__} />
    <p id="items">{Enum.join(@items, ",")}</p>
    <p id="last-meta">{inspect(@last_meta)}</p>
    <p id="refusals">{@refusals}</p>
    """
  end

  @impl LiveSlice
  def handle_action(:add_item, [sku], meta, socket) when is_binary(sku) do
    {:ok, assign(socket, items: socket.assigns.items ++ [sku], last_meta: meta)}
  end

  def handle_action(:remove_item, [sku], _meta, socket) do
    if sku in socket.assigns.items do
      items = List.delete(socket.assigns.items, sku)
      {:ok, %{items: items, count: length(items)}, assign(socket, items: items)}
    else
      {:error, %{code: "not_in_cart", sku: sku}, update(socket, :refusals, &(&1 + 1))}
    end
  end
end

defmodule LiveSlice.TestLive.Versioned do
  @moduledoc false
  use Phoenix.LiveView
  use LiveSlice, store: :note, actions: [:edit, :always_stale]

  @impl Phoenix.LiveView
  def mount(_params, _session, socket) do
    {:ok, assign(socket, note: %{text: "", version: 1}, applied: MapSet.new())}
  end

  @impl Phoenix.LiveView
  def render(assigns), do: ~H"<p id=\"note\">{@note.text}@{@note.version}</p>"

  # The recommended order: a call already applied is answered as the first
  # time, before its base is compared with the version it changed.
  @impl LiveSlice
  def handle_action(:edit, [text], %{id: id} = meta, socket) when is_binary(text) do
    note = socket.assigns.note

    cond do
      MapSet.member?(socket.assigns.applied, id) ->
        {:ok, %{note: note}, socket}

      meta[:base] != note.version ->
        {:conflict, %{note: note}, "stale", socket}

      true ->
        note = %{text: text, version: note.version + 1}
        applied = MapSet.put(socket.assigns.applied, id)
        {:ok, %{note: note}, assign(socket, note: note, applied: applied)}
    end
  end

  def handle_action(:always_stale, _args, _meta, socket) do
    {:conflict, %{note: socket.assigns.note}, socket}
  end
end

defmodule LiveSlice.TestLive.BadAction do
  @moduledoc false
  use Phoenix.LiveView
  use LiveSlice, store: :cart, actions: [:bad_return, :explode]

  @impl Phoenix.LiveView
  def mount(_params, _session, socket), do: {:ok, socket}

  @impl Phoenix.LiveView
  def render(assigns), do: ~H"<p>bad</p>"

  @impl LiveSlice
  def handle_action(:bad_return, _args, _meta, socket), do: {:noreply, socket}
  def handle_action(:explode, _args, _meta, _socket), do: raise("handle_action exploded")
end

defmodule LiveSlice.TestLive.Unencodable do
  @moduledoc false
  use Phoenix.LiveView
  use LiveSlice, store: :cart, actions: [:struct_state, :pid_state, :tuple_reason]

  @impl Phoenix.LiveView
  def mount(_params, _session, socket), do: {:ok, assign(socket, calls: 0)}

  @impl Phoenix.LiveView
  def render(assigns), do: ~H"<p id=\"calls\">{@calls}</p>"

  @impl LiveSlice
  def handle_action(:struct_state, _args, _meta, socket),
    do: {:ok, URI.parse("https://example.com"), count(socket)}

  def handle_action(:pid_state, _args, _meta, socket), do: {:ok, %{owner: self()}, count(socket)}

  def handle_action(:tuple_reason, _args, _meta, socket),
    do: {:error, {:invalid, "title"}, count(socket)}

  defp count(socket), do: update(socket, :calls, &(&1 + 1))
end

defmodule LiveSlice.TestLive.BadReturn do
  @moduledoc false
  use Phoenix.LiveView
  use LiveSlice, store: "map", mirror: [:selected_id]

  @impl Phoenix.LiveView
  def mount(_params, _session, socket), do: {:ok, socket}

  @impl Phoenix.LiveView
  def render(assigns), do: ~H"<p>bad</p>"

  @impl LiveSlice
  def handle_store(_key, _value, socket), do: {:ok, socket}
end

defmodule LiveSlice.TestLive.Notes do
  @moduledoc false
  # A collaborative key on LiveSlice.TestCRDT (started in test_helper.exs).
  # The session picks the note and the role: editors write, viewers read.
  use Phoenix.LiveView
  use LiveSlice, store: :notes, collaborative: [notes: [server: LiveSlice.TestCRDT]]

  @impl Phoenix.LiveView
  def mount(_params, session, socket) do
    {:ok, assign(socket, note_id: session["note_id"] || "1", role: session["role"] || "editor")}
  end

  @impl Phoenix.LiveView
  def render(assigns), do: ~H|<LiveSlice.bridge id="notes-store" module={__MODULE__} />|

  @impl LiveSlice
  def crdt_document(:notes, socket), do: "notes:#{socket.assigns.note_id}"

  @impl LiveSlice
  def authorize_crdt("notes:" <> _id, :read, _socket), do: true
  def authorize_crdt("notes:" <> _id, :write, socket), do: socket.assigns.role == "editor"
end

defmodule LiveSlice.TestLive.DeliveringNotes do
  @moduledoc false
  # Notes whose client may deliver, in the background, the offline changes of
  # any "notes:" document it may write, besides the one it shows.
  use Phoenix.LiveView
  use LiveSlice, store: :notes, collaborative: [notes: [server: LiveSlice.TestCRDT]]

  @impl Phoenix.LiveView
  def mount(_params, session, socket) do
    {:ok, assign(socket, note_id: session["note_id"] || "1", role: session["role"] || "editor")}
  end

  @impl Phoenix.LiveView
  def render(assigns), do: ~H|<LiveSlice.bridge id="notes-store" module={__MODULE__} />|

  @impl LiveSlice
  def crdt_document(:notes, socket), do: "notes:#{socket.assigns.note_id}"

  @impl LiveSlice
  def accept_crdt_delivery(:notes, "notes:" <> _id, _socket), do: true
  def accept_crdt_delivery(_key, _doc_name, _socket), do: false

  @impl LiveSlice
  def authorize_crdt("notes:" <> _id, :read, _socket), do: true
  def authorize_crdt("notes:" <> _id, :write, socket), do: socket.assigns.role == "editor"
  def authorize_crdt(_doc_name, _access, _socket), do: false
end

defmodule LiveSlice.TestLive.LimitedNotes do
  @moduledoc false
  # The same on LiveSlice.LimitedCRDT, whose limits are low (test_helper.exs).
  use Phoenix.LiveView
  use LiveSlice, store: :notes, collaborative: [notes: [server: LiveSlice.LimitedCRDT]]

  @impl Phoenix.LiveView
  def mount(_params, session, socket), do: {:ok, assign(socket, note_id: session["note_id"])}

  @impl Phoenix.LiveView
  def render(assigns), do: ~H|<LiveSlice.bridge id="notes-store" module={__MODULE__} />|

  @impl LiveSlice
  def crdt_document(:notes, socket), do: "limited:#{socket.assigns.note_id}"

  @impl LiveSlice
  def authorize_crdt(_doc_name, _access, _socket), do: true
end

defmodule LiveSlice.TestLive.RevocableNotes do
  @moduledoc false
  # A collaborative key whose access the app changes while the LiveView runs:
  # `{:assign, assigns}` changes the note (nil for none) or read access, and
  # `{:reauthorize, assigns}` does so and calls LiveSlice.CRDT.reauthorize/1.
  use Phoenix.LiveView
  use LiveSlice, store: :notes, collaborative: [notes: [server: LiveSlice.TestCRDT]]

  @impl Phoenix.LiveView
  def mount(_params, session, socket) do
    {:ok, assign(socket, note_id: session["note_id"], reader?: true)}
  end

  @impl Phoenix.LiveView
  def render(assigns), do: ~H|<LiveSlice.bridge id="notes-store" module={__MODULE__} />|

  @impl Phoenix.LiveView
  def handle_info({:assign, assigns}, socket), do: {:noreply, assign(socket, assigns)}

  def handle_info({:reauthorize, assigns}, socket),
    do: {:noreply, socket |> assign(assigns) |> LiveSlice.CRDT.reauthorize()}

  @impl LiveSlice
  def crdt_document(:notes, %{assigns: %{note_id: nil}}), do: nil
  def crdt_document(:notes, socket), do: "notes:#{socket.assigns.note_id}"

  @impl LiveSlice
  def authorize_crdt(_doc_name, :read, socket), do: socket.assigns.reader?
  def authorize_crdt(_doc_name, :write, _socket), do: true
end

defmodule LiveSlice.TestLive.SharedNotes do
  @moduledoc false
  # Two collaborative keys that sync the same document at first; the app
  # moves one of them to another document with `{:assign, draft_id: id}`.
  use Phoenix.LiveView

  use LiveSlice,
    store: :notes,
    collaborative: [notes: [server: LiveSlice.TestCRDT], draft: [server: LiveSlice.TestCRDT]]

  @impl Phoenix.LiveView
  def mount(_params, session, socket) do
    {:ok, assign(socket, note_id: session["note_id"], draft_id: session["note_id"])}
  end

  @impl Phoenix.LiveView
  def render(assigns), do: ~H|<LiveSlice.bridge id="notes-store" module={__MODULE__} />|

  @impl Phoenix.LiveView
  def handle_info({:assign, assigns}, socket), do: {:noreply, assign(socket, assigns)}

  @impl LiveSlice
  def crdt_document(:notes, socket), do: "notes:#{socket.assigns.note_id}"
  def crdt_document(:draft, socket), do: "notes:#{socket.assigns.draft_id}"

  @impl LiveSlice
  def authorize_crdt(_doc_name, _access, _socket), do: true
end

defmodule LiveSlice.TestLive.PatchingComponent do
  @moduledoc false
  # Patches a store from a LiveComponent.
  use Phoenix.LiveComponent

  @impl Phoenix.LiveComponent
  def render(assigns), do: ~H|<div id={@id} phx-click="patch" phx-target={@myself}>c</div>|

  @impl Phoenix.LiveComponent
  def handle_event("patch", _params, socket),
    do: {:noreply, LiveSlice.patch(socket, :board, %{from_component: true}, coalesce: true)}
end

defmodule LiveSlice.TestLive.Coalesced do
  @moduledoc false
  use Phoenix.LiveView
  use LiveSlice, store: :board, actions: [:touch, :bump], coalesce: [quiet: 40, max_wait: 5_000]

  @impl Phoenix.LiveView
  def mount(_params, _session, socket), do: {:ok, socket}

  @impl Phoenix.LiveView
  def render(assigns) do
    ~H"""
    <LiveSlice.bridge id="board-store" module={__MODULE__} />
    <.live_component module={LiveSlice.TestLive.PatchingComponent} id="patching" />
    """
  end

  # Runs `fun` on the socket, as a handler of the app would.
  @impl Phoenix.LiveView
  def handle_info({:run, fun}, socket), do: {:noreply, fun.(socket)}

  @impl Phoenix.LiveView
  def handle_event("flush", _params, socket), do: {:noreply, LiveSlice.flush_patches(socket)}

  def handle_event("patch", %{"value" => value}, socket),
    do: {:noreply, LiveSlice.patch(socket, :board, %{clicked: value})}

  # Patches, then navigates away in the same callback, flushing first or not.
  def handle_event("navigate", %{"flush" => flush?}, socket) do
    socket = LiveSlice.patch(socket, :board, %{left: true})
    socket = if flush?, do: LiveSlice.flush_patches(socket), else: socket
    {:noreply, push_navigate(socket, to: "/elsewhere")}
  end

  @impl LiveSlice
  def handle_action(:touch, _args, _meta, socket), do: {:ok, socket}

  # Patches the store (coalesced) and replies with state.
  def handle_action(:bump, [n], _meta, socket),
    do: {:ok, %{count: n + 100}, LiveSlice.patch(socket, :board, %{count: n})}
end

defmodule LiveSlice.TestLive.Plain do
  @moduledoc false
  # Patches a store without `use LiveSlice`.
  use Phoenix.LiveView

  @impl Phoenix.LiveView
  def mount(_params, _session, socket), do: {:ok, socket}

  @impl Phoenix.LiveView
  def render(assigns), do: ~H"<p>plain</p>"

  @impl Phoenix.LiveView
  def handle_info({:run, fun}, socket), do: {:noreply, fun.(socket)}
end

defmodule LiveSlice.TestActions do
  @moduledoc false
  # The server actions of the `tasks` store, defined once and attached to
  # any LiveView with `on_mount LiveSlice.TestActions`.
  use LiveSlice.Actions, store: :tasks, actions: [:add_task, :refuse]

  @impl LiveSlice.Actions
  def handle_action(:add_task, [title], meta, socket) when is_binary(title) do
    tasks = (socket.assigns[:tasks] || []) ++ [title]
    {:ok, %{tasks: tasks, id: meta.id}, Phoenix.Component.assign(socket, :tasks, tasks)}
  end

  def handle_action(:refuse, _args, _meta, socket), do: {:error, "refused", socket}
end

defmodule LiveSlice.TestLive.MapWithTasks do
  @moduledoc false
  # A LiveView of another store that drains the `tasks` queue too.
  use Phoenix.LiveView
  use LiveSlice, store: :map, mirror: [:selected_id]
  on_mount LiveSlice.TestActions

  @impl Phoenix.LiveView
  def mount(_params, _session, socket), do: {:ok, assign(socket, selected_id: nil, tasks: nil)}

  @impl Phoenix.LiveView
  def render(assigns) do
    ~H"""
    <LiveSlice.bridge id="map-store" module={__MODULE__} />
    <LiveSlice.bridge id="tasks-store" module={LiveSlice.TestActions} />
    <p id="tasks">{Enum.join(@tasks || [], ",")}</p>
    <p id="selected">{@selected_id}</p>
    """
  end

  @impl LiveSlice
  def handle_store(:selected_id, value, socket),
    do: {:noreply, assign(socket, selected_id: value)}
end

defmodule LiveSlice.TestLive.OnlyTasks do
  @moduledoc false
  # A LiveView that does not use LiveSlice itself.
  use Phoenix.LiveView
  on_mount LiveSlice.TestActions
  on_mount LiveSlice.TestActions

  @impl Phoenix.LiveView
  def mount(_params, _session, socket), do: {:ok, socket}

  @impl Phoenix.LiveView
  def render(assigns),
    do: ~H|<LiveSlice.bridge id="tasks-store" module={LiveSlice.TestActions} />|

  @impl Phoenix.LiveView
  def handle_event("other", _params, socket), do: {:noreply, socket}
end

defmodule LiveSlice.TestLive.TasksTwice do
  @moduledoc false
  # Declares the actions of `tasks` itself and attaches the module as well.
  use Phoenix.LiveView
  use LiveSlice, store: :tasks, actions: [:add_task]
  on_mount LiveSlice.TestActions

  @impl Phoenix.LiveView
  def mount(_params, _session, socket), do: {:ok, socket}

  @impl Phoenix.LiveView
  def render(assigns), do: ~H|<LiveSlice.bridge id="tasks-store" module={__MODULE__} />|

  @impl LiveSlice
  def handle_action(_action, _args, _meta, socket), do: {:ok, socket}
end

defmodule LiveSlice.TestLive.TasksMirror do
  @moduledoc false
  # Mirrors a key of `tasks` itself and leaves the store's actions to the module.
  use Phoenix.LiveView
  use LiveSlice, store: :tasks, mirror: [:filter]
  on_mount LiveSlice.TestActions

  @impl Phoenix.LiveView
  def mount(_params, _session, socket), do: {:ok, assign(socket, filter: nil, tasks: nil)}

  @impl Phoenix.LiveView
  def render(assigns),
    do:
      ~H|<LiveSlice.bridge id="tasks-store" module={__MODULE__} actions={LiveSlice.TestActions} />|

  @impl LiveSlice
  def handle_store(:filter, value, socket), do: {:noreply, assign(socket, filter: value)}
end

defmodule LiveSlice.TestLive.LayoutBridgeNotAttached do
  @moduledoc false
  # Renders the module's bridge (as a shared layout would) without attaching it.
  use Phoenix.LiveView

  @impl Phoenix.LiveView
  def mount(_params, _session, socket), do: {:ok, socket}

  @impl Phoenix.LiveView
  def render(assigns),
    do: ~H|<LiveSlice.bridge id="tasks-store" module={LiveSlice.TestActions} />|
end

defmodule LiveSlice.TestLive.MirrorBridgeNotAttached do
  @moduledoc false
  # Names the module on its bridge but forgot `on_mount LiveSlice.TestActions`.
  use Phoenix.LiveView
  use LiveSlice, store: :tasks, mirror: [:filter]

  @impl Phoenix.LiveView
  def mount(_params, _session, socket), do: {:ok, socket}

  @impl Phoenix.LiveView
  def render(assigns),
    do:
      ~H|<LiveSlice.bridge id="tasks-store" module={__MODULE__} actions={LiveSlice.TestActions} />|

  @impl LiveSlice
  def handle_store(:filter, _value, socket), do: {:noreply, socket}
end

defmodule LiveSlice.TestLive.LimitedDeliveringNotes do
  @moduledoc false
  # Background deliveries on LiveSlice.LimitedCRDT (3 updates per minute).
  use Phoenix.LiveView
  use LiveSlice, store: :notes, collaborative: [notes: [server: LiveSlice.LimitedCRDT]]

  @impl Phoenix.LiveView
  def mount(_params, session, socket), do: {:ok, assign(socket, note_id: session["note_id"])}

  @impl Phoenix.LiveView
  def render(assigns), do: ~H|<LiveSlice.bridge id="notes-store" module={__MODULE__} />|

  @impl LiveSlice
  def crdt_document(:notes, socket), do: "limited:#{socket.assigns.note_id}"

  @impl LiveSlice
  def accept_crdt_delivery(:notes, "limited:" <> _id, _socket), do: true

  @impl LiveSlice
  def authorize_crdt(_doc_name, _access, _socket), do: true
end
