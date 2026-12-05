/**
 * The LiveView side of live_slice: one bridge hook per store and page.
 *
 *   <div id="catalog-store" phx-hook="LiveSlice" data-store="catalog"
 *        data-mirror='{"filters":{"debounce":300}}' data-actions></div>
 *
 * `LiveSlice.bridge/1` renders that element; `data-actions` is present when
 * the LiveView declares server actions.
 *
 * The bridge connects an existing store (see `createStore`) to its LiveView:
 *
 * - mirror: every key declared in `data-mirror` is pushed to the server as the
 *   `live_slice:mirror` event `{store, key, value}` when it changes. Each key is
 *   debounced on the trailing edge by its `debounce` (milliseconds, default 0).
 *   A debounce of 0 still waits for the next timer turn, so synchronous bursts
 *   of changes collapse into one push of the latest value. Values compare by
 *   content: a new array or plain object equal to what the server holds is
 *   not pushed (other objects, such as a `Date`, compare by identity).
 *   On mount, the server is assumed to hold the store's initial state (the
 *   LiveView mounts with the same defaults the store was created with), so
 *   only keys whose value already differs from it are pushed, at once. That
 *   covers a store that outlived a live navigation and a hook that changed the
 *   state before the bridge mounted.
 *   `flushMirror(store, key)` pushes a key at once, cutting its debounce
 *   short (see below).
 *   While disconnected or offline (below), nothing is pushed. On
 *   `reconnected()`, every mirrored key is pushed at once, whatever the
 *   server was believed to hold: the server process is new. These pushes skip
 *   the debounce, which exists to coalesce bursts of changes; after a
 *   reconnect the values are already settled and the server is waiting for
 *   them. They go out before the queued server actions, so those run against
 *   the client's current context.
 * - patch: the server event `live_slice:patch` `{store, state}` is merged into
 *   the store's confirmed state; pending server actions stay applied on top.
 *   Values that came from the server are never pushed back. The event may
 *   carry `ops` instead of or after `state`: operations on entries of a key
 *   (`LiveSlice.put_entries/5` and the others, see `applyOps`), applied in
 *   order to the confirmed value of the key, in the same write.
 * - invalidate: the server event `live_slice:invalidate` `{store, key, url}`
 *   makes the bridge fetch `url` and store the parsed JSON under `key`, in the
 *   confirmed state like a patch. A newer invalidate for the same key aborts
 *   and supersedes an older one. Only http(s) URLs of the page's origin
 *   (relative URLs resolve against the page) are fetched, unless the
 *   `allowUrl` option of `createLiveSliceHook` accepts another one; a refused
 *   URL is reported with `console.error` and changes nothing. The `ETag` of
 *   a response is sent back as `If-None-Match` when the same URL of the
 *   page's origin (or one `conditional` accepts) is fetched again while the
 *   key holds that response's value, and a 304 keeps it;
 *   `defineInvalidation` adds query parameters from the store's state and
 *   fetches again when they change.
 * - server actions (the offline queue): the pending mutations of the store
 *   (see `createStore`) are pushed as the `live_slice:action` event
 *   `{store, action, args, id, attempt, base?}`, where `action` is the server
 *   action name, `attempt` counts the pushes of that mutation from 1, and
 *   `base` is the version of an action that declares one (see "Conflicts" in
 *   store.js). A reply `{ok: true, state?}` confirms it, merging `state` over
 *   the confirmed state; `{ok: false, reason}` rejects it, which rolls it back
 *   and lets the queue go on; `{ok: false, conflict: true, state?, reason?}`
 *   settles it as a conflict (`store.conflict`): it is rolled back, `state`
 *   is merged over the confirmed state, and the action's resolver may put a
 *   resubmission at the head of the queue, which goes out next. Mutations are
 *   pushed one at a time, in call order, each after
 *   the reply to the previous one: on mount (including mutations restored
 *   after a reload), when one is called, on `reconnected()` and on the
 *   `online` event. A push that fails (`disconnected()` while it waits,
 *   LiveView not connected, a timeout) leaves its mutation pending and stops
 *   the queue until the next reconnect; once a mutation was pushed
 *   `store.maxAttempts` times (3 by default) without a reply, it is given up
 *   on (`store.pushFailed`): kept as failed, or, for a store created with
 *   `keepFailed: false`, rejected with the reason `"push_failed"`; a failed
 *   mutation and the ones it blocks are skipped until `store.retry` or
 *   `store.discard` (see
 *   "Failed pushes" in store.js), and so are a mutation parked on a conflict
 *   and the ones it blocks, until `store.resolveConflict` (see "Conflicts"
 *   in store.js). A reply that arrives after a
 *   disconnect or after the bridge was destroyed still settles its mutation,
 *   since it is what the server did.
 *   While the bridge that sends the actions cannot reach the server
 *   (disconnected, offline, mounted offline, or stalled until the next
 *   reconnect), it reports every pending mutation with `store.markQueued`,
 *   which resolves the `queued` promise of its call (see "Queued calls" in
 *   store.js).
 *   Delivery is at least once: a mutation whose reply was lost is pushed
 *   again with the same id (also from the next LiveView after a live
 *   navigation or a reload), so handlers that must not run twice should use
 *   the mutation id.
 *   Only a bridge with `data-actions` sends server actions, since any other
 *   LiveView would refuse them, and only one per store on a page: a second
 *   one logs an error and waits until the first is destroyed. A bridge
 *   without it warns once per store and page when server actions are queued
 *   and no bridge of the page sends them (LiveSlice.Actions lets every page
 *   handle a store's actions).
 *   The bridge sends only while it holds the store's queue claim
 *   (`store.claimQueue`), which it requests when it starts or reconnects and
 *   gives up when it disconnects or is destroyed. For a store without tab
 *   coordination the claim is granted at once; for a persisted store in a
 *   browser with Web Locks, one tab at a time holds it (see "Multiple tabs"
 *   in store.js).
 * - offline: while the browser reports being offline (`navigator.onLine` is
 *   false in the element's window), the bridge pushes nothing, as if
 *   disconnected, and the `online` event sends what waited, mirrored keys
 *   first. LiveView 1.2 reloads the page when a push gets no reply within 30
 *   seconds and its LiveView did not rejoin meanwhile (`pushWithReply` in
 *   view.ts), and it may not have noticed yet that the connection is gone;
 *   not pushing while offline avoids the common case of that.
 * - connection: each bridge reports its status to its store, which keeps the
 *   best of its mounted bridges (connected, reconnecting, connecting,
 *   offline, in that order) as `store.connection`: "offline" while the
 *   browser reports no network (its `online` and `offline` events, so a short
 *   loss that leaves the socket open ends with the `online` event),
 *   "connected" while the LiveView is joined, "reconnecting" after its
 *   `disconnected()` until `reconnected()`, and "connecting" for an offline
 *   mount instance whose LiveView never joined. With no bridge mounted, the
 *   store's connection is "connecting" while one is expected, and "detached"
 *   otherwise. One is expected while the page holds a bridge element of the
 *   store (`[phx-hook="LiveSlice"][data-store]`) that no bridge mounted on
 *   yet, and, after the last bridge was destroyed while its element was still
 *   in the page (a live navigation destroys the hooks of the page it leaves
 *   before the next one joined), until LiveView loaded a page
 *   (`phx:page-loading-stop` of kind "initial", after the main LiveView's
 *   hooks mounted). A new store is decided when it is created (at
 *   `DOMContentLoaded` while the document loads) and, when an element was
 *   waiting, again once LiveView loaded the page; the last bridge whose
 *   element a render removed leaves it "detached" at once. A "detached" store
 *   turns "connecting" at the end of a render that put a bridge element of it
 *   in the page (`phx:update`, before LiveView mounts that render's hooks; see
 *   `watchRenders`), and is decided again once LiveView loaded a page.
 *   Without a document (a worker, Node), a new store starts "connecting".
 *   Patches, invalidates, replies and channel events of the store are
 *   reported with `store.noteServerData()` (see "Connection" in store.js).
 * - persisted stores: for a store created with `persist` that is not hydrated
 *   yet, the bridge pushes nothing (no mount-time mirror push, no server
 *   action) until `store.ready` resolves. Patches and invalidates are applied
 *   from the start; they write the confirmed state, so they win over the
 *   stored values of the same keys.
 * - DOM bindings: elements carrying `data-store-match="store.key"`,
 *   `data-store-value` and `data-store-class` get those classes while
 *   `String(state[key]) === data-store-value`, and lose them otherwise.
 * - offline mount: an instance mounted by `createOfflineMount`
 *   (live_slice/offline) while the LiveView has not joined has `offline: true`.
 *   It starts disconnected: it lets a persisted store hydrate, applies DOM
 *   bindings and keeps the queue holding, but pushes nothing and counts no
 *   attempt. When the LiveView joins, it is destroyed and the bridge LiveView
 *   mounts takes over, as on any mount.
 * - channels: optional entries (live_slice/crdt) register a channel for a
 *   store key with `registerChannel` and exchange their own event with the
 *   LiveView through the bridge whose `data-channels` lists that key (see
 *   `registerChannel` below). The core never imports them.
 * - removed stores: a bridge whose store was removed with `removeStore` is
 *   detached from then on. It pushes nothing (a scheduled mirror push and
 *   pending server actions included), applies no patch or invalidate, and
 *   stops updating DOM bindings; destroying it is harmless. A store created
 *   again under the same name is another store, which only a bridge mounted
 *   after it follows.
 *
 * `push_event` reaches every hook on the page, so each handler first checks
 * that the event is addressed to its own store.
 *
 * ## Why bindings survive LiveView patches
 *
 * A LiveView patch morphs the server-rendered `class` attribute back in and
 * drops classes set from JavaScript. LiveView 1.2 dispatches `phx:update` on
 * `document` synchronously at the end of every patch (`dom_patch.ts`), in the
 * same task as the morph, so the bridge re-applies its bindings there before
 * the browser can paint. That also covers elements a patch adds and bindings
 * whose `data-store-value` a patch changed. For bound classes that drive CSS
 * transitions, wire `onBeforeElUpdated` into the LiveSocket `dom` option as
 * well: it puts the classes on the incoming element, so the morph never
 * removes them in the first place.
 */
