defmodule DemoWeb.NotesLiveTest do
  # The note is one document of Demo.CRDT, shared by every test and tab.
  use DemoWeb.ConnCase, async: false

  import Phoenix.LiveViewTest

  @doc_name "notes:demo"

  defp attribute(html, selector, name) do
    html |> LazyHTML.from_document() |> LazyHTML.query(selector) |> LazyHTML.attribute(name)
  end

  defp crdt(view, payload) do
    render_hook(
      view,
      "live_slice:crdt",
      Map.merge(%{"store" => "notes", "key" => "note", "doc" => @doc_name}, payload)
    )
  end

  defp sync1(view), do: crdt(view, %{"step" => "sync1", "sv" => Base.encode64(<<0>>)})

  # An update from a new client that adds a checklist item.
  defp item_update(id, text) do
    doc = Yex.Doc.with_options(%Yex.Doc.Options{offset_kind: :utf16})

    Yex.Array.push(
      Yex.Doc.get_array(doc, "items"),
      Yex.MapPrelim.from(%{"id" => id, "text" => text, "done" => false})
    )

    {:ok, update} = Yex.encode_state_as_update(doc)
    update
  end

  # The state vector of a tab that still holds an item of the note.
  defp holding_sv(text) do
    doc = Yex.Doc.with_options(%Yex.Doc.Options{offset_kind: :utf16})
    :ok = Yex.apply_update(doc, item_update("held", text))
    {:ok, sv} = Yex.encode_state_vector(doc)
    sv
  end

  defp items_of(updates) do
    doc = Yex.Doc.new()
    for update <- updates, do: :ok = Yex.apply_update(doc, update)
    Yex.Array.to_json(Yex.Doc.get_array(doc, "items"))
  end

  test "renders the bridge with the collaborative key and the client-owned hooks", %{conn: conn} do
    {:ok, _view, html} = live(conn, ~p"/notes")

    assert attribute(html, "#notes-store", "phx-hook") == ["LiveSlice"]
    assert attribute(html, "#notes-store", "data-store") == ["notes"]
    [channels] = attribute(html, "#notes-store", "data-channels")
    assert Jason.decode!(channels) == %{"crdt" => ["note"]}

    for {id, hook} <- [
          "note-status": "NoteStatus",
          "note-body": "NoteText",
          "note-checklist": "NoteChecklist",
          "note-counter": "NoteCounter"
        ] do
      assert attribute(html, "##{id}", "phx-hook") == [hook]
      assert attribute(html, "##{id}", "phx-update") == ["ignore"]
    end
  end

  test "is linked from the header", %{conn: conn} do
    {:ok, _view, html} = live(conn, ~p"/tasks")
    assert "/notes" in attribute(html, "header a", "href")
  end

  test "syncs the shared document and relays one tab's changes to the other", %{conn: conn} do
    {:ok, first, _html} = live(conn, ~p"/notes")
    {:ok, second, _html} = live(conn, ~p"/notes")

    for view <- [first, second] do
      sync1(view)
      assert_reply(view, %{ok: true, writable: true})
    end

    id = "test-#{System.unique_integer([:positive])}"

    crdt(first, %{
      "step" => "update",
      "update" => Base.encode64(item_update(id, "From the first tab"))
    })

    assert_reply(first, %{ok: true})

    assert_push_event(second, "live_slice:crdt", %{doc: @doc_name, step: "update", update: update})

    assert [%{"id" => ^id, "text" => "From the first tab"}] = items_of([Base.decode64!(update)])
  end

  test "refuses any other document", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/notes")
    crdt(view, %{"doc" => "notes:other", "step" => "sync1", "sv" => Base.encode64(<<0>>)})
    assert_reply(view, %{ok: false, reason: "wrong_document"})
  end

  test "reads the document on the server and adds an item from there", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/notes")
    sync1(view)
    # The whole document: the new item is placed after its last item.
    assert_reply(view, %{ok: true, update: state})

    view |> element("button", "Add an item from the server") |> render_click()
    assert_push_event(view, "live_slice:crdt", %{step: "update", update: update})

    assert %{"text" => "Added by the server" <> _} =
             List.last(items_of([Base.decode64!(state), Base.decode64!(update)]))

    html = view |> element("button", "Read on the server") |> render_click()

    assert html =~
             ~r/The server holds \d+ characters?, \d+ items? \(\d+ done\) and a count of \d+/
  end

  test "deletes the note on the server: synced tabs are told at once, a tab that was away when it syncs",
       %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/notes")
    sync1(view)
    assert_reply(view, %{ok: true})

    html = view |> element("button", "Delete note") |> render_click()
    assert html =~ "The note was deleted on the server"

    assert_push_event(view, "live_slice:crdt", %{
      doc: @doc_name,
      step: "reset",
      generation: generation
    })

    assert {:ok, %{"body" => "", "items" => [], "counter" => %{}}} =
             LiveSlice.CRDT.get(Demo.CRDT, @doc_name, body: :text, items: :array, counter: :map)

    {:ok, away, _html} = live(conn, ~p"/notes")

    crdt(away, %{
      "step" => "sync1",
      "sv" => Base.encode64(holding_sv("From before the delete")),
      "generation" => nil
    })

    assert_reply(away, %{ok: false, reason: "reset", generation: ^generation})
  end
end
