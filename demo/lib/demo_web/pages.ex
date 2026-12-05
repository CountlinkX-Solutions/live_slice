defmodule DemoWeb.Pages do
  @moduledoc """
  The pages of the demo, in the order of the header: the path, the title,
  what the page shows and the parts of live_slice it uses. The header, the
  overview and the heading of each page read them from here.
  """

  @pages [
    %{
      key: :map,
      path: "/",
      title: "Map (server table)",
      summary:
        "A MapLibre map, a side panel and a table share the map store over 200,000 synthetic " <>
          "points. The viewport and the visible layers are mirrored to the LiveView, which renders " <>
          "the rows in view; the points load by tiles over HTTP and stay in IndexedDB.",
      uses: [
        "mirror",
        "LiveSlice.patch/3",
        "data-store-match",
        "createChunkLoader",
        "tileChunks",
        "bindMap"
      ]
    },
    %{
      key: :map_client,
      path: "/map-client",
      title: "Map (client table)",
      summary:
        "The same map on the same store, with nothing mirrored: the browser computes the table " <>
          "from the loaded tiles, so a pan, a layer toggle or a selection sends nothing to the " <>
          "server.",
      uses: ["getStore", "subscribe", "chunksKey"]
    },
    %{
      key: :tasks,
      path: "/tasks",
      title: "Tasks",
      summary:
        "A task list on a persisted store with optimistic server actions. Changes made offline " <>
          "wait in the browser and reach the server once each, in order; a refused change rolls " <>
          "back, and a change to a task that changed since is a conflict.",
      uses: ["handle_action/4", "persist", "onPending", "onConflict", "retry"]
    },
    %{
      key: :notes,
      path: "/notes",
      title: "Notes",
      summary:
        "One note shared by every tab and browser, kept in a Yjs document: edits made at the " <>
          "same time or offline merge instead of conflicting, and the server can read, change or " <>
          "delete the note.",
      uses: ["createCollaborativeKey", "LiveSlice.CRDT.change/4", "LiveSlice.CRDT.delete/2"]
    },
    %{
      key: :maplibrex,
      path: "/maplibrex",
      title: "maplibrex",
      summary:
        "A map built from the maplibrex components and bound to a store: the viewport is " <>
          "mirrored for the table, while the selection and the hover stay in the browser.",
      uses: ["ensureStore", "bindMap", "mirror"]
    },
    %{
      key: :logs,
      path: "/logs",
      title: "Logs",
      summary:
        "50,000 log entries in a list that renders only the rows in view; the pages they touch " <>
          "are fetched over HTTP as you scroll, and nothing goes through the LiveView channel.",
      uses: ["createChunkLoader", "pageChunks"]
    }
  ]

  @doc "Every page of the demo but the overview, in the order of the header."
  def all, do: @pages

  @doc "The page of `key`."
  def get!(key), do: Enum.find(@pages, &(&1.key == key)) || raise(ArgumentError, "no page #{key}")

  @doc "The keys of the pages, the overview's (`:overview`) first."
  def keys, do: [:overview | Enum.map(@pages, & &1.key)]
end