import { jsonEqual } from "./json_equal.js";
import { getStore, setInitialConnection } from "./store.js";

const MIRROR_EVENT = "live_slice:mirror";
const PATCH_EVENT = "live_slice:patch";
const INVALIDATE_EVENT = "live_slice:invalidate";
const ACTION_EVENT = "live_slice:action";
// The rejection reason of a mutation whose reply was not `{ok: boolean}`.
const INVALID_REPLY = "invalid_reply";
// The rejection reason of a mutation pushed `store.maxAttempts` times without a reply.
const PUSH_FAILED = "push_failed";
const PATCHED_EVENT = "phx:update";
const BINDING_SELECTOR = "[data-store-match]";
// What the server holds for a mirrored key after a reconnect, until it is
// pushed: equal to no value, so every key gets pushed.
const UNKNOWN = Symbol("unknown");

// Per store and topic (the server actions, or a channel's key), the bridges of
// this page that send it, in mount order: the first one sends, the others
// wait until it is gone.
const senderLists = new WeakMap();
const ACTIONS = "actions";
// Stores whose queue a bridge reported as not sent on this page.
const undrainedReported = new WeakSet();

// Adds `sender` to the senders of `topic` for `store`; returns whether it is the first.
function joinSenders(store, sender, topic = ACTIONS) {
  const topics = senderLists.get(store) ?? new Map();
  senderLists.set(store, topics);
  const senders = topics.get(topic) ?? [];
  topics.set(topic, senders);
  senders.push(sender);
  if (senders.length === 1) return true;

  console.error(
    topic === ACTIONS
      ? `live_slice: #${sender.id} would also send the server actions of store "${store.name}", which ` +
          `#${senders[0].id} already sends on this page; it waits until that bridge is destroyed. ` +
          "Declare a store's actions in one LiveView per page."
      : `live_slice: #${sender.id} would also sync "${store.name}.${sender.key}" (${sender.kind}), which ` +
          `#${senders[0].id} already syncs on this page; it waits until that bridge is destroyed. ` +
          "Declare a collaborative key in one LiveView per page.",
  );
  return false;
}

// Removes `sender`; when it was sending, the next one in line takes over.
function leaveSenders(store, sender, topic = ACTIONS) {
  const senders = senderLists.get(store)?.get(topic) ?? [];
  const index = senders.indexOf(sender);
  if (index === -1) return;

  senders.splice(index, 1);
  if (index === 0 && senders.length > 0) senders[0].takeOver();
}

// Per store, the started bridges' functions that push mirrored keys at once
// (see `flushMirror`).
const mirrorFlushers = new WeakMap();

// Per store, the status functions of its mounted bridges (see "connection"
// above). The store's connection is the best of them.
const connectionReporters = new WeakMap();
const CONNECTION_ORDER = ["connected", "reconnecting", "connecting", "offline"];
const CONNECTING = "connecting";
// A store that no bridge of the page will connect (see "connection" above).
const DETACHED = "detached";
// The hook name `LiveSlice.bridge/1` renders, and what LiveView dispatches on
// the window once it loaded a page.
const BRIDGE_HOOK = "LiveSlice";
const PAGE_LOADED_EVENT = "phx:page-loading-stop";

function reportConnection(store) {
  if (typeof store.setConnection !== "function") return;
  const statuses = new Set([...(connectionReporters.get(store) ?? [])].map((status) => status()));
  store.setConnection(CONNECTION_ORDER.find((status) => statuses.has(status)) ?? CONNECTING);
}

// Elements a bridge mounted on (also destroyed since). A bridge element that
// is not among them waits for its LiveView to join and mount it.
const mountedElements = new WeakSet();

// The bridge elements of `document` that no bridge mounted on yet.
function awaitedBridgeElements(document) {
  if (typeof document?.querySelectorAll !== "function") return [];
  return [...document.querySelectorAll(`[phx-hook="${BRIDGE_HOOK}"]`)].filter((el) => !mountedElements.has(el));
}

// Whether `document` holds a bridge element of the store that no bridge
// mounted on yet.
function bridgeAwaited(document, storeName) {
  return awaitedBridgeElements(document).some((el) => el.getAttribute("data-store") === storeName);
}

// "detached" for a store (still registered) that has no bridge mounted and
// none waiting to mount in `document`.
function detachIfUnbridged(store, document) {
  if (getStore(store.name) !== store || (connectionReporters.get(store)?.size ?? 0) > 0) return;
  if (!bridgeAwaited(document, store.name)) detach(store, document);
}

