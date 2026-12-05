defmodule DemoWeb.Pages do
  @moduledoc """
  The pages of the demo, in the order of the navigation: the path, the title,
  the group the navigation lists it under, what the page shows and the calls
  of live_slice it uses, each with what it does on that page. The navigation,
  the overview and every page read them from here.
  """

  # The overview, listed on its own under "Start".
  @overview %{key: :overview, path: "/overview", title: "Overview"}

  # Grouped: the pages of one group follow each other, in the order of their
  # group in the navigation.
  @pages [
    %{
      key: :map,
      group: "Maps",
      path: "/",
      title: "Map (server table)",
      summary:
        "A MapLibre map, a side panel and a table share the map store over 200,000 synthetic " <>
          "points. The viewport and the visible layers are mirrored to the LiveView, which renders " <>
          "the rows in view; the points load by tiles over HTTP and stay in IndexedDB.",
      uses: [
        {"mirror",
         "Sends the viewport, once the map stops, and the visible layers to the LiveView, " <>
           "which renders the rows of the table."},
        {"LiveSlice.patch/3",
         "Patches the dataset version into the store on mount and when a new version is " <>
           "published, so the loader fetches its tiles again."},
        {"data-store-match",
         "Marks the row of the selected feature in the server's table from the store; the " <>
           "selection never leaves the browser."},
        {"createChunkLoader",
         "Loads the features of the viewport from GET /api/features/tile, in the binary " <>
           "columnar format; a chunk cache keeps them in IndexedDB."},
        {"tileChunks",
         "Splits the viewport into Web Mercator tiles, at the map's zoom rounded down."},
        {"bindMap", "Hands the viewport, map clicks and the selection highlight to the store."}
      ]
    },
    %{
      key: :map_client,
      group: "Maps",
      path: "/map-client",
      title: "Map (client table)",
      summary:
        "The same map on the same store, with nothing mirrored: the browser computes the table " <>
          "from the loaded tiles, so a pan, a layer toggle or a selection sends nothing to the " <>
          "server.",
      uses: [
        {"getStore",
         "Gives the table hook the map store that app.js created for both map pages."},
        {"subscribe",
         "Lists the rows again when the viewport, the layers or the loaded tiles change, at " <>
           "most once per animation frame, and marks the selected one."},
        {"chunksKey",
         "Makes the map's loader publish the decoded tiles as featureTiles, the typed-array " <>
           "columns the table scans."}
      ]
    },
    %{
      key: :maplibrex,
      group: "Maps",
      path: "/maplibrex",
      title: "maplibrex",
      summary:
        "A map built from the maplibrex components and bound to a store: the viewport is " <>
          "mirrored for the table, while the selection and the hover stay in the browser.",
      uses: [
        {"ensureStore",
         "Creates the map:places-map store when the page mounts; the page removes it when it goes."},
        {"bindMap",
         "Binds the store to the maplibrex map: the viewport, and the selection and the hover " <>
           "as feature state on places-layer-source."},
        {"mirror", "Sends the viewport to the LiveView once the map stops; the table follows."}
      ]
    },
    %{
      key: :tasks,
      group: "State",
      path: "/tasks",
      title: "Tasks",
      summary:
        "A task list on a persisted store with optimistic server actions. Changes made offline " <>
          "wait in the browser and reach the server once each, in order; a refused change rolls " <>
          "back, and a change to a task that changed since is a conflict.",
      uses: [
        {"handle_action/4",
         "Runs add_task, rename_task, toggle_task and remove_task on the server, once per " <>
           "mutation id."},
        {"persist",
         "Keeps the list, and the changes not saved yet, in IndexedDB across reloads and offline."},
        {"onPending", "Counts the changes still being saved."},
        {"onConflict",
         "Sends a conflicting tick again on the new version; a conflicting rename is reported."},
        {"retry", "Sends again a change the server never answered, from its Retry button."}
      ]
    },
    %{
      key: :notes,
      group: "State",
      path: "/notes",
      title: "Notes",
      summary:
        "One note shared by every tab and browser, kept in a Yjs document: edits made at the " <>
          "same time or offline merge instead of conflicting, and the server can read, change or " <>
          "delete the note.",
      uses: [
        {"createCollaborativeKey",
         "Binds the store's note key to the Yjs document notes:demo, kept in IndexedDB and " <>
           "relayed between tabs."},
        {"LiveSlice.CRDT.get/3", "Reads the note on the server."},
        {"LiveSlice.CRDT.change/4", "Adds an item from the server; it reaches every tab."},
        {"LiveSlice.CRDT.delete/2",
         "Deletes the note on the server: every tab drops its copy and starts over."}
      ]
    },
    %{
      key: :logs,
      group: "Data",
      path: "/logs",
      title: "Logs",
      summary:
        "50,000 log entries in a list that renders only the rows in view; the pages they touch " <>
          "are fetched over HTTP as you scroll, and nothing goes through the LiveView channel.",
      uses: [
        {"createChunkLoader",
         "Fetches the pages that the rows in view touch into the logs store; pages already held " <>
           "are not fetched again, and pages far away are dropped."},
        {"pageChunks", "Turns the rows in view into the pages of GET /api/logs?page=n."}
      ]
    }
  ]

  @doc "Every page of the demo but the overview, in the order of the navigation."
  def all, do: @pages

  @doc "The page of `key`."
  def get!(key), do: Enum.find(@pages, &(&1.key == key)) || raise(ArgumentError, "no page #{key}")

  @doc """
  The pages but the overview by group, in the order of the navigation: a list
  of `%{label: group, pages: pages}`.
  """
  def groups do
    @pages
    |> Enum.chunk_by(& &1.group)
    |> Enum.map(fn [first | _] = pages -> %{label: first.group, pages: pages} end)
  end

  @doc "The navigation: the overview under \"Start\", then `groups/0`."
  def nav, do: [%{label: "Start", pages: [@overview]} | groups()]

  @doc "The keys of the pages, the overview's (`:overview`) first."
  def keys, do: [:overview | Enum.map(@pages, & &1.key)]
end
