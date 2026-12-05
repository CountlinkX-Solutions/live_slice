// If you want to use Phoenix channels, run `mix help phx.gen.channel`
// to get started and then uncomment the line below.
// import "./user_socket.js"

// You can include dependencies in two ways.
//
// The simplest option is to put them in assets/vendor and
// import them using relative paths:
//
//     import "../vendor/some-package.js"
//
// Alternatively, you can `npm install some-package --prefix assets` and import
// them using a path starting with the package name:
//
//     import "some-package"
//
// If you have dependencies that try to import CSS, esbuild will generate a separate `app.css` file.
// To load it, simply add a second `<link>` to your `root.html.heex` file.

// Include phoenix_html to handle method=PUT/DELETE in forms and buttons.
import "phoenix_html"
// Establish Phoenix Socket and LiveView configuration.
import {Socket} from "phoenix"
import {LiveSocket} from "phoenix_live_view"
import {hooks as colocatedHooks} from "phoenix-colocated/demo"
import topbar from "../vendor/topbar"
import * as maplibregl from "maplibre-gl"
import "maplibre-gl/dist/maplibre-gl.css"
// Resolved through demo/assets/node_modules/live_slice, an npm `file:` link
// to the repository root, whose package.json exports assets/js/live_slice.
import {createLiveSliceHook, onBeforeElUpdated} from "live_slice"
import {createChunkCache} from "live_slice/data"
import {createOfflineMount, unregisterServiceWorker} from "live_slice/offline"
import {createMapStore} from "./map_store.js"
import {createMapHook} from "./map_hook.js"
// maplibrex (Hex): its hooks render <.map> and <.geojson_layer> on /maplibrex,
// and its followMap gives the PlacesMap hook each map rendered under an id.
// The bundle in deps/maplibrex imports maplibre-gl, which esbuild finds
// through the assets/node_modules entry of NODE_PATH (config/config.exs).
import {MapHooks, MapManager, followMap} from "maplibrex"
import {PlacesTableHook, createPlacesMapHook} from "./places_hooks.js"
import {DetailPanelHook, FeatureTableHook, LayerTogglesHook, LoaderStatusHook} from "./panel_hooks.js"
import {ClientTableHook} from "./client_table.js"
import {createLogListHook} from "./logs_hooks.js"
import {TrafficCounterHook, countFetches, countMirrorEvents, countStoreUpdates, createTraffic} from "./traffic.js"
import {createTasksStore} from "./tasks_store.js"
import {TaskFormHook, TaskListHook, TaskStatusHook} from "./tasks_hooks.js"
import {createNotes} from "./notes_store.js"
import {NoteChecklistHook, NoteCounterHook, NoteStatusHook, NoteTextHook} from "./notes_hooks.js"
import {SERVICE_WORKER_URL, setupServiceWorker} from "./offline.js"
import {revealCurrentLink} from "./nav.js"

// The bundle has no import.meta.url, so tell maplibre-gl where its worker is
// (copied there by the maplibre_worker esbuild profile).
maplibregl.setWorkerUrl("/assets/js/maplibre-gl-worker.mjs")

// Stores must exist before the LiveSocket connects and mounts the hooks.
const traffic = createTraffic()
// Keeps the last dataset version in IndexedDB, so that offline the map still
// reads the tiles of that version from the tile cache.
const mapStore = createMapStore({persist: true})
countStoreUpdates(mapStore, traffic)
// Persisted in IndexedDB. Both stores exist on both pages, so a live
// navigation between them keeps their state.
createTasksStore()
// The shared note of /notes: a Yjs document kept in IndexedDB, relayed
// between tabs, and synced by the /notes bridge (live_slice/crdt).
const notes = createNotes()

const fetchData = countFetches((...args) => window.fetch(...args), traffic)
// Map tiles kept across reloads, in their own IndexedDB database.
const tileCache = createChunkCache({maxBytes: 64 * 1024 * 1024})

