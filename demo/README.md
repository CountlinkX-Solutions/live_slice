# live_slice demo

A Phoenix 1.8 application (no database) that shows live_slice at work. It uses the library from this
repository: the Elixir package by path and the JavaScript through an npm `file:` link, so it always runs the
checkout it sits in. [Demo](../guides/demo.md) describes every page in detail.

| Page | Path | What it shows |
| --- | --- | --- |
| Overview | `/overview` | Every page below, what to try on it and which parts of live_slice it uses. |
| Map (server table) | `/` | A map, a side panel and a server-rendered table sharing one store: mirrored viewport and layers, tiles loaded over HTTP in a binary format and kept in IndexedDB. |
| Map (client table) | `/map-client` | The same map with nothing mirrored: the table is computed in the browser from the loaded tiles. |
| Tasks | `/tasks` | Optimistic server actions on a persisted store, an offline queue, rollbacks and conflicts. |
| Notes | `/notes` | A collaborative key: a Yjs document edited by every tab at once, also offline. |
| maplibrex | `/maplibrex` | The maplibrex components bound to a store with `live_slice/maplibre`. |
| Logs | `/logs` | 50,000 rows rendered as you scroll, their pages fetched over HTTP by a chunk loader. |

## Running it

It needs Elixir, Erlang/OTP, Node.js and npm, and network access for the basemap of the maps
(`demotiles.maplibre.org`).

```sh
cd demo
mix setup          # dependencies, npm install in assets/, asset build
mix phx.server     # http://localhost:4000
```

Set `PORT` to use another port (`PORT=4010 mix phx.server`). Start with `/overview`, or with any page from
the navigation. Tasks and Notes are shared by every open page: open one in two windows to watch the changes of
one reach the other.

To open the pages with the server stopped, register the service worker:

```sh
DEMO_SERVICE_WORKER=1 mix phx.server
```

It is off in development and tests (a worker serves cached assets, which hides changes until it updates) and
on in production. After one visit, stop the server and reload: the pages open from the browser's copy, and a
banner says so. `resetServiceWorker()` in the browser console removes the worker and its caches.

## Tests

```sh
mix test                     # LiveViews, controllers, the service worker setup
npm test --prefix assets     # the hooks and stores of assets/js, in Node with jsdom
```
