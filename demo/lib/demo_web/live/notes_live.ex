defmodule DemoWeb.NotesLive do
  @moduledoc """
  A note that every open tab edits at once: a text, a checklist and a
  counter, kept in one Yjs document (`"notes:demo"`) that merges everybody's
  changes, also those made offline.

  The document is the collaborative key `note` of the client store `notes`
  (see `assets/js/notes_store.js`), and `Demo.CRDT` (a `LiveSlice.CRDT`
  server in the supervision tree, with the in-memory persistence) holds the
  server's copy. This LiveView only names the document and authorizes access;
  the client hooks draw and edit it. The buttons at the bottom show the
  server-side API: one reads the document with `LiveSlice.CRDT.get/3`, one
  adds an item with `LiveSlice.CRDT.change/4`, which reaches every tab, and
  one deletes the note with `LiveSlice.CRDT.delete/2`: every tab drops its
  copy (a tab that was offline does so when it reconnects, instead of
  bringing the old note back) and says so.

  Everyone may read, write and delete the demo note. A real app would decide
  in `authorize_crdt/3` from the signed-in user, for example letting viewers
  read only, and check who may delete in its own event handler: deleting is
  a server call, which no client message of the sync can make.
  """
  use DemoWeb, :live_view
  use LiveSlice, store: :notes, collaborative: [note: [server: Demo.CRDT]]

  # assets/js/notes_store.js names the same document and root types.
  @doc_name "notes:demo"
  @shape [body: :text, items: :array, counter: :map]

  @impl Phoenix.LiveView
  def mount(_params, _session, socket) do
    {:ok, assign(socket, page_title: "Notes", server_view: nil)}
  end

  @impl LiveSlice
  def crdt_document(:note, _socket), do: @doc_name

  @impl LiveSlice
  def authorize_crdt(@doc_name, _access, _socket), do: true

  @impl Phoenix.LiveView
  def handle_event("read_on_server", _params, socket) do
    {:noreply,
     assign(socket, server_view: summary(LiveSlice.CRDT.get(Demo.CRDT, @doc_name, @shape)))}
  end

  def handle_event("add_from_server", _params, socket) do
    stamp = Calendar.strftime(DateTime.utc_now(), "%H:%M:%S")

    :ok =
      LiveSlice.CRDT.change(Demo.CRDT, @doc_name, @shape, fn %{items: items} ->
        Yex.Array.push(
          items,
          Yex.MapPrelim.from(%{
            "id" => "server-#{System.unique_integer([:positive])}",
            "text" => "Added by the server at #{stamp} UTC",
            "done" => false
          })
        )
      end)

    {:noreply, socket}
  end

  def handle_event("delete_note", _params, socket) do
    message =
      case LiveSlice.CRDT.delete(Demo.CRDT, @doc_name) do
        {:ok, _generation} ->
          "The note was deleted on the server: every tab starts over with an empty note."

        {:error, reason} ->
          "The server could not delete the note: #{inspect(reason)}"
      end

    {:noreply, assign(socket, server_view: message)}
  end

  defp summary({:ok, %{"body" => body, "items" => items, "counter" => counter}}) do
    count = counter |> Map.values() |> Enum.sum() |> trunc()
    done = Enum.count(items, &(&1["done"] == true))

    "The server holds #{plural(String.length(body), "character")}, " <>
      "#{plural(length(items), "item")} (#{done} done) and a count of #{count}."
  end

  defp summary({:error, reason}), do: "The server could not read the note: #{inspect(reason)}"

  defp plural(1, word), do: "1 #{word}"
  defp plural(n, word), do: "#{n} #{word}s"

  @impl Phoenix.LiveView
  def render(assigns) do
    ~H"""
    <Layouts.app flash={@flash} active={:notes}>
      <LiveSlice.bridge id="notes-store" module={__MODULE__} />

      <Layouts.intro page={:notes}>
        <:step>
          Open this page in two windows and type in both: the text, the checklist and the count
          merge as you go.
        </:step>
        <:step>
          Press <strong>Simulate offline</strong>
          in one, edit both, then reconnect it: everything merges, with nothing to resolve.
        </:step>
        <:step>
          Press <strong>Delete note</strong>: every tab starts over, and a tab that was offline
          drops its copy instead of bringing the old note back.
        </:step>
        <:note>
          No change is ever refused, which is why this suits shared notes and not data with rules.
        </:note>
      </Layouts.intro>

      <Layouts.example>
        <%!-- One hook for the sync state, in the header row, and the notice of a
             deleted note, above the note: `contents` places both. --%>
        <div id="note-status" phx-hook="NoteStatus" phx-update="ignore" class="contents">
          <div class="example-controls">
            <span data-sync-status data-state="connecting" class="state-label">Connecting…</span>
            <button type="button" data-action="toggle-offline" class="btn btn-sm btn-line" disabled>
              Simulate offline
            </button>
          </div>
          <div class="notice notice-warning example-notice">
            <.icon name="hero-arrow-path-rounded-square-mini" class="notice-icon" />
            <p data-reset-notice role="status" hidden></p>
          </div>
        </div>

        <div class="example-main">
          <section class="example-part">
            <label for="note-body" class="state-heading block">Text</label>
            <%!-- Enabled and filled by the hook. --%>
            <textarea
              id="note-body"
              phx-hook="NoteText"
              phx-update="ignore"
              rows="6"
              class="field-text"
              placeholder="Write here; other tabs see it as you type."
              disabled
            ></textarea>
          </section>

          <section id="note-checklist" phx-hook="NoteChecklist" phx-update="ignore">
            <form data-item-form autocomplete="off" class="example-form">
              <h3 class="state-heading">Checklist</h3>
              <fieldset class="flex gap-2" disabled>
                <input
                  type="text"
                  name="text"
                  placeholder="Add an item"
                  aria-label="New item"
                  class="input input-sm min-w-0 flex-1"
                />
                <button type="submit" class="btn btn-sm btn-primary">Add</button>
              </fieldset>
            </form>
            <ul data-items class="example-rows">
              <li class="px-4 py-3 text-sm text-base-content/65">Loading…</li>
            </ul>
          </section>

          <section
            id="note-counter"
            phx-hook="NoteCounter"
            phx-update="ignore"
            class="example-part flex flex-wrap items-center gap-x-6 gap-y-2"
          >
            <h3 class="state-heading m-0">Counter</h3>
            <span>
              Total <strong data-counter-total class="counter-value">0</strong>
            </span>
            <span class="text-muted">
              From this tab <span data-counter-mine class="counter-value">0</span>
            </span>
            <button
              type="button"
              data-counter-increment
              class="btn btn-sm btn-line ml-auto"
              aria-label="Add one to the counter"
              disabled
            >
              +1
            </button>
          </section>
        </div>

        <aside class="example-state" aria-label="On the server">
          <section class="state-section">
            <h3 class="state-heading">On the server</h3>
            <div class="grid gap-2">
              <button type="button" phx-click="read_on_server" class="btn btn-sm btn-line">
                Read on the server
              </button>
              <button type="button" phx-click="add_from_server" class="btn btn-sm btn-line">
                Add an item from the server
              </button>
              <button
                type="button"
                phx-click="delete_note"
                data-confirm="Delete the note for every tab and browser?"
                class="btn btn-sm btn-line btn-danger"
              >
                Delete note
              </button>
            </div>
            <div :if={@server_view} id="server-view" class="notice notice-info" role="status">
              <.icon name="hero-server-mini" class="notice-icon" />
              <p>{@server_view}</p>
            </div>
          </section>
        </aside>
      </Layouts.example>

      <Layouts.calls page={:notes} />
    </Layouts.app>
    """
  end
end