function detach(store, document) {
  watchRenders(document);
  store.setConnection(DETACHED);
}

// Documents whose renders are watched for bridge elements of "detached"
// stores: those a store was created in, and any where one was found
// "detached".
const watchedDocuments = new WeakSet();

// A render that puts a bridge element of a "detached" store in the page makes
// the store "connecting" before any hook of that render mounts: LiveView 1.2
// dispatches `phx:update` on the document once a patch's elements are in the
// page, and only then mounts the hooks of the elements it added, in page order
// (`perform` in dom_patch.ts; a live navigation's join patch, a live patch and
// a render after an event alike). A hook placed before the bridge thus reads
// "connecting", as for a page that held the element when it loaded. Like a new
// store with an element waiting, the store is decided again once LiveView
// loaded a page.
function watchRenders(document) {
  if (typeof document?.addEventListener !== "function" || watchedDocuments.has(document)) return;
  watchedDocuments.add(document);
  document.addEventListener(PATCHED_EVENT, () => {
    const names = new Set(awaitedBridgeElements(document).map((el) => el.getAttribute("data-store")));
    for (const name of names) {
      const store = getStore(name);
      if (store?.connection !== DETACHED || (connectionReporters.get(store)?.size ?? 0) > 0) continue;
      store.setConnection(CONNECTING);
      awaitNextPage(document.defaultView, name);
    }
  });
}

// Per window, the names of the stores that wait for a bridge until LiveView
// loaded a page (the main LiveView joined and its hooks mounted): a store
// created on a page that holds its bridge element, a "detached" one a render
// gave a bridge element (see `watchRenders`), and one whose last bridge was
// destroyed while its element was still shown (LiveView destroys the hooks of
// the page a live navigation leaves before the next page joined). Such a store
// is "connecting" until then, and "detached" if no bridge of it mounted and
// none waits.
const awaitingPage = new WeakMap();

function awaitNextPage(window, name) {
  if (typeof window?.addEventListener !== "function") return;
  const names = awaitingPage.get(window) ?? new Set();
  if (names.has(name)) return;
  awaitingPage.set(window, names);
  names.add(name);
  const onLoaded = (event) => {
    if (event.detail?.kind !== "initial") return;
    window.removeEventListener(PAGE_LOADED_EVENT, onLoaded);
    names.delete(name);
    const store = getStore(name);
    if (store) detachIfUnbridged(store, window.document);
  };
  window.addEventListener(PAGE_LOADED_EVENT, onLoaded);
}

// A new store starts "detached" on a page that holds no bridge element for it,
// and "connecting" on one that does (its bridge mounts once the LiveView
// joined; checked again once LiveView loaded the page) or where there is no
// document to look at. A store created while the document still loads is
// decided once it is parsed.
setInitialConnection((name) => {
  const document = globalThis.document;
  if (typeof document?.querySelectorAll !== "function") return CONNECTING;
  watchRenders(document);
  const decide = () => {
    if (!bridgeAwaited(document, name)) return DETACHED;
    awaitNextPage(document.defaultView, name);
    return CONNECTING;
  };
  if (document.readyState !== "loading") return decide();

  document.addEventListener?.(
    "DOMContentLoaded",
    () => {
      const store = getStore(name);
      if (store && (connectionReporters.get(store)?.size ?? 0) === 0 && decide() === DETACHED) {
        store.setConnection(DETACHED);
      }
    },
    { once: true },
  );
  return CONNECTING;
});

/**
 * Pushes a mirrored key of `store` (a store or its name) at once, instead of
 * when its debounce elapses, on every bridge of the page that mirrors it; or
 * every mirrored key of the store without `key`. A value the server already
 * holds is not pushed, and nothing is pushed while the bridge cannot push
 * (disconnected, offline, not started): the value then goes out on reconnect,
 * as always. The pending debounce of the key is cancelled either way.
 *
 * Use it before an action whose server side depends on a mirrored key (a
 * LiveView that names a collaborative document from the selection, a server
 * action that reads the filters): pushes reach the LiveView in order, so the
 * mirrored value is applied first.
 *
 * @param {object | string} store
 * @param {string} [key]
 * @returns {boolean} whether a value was pushed
 */
export function flushMirror(store, key) {
  const target = typeof store === "string" ? getStore(store) : store;
  let pushed = false;
  for (const flusher of [...(mirrorFlushers.get(target) ?? [])]) {
    if (flusher(key)) pushed = true;
  }
  return pushed;
}

// Invalidation options by store and key (see `defineInvalidation`), the
// bridges that follow them, and per store and key what the last fetch
// applied: `{url, etag, value}`, for a conditional fetch.
const invalidations = new WeakMap();
const invalidationHosts = new WeakMap();
const validators = new WeakMap();

/**
 * Lets the client narrow the request of an invalidated key with parameters
 * from the store's state, and fetch it again when they change:
 *
 *   defineInvalidation(store, "tasks", {
 *     params: (state) => ({ status: state.filter, page: state.page }),
 *     debounce: 200,
 *   });
 *
 * Each `live_slice:invalidate` for the key fetches the server's URL with the
 * query parameters `params(state)` returns added (replacing any of the same
 * name; null and undefined values are left out, an array repeats the name).
 * Once the key was invalidated on the page, a change of the parameters
 * fetches that URL again with the new ones, `debounce` milliseconds (200)
 * after the last change; a fetch still running for the key is aborted, so
 * the last one wins. A state change that leaves the parameters as they were
 * fetches nothing.
 *
 * @param {object | string} store
 * @param {string} key
 * @param {{params: (state: object) => object, debounce?: number}} options
 * @returns {() => void} removes the options
 */
export function defineInvalidation(store, key, { params, debounce = 200 } = {}) {
  const target = typeof store === "string" ? getStore(store) : store;
  const invalid = (problem) => new TypeError(`live_slice: defineInvalidation ${problem}`);
  if (typeof target?.getState !== "function") throw invalid("needs a store, or the name of an existing store");
  if (typeof key !== "string" || key === "") throw invalid("needs a key, a non-empty string");
  if (typeof params !== "function") throw invalid("needs params, a function of the store's state");
  if (!Number.isInteger(debounce) || debounce < 0) throw invalid("debounce must be a non-negative integer");

  const keys = invalidations.get(target) ?? new Map();
  invalidations.set(target, keys);
  const options = { params, debounce };
  keys.set(key, options);
  return () => {
    if (keys.get(key) === options) keys.delete(key);
  };
}

// Channels: an extension point for optional entries (live_slice/crdt) that
// exchange their own events with the LiveView for one store key.
//
// Per store, the registered channels and the started bridges that may carry
// them.
const registeredChannels = new WeakMap();
const channelHosts = new WeakMap();