// The hooks that only use client stores and the DOM they own, and so can run
// on a page the LiveView has not joined: a page the service worker served
// without a server (live_slice/offline). LiveView's own instances replace
// them once it joins. maplibrex's hooks and the places table are left out:
// that map has no style to fall back to offline.
const offline = createOfflineMount({
  hooks: {
    LiveSlice: countMirrorEvents(createLiveSliceHook({fetch: fetchData}), traffic),
    // Not "MapHook": that name is maplibrex's.
    FeatureMap: createMapHook({maplibregl, loader: {fetch: fetchData, cache: tileCache}}),
    LoaderStatus: LoaderStatusHook,
    LogList: createLogListHook({fetch: fetchData}),
    DetailPanel: DetailPanelHook,
    FeatureTable: FeatureTableHook,
    // The table of /map-client, computed from the store: offline too.
    ClientFeatureTable: ClientTableHook,
    LayerToggles: LayerTogglesHook,
    TrafficCounter: TrafficCounterHook,
    TaskForm: TaskFormHook,
    TaskList: TaskListHook,
    TaskStatus: TaskStatusHook,
    NoteText: NoteTextHook,
    NoteChecklist: NoteChecklistHook,
    NoteCounter: NoteCounterHook,
    NoteStatus: NoteStatusHook,
  },
  // Left out on purpose, so the offline mount does not report them as hooks
  // that do not run offline (it warns about any other one).
  exclude: [...Object.keys(MapHooks), "PlacesMap", "PlacesTable"],
  // Offline, LiveView keeps announcing a page load that cannot finish.
  onChange: active => active && topbar.hide(),
})

const csrfToken = document.querySelector("meta[name='csrf-token']").getAttribute("content")
const liveSocket = new LiveSocket("/live", Socket, {
  longPollFallbackMs: 2500,
  params: {_csrf_token: csrfToken},
  hooks: {
    ...colocatedHooks,
    ...MapHooks,
    PlacesMap: createPlacesMapHook({followMap}),
    PlacesTable: PlacesTableHook,
    ...offline.hooks,
  },
  // Keeps bound row classes on rows that a patch morphs.
  dom: {onBeforeElUpdated},
})

// Show progress bar on live navigation and form submits
topbar.config({barColors: {0: "#29d"}, shadowColor: "rgba(0, 0, 0, .3)"})
window.addEventListener("phx:page-loading-start", _info => offline.active || topbar.show(300))
window.addEventListener("phx:page-loading-stop", _info => topbar.hide())

// On a phone the header's links scroll sideways: bring the current page's
// into view, on load and after each live navigation.
const revealPageLink = () => revealCurrentLink(document.getElementById("page-nav"))
window.addEventListener("phx:page-loading-stop", revealPageLink)
revealPageLink()

// Before connecting: offline, the listed hooks mount at once.
offline.start(liveSocket)
// connect if there are any LiveViews on the page
liveSocket.connect()

// The service worker, when the server's flag is on (DEMO_SERVICE_WORKER=1 in
// development); otherwise a worker registered earlier is removed.
setupServiceWorker()

// expose liveSocket on window for web console debug logs and latency simulation:
// >> liveSocket.enableDebug()
// >> liveSocket.enableLatencySim(1000)  // enabled for duration of browser session
// >> liveSocket.disableLatencySim()
window.liveSocket = liveSocket
// and maplibrex's map registry, to inspect a map from the console:
// >> MapManager.get("places-map").getFeatureState({source: "places-layer-source", id: 1})
window.MapManager = MapManager
// and the tile cache and the map store, to look at the loaded tiles:
// >> await tileCache.usage()    >> await tileCache.clear()
// >> mapStore.getState().featuresStatus
window.tileCache = tileCache
window.mapStore = mapStore
// and the shared note:
// >> notes.store.getState().note    >> notes.binding.status
window.notes = notes
// and a reset of the service worker, back to a page without one:
// >> await resetServiceWorker(); location.reload()
window.resetServiceWorker = () => unregisterServiceWorker({url: SERVICE_WORKER_URL, clearCaches: true})

// The lines below enable quality of life phoenix_live_reload
// development features:
//
//     1. stream server logs to the browser console
//     2. click on elements to jump to their definitions in your code editor
//
if (process.env.NODE_ENV === "development") {
  window.addEventListener("phx:live_reload:attached", ({detail: reloader}) => {
    // Enable server log streaming to client.
    // Disable with reloader.disableServerLogs()
    reloader.enableServerLogs()

    // Open configured PLUG_EDITOR at file:line of the clicked element's HEEx component
    //
    //   * click with "c" key pressed to open at caller location
    //   * click with "d" key pressed to open at function component definition location
    let keyDown
    window.addEventListener("keydown", e => keyDown = e.key)
    window.addEventListener("keyup", _e => keyDown = null)
    window.addEventListener("click", e => {
      if(keyDown === "c"){
        e.preventDefault()
        e.stopImmediatePropagation()
        reloader.openEditorAtCaller(e.target)
      } else if(keyDown === "d"){
        e.preventDefault()
        e.stopImmediatePropagation()
        reloader.openEditorAtDef(e.target)
      }
    }, true)

    window.liveReloader = reloader
  })
}

