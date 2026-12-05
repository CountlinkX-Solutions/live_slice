/**
 * Test support for applications, imported as `live_slice/testing`: the
 * reference server of the collaborative key protocol and the fakes the
 * library's own tests use, so an application tests its stores, bridges and
 * bindings in Node without a browser or a Phoenix server.
 *
 *   import { FakeLiveView, createReferenceServer } from "live_slice/testing";
 *
 * - `FakeLiveView`: the parts of the LiveView hook runtime a bridge uses.
 *   `live.mount(hook, el)` mounts a hook on an element; `live.pushed` records
 *   every push (answer one with `respond(reply)` or `fail(error)`);
 *   `live.pushEvent(event, payload)` delivers a server event to every hook
 *   mounted through it. `deferred()` and `nextTurn()` help sequence replies.
 * - `createReferenceServer(Y, {maxUpdateBytes, maxDocumentBytes})`: the
 *   `live_slice:crdt` protocol as `LiveSlice.CRDT` speaks it, with one Y.Doc
 *   per document, generations, `delete(name, meta)`, background delivery and
 *   refusals on demand. `server.attach(live, {writable, document,
 *   deliverable})` attaches a FakeLiveView as one LiveView process.
 * - `createFakeIndexedDB()`: an in-memory IndexedDB for the storages and the
 *   chunk cache (`createIndexedDBStorage({indexedDB})`, ...).
 * - `createFakeTabs({storage})`: `locks`, `BroadcastChannel` and a shared
 *   `storage` for several stores or bindings that play the tabs of one
 *   browser profile; `await profile.openTab()` opens one more tab, with a
 *   store registry of its own (`createStore`, `ensureStore`, `getStore`,
 *   `removeStore`, `resetStores`) whose persisted stores use the profile's
 *   storage, locks and channel unless their `persist` names its own.
 *
 * They run in Node (the reference server encodes base64 with Buffer, and
 * `nextTurn` waits with setImmediate). Nothing else in live_slice imports
 * this entry, so it stays out of production bundles. A DOM (jsdom or the
 * test runner's) is the application's.
 */
export { createReferenceServer, fromBase64, toBase64 } from "./testing/crdt_server.js";
export { FakeLiveView, deferred, jsonResponse, nextTurn } from "./testing/fake_live_view.js";
export { createFakeIndexedDB } from "./testing/fake_indexed_db.js";
export { createFakeTabs } from "./testing/fake_tabs.js";