/**
 * Registers a channel of `store`: a two-way link for one store key between an
 * optional entry and the LiveView, over the store's bridge. Internal to
 * live_slice's optional entries; not exported from the package entry point.
 *
 *   registerChannel(store, {
 *     kind: "crdt", key: "notes", event: "live_slice:crdt",
 *     connect(link) {},  // link.push(payload) resolves with the reply
 *     disconnect() {},   // the link is gone; a later connect brings a new one
 *     receive(payload) {},
 *   });
 *
 * A bridge carries the channel only when its element lists the key under the
 * kind in `data-channels` (`{"crdt": ["notes"]}`), which `LiveSlice.bridge/1`
 * renders for a LiveView that accepts it, and only one bridge per store key on
 * a page does, as for server actions. `connect` is called once the bridge has
 * started (a persisted store is hydrated) and can push: connected, online and
 * not an offline mount instance; `disconnect` when it no longer can, and a
 * reconnect brings a new link, since the server process is new. `link.push`
 * pushes `event` with `{...payload, store, key}` and returns the promise of
 * the reply; it rejects once the link is gone. Server events named `event`
 * with the channel's store and key reach `receive`. An optional `topic`
 * names what only one bridge per page may carry (`"<kind>:<key>"` by
 * default), so a second channel of the same key (a background delivery next
 * to the binding) can share the bridge.
 *
 * @returns {() => void} unregisters the channel, disconnecting it
 */
export function registerChannel(store, channel) {
  const invalid = (problem) => new TypeError(`live_slice: registerChannel ${problem}`);
  if (typeof store?.getState !== "function") throw invalid("needs a store");
  for (const field of ["kind", "key", "event"]) {
    if (typeof channel?.[field] !== "string" || channel[field] === "") throw invalid(`needs a ${field}`);
  }
  for (const callback of ["connect", "disconnect", "receive"]) {
    if (typeof channel[callback] !== "function") throw invalid(`needs a ${callback} function`);
  }

  const channels = registeredChannels.get(store) ?? new Set();
  registeredChannels.set(store, channels);
  channels.add(channel);
  for (const host of channelHosts.get(store) ?? []) host.offer(channel);

  return () => {
    if (!channels.delete(channel)) return;
    for (const host of channelHosts.get(store) ?? []) host.withdraw(channel);
  };
}

function channelTopic(channel) {
  return typeof channel.topic === "string" && channel.topic !== "" ? channel.topic : `${channel.kind}:${channel.key}`;
}

/**
 * Builds a LiveView hook object.
 *
 * @param {{fetch?: typeof globalThis.fetch, allowUrl?: (url: URL) => boolean,
 *   conditional?: (url: URL) => boolean}} [options]
 *   `fetch` is used by invalidate and defaults to the global `fetch` at call time (for tests,
 *   instrumentation or extra headers). Invalidate only fetches http(s) URLs of the page's origin;
 *   `allowUrl` is asked about any other URL, resolved against the page, and returning `true`
 *   lets the bridge fetch it. `If-None-Match` goes only to URLs of the page's origin, since on
 *   another origin it makes the browser send a CORS preflight; `conditional` is asked about the
 *   others, and returning `true` sends it (the host must then allow the header in its preflight).
 */
export function createLiveSliceHook({ fetch, allowUrl, conditional } = {}) {
  if (allowUrl !== undefined && typeof allowUrl !== "function") {
    throw new TypeError("live_slice: allowUrl must be a function that receives a URL and returns a boolean");
  }
  if (conditional !== undefined && typeof conditional !== "function") {
    throw new TypeError("live_slice: conditional must be a function that receives a URL and returns a boolean");
  }
  const options = { fetch: fetch ?? ((...args) => globalThis.fetch(...args)), allowUrl, conditional };

  return {
    mounted() {
      this.liveSliceBridge = mountBridge(this, options);
    },
    disconnected() {
      this.liveSliceBridge?.disconnected();
    },
    reconnected() {
      this.liveSliceBridge?.reconnected();
    },
    destroyed() {
      this.liveSliceBridge?.destroy();
      this.liveSliceBridge = undefined;
    },
  };
}

/**
 * The bridge hook. Register it as `hooks: { LiveSlice: LiveSliceHook }`.
 */
export const LiveSliceHook = createLiveSliceHook();

/**
 * LiveSocket `dom.onBeforeElUpdated` callback that applies DOM bindings to the
 * incoming element before LiveView morphs it, so bound classes are never
 * removed by a patch, not even for one style recalculation:
 *
 *   new LiveSocket("/live", Socket, { hooks, dom: { onBeforeElUpdated } })
 *
 * Call it from an existing `onBeforeElUpdated` callback if you already have one.
 */
export function onBeforeElUpdated(_fromEl, toEl) {
  const binding = parseBinding(toEl);
  if (!binding) return;

  const store = getStore(binding.store);
  if (store) applyBinding(toEl, binding, store.getState());
}

