// The demo's service worker. The service_worker esbuild profile bundles it
// into priv/static/assets/js/sw.js, and LiveSlice.ServiceWorker serves it at
// /sw.js with `self.LIVE_SLICE_SW` (the cache version and the precache list
// of the built assets) written in front of it.
import {installServiceWorker} from "live_slice/sw"

installServiceWorker(self, {
  ...self.LIVE_SLICE_SW,
  // Kept at install, so they open offline even before a visit. Other pages
  // are kept when visited. /maplibrex is left out: its map has no style to
  // fall back to without the network.
  pages: ["/", "/map-client", "/tasks", "/notes", "/logs"],
  // The log pages of /logs, which nothing else keeps. The map tiles of / are
  // kept in IndexedDB by the chunk cache (createChunkCache in app.js), so they
  // need no copy here.
  data: [/^\/api\/logs\?/],
})
