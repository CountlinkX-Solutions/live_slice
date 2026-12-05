defmodule LiveSlice.CRDTLiveTest do
  use ExUnit.Case, async: true

  import Phoenix.ConnTest
  import Phoenix.LiveViewTest

  alias LiveSlice.TestLive
  alias LiveSlice.TestYjs

  @endpoint LiveSlice.TestEndpoint

  # Each test edits its own note, so tests do not share documents.
  setup do
    %{note: "n#{System.unique_integer([:positive])}"}
  end

  defp open(note, opts \\ []) do
    view = Keyword.get(opts, :view, TestLive.Notes)
    session = %{"note_id" => note, "role" => Keyword.get(opts, :role, "editor")}
    {:ok, live, _html} = live_isolated(build_conn(), view, session: session)
    live
  end

  defp crdt(view, payload) do
    render_hook(
      view,
      "live_slice:crdt",
      Map.merge(%{"store" => "notes", "key" => "notes"}, payload)
    )
  end

  defp sync1(view, doc_name, client \\ TestYjs.doc()) do
    crdt(view, %{
      "doc" => doc_name,
      "step" => "sync1",
      "sv" => Base.encode64(TestYjs.state_vector(client))
    })
  end

  defp push_update(view, doc_name, update) do
    crdt(view, %{"doc" => doc_name, "step" => "update", "update" => Base.encode64(update)})
  end

  test "the bridge lists the collaborative keys in data-channels" do
    html = render_component(&LiveSlice.bridge/1, id: "notes-store", module: TestLive.Notes)
    [channels] = html |> LazyHTML.from_fragment() |> LazyHTML.attribute("data-channels")
    assert Jason.decode!(channels) == %{"crdt" => ["notes"]}

    plain = render_component(&LiveSlice.bridge/1, id: "s", store: :notes)
    assert plain |> LazyHTML.from_fragment() |> LazyHTML.attribute("data-channels") == []
  end

  test "sync1 answers the update the client lacks, the server's state vector and writable", %{
    note: note
  } do
    doc_name = "notes:#{note}"

    :ok =
      LiveSlice.CRDT.change(LiveSlice.TestCRDT, doc_name, :map, &Yex.Map.set(&1, "title", "Hi"))

    view = open(note)
    client = TestYjs.doc()

    sync1(view, doc_name, client)
    assert_reply(view, %{ok: true, update: update, sv: sv, writable: true})
    :ok = Yex.apply_update(client, Base.decode64!(update))
    assert TestYjs.root_json(client) == %{"title" => "Hi"}
    assert Base.decode64!(sv) == TestYjs.state_vector(client)
  end

  test "an update from one LiveView is pushed to the other LiveViews of the document only", %{
    note: note
  } do
    doc_name = "notes:#{note}"
    first = open(note)
    second = open(note)
    elsewhere = open("other-#{note}")

    for {view, name} <- [
          {first, doc_name},
          {second, doc_name},
          {elsewhere, "notes:other-#{note}"}
        ] do
      sync1(view, name)
      assert_reply(view, %{ok: true})
    end

    push_update(first, doc_name, TestYjs.map_update("from", "first"))
    assert_reply(first, %{ok: true})

    assert_push_event(second, "live_slice:crdt", %{
      store: "notes",
      key: "notes",
      doc: ^doc_name,
      step: "update",
      update: update
    })

    assert TestYjs.json_of(Base.decode64!(update)) == %{"from" => "first"}
    refute_push_event(first, "live_slice:crdt", %{step: "update"})
    refute_push_event(elsewhere, "live_slice:crdt", %{step: "update"})
    assert LiveSlice.CRDT.get(LiveSlice.TestCRDT, doc_name, :map) == {:ok, %{"from" => "first"}}
  end

  test "a viewer receives updates but its own are refused", %{note: note} do
    doc_name = "notes:#{note}"
    viewer = open(note, role: "viewer")
    editor = open(note)

    sync1(viewer, doc_name)
    assert_reply(viewer, %{ok: true, writable: false})
    sync1(editor, doc_name)
    assert_reply(editor, %{ok: true, writable: true})

    push_update(viewer, doc_name, TestYjs.map_update("nope", true))
    assert_reply(viewer, %{ok: false, reason: "forbidden"})

    push_update(editor, doc_name, TestYjs.map_update("yes", true))
    assert_push_event(viewer, "live_slice:crdt", %{step: "update"})
    assert LiveSlice.CRDT.get(LiveSlice.TestCRDT, doc_name, :map) == {:ok, %{"yes" => true}}
  end

  test "the document name comes from the server: another one is refused", %{note: note} do
    view = open(note)
    sync1(view, "notes:someone-else")
    assert_reply(view, %{ok: false, reason: "wrong_document"})

    push_update(view, "notes:someone-else", TestYjs.map_update("x", 1))
    assert_reply(view, %{ok: false, reason: "wrong_document"})
  end

  test "an update before sync1 is refused", %{note: note} do
    view = open(note)
    push_update(view, "notes:#{note}", TestYjs.map_update("x", 1))
    assert_reply(view, %{ok: false, reason: "not_synced"})
  end

  test "refuses unknown keys and stores, and malformed payloads", %{note: note} do
    view = open(note)
    doc_name = "notes:#{note}"

    crdt(view, %{"key" => "other", "doc" => doc_name, "step" => "sync1", "sv" => "AA=="})
    assert_reply(view, %{ok: false, reason: "unknown_key"})

    crdt(view, %{"store" => "other", "doc" => doc_name, "step" => "sync1", "sv" => "AA=="})
    assert_reply(view, %{ok: false, reason: "unknown_store"})

    for payload <- [
          %{"doc" => doc_name, "step" => "sync1", "sv" => "not base64!"},
          %{"doc" => doc_name, "step" => "sync1"},
          %{"doc" => doc_name, "step" => "jump"},
          %{"doc" => 42, "step" => "sync1", "sv" => "AA=="},
          %{"step" => "sync1", "sv" => "AA=="}
        ] do
      crdt(view, payload)
      assert_reply(view, %{ok: false, reason: "invalid_payload"})
    end

    sync1(view, doc_name)
    assert_reply(view, %{ok: true})

    crdt(view, %{
      "doc" => doc_name,
      "step" => "update",
      "update" => Base.encode64(<<1, 2, 3, 250>>)
    })

    assert_reply(view, %{ok: false, reason: "invalid_update"})
  end

  test "limits the size and the rate of a client's updates", %{note: note} do
    view = open(note, view: TestLive.LimitedNotes)
    doc_name = "limited:#{note}"
    sync1(view, doc_name)
    assert_reply(view, %{ok: true})

    push_update(view, doc_name, TestYjs.map_update("text", String.duplicate("x", 200)))
    assert_reply(view, %{ok: false, reason: "too_large"})

    replies =
      for i <- 1..4 do
        push_update(view, doc_name, TestYjs.map_update("k#{i}", i))
        assert_reply(view, reply)
        reply
      end

    assert [%{ok: true}, %{ok: true}, limited, again] = replies

    # How long the client should wait: what is left of the window (60 s).
    for reply <- [limited, again] do
      assert %{ok: false, reason: "rate_limited", retry_after: retry_after} = reply
      assert retry_after in 1..60_000
    end

    assert again.retry_after <= limited.retry_after
  end

  describe "access that changes while the LiveView runs" do
    defp subscribed?(doc_name, view) do
      {:ok, doc} = LiveSlice.CRDT.document(LiveSlice.TestCRDT, doc_name)
      Map.has_key?(:sys.get_state(doc).assigns.subscribers, view.pid)
    end

    setup %{note: note} do
      doc_name = "notes:#{note}"
      victim = open(note, view: TestLive.RevocableNotes)
      other = open(note, view: TestLive.RevocableNotes)

      for view <- [victim, other] do
        sync1(view, doc_name)
        assert_reply(view, %{ok: true})
      end

      %{doc_name: doc_name, victim: victim, other: other}
    end

    test "a LiveView that lost read access gets no more updates, is unsubscribed and its client told",
         %{doc_name: doc_name, victim: victim, other: other} do
      send(victim.pid, {:assign, reader?: false})

      push_update(other, doc_name, TestYjs.map_update("secret", "after revocation"))
      assert_reply(other, %{ok: true})

      assert_push_event(victim, "live_slice:crdt", %{
        store: "notes",
        key: "notes",
        doc: ^doc_name,
        step: "refused",
        reason: "forbidden"
      })

      refute_push_event(victim, "live_slice:crdt", %{step: "update"})
      refute subscribed?(doc_name, victim)

      # Nothing more reaches it, not even another refusal.
      push_update(other, doc_name, TestYjs.map_update("more", true))
      assert_reply(other, %{ok: true})
      refute_push_event(victim, "live_slice:crdt", %{})

      # Its client is refused when it syncs again.
      sync1(victim, doc_name)
      assert_reply(victim, %{ok: false, reason: "forbidden"})
    end

    test "a LiveView whose crdt_document/2 now names another document gets no more updates",
         %{note: note, doc_name: doc_name, victim: victim, other: other} do
      send(victim.pid, {:assign, note_id: "elsewhere-#{note}"})

      push_update(other, doc_name, TestYjs.map_update("x", 1))
      assert_reply(other, %{ok: true})

      assert_push_event(victim, "live_slice:crdt", %{
        doc: ^doc_name,
        step: "refused",
        reason: "wrong_document"
      })

      refute_push_event(victim, "live_slice:crdt", %{step: "update"})
      refute subscribed?(doc_name, victim)
    end

    test "reauthorize/1 applies a revocation at once, without waiting for a change",
         %{doc_name: doc_name, victim: victim, other: other} do
      send(victim.pid, {:reauthorize, reader?: false})

      assert_push_event(victim, "live_slice:crdt", %{
        doc: ^doc_name,
        step: "refused",
        reason: "forbidden"
      })

      refute subscribed?(doc_name, victim)
      assert subscribed?(doc_name, other)

      # A LiveView whose access is unchanged keeps its subscription.
      send(other.pid, {:reauthorize, []})
      refute_push_event(other, "live_slice:crdt", %{step: "refused"})
      assert subscribed?(doc_name, other)
    end
  end

  describe "a document the LiveView names after the client asked for it" do
    test "a sync1 refused as wrong_document gets one resync once crdt_document/2 names it", %{
      note: note
    } do
      view = open(note, view: TestLive.RevocableNotes)
      later = "notes:later-#{note}"

      sync1(view, later)
      assert_reply(view, %{ok: false, reason: "wrong_document"})
      refute_push_event(view, "live_slice:crdt", %{step: "resync"})

      send(view.pid, {:assign, note_id: "later-#{note}"})

      assert_push_event(view, "live_slice:crdt", %{
        store: "notes",
        key: "notes",
        doc: ^later,
        step: "resync"
      })

      # Once: later renders do not repeat it.
      send(view.pid, {:assign, reader?: false})
      send(view.pid, {:assign, reader?: true})
      refute_push_event(view, "live_slice:crdt", %{step: "resync"})

      sync1(view, later)
      assert_reply(view, %{ok: true})
    end

    test "no_document waits the same way", %{note: note} do
      view = open(note, view: TestLive.RevocableNotes)
      send(view.pid, {:assign, note_id: nil})
      doc_name = "notes:#{note}"

      sync1(view, doc_name)
      assert_reply(view, %{ok: false, reason: "no_document"})

      send(view.pid, {:assign, note_id: note})
      assert_push_event(view, "live_slice:crdt", %{doc: ^doc_name, step: "resync"})
    end

    test "only the last name a key was refused for is awaited", %{note: note} do
      view = open(note, view: TestLive.RevocableNotes)

      sync1(view, "notes:first-#{note}")
      assert_reply(view, %{ok: false, reason: "wrong_document"})
      sync1(view, "notes:second-#{note}")
      assert_reply(view, %{ok: false, reason: "wrong_document"})

      send(view.pid, {:assign, note_id: "first-#{note}"})
      refute_push_event(view, "live_slice:crdt", %{step: "resync"})

      second = "notes:second-#{note}"
      send(view.pid, {:assign, note_id: "second-#{note}"})
      assert_push_event(view, "live_slice:crdt", %{doc: ^second, step: "resync"})
    end

    test "a key refused while it synced gets a resync once its document is named again", %{
      note: note
    } do
      doc_name = "notes:#{note}"
      victim = open(note, view: TestLive.RevocableNotes)
      other = open(note, view: TestLive.RevocableNotes)

      for view <- [victim, other] do
        sync1(view, doc_name)
        assert_reply(view, %{ok: true})
      end

      send(victim.pid, {:assign, note_id: "elsewhere-#{note}"})
      push_update(other, doc_name, TestYjs.map_update("x", 1))
      assert_reply(other, %{ok: true})
      assert_push_event(victim, "live_slice:crdt", %{step: "refused", reason: "wrong_document"})

      send(victim.pid, {:assign, note_id: note})
      assert_push_event(victim, "live_slice:crdt", %{doc: ^doc_name, step: "resync"})
    end

    test "a refusal for another reason is not awaited", %{note: note} do
      view = open(note, view: TestLive.RevocableNotes)
      send(view.pid, {:assign, reader?: false})
      doc_name = "notes:#{note}"

      sync1(view, doc_name)
      assert_reply(view, %{ok: false, reason: "forbidden"})

      send(view.pid, {:assign, reader?: true})
      refute_push_event(view, "live_slice:crdt", %{step: "resync"})
    end
  end

  describe "two keys of one LiveView on the same document" do
    setup %{note: note} do
      doc_name = "notes:#{note}"
      shared = open(note, view: TestLive.SharedNotes)
      other = open(note)

      for key <- ["notes", "draft"] do
        sync1_key(shared, key, doc_name)
        assert_reply(shared, %{ok: true})
      end

      sync1(other, doc_name)
      assert_reply(other, %{ok: true})
      %{doc_name: doc_name, shared: shared, other: other}
    end

    defp sync1_key(view, key, doc_name) do
      crdt(view, %{
        "key" => key,
        "doc" => doc_name,
        "step" => "sync1",
        "sv" => Base.encode64(TestYjs.state_vector(TestYjs.doc()))
      })
    end

    # Pushes an update from `other` and returns it as the shared view receives it.
    defp change_from(other, doc_name, key, value) do
      update = TestYjs.map_update(key, value)
      push_update(other, doc_name, update)
      assert_reply(other, %{ok: true})
      Base.encode64(update)
    end

    test "a key that leaves the document does not stop the other key's updates", %{
      note: note,
      doc_name: doc_name,
      shared: shared,
      other: other
    } do
      send(shared.pid, {:assign, draft_id: "elsewhere-#{note}"})

      change_from(other, doc_name, "first", 1)
      assert_push_event(shared, "live_slice:crdt", %{key: "draft", step: "refused"})

      second = change_from(other, doc_name, "second", 2)

      assert_push_event(shared, "live_slice:crdt", %{
        key: "notes",
        doc: ^doc_name,
        step: "update",
        update: ^second
      })
    end

    test "a key that syncs another document does not stop the other key's updates", %{
      note: note,
      doc_name: doc_name,
      shared: shared,
      other: other
    } do
      elsewhere = "notes:elsewhere-#{note}"
      send(shared.pid, {:assign, draft_id: "elsewhere-#{note}"})
      sync1_key(shared, "draft", elsewhere)
      assert_reply(shared, %{ok: true})

      update = change_from(other, doc_name, "after", true)

      assert_push_event(shared, "live_slice:crdt", %{
        key: "notes",
        doc: ^doc_name,
        step: "update",
        update: ^update
      })
    end
  end

  describe "sync2, what the server lacks after sync1" do
    # LimitedNotes: at most 100 bytes per update, 2000 per document, 3 updates per minute.
    defp sync2(view, doc_name, update) do
      crdt(view, %{"doc" => doc_name, "step" => "sync2", "update" => Base.encode64(update)})
    end

    # What the server lacks of `client`, as the binding computes it from the sync1 reply.
    defp missing(view, doc_name, client) do
      sync1(view, doc_name, client)
      assert_reply(view, %{ok: true, sv: sv})
      {:ok, update} = Yex.encode_state_as_update(client, Base.decode64!(sv))
      update
    end

    defp client_with(text) do
      client = TestYjs.doc()
      Yex.Map.set(Yex.Doc.get_map(client, "root"), "text", text)
      client
    end

    test "restores a document larger than max_update_bytes into an empty server document", %{
      note: note
    } do
      view = open(note, view: TestLive.LimitedNotes)
      doc_name = "limited:#{note}"
      text = String.duplicate("x", 1_200)
      update = missing(view, doc_name, client_with(text))
      assert byte_size(update) > 1_000

      sync2(view, doc_name, update)
      assert_reply(view, %{ok: true})
      assert LiveSlice.CRDT.get(LiveSlice.LimitedCRDT, doc_name, :map) == {:ok, %{"text" => text}}

      # It counts against the rate limit by its size (13 updates of 100 bytes), so
      # a client cannot use it to send more than the limit allows.
      push_update(view, doc_name, TestYjs.map_update("next", 1))
      assert_reply(view, %{ok: false, reason: "rate_limited", retry_after: _})
    end

    test "is accepted once per sync1, from a writer that synced", %{note: note} do
      view = open(note, view: TestLive.LimitedNotes)
      doc_name = "limited:#{note}"

      sync2(view, doc_name, TestYjs.map_update("early", 1))
      assert_reply(view, %{ok: false, reason: "not_synced"})

      update = missing(view, doc_name, client_with("first"))
      sync2(view, doc_name, update)
      assert_reply(view, %{ok: true})
      sync2(view, doc_name, TestYjs.map_update("again", 1))
      assert_reply(view, %{ok: false, reason: "not_synced"})

      update = missing(view, doc_name, client_with("second"))
      sync2(view, doc_name, update)
      assert_reply(view, %{ok: true})

      viewer = open(note, role: "viewer")
      viewer_doc = "notes:#{note}"
      update = missing(viewer, viewer_doc, client_with("nope"))
      sync2(viewer, viewer_doc, update)
      assert_reply(viewer, %{ok: false, reason: "forbidden"})
    end

    test "is still bound by max_document_bytes", %{note: note} do
      view = open(note, view: TestLive.LimitedNotes)
      doc_name = "limited:#{note}"
      update = missing(view, doc_name, client_with(String.duplicate("x", 3_000)))

      sync2(view, doc_name, update)
      assert_reply(view, %{ok: false, reason: "too_large"})
      assert LiveSlice.CRDT.get(LiveSlice.LimitedCRDT, doc_name, :map) == {:ok, %{}}

      # What fits the document but not the room left in it is refused too. (Each
      # step from another LiveView: the refused sync2 used up this one's window.)
      second = open(note, view: TestLive.LimitedNotes)
      update = missing(second, doc_name, client_with(String.duplicate("y", 1_500)))
      sync2(second, doc_name, update)
      assert_reply(second, %{ok: true})

      third = open(note, view: TestLive.LimitedNotes)
      update = missing(third, doc_name, client_with(String.duplicate("z", 900)))
      sync2(third, doc_name, update)
      assert_reply(third, %{ok: false, reason: "document_too_large"})
    end
  end

  describe "background delivery" do
    defp deliver1(view, doc_name, client, generation \\ nil) do
      crdt(view, %{
        "doc" => doc_name,
        "step" => "deliver1",
        "sv" => Base.encode64(TestYjs.state_vector(client)),
        "generation" => generation
      })
    end

    defp deliver2(view, doc_name, update) do
      crdt(view, %{"doc" => doc_name, "step" => "deliver2", "update" => Base.encode64(update)})
    end

    defp offline_copy(key) do
      client = TestYjs.doc()
      Yex.Map.set(Yex.Doc.get_map(client, "root"), key, true)
      client
    end

    test "a LiveView without accept_crdt_delivery/3 refuses it", %{note: note} do
      view = open(note)
      deliver1(view, "notes:other-#{note}", offline_copy("x"))
      assert_reply(view, %{ok: false, reason: "not_deliverable"})
    end

    test "delivers the changes of a document the LiveView does not show, without subscribing to it",
         %{note: note} do
      view = open(note, view: TestLive.DeliveringNotes)
      other = "notes:other-#{note}"
      client = offline_copy("typed offline")

      deliver1(view, other, client)
      assert_reply(view, %{ok: true, sv: sv, generation: nil})
      {:ok, missing} = Yex.encode_state_as_update(client, Base.decode64!(sv))
      deliver2(view, other, missing)
      assert_reply(view, %{ok: true})

      assert LiveSlice.CRDT.get(LiveSlice.TestCRDT, other, :map) ==
               {:ok, %{"typed offline" => true}}

      # Once per deliver1, and the client receives nothing of that document.
      deliver2(view, other, missing)
      assert_reply(view, %{ok: false, reason: "not_synced"})
      :ok = LiveSlice.CRDT.change(LiveSlice.TestCRDT, other, :map, &Yex.Map.set(&1, "later", 1))
      refute_push_event(view, "live_slice:crdt", %{doc: ^other}, 50)
    end

    test "the LiveView's own document and the documents it refuses go through the same checks",
         %{note: note} do
      viewer = open(note, view: TestLive.DeliveringNotes, role: "viewer")
      deliver1(viewer, "notes:x-#{note}", offline_copy("x"))
      assert_reply(viewer, %{ok: false, reason: "forbidden"})

      editor = open(note, view: TestLive.DeliveringNotes)
      deliver1(editor, "drafts:#{note}", offline_copy("x"))
      assert_reply(editor, %{ok: false, reason: "not_deliverable"})

      deliver2(editor, "notes:never-#{note}", TestYjs.map_update("x", true))
      assert_reply(editor, %{ok: false, reason: "not_synced"})
    end

    test "a copy of a deleted generation is answered reset with the metadata, and nothing is taken",
         %{note: note} do
      view = open(note, view: TestLive.DeliveringNotes)
      other = "notes:deleted-#{note}"
      :ok = LiveSlice.CRDT.change(LiveSlice.TestCRDT, other, :map, &Yex.Map.set(&1, "old", true))
      {:ok, generation} = LiveSlice.CRDT.delete(LiveSlice.TestCRDT, other, meta: %{by: "Ana"})

      deliver1(view, other, offline_copy("stale"))

      assert_reply(view, %{
        ok: false,
        reason: "reset",
        generation: ^generation,
        meta: %{"by" => "Ana"}
      })

      deliver2(view, other, TestYjs.map_update("stale", true))
      assert_reply(view, %{ok: false, reason: "not_synced"})
      assert LiveSlice.CRDT.get(LiveSlice.TestCRDT, other, :map) == {:ok, %{}}
    end

    test "deliveries count in the key's rate-limit window with the binding's updates", %{
      note: note
    } do
      view = open(note, view: TestLive.LimitedDeliveringNotes)
      doc_name = "limited:#{note}"
      sync1(view, doc_name)
      assert_reply(view, %{ok: true})

      for i <- 1..3 do
        push_update(view, doc_name, TestYjs.map_update("k#{i}", i))
        assert_reply(view, %{ok: true})
      end

      # The window (3 per minute) is used up by the binding: a delivery waits too.
      deliver1(view, "limited:other-#{note}", offline_copy("x"))
      assert_reply(view, %{ok: false, reason: "rate_limited", retry_after: retry_after})
      assert retry_after in 1..60_000
    end

    test "deliver1 is counted, so a client cannot start document processes without bound", %{
      note: note
    } do
      view = open(note, view: TestLive.LimitedDeliveringNotes)

      replies =
        for i <- 1..10 do
          deliver1(view, "limited:peek-#{note}-#{i}", offline_copy("x"))
          assert_reply(view, reply)
          reply
        end

      assert Enum.count(replies, &(&1.ok == true)) == 3
      assert Enum.all?(Enum.drop(replies, 3), &(&1.reason == "rate_limited"))

      started =
        Enum.count(1..10, fn i ->
          Registry.lookup(LiveSlice.LimitedCRDT.Registry, "limited:peek-#{note}-#{i}") != []
        end)

      assert started == 3
    end

    test "a delete between deliver1 and deliver2 refuses the delivery", %{note: note} do
      view = open(note, view: TestLive.DeliveringNotes)
      other = "notes:raced-#{note}"
      client = offline_copy("raced")

      deliver1(view, other, client)
      assert_reply(view, %{ok: true, sv: sv})
      {:ok, _generation} = LiveSlice.CRDT.delete(LiveSlice.TestCRDT, other, [])
      {:ok, missing} = Yex.encode_state_as_update(client, Base.decode64!(sv))
      deliver2(view, other, missing)
      assert_reply(view, %{ok: false, reason: "reset"})
      assert LiveSlice.CRDT.get(LiveSlice.TestCRDT, other, :map) == {:ok, %{}}
    end
  end

  describe "deleted documents and generations" do
    defp sync1_with(view, doc_name, client, generation) do
      crdt(view, %{
        "doc" => doc_name,
        "step" => "sync1",
        "sv" => Base.encode64(TestYjs.state_vector(client)),
        "generation" => generation
      })
    end

    defp holding(key) do
      client = TestYjs.doc()
      Yex.Map.set(Yex.Doc.get_map(client, "root"), key, true)
      client
    end

    defp delete!(doc_name) do
      {:ok, generation} = LiveSlice.CRDT.delete(LiveSlice.TestCRDT, doc_name)
      generation
    end

    test "sync1 answers the server's generation, nil for a document never deleted", %{note: note} do
      view = open(note)
      sync1(view, "notes:#{note}")
      assert_reply(view, %{ok: true, generation: nil})
    end

    test "a LiveView syncing the document when it is deleted tells its client at once and leaves it",
         %{note: note} do
      doc_name = "notes:#{note}"
      view = open(note)
      sync1(view, doc_name)
      assert_reply(view, %{ok: true})

      delete!(doc_name)

      assert_push_event(view, "live_slice:crdt", %{
        store: "notes",
        key: "notes",
        doc: ^doc_name,
        step: "reset",
        generation: generation
      })

      assert is_binary(generation)
      push_update(view, doc_name, TestYjs.map_update("late", true))
      assert_reply(view, %{ok: false, reason: "not_synced"})

      # The client, having dropped its copy, syncs the new document.
      sync1_with(view, doc_name, TestYjs.doc(), generation)
      assert_reply(view, %{ok: true, generation: ^generation})
      assert LiveSlice.CRDT.get(LiveSlice.TestCRDT, doc_name, :map) == {:ok, %{}}
    end

    test "a client holding a copy of the deleted document is told to reset, and its content is not taken",
         %{note: note} do
      doc_name = "notes:#{note}"

      :ok =
        LiveSlice.CRDT.change(LiveSlice.TestCRDT, doc_name, :map, &Yex.Map.set(&1, "old", true))

      delete!(doc_name)
      view = open(note)
      stale = holding("old")

      sync1_with(view, doc_name, stale, nil)
      assert_reply(view, %{ok: false, reason: "reset", generation: generation})

      {:ok, everything} = Yex.encode_state_as_update(stale)
      crdt(view, %{"doc" => doc_name, "step" => "sync2", "update" => Base.encode64(everything)})
      assert_reply(view, %{ok: false, reason: "not_synced"})
      assert LiveSlice.CRDT.get(LiveSlice.TestCRDT, doc_name, :map) == {:ok, %{}}

      sync1_with(view, doc_name, TestYjs.doc(), generation)
      assert_reply(view, %{ok: true, generation: ^generation})
    end

    test "a server without a record restores a copy whatever its generation (an in-memory restart)",
         %{note: note} do
      doc_name = "notes:#{note}"
      view = open(note)
      client = holding("restored")

      sync1_with(view, doc_name, client, "9-ab")
      assert_reply(view, %{ok: true, generation: nil, sv: sv})
      {:ok, missing} = Yex.encode_state_as_update(client, Base.decode64!(sv))
      crdt(view, %{"doc" => doc_name, "step" => "sync2", "update" => Base.encode64(missing)})
      assert_reply(view, %{ok: true})

      assert LiveSlice.CRDT.get(LiveSlice.TestCRDT, doc_name, :map) ==
               {:ok, %{"restored" => true}}
    end

    test "the reset notice and the reset reply carry the metadata of the delete", %{note: note} do
      doc_name = "notes:#{note}"
      view = open(note)
      sync1(view, doc_name)
      assert_reply(view, %{ok: true})

      {:ok, generation} =
        LiveSlice.CRDT.delete(LiveSlice.TestCRDT, doc_name, meta: %{by: "Ana"})

      assert_push_event(view, "live_slice:crdt", %{
        step: "reset",
        generation: ^generation,
        meta: %{"by" => "Ana"}
      })

      late = open(note)
      sync1_with(late, doc_name, holding("offline"), nil)

      assert_reply(late, %{
        ok: false,
        reason: "reset",
        generation: ^generation,
        meta: %{"by" => "Ana"}
      })
    end

    test "a viewer is reset like an editor", %{note: note} do
      doc_name = "notes:#{note}"
      viewer = open(note, role: "viewer")

      sync1_with(viewer, doc_name, holding("seen"), "9-ab")
      assert_reply(viewer, %{ok: true, generation: nil, writable: false})

      delete!(doc_name)
      assert_push_event(viewer, "live_slice:crdt", %{step: "reset", generation: generation})

      sync1_with(viewer, doc_name, holding("seen"), nil)
      assert_reply(viewer, %{ok: false, reason: "reset", generation: ^generation})
    end

    test "the reset is told only to a client that may still read the document", %{note: note} do
      doc_name = "notes:#{note}"
      victim = open(note, view: TestLive.RevocableNotes)
      sync1(victim, doc_name)
      assert_reply(victim, %{ok: true})
      send(victim.pid, {:assign, reader?: false})

      delete!(doc_name)

      assert_push_event(victim, "live_slice:crdt", %{
        doc: ^doc_name,
        step: "refused",
        reason: "forbidden"
      })

      refute_push_event(victim, "live_slice:crdt", %{step: "reset"})
    end

    test "a second delete while the client syncs again ends on the newest generation", %{
      note: note
    } do
      doc_name = "notes:#{note}"
      view = open(note)
      sync1(view, doc_name)
      assert_reply(view, %{ok: true})
      delete!(doc_name)
      assert_push_event(view, "live_slice:crdt", %{step: "reset", generation: first})

      # The client edits the new document before its sync1 arrives, and the
      # server deletes it again meanwhile: those edits are dropped too.
      delete!(doc_name)
      sync1_with(view, doc_name, holding("on the first reset"), first)
      assert_reply(view, %{ok: false, reason: "reset", generation: second})
      assert second != first

      # A client that holds nothing yet takes the newest generation.
      sync1_with(view, doc_name, TestYjs.doc(), first)
      assert_reply(view, %{ok: true, generation: ^second})

      # Synced at that generation, it is told of the next delete.
      delete!(doc_name)
      assert_push_event(view, "live_slice:crdt", %{step: "reset", generation: third})
      assert third not in [first, second]
    end

    test "refuses a malformed generation", %{note: note} do
      view = open(note)

      for generation <- [42, "", String.duplicate("g", 65)] do
        sync1_with(view, "notes:#{note}", TestYjs.doc(), generation)
        assert_reply(view, %{ok: false, reason: "invalid_payload"})
      end
    end
  end

  test "sync1 starts the document again when its process stops while called", %{note: note} do
    doc_name = "notes:#{note}"
    test = self()

    # A loaded document process on its way out (its idle timeout): still
    # registered when looked up, it stops instead of answering.
    stopping =
      spawn(fn ->
        {:ok, _owner} = Registry.register(LiveSlice.TestCRDT.Registry, doc_name, :loaded)
        send(test, :registered)

        receive do
          {:"$gen_call", _from, _request} ->
            Registry.unregister(LiveSlice.TestCRDT.Registry, doc_name)
            exit(:normal)
        end
      end)

    assert_receive :registered
    view = open(note)

    sync1(view, doc_name)
    assert_reply(view, %{ok: true})
    refute Process.alive?(stopping)
  end

  test "sync1 starts the document again when a loading process stops before it is loaded", %{
    note: note
  } do
    doc_name = "notes:#{note}"
    test = self()

    # A document process still loading (a delete held during its load stops
    # it once loaded): the caller waits for the load, and the process stops
    # instead of telling it.
    stopping =
      spawn(fn ->
        {:ok, _owner} = Registry.register(LiveSlice.TestCRDT.Registry, doc_name, nil)
        send(test, :registered)

        receive do
          {LiveSlice.CRDT.Document, :await_load, _waiter} ->
            Registry.unregister(LiveSlice.TestCRDT.Registry, doc_name)
            exit(:normal)
        end
      end)

    assert_receive :registered
    view = open(note)

    sync1(view, doc_name)
    assert_reply(view, %{ok: true})
    refute Process.alive?(stopping)
  end

  # A document busy for longer than the call timeout of 5 seconds (a save to
  # a slow persistence, say; here it is suspended) runs a sync1 after its
  # LiveView gave up and told its client "unavailable". That LiveView must
  # not stay subscribed without knowing it; one whose other key syncs the
  # document stays. Both syncs run at once, so the test waits 5 seconds once.
  test "a sync1 the document answers too late leaves no subscription behind", %{note: note} do
    doc_name = "notes:#{note}"
    alone = open(note)
    shared = open(note, view: TestLive.SharedNotes)
    sync1_key(shared, "notes", doc_name)
    assert_reply(shared, %{ok: true})

    {:ok, doc} = LiveSlice.CRDT.document(LiveSlice.TestCRDT, doc_name)
    :sys.suspend(doc)

    try do
      Task.await_many(
        [
          Task.async(fn -> sync1(alone, doc_name) end),
          Task.async(fn -> sync1_key(shared, "draft", doc_name) end)
        ],
        10_000
      )
    after
      :sys.resume(doc)
    end

    assert_reply(alone, %{ok: false, reason: "unavailable"})
    assert_reply(shared, %{ok: false, reason: "unavailable"})

    subscribers = :sys.get_state(doc).assigns.subscribers
    refute Map.has_key?(subscribers, alone.pid)
    assert Map.has_key?(subscribers, shared.pid)
  end

  test "asks the client to sync again when the document process is gone", %{note: note} do
    doc_name = "notes:#{note}"
    view = open(note)
    sync1(view, doc_name)
    assert_reply(view, %{ok: true})

    {:ok, doc} = LiveSlice.CRDT.document(LiveSlice.TestCRDT, doc_name)
    Process.exit(doc, :kill)

    assert_push_event(view, "live_slice:crdt", %{
      store: "notes",
      key: "notes",
      doc: ^doc_name,
      step: "resync"
    })

    sync1(view, doc_name)
    assert_reply(view, %{ok: true})
  end
end