function mountBridge(hook, { fetch: fetchImpl, allowUrl, conditional }) {
  const el = hook.el;
  const storeName = el.getAttribute("data-store");
  const store = getStore(storeName);

  if (!store) {
    console.error(
      `live_slice: no store named "${storeName}" for #${el.id}; create it before LiveSocket connects`,
    );
    return { disconnected() {}, reconnected() {}, destroy() {} };
  }

  const document = el.ownerDocument;
  const window = document.defaultView;
  // A store removed with `removeStore` detaches its bridge: nothing more is
  // pushed or applied, also for a store created again under the same name,
  // which is another store (see "Stores that come and go" in the Tabs,
  // connection and store lifecycle guide).
  const attached = () => getStore(storeName) === store;
  const mirror = parseMirror(el);
  const cleanups = [];
  const timers = new Map();
  const requests = new Map();
  // The value the server is known to hold for each mirrored key: what it sent
  // or what was last pushed. A key whose value equals it in content (see
  // `jsonEqual`) is never pushed, which is what keeps server patches from
  // echoing back.
  const serverValues = new Map();
  // LiveView mounts hooks once their LiveView has joined (`execNewMounted` and
  // `maybeAddNewHook` in view.ts), so a bridge starts connected; afterwards
  // the hook's disconnected() and reconnected() callbacks keep this current.
  // An instance mounted by the offline mount (live_slice/offline) carries
  // `offline: true` and starts disconnected: no LiveView has joined, and the
  // bridge LiveView mounts after the join takes over.
  let connected = hook.offline !== true;
  // A browser that reports being offline counts as disconnected, since a
  // push into a dead connection that LiveView has not noticed yet can make it
  // reload the page (see the Known limits guide).
  const online = () => window?.navigator?.onLine !== false;
  const canPush = () => connected && online() && attached();

  // connection: this bridge's status, reported to the store with the other
  // bridges' (see "connection" above). A bridge that was never connected
  // (mounted offline) is "connecting"; one that lost its LiveView,
  // "reconnecting"; any of them while the browser is offline, "offline".
  let everConnected = connected;
  const connectionStatus = () => {
    if (!online()) return "offline";
    if (connected) return "connected";
    return everConnected ? "reconnecting" : "connecting";
  };
  const reportStatus = () => {
    if (attached()) reportConnection(store);
  };
  const reporters = connectionReporters.get(store) ?? new Set();
  connectionReporters.set(store, reporters);
  reporters.add(connectionStatus);
  mountedElements.add(el);
  reportStatus();

  const handle = (event, callback) => {
    const ref = hook.handleEvent(event, callback);
    cleanups.push(() => hook.removeHandleEvent?.(ref));
  };

  // mirror

  // Nothing is pushed while disconnected or offline: the value stays
  // unpushed, so it goes out on reconnect or once back online. Returns
  // whether it was pushed.
  const push = (key, value) => {
    if (!canPush()) return false;
    serverValues.set(key, value);
    // A reply callback selects LiveView's fire-and-forget pushEvent variant,
    // which ignores push failures instead of returning a rejecting promise.
    hook.pushEvent(MIRROR_EVENT, { store: storeName, key, value }, () => {});
    return true;
  };

  const cancel = (key) => {
    clearTimeout(timers.get(key));
    timers.delete(key);
  };

  const flush = (key) => {
    timers.delete(key);
    const value = store.getState()[key];
    return !jsonEqual(serverValues.get(key), value) && push(key, value);
  };

  const schedule = (key, debounce) => {
    cancel(key);
    timers.set(key, setTimeout(() => flush(key), debounce));
  };

  // The server is assumed to have mounted with the store's initial state.
  const initialState = store.getInitialState();
  for (const key of mirror.keys()) serverValues.set(key, initialState[key]);

  // Once the store is hydrated, only keys that already moved away from what
  // the server holds are pushed. A copy with the same content is not a
  // change, so it neither restarts the debounce nor gets pushed.
  const startMirror = () => {
    for (const [key, debounce] of mirror) {
      flush(key);
      cleanups.push(
        store.subscribe((state) => state[key], () => schedule(key, debounce), { equals: jsonEqual }),
      );
    }
    if (mirror.size === 0) return;
    // flushMirror(store, key): the debounce cut short, at the caller's request.
    const flusher = (key) => {
      let pushed = false;
      for (const mirrored of key === undefined ? [...mirror.keys()] : [key]) {
        if (!mirror.has(mirrored) || !attached()) continue;
        cancel(mirrored);
        if (flush(mirrored)) pushed = true;
      }
      return pushed;
    };
    const flushers = mirrorFlushers.get(store) ?? new Set();
    mirrorFlushers.set(store, flushers);
    flushers.add(flusher);
    cleanups.push(() => flushers.delete(flusher));
  };

  // Pushes the mirrored keys whose value the server does not hold, skipping
  // their debounce.
  const pushChanged = () => {
    for (const key of mirror.keys()) {
      cancel(key);
      flush(key);
    }
  };

  cleanups.push(() => {
    for (const key of [...timers.keys()]) cancel(key);
  });

  // `held`: what the server holds of the mirrored keys it wrote, when it
  // differs from what the store gets (see the patch handler).
  const noteServerValues = (partial, held = partial) => {
    for (const key of Object.keys(partial)) {
      if (mirror.has(key)) serverValues.set(key, Object.hasOwn(held, key) ? held[key] : partial[key]);
    }
  };

  const applyServerState = (partial, held) => {
    if (!attached()) return;
    noteServerValues(partial, held);
    store.setState(partial);
    store.noteServerData();
  };

  // patch

  // `state` (whole keys) first, then `ops` (entries of keys, see
  // `applyOps`), in one write of the confirmed state. The ops apply to the
  // store's value of a key, which may hold a local change of a mirrored key
  // that waits in its debounce: what the server holds is the ops applied to
  // what it held before, so that change is still pushed.
  handle(PATCH_EVENT, (payload) => {
    if (payload?.store !== storeName || !attached()) return;
    const hasState = isPlainObject(payload.state);
    const hasOps = Array.isArray(payload.ops);
    if (!hasState && !hasOps) return;
    const partial = hasState ? { ...payload.state } : {};
    const held = {};
    if (hasOps) {
      const confirmed = store.getConfirmedState();
      const mirroredOps = payload.ops.filter((op) => Array.isArray(op) && mirror.has(op[1]));
      if (mirroredOps.length > 0) {
        for (const key of mirror.keys()) if (Object.hasOwn(partial, key)) held[key] = partial[key];
        applyOps(storeName, held, mirroredOps, (key) => serverValues.get(key), false);
      }
      applyOps(storeName, partial, payload.ops, (key) => confirmed[key]);
    }
    applyServerState(partial, held);
  });

  // invalidate

  // Only http(s) URLs of the page's origin are fetched, unless `allowUrl`
  // accepts another one: the URL comes from the server, but a compromised
  // or careless one must not make the page fetch anything it names.
  const mayFetch = (url) => {
    let resolved;
    try {
      resolved = new URL(url, document.baseURI);
    } catch {
      return false;
    }
    const sameOrigin = resolved.origin === window?.location?.origin;
    if (sameOrigin && (resolved.protocol === "http:" || resolved.protocol === "https:")) return true;
    if (!allowUrl) return false;

    try {
      return allowUrl(resolved) === true;
    } catch (error) {
      console.error("live_slice: allowUrl threw; refusing the URL", error);
      return false;
    }
  };

  // Whether `url` (resolved, and allowed) may get If-None-Match.
  const mayValidate = (url) => {
    let resolved;
    try {
      resolved = new URL(url, document.baseURI);
    } catch {
      return false;
    }
    if (resolved.origin === window?.location?.origin) return true;
    if (!conditional) return false;
    try {
      return conditional(resolved) === true;
    } catch (error) {
      console.error("live_slice: conditional threw; fetching without If-None-Match", error);
      return false;
    }
  };

  // The URL the server gave for each invalidated key, the parameters it was
  // last fetched with (as JSON) and the timers of a fetch for new ones
  // (`{timer, params}`).
  const invalidatedUrls = new Map();
  const fetchedParams = new Map();
  const paramTimers = new Map();

  // The URL to fetch for `key`: the server's, with the client's parameters
  // (see defineInvalidation), and those parameters as JSON (null without).
  const withParams = (key, url) => {
    const options = invalidations.get(store)?.get(key);
    if (!options) return { url, params: null };
    let values;
    try {
      values = options.params(store.getState());
    } catch (error) {
      console.error(`live_slice: the params function of "${storeName}.${key}" threw; fetching without`, error);
      return { url, params: null };
    }
    if (!isPlainObject(values)) return { url, params: null };
    let resolved;
    try {
      resolved = new URL(url, document.baseURI);
    } catch {
      return { url, params: null };
    }
    for (const [name, value] of Object.entries(values)) {
      if (value === null || value === undefined) continue;
      resolved.searchParams.delete(name);
      for (const item of Array.isArray(value) ? value : [value]) resolved.searchParams.append(name, String(item));
    }
    return { url: resolved.href, params: JSON.stringify(values) };
  };

  // Fetches the key again when its parameters changed, `debounce` ms after
  // their last change. A store change that leaves them as they are (as they
  // were fetched, or as the waiting fetch will send them) changes nothing.
  const followParams = () => {
    for (const [key, url] of invalidatedUrls) {
      const options = invalidations.get(store)?.get(key);
      if (!options) continue;
      const { params } = withParams(key, url);
      const waiting = paramTimers.get(key);
      if (waiting && waiting.params === params) continue;
      clearTimeout(waiting?.timer);
      paramTimers.delete(key);
      if (params === fetchedParams.get(key)) continue;
      const timer = setTimeout(() => {
        paramTimers.delete(key);
        if (attached() && !destroyed) load(key, invalidatedUrls.get(key));
      }, options.debounce);
      paramTimers.set(key, { timer, params });
    }
  };
  cleanups.push(store.subscribe(followParams));
  cleanups.push(() => {
    for (const { timer } of paramTimers.values()) clearTimeout(timer);
    paramTimers.clear();
  });

  const load = async (key, serverUrl) => {
    // This fetch uses the current parameters: a fetch waiting for them is moot.
    clearTimeout(paramTimers.get(key)?.timer);
    paramTimers.delete(key);
    const { url, params } = withParams(key, serverUrl);
    invalidatedUrls.set(key, serverUrl);
    fetchedParams.set(key, params);
    if (!mayFetch(url)) {
      console.error(
        `live_slice: refusing to load "${storeName}.${key}" from ${url}: only http(s) URLs of this page's ` +
          "origin are fetched, unless createLiveSliceHook({ allowUrl }) accepts them",
      );
      return;
    }

    requests.get(key)?.abort();
    const request = new AbortController();
    requests.set(key, request);

    // A conditional fetch: the ETag the server gave for this URL, while the
    // key still holds the value that came with it, and only to the page's
    // origin unless `conditional` accepts the URL (on another origin, the
    // header needs a CORS preflight the host may refuse).
    const known = validators.get(store)?.get(key);
    const held = typeof store.getConfirmed === "function" ? store.getConfirmed(key) : store.getState()[key];
    const headers = { accept: "application/json" };
    if (known && known.url === url && known.etag && Object.is(known.value, held) && mayValidate(url)) {
      headers["if-none-match"] = known.etag;
    }

    try {
      const response = await fetchImpl(url, { headers, signal: request.signal });
      // Without a validator there is nothing a 304 could confirm.
      if (response.status === 304 && !headers["if-none-match"]) {
        throw new Error("HTTP 304 to a request without If-None-Match");
      }
      if (response.status === 304) {
        if (requests.get(key) !== request) return;
        requests.delete(key);
        store.noteServerData();
        return;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();

      if (requests.get(key) !== request) return;
      requests.delete(key);
      applyServerState({ [key]: data });
      const etag = response.headers?.get?.("etag");
      const keys = validators.get(store) ?? new Map();
      validators.set(store, keys);
      if (typeof etag === "string" && etag !== "") {
        const value = typeof store.getConfirmed === "function" ? store.getConfirmed(key) : store.getState()[key];
        keys.set(key, { url, etag, value });
      } else {
        keys.delete(key);
      }
    } catch (error) {
      // A superseded or destroyed request is expected to fail with an abort.
      if (requests.get(key) !== request) return;
      requests.delete(key);
      console.error(`live_slice: could not load "${storeName}.${key}" from ${url}`, error);
    }
  };

  handle(INVALIDATE_EVENT, (payload) => {
    if (payload?.store !== storeName || !attached()) return;

    const { key, url } = payload;
    if (typeof key !== "string" || typeof url !== "string") {
      console.error("live_slice: an invalidate event needs a string key and url", payload);
      return;
    }
    return load(key, url);
  });

  cleanups.push(() => {
    for (const request of requests.values()) request.abort();
    requests.clear();
  });

  // server actions: the offline queue

  // The push waiting for its reply, if any. Only one is sent at a time.
  let inFlight = null;
  // Set when a push failed: the queue waits for the next reconnect.
  let stalled = false;
  // Only a bridge rendered for a LiveView that declares server actions
  // (`data-actions`) sends them, and only one per store on a page: any other
  // LiveView would refuse them.
  const sendsActions = el.hasAttribute("data-actions");
  let firstSender = false;
  // The store's queue is claimed while the bridge is started and connected,
  // and sent only once the claim is granted: for a persisted store, one tab
  // at a time sends it (see `claimQueue` in store.js).
  let releaseQueue = null;
  let granted = false;

  const claimQueue = () => {
    if (!firstSender || releaseQueue || !started || !connected || destroyed) return;
    releaseQueue = store.claimQueue(() => {
      granted = true;
      drain();
    });
  };

  const releaseQueueClaim = () => {
    granted = false;
    releaseQueue?.();
    releaseQueue = null;
  };

  const settle = (id, reply) => {
    if (attached()) store.noteServerData();
    if (isPlainObject(reply) && reply.ok === true) {
      const state = isPlainObject(reply.state) ? reply.state : undefined;
      if (state) noteServerValues(state);
      store.confirm(id, state);
    } else if (isPlainObject(reply) && reply.ok === false && reply.conflict === true) {
      const state = isPlainObject(reply.state) ? reply.state : undefined;
      if (state) noteServerValues(state);
      store.conflict(id, state, reply.reason);
    } else if (isPlainObject(reply) && reply.ok === false) {
      store.reject(id, reply.reason);
    } else {
      console.error(`live_slice: unexpected reply to ${ACTION_EVENT} for store "${storeName}"`, reply);
      store.reject(id, INVALID_REPLY);
    }
  };

  // Sends the oldest pending mutation that may go (one kept as failed, and
  // one blocked behind it, wait; see "Failed pushes" in store.js), unless one
  // is already waiting for its reply. The next one goes out when that reply
  // arrives, so the server sees the mutations in call order. A mutation that
  // used up its attempts (for example in an earlier page) is given up on
  // instead of being sent again.
  const drain = () => {
    reportQueued();
    while (started && granted && canPush() && !stalled && !destroyed && inFlight === null) {
      const mutation = store.pending().find(({ failed, blocked, parked }) => !failed && !blocked && !parked);
      if (!mutation) return;

      if (!store.exhausted(mutation.id)) send(mutation);
      else if (!store.pushFailed(mutation.id, PUSH_FAILED)) return;
    }
  };

  // A push that got no reply leaves its mutation pending and stops the queue
  // until the next reconnect, or gives up on it once it used up its attempts
  // (kept as failed, or rejected with `keepFailed: false`): a call that
  // crashes the LiveView must not be replayed forever.
  const pushFailed = (id) => {
    stalled = true;
    if (store.exhausted(id)) store.pushFailed(id, PUSH_FAILED);
    reportQueued();
  };

  // While the bridge that sends the store's actions cannot reach the server
  // (disconnected, offline, or stalled until the next reconnect), every
  // pending call waits for a connection: reported once per call with
  // `store.markQueued` (see "Queued calls" in store.js). Waiting for the
  // queue claim of another tab, or behind a call in flight, is not reported.
  const reportQueued = () => {
    if (!sendsActions || !firstSender || !started || destroyed || !attached()) return;
    if (connected && online() && !stalled) return;
    for (const { id } of store.pending()) store.markQueued(id);
  };

  // Pushes one mutation with the promise form of pushEvent: unlike the
  // reply-callback form, which silently drops failed pushes, it rejects when
  // LiveView is not connected or the push times out. The id stays the same on
  // every attempt; `attempt` counts them from 1. A mutation of an action that
  // declares `base` carries its base, which the store keeps once it was
  // pushed, so every attempt sends the same one.
  const send = (mutation) => {
    const { id, server, args } = mutation;
    const attempt = store.recordAttempt(id);
    const push = { id };
    inFlight = push;
    const payload = { store: storeName, action: server, args, id, attempt };
    if (Object.hasOwn(mutation, "base")) payload.base = mutation.base;

    let reply;
    try {
      reply = hook.pushEvent(ACTION_EVENT, payload);
    } catch (error) {
      reply = Promise.reject(error);
    }

    Promise.resolve(reply).then(
      (value) => {
        // A reply settles its mutation even after a disconnect or destroy,
        // since it is what the server did.
        settle(id, value);
        if (inFlight !== push) return;
        inFlight = null;
        drain();
      },
      () => {
        // A push given up on by disconnected() was already counted as failed.
        if (inFlight !== push) return;
        inFlight = null;
        pushFailed(id);
      },
    );
  };

  // A bridge that does not send the store's actions: when no bridge of the
  // page does, the queue waits for a page that has one. Said once per store
  // and page, when server actions are queued here.
  const reportUndrained = () => {
    if (destroyed || !started || !attached() || undrainedReported.has(store)) return;
    if ((senderLists.get(store)?.get(ACTIONS) ?? []).length > 0) return;
    const queued = store.pending().filter(({ server }) => typeof server === "string").length;
    if (queued === 0) return;
    undrainedReported.add(store);
    console.warn(
      `live_slice: store "${storeName}" has ${queued} queued server action(s), but no bridge on this page ` +
        "sends them: none is rendered for a LiveView that handles the store's actions (data-actions). They " +
        "stay queued (and persisted, with persist) until a page that has one. Render " +
        "<LiveSlice.bridge module={...} /> for a LiveView that declares them, or attach a LiveSlice.Actions " +
        "module to this page's LiveView and render its bridge.",
    );
  };
  const watchUndrained = () => {
    // Later: the other bridges of the page mount in the same pass.
    const check = () => setTimeout(reportUndrained, 0);
    check();
    cleanups.push(store.onPending(check));
  };

  const startActions = () => {
    if (!sendsActions) return watchUndrained();

    const sender = {
      id: el.id,
      takeOver() {
        firstSender = true;
        claimQueue();
      },
    };
    firstSender = joinSenders(store, sender);
    cleanups.push(() => leaveSenders(store, sender));
    cleanups.push(store.onPending(drain));
    // A retried mutation may go again, and a settled one (a discarded failed
    // one included) may have held others back. A retry is the application
    // asking to try now: it ends a stall left by a push that failed without
    // a disconnect (a timeout), which would otherwise wait for a reconnect.
    cleanups.push(
      store.onRetry(() => {
        stalled = false;
        drain();
      }),
    );
    cleanups.push(store.onSettled(drain));
    cleanups.push(releaseQueueClaim);
    claimQueue();
    reportQueued();
  };

  // channels (see registerChannel)

  const channelMarkers = parseChannels(el);
  // Per channel this bridge carries: its sender entry, whether this bridge
  // is the one that sends it, and the current link (null while it cannot push).
  const carried = new Map();
  const channelEvents = new Set();

  const callChannel = (channel, callback, ...args) => {
    try {
      channel[callback](...args);
    } catch (error) {
      const where = `the ${channel.kind} channel of "${storeName}.${channel.key}"`;
      console.error(`live_slice: ${where} threw in ${callback}`, error);
    }
  };

  const connectChannel = (channel, entry) => {
    if (entry.link || !entry.active || !started || destroyed || !canPush()) return;
    const link = {
      live: true,
      push: (payload) => {
        if (!link.live || !canPush()) {
          const message = `live_slice: the ${channel.kind} channel of "${storeName}" is not connected`;
          return Promise.reject(new Error(message));
        }
        try {
          return Promise.resolve(hook.pushEvent(channel.event, { ...payload, store: storeName, key: channel.key }));
        } catch (error) {
          return Promise.reject(error);
        }
      },
    };
    entry.link = link;
    callChannel(channel, "connect", { push: link.push });
  };

  const disconnectChannel = (channel, entry) => {
    if (!entry.link) return;
    entry.link.live = false;
    entry.link = null;
    callChannel(channel, "disconnect");
  };

  const refreshChannels = () => {
    for (const [channel, entry] of carried) {
      if (canPush()) connectChannel(channel, entry);
      else disconnectChannel(channel, entry);
    }
  };

  const listenToChannelEvent = (event) => {
    if (channelEvents.has(event)) return;
    channelEvents.add(event);
    handle(event, (payload) => {
      if (payload?.store !== storeName || !attached()) return;
      store.noteServerData();
      for (const [channel, entry] of carried) {
        if (channel.event === event && channel.key === payload.key && entry.link) {
          callChannel(channel, "receive", payload);
        }
      }
    });
  };

  const channelHost = {
    offer(channel) {
      if (!channelMarkers.get(channel.kind)?.has(channel.key) || carried.has(channel)) return;
      const entry = { active: false, link: null, sender: null };
      entry.sender = {
        id: el.id,
        kind: channel.kind,
        key: channel.key,
        takeOver() {
          entry.active = true;
          connectChannel(channel, entry);
        },
      };
      carried.set(channel, entry);
      listenToChannelEvent(channel.event);
      entry.active = joinSenders(store, entry.sender, channelTopic(channel));
      connectChannel(channel, entry);
    },
    withdraw(channel) {
      const entry = carried.get(channel);
      if (!entry) return;
      carried.delete(channel);
      disconnectChannel(channel, entry);
      leaveSenders(store, entry.sender, channelTopic(channel));
    },
  };

  const startChannels = () => {
    if (channelMarkers.size === 0) return;
    const hosts = channelHosts.get(store) ?? new Set();
    channelHosts.set(store, hosts);
    hosts.add(channelHost);
    for (const channel of registeredChannels.get(store) ?? []) channelHost.offer(channel);
    cleanups.push(() => {
      hosts.delete(channelHost);
      for (const channel of [...carried.keys()]) channelHost.withdraw(channel);
    });
  };

  const disconnected = () => {
    connected = false;
    reportStatus();
    refreshChannels();
    // Another tab may send the queue meanwhile.
    releaseQueueClaim();
    if (inFlight === null) {
      reportQueued();
      return;
    }

    // The reply will not come through this connection anymore. The server may
    // or may not have run the call; it is sent again, with the same id.
    const { id } = inFlight;
    inFlight = null;
    pushFailed(id);
  };

  const reconnected = () => {
    connected = true;
    everConnected = true;
    stalled = false;
    reportStatus();
    if (!started) return;

    // The new LiveView process starts from its defaults: every mirrored key
    // goes first (now, or once back online), so the queued actions run
    // against the client's current context.
    for (const key of mirror.keys()) serverValues.set(key, UNKNOWN);
    pushChanged();
    claimQueue();
    drain();
    // Channels get a new link: the server process is new.
    for (const [channel, entry] of carried) disconnectChannel(channel, entry);
    refreshChannels();
  };

  // Back online: what waited goes out, mirrored keys first. LiveView may not
  // have noticed the connection was down, so this does not wait for a
  // reconnect; while it is disconnected, canPush() keeps everything waiting.
  const onOnline = () => {
    reportStatus();
    if (!started || destroyed) return;
    pushChanged();
    drain();
    refreshChannels();
  };
  window?.addEventListener?.("online", onOnline);
  cleanups.push(() => window?.removeEventListener?.("online", onOnline));
  // Offline, channels lose their link at once, so they can tell their users,
  // and the pending calls wait for the connection.
  const onOffline = () => {
    reportStatus();
    refreshChannels();
    reportQueued();
  };
  window?.addEventListener?.("offline", onOffline);
  cleanups.push(() => window?.removeEventListener?.("offline", onOffline));

  // A persisted store restores its state asynchronously. Patches and
  // invalidates are handled from the start (the server may send them before
  // hydration finished, and they win over stored values), but nothing is
  // pushed until the store is hydrated. A store that already is starts at once.
  let started = false;
  let destroyed = false;
  const start = () => {
    if (destroyed) return;
    started = true;
    startMirror();
    startActions();
    startChannels();
  };
  if (store.hydrated) start();
  else store.ready.then(start);

  // DOM bindings

  let boundKeys = applyBindings(document, storeName, store);
  const reapply = () => {
    if (attached()) boundKeys = applyBindings(document, storeName, store);
  };

  cleanups.push(
    store.subscribe((next, prev) => {
      const changed = [...boundKeys].filter((key) => !Object.is(next[key], prev[key]));
      if (changed.length > 0) applyBindings(document, storeName, store, new Set(changed));
    }),
  );

  document.addEventListener(PATCHED_EVENT, reapply);
  cleanups.push(() => document.removeEventListener(PATCHED_EVENT, reapply));

  // The last bridge of the store: "detached" when a render removed its
  // element and no other one waits to mount; "connecting" until the next
  // page is loaded when its element is still shown (a live navigation).
  cleanups.push(() => {
    reporters.delete(connectionStatus);
    if (!attached()) return;
    if (reporters.size === 0 && !el.isConnected && !bridgeAwaited(document, storeName)) {
      detach(store, document);
      return;
    }
    reportConnection(store);
    if (reporters.size === 0 && el.isConnected) awaitNextPage(window, storeName);
  });

  return {
    disconnected,
    reconnected,
    destroy() {
      destroyed = true;
      for (const cleanup of cleanups.splice(0).reverse()) cleanup();
    },
  };
}

// The operations of a patch on entries of a key (`LiveSlice.put_entries/5`
// and the others), applied in order to `partial`, the keys of the same patch
// so far, and to `base(key)` (the store's confirmed value) for the keys it
// does not hold; `report` false skips the console errors:
//
//   ["put", key, {entry: value}]          set entries of a map
//   ["merge", key, {entry: {field: v}}]   merge fields into entries of a map
//   ["delete", key, [entry, ...]]         remove entries of a map
//   ["append", key, [item, ...], limit?]  add items at the end of a list, keep the last `limit`
//   ["prepend", key, [item, ...], limit?] add items at the start of a list, keep the first `limit`
//
// A key that holds no plain object (for put, merge, delete) or no array (for
// append, prepend) counts as an empty one. A malformed operation is reported
// with console.error and skipped.
function applyOps(storeName, partial, ops, base, report = true) {
  for (const op of ops) {
    const [name, key, argument, limit] = Array.isArray(op) ? op : [];
    const handler = typeof name === "string" && Object.hasOwn(OPS, name) ? OPS[name] : undefined;
    const valid =
      typeof key === "string" &&
      key !== "" &&
      handler !== undefined &&
      handler.accepts(argument) &&
      (limit === undefined || limit === null || (handler.limited && Number.isInteger(limit) && limit >= 0));
    if (!valid) {
      if (report) console.error(`live_slice: skipping a malformed patch operation for store "${storeName}"`, op);
      continue;
    }
    const value = Object.hasOwn(partial, key) ? partial[key] : base(key);
    partial[key] = handler.apply(value, argument, limit ?? undefined);
  }
}

const asObject = (value) => (isPlainObject(value) ? value : {});
const asList = (value) => (Array.isArray(value) ? value : []);

const OPS = {
  put: {
    accepts: isPlainObject,
    apply: (value, entries) => ({ ...asObject(value), ...entries }),
  },
  merge: {
    accepts: isPlainObject,
    apply: (value, entries) => {
      const next = { ...asObject(value) };
      for (const [entry, fields] of Object.entries(entries)) {
        const current = Object.hasOwn(next, entry) ? next[entry] : undefined;
        // Defined, not assigned, so an entry named "__proto__" stays an entry.
        Object.defineProperty(next, entry, {
          value: isPlainObject(fields) && isPlainObject(current) ? { ...current, ...fields } : fields,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return next;
    },
  },
  delete: {
    accepts: Array.isArray,
    apply: (value, entries) => {
      const next = { ...asObject(value) };
      for (const entry of entries) delete next[String(entry)];
      return next;
    },
  },
  append: {
    accepts: Array.isArray,
    limited: true,
    apply: (value, items, limit) => {
      const next = [...asList(value), ...items];
      return limit === undefined ? next : next.slice(Math.max(0, next.length - limit));
    },
  },
  prepend: {
    accepts: Array.isArray,
    limited: true,
    apply: (value, items, limit) => {
      const next = [...items, ...asList(value)];
      return limit === undefined ? next : next.slice(0, limit);
    },
  },
};

// Returns a Map of mirrored key to its debounce in milliseconds.
function parseMirror(el) {
  const raw = el.getAttribute("data-mirror");
  const mirror = new Map();
  if (raw === null || raw.trim() === "") return mirror;

  let config;
  try {
    config = JSON.parse(raw);
  } catch (error) {
    console.error(`live_slice: data-mirror of #${el.id} is not valid JSON; mirroring nothing`, error);
    return mirror;
  }
  if (!isPlainObject(config)) {
    console.error(`live_slice: data-mirror of #${el.id} must be a JSON object; mirroring nothing`);
    return mirror;
  }

  for (const [key, options] of Object.entries(config)) {
    const debounce = Number(options?.debounce ?? 0);
    mirror.set(key, Number.isFinite(debounce) && debounce > 0 ? debounce : 0);
  }
  return mirror;
}

// Returns a Map of channel kind to the Set of keys listed in `data-channels`.
function parseChannels(el) {
  const raw = el.getAttribute("data-channels");
  const channels = new Map();
  if (raw === null || raw.trim() === "") return channels;

  let config;
  try {
    config = JSON.parse(raw);
  } catch (error) {
    console.error(`live_slice: data-channels of #${el.id} is not valid JSON; carrying no channel`, error);
    return channels;
  }
  if (!isPlainObject(config)) {
    console.error(`live_slice: data-channels of #${el.id} must be a JSON object of key lists; carrying no channel`);
    return channels;
  }

  for (const [kind, keys] of Object.entries(config)) {
    if (Array.isArray(keys)) channels.set(kind, new Set(keys.filter((key) => typeof key === "string")));
  }
  return channels;
}

// Applies the bindings of one store under `root` and returns the set of keys
// they reference. With `onlyKeys`, bindings of other keys are left untouched.
function applyBindings(root, storeName, store, onlyKeys) {
  const keys = new Set();
  const state = store.getState();

  for (const el of root.querySelectorAll(BINDING_SELECTOR)) {
    const binding = parseBinding(el);
    if (!binding || binding.store !== storeName) continue;

    keys.add(binding.key);
    if (!onlyKeys || onlyKeys.has(binding.key)) applyBinding(el, binding, state);
  }
  return keys;
}

function parseBinding(el) {
  const match = el?.getAttribute?.("data-store-match");
  if (!match) return null;

  const dot = match.indexOf(".");
  if (dot <= 0 || dot === match.length - 1) return null;

  return {
    store: match.slice(0, dot),
    key: match.slice(dot + 1),
    value: el.getAttribute("data-store-value"),
    classes: (el.getAttribute("data-store-class") ?? "").split(/\s+/).filter(Boolean),
  };
}

// Only touches the class list when it differs, so re-applying is idempotent.
function applyBinding(el, { key, value, classes }, state) {
  const active = value !== null && String(state[key]) === value;

  for (const name of classes) {
    if (active && !el.classList.contains(name)) el.classList.add(name);
    if (!active && el.classList.contains(name)) el.classList.remove(name);
  }
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
