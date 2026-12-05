/**
 * live_slice/crdt: collaborative keys. A store key whose value is the plain
 * JSON view of a Yjs document, edited through the binding, merged with the
 * edits of other people (and of the same person offline) instead of being
 * accepted or refused by the server.
 *
 *   import * as Y from "yjs";
 *   import { createCollaborativeKey } from "live_slice/crdt";
 *
 *   const notes = createCollaborativeKey({
 *     Y, store, key: "notes", doc: "notes:42",
 *     type: { body: "text", items: "array" },
 *   });
 *   notes.update(({ items }, Y) => items.push([{ text: "Milk" }]));
 *   store.getState().notes; // { body: "", items: [{ text: "Milk" }] }
 *
 * Yjs is the app's dependency: it is passed in as `Y`, so live_slice keeps no
 * runtime dependencies. The document is a `Y.Doc` with root shared types
 * named after `type`: one root named "root" for `"map"`, `"array"` or
 * `"text"`, or one root per field for a shape such as `{body: "text", items:
 * "array"}`. Prefer a shape over nested types created on demand: two clients
 * that create the same nested type at the same time each create their own,
 * and one of them wins, while root types always merge.
 *
 * - The store key holds the root's JSON (`toJSON()`, a string for a text
 *   root), written with `setState`, so as confirmed state. It is written once
 *   the document was loaded (`ready`), then after every change: at once when
 *   `update` returns, and in a microtask after changes from elsewhere, so a
 *   burst of them makes one store update. Nested values that did not change
 *   keep their identity (also when an array shifts, for items that are Yjs
 *   types), so selectors on them do not fire; plain values stored in Yjs are
 *   handed out as Yjs holds them. Treat the value as read-only.
 * - `update(fn)` runs `fn(root, Y)` in one Yjs transaction. Values must be
 *   JSON-compatible (null, booleans, finite numbers, strings, arrays and plain
 *   objects of them) or Yjs types: Yjs throws on functions and class
 *   instances, and stores a `Date` or a `BigInt`, which the server's JSON
 *   view and other clients may not read back the same way. When `fn` throws,
 *   what it changed is reverted (with a Y.UndoManager) and the error
 *   rethrown. `update` works before `ready` (the stored document merges in
 *   when it loads) and throws after `destroy` or when called inside another
 *   `update`.
 * - Local persistence: every change is appended to `persistence` (an
 *   IndexedDB database per document by default, see crdt_storage.js), in the
 *   background, writes that queue up while one is running going out as one;
 *   past 100 stored updates they are compacted into one. The stored updates
 *   are loaded before `ready` resolves, so a reload or an offline cold start
 *   shows the last local state. A failing storage is reported once with
 *   `console.error`; the document then lives in memory only. `flush()`
 *   resolves once what was changed so far is stored.
 * - Tabs: the bindings of one document in the tabs of a browser profile relay
 *   their changes over a BroadcastChannel named `live_slice_crdt:<doc>`, and
 *   a binding that starts asks the others for what it lacks. A relayed change
 *   is not stored again (the tab that made it stored it). A relayed change
 *   goes to the server from the receiving tab too (the tab that made it may be
 *   offline), unless the relaying tab got it from the server.
 * - The key must not be persisted by the store (`persist.keys`) nor mirrored
 *   by a bridge on the page: the document has its own persistence and its own
 *   sync. One binding per store key at a time.
 *
 * ## Sync
 *
 * The binding syncs through the store's bridge, once `ready`, when the
 * bridge's element lists the key in `data-channels` (`LiveSlice.bridge/1`
 * renders it for a LiveView that declares the key with `:collaborative`). It
 * exchanges the `live_slice:crdt` event, `{store, key, doc, step, ...}`, with
 * binary values in base64:
 *
 * 1. Whenever the bridge can push (it joined, reconnected, or the browser is
 *    back online), the client sends `{step: "sync1", sv, generation}`, its
 *    state vector and the generation of its copy (see "Generations"). The
 *    server answers `{ok: true, update, sv, writable, generation}`: the
 *    update the client lacks, the server's state vector, whether this client
 *    may change the document and the server's generation; or `{ok: false,
 *    reason: "reset", generation, meta}` when the copy belongs to a deleted
 *    generation.
 * 2. The client applies that update and sends `{step: "sync2", update}`
 *    with what the server lacks, if anything: its changes made while offline
 *    or before the reply, or a whole document the server lost. The server
 *    takes one per `sync1` and bounds it by its document size limit rather
 *    than its update size limit, so a change too large for one update (such
 *    a refused update starts a new exchange) reaches it this way.
 * 3. Afterwards, each side sends its changes as they happen: the client as
 *    `{step: "update", update}` pushes (answered `{ok: true}` or `{ok: false,
 *    reason}`), batched (see "Batching"), the server as `live_slice:crdt`
 *    events with `step: "update"`.
 *    The server sends `step: "resync"` when the client should start over,
 *    `{step: "reset", generation, meta}` when the document was deleted, and
 *    `{step: "refused", reason}` when it stops sending the document's changes
 *    (the LiveView names another document now, or this client lost read
 *    access): the client reports it and waits for the next connection, as
 *    after a refused `sync1`, or for `wrong_document` and `no_document`
 *    until the LiveView names the document again (4).
 * 4. A `sync1` refused with `wrong_document` or `no_document` (the
 *    LiveView's crdt_document/2 names another document, or none, yet) and a
 *    `refused` event with those reasons make the client wait, with the
 *    status "waiting": the LiveView sends `step: "resync"` once it names the
 *    document after a render. That exchange counts with those below, and a
 *    `resync` that comes while a `sync1` is on its way is ignored.
 *
 * Before each `sync1`, the client pushes the store's mirrored keys whose
 * debounce is still running (`flushMirror` in bridge.js), so a LiveView that
 * names the document from one of them has it when the `sync1` arrives.
 *
 * Updates are idempotent and commute, so there is no queue and no ids: what
 * was not sent while disconnected, or got no answer, is part of the next
 * exchange, and an update applied twice or out of order changes nothing more.
 * Changes from the server are applied with a remote origin and never sent
 * back. An update from the server that is not a string, not valid base64,
 * larger than `maxUpdateBytes` (16 MiB by default) or that Yjs cannot read is
 * ignored with `console.error`, and the client starts a new exchange. A
 * refused update (`too_large`, ...) or an unanswered push starts a new
 * exchange after one second. An update refused with `rate_limited` starts one
 * after the `retry_after` milliseconds the server gives (kept between one
 * second and a minute), not counted below. A connection starts at most 3 such
 * exchanges; after that the client waits for the next connection, with the
 * status "offline". A refused
 * `sync1` (`forbidden`, ...) is reported and the client waits for the next
 * connection (`wrong_document` and `no_document`: for the LiveView's
 * `resync`, see 4); one answered `unavailable` (the document
 * could not be started) starts a new exchange after one second, counted
 * with the others. When the server answers `writable: false`,
 * `update` throws: the client receives changes but makes none (changes it made
 * offline before it knew stay local).
 *
 * `status` is "offline" (no connection, no document, or the server
 * refused), "waiting" (the LiveView does not name the document yet, see 4),
 * "syncing" (an exchange or a pushed change is waiting for its answer) or
 * "synced"; `synced` resolves the first time it is "synced". With
 * `statusKey`, the store key holds `{status, writable, unsent}`.
 *
 * ## Batching
 *
 * Local changes do not go out one push per change: the first change of a
 * batch starts a `batchMs` timer (50 ms by default), and every change made
 * until it fires goes out with it, merged by Yjs into one update
 * (`Y.mergeUpdates`); `batchMs: 0` sends the changes of one task together,
 * as before. Typing 20 characters 10 ms apart makes 4 pushes instead of 20.
 * A waiting batch goes out at once when the page is hidden
 * (`visibilitychange`), left (`pagehide`, `beforeunload`), when the binding
 * is destroyed and when it switches documents, so text typed just before a
 * tab closes is pushed on the socket before the page goes. Batching only
 * delays the push: each change is written to the local copy at once, so a
 * change the page could not push (the socket was gone) is in the copy, which
 * reports it as unsent and sends it with the next sync.
 *
 * ## Unsent changes
 *
 * `unsent` is true while the copy holds local changes (made with `update`,
 * or relayed by another tab) that the server has not acknowledged, and
 * `unsentSince` is when the oldest of them was made (null when none, or
 * when the storage did not record the time). A change is acknowledged when
 * the answer to the push that carried it comes back `ok` (an `update`, or
 * the `sync2` of an exchange; an exchange that needed no `sync2` proves the
 * server holds everything), and only while no earlier push of the same
 * exchange failed. A read-only client's offline changes stay unsent.
 *
 * It is remembered across reloads without trusting a separate marker: each
 * stored update says whether it is pending, written in the same transaction
 * as the update itself (see crdt_storage.js), and the binding loads the
 * pending ones as unsent. Each time the server acknowledges changes, the
 * binding marks as acknowledged each stored pending update that the copy
 * contains (`settle`, checked with Yjs's `snapshotContainsUpdate`) and that
 * holds none of the changes still unsent, so a change another tab stored and
 * this tab sent is settled too, and a reload does not take a change the
 * server has for unsent because a later one was not answered. An update
 * stored together with an unsent change (one write, or a compaction, merged
 * them) stays pending with it. An update stored before this existed counts
 * as pending until a sync settles it.
 * There is no count: Yjs merges updates when they are batched, stored or
 * compacted, so a number of updates or bytes would not mean anything
 * stable.
 *
 * ## Background delivery
 *
 * `listUnsentDocuments` lists the local copies holding unsent changes, open
 * or not, and `deliverUnsentDocuments` sends those no binding has open over
 * the bridge of the key, with the `deliver1` and `deliver2` steps, which the
 * LiveView accepts only through `accept_crdt_delivery/3` (see their
 * documentation below).
 *
 * ## Following the store
 *
 * `doc` may be a function of the store's state that returns the document's
 * name, or null for none (`(state) => state.selectedId ? "notes:" +
 * state.selectedId : null`). The binding evaluates it on every store change
 * and, when the name changes, closes the previous document (its queued local
 * writes still go out), opens the new one, writes an empty document's JSON to
 * the key at once (with the status key, in one `setState`), so the previous
 * content never shows under the new name and the listeners that write
 * notifies read the new `name`, `doc` and `root`, then loads the new
 * document's local copy and syncs it as above. While there is no
 * document, the key holds an empty document's JSON, the status is "offline"
 * and `update` throws. `name`, `doc`, `root`, `generation`, `status` and
 * `writable` are the current document's; `ready` is the first document's.
 * `loaded` says whether the key holds the current document's local copy
 * (false while it loads, and while there is no document), and `onLoad({name})`
 * is called each time a document's copy has loaded and the key holds it, the
 * first document's included (before `ready` resolves), so the application
 * knows when the document it switched to is there, even when its copy is
 * empty and the key does not change.
 *
 * ## Generations
 *
 * A document deleted on the server (`LiveSlice.CRDT.delete/2`) starts over
 * under a new generation, and a copy of the deleted one must not bring its
 * content back. `generation` is the generation of the binding's copy: null
 * until the copy meets a deleted document, then the server's string, stored
 * next to the copy (`setGeneration` of the storage, see crdt_storage.js; a
 * copy stored before generations existed has none, as a copy that never met
 * a delete). The client sends it with `sync1`:
 *
 * - The server answers `reason: "reset"` (the copy holds content of another
 *   generation than the one the server knows), or pushes `step: "reset"`
 *   while the client syncs (the document was deleted just now): the binding
 *   discards its copy, in memory and in the storage, with every change not
 *   sent yet, takes the new generation and syncs the new document, then
 *   calls `onReset({generation, previous, discarded, meta, value, unsent,
 *   carried, carriedValue, notCarried})`;
 *   `discarded` says whether the copy held something, which a UI can report
 *   ("this document was deleted"), `meta` is the metadata the server's
 *   delete was given (`LiveSlice.CRDT.delete/3`; null without), and `value`
 *   is what the key held just before, so the application can offer to put
 *   it back, and `unsent` whether the copy held changes the server had not
 *   acknowledged (see "Unsent changes"); `carried` and `carriedValue` say
 *   what `carryOver` put back and `notCarried` why nothing (see
 *   "Carry-over"; false, null and "off" without it).
 *   The deleted document's content never reaches the server:
 *   nothing is sent until the new exchange, which starts from an empty
 *   document (with `carryOver`, holding the carried changes as new ones).
 *   `meta` comes with the server's `reset`; a tab that learns of
 *   the delete from another tab reads it from the storage (`setGeneration`
 *   stores it next to the generation), null when it is not there yet.
 * - A server whose generation is null (the document was never deleted, or
 *   the server has no record of it, as after a restart of its in-memory
 *   persistence) merges every copy as before, whatever its generation, and
 *   the copy keeps its own. A server that knows another generation answers
 *   `ok: true` only to a copy that held nothing, which takes that
 *   generation; changes made while that `sync1` was on its way are discarded
 *   as above. Only a delete makes a generation: the server never takes one
 *   from a client.
 *
 * Discarding replaces the Y.Doc: `binding.doc` and `binding.root` are new
 * objects afterwards, and the old Y.Doc is destroyed (it emits Yjs's
 * "destroy" event; changes made to it go nowhere), so code that keeps them
 * (an editor binding, an observer) reads them again in `onReset`, which is
 * called after every replacement. The store key is written with the new
 * document's JSON at once. `update` always works on the current ones.
 *
 * The tabs of a profile share the stored copy. Each message between them
 * carries the sender's generation: a tab ignores messages of another
 * generation, and answers a stale one with its own generation. A tab that
 * learns of a newer generation (from another tab, or from the storage, which
 * refuses to store its changes under an old generation) discards its copy as
 * above, unless the server confirmed its generation on the current
 * connection, which wins. So a tab that still holds a deleted document puts
 * none of it back, neither through the relay nor through the stored copy.
 *
 * ## Carry-over
 *
 * With `carryOver: true` (or a function of `{name, generation, previous,
 * meta, value, unsent}` that returns true for the resets to carry over; off
 * by default), a reset re-applies onto the new generation the changes of the
 * copy that the server never acknowledged, instead of only handing them to
 * `onReset`. It can bring back content someone removed on purpose (their
 * delete raced the offline edit), which is why it is off by default.
 *
 * - What is carried: what unsent changes inserted and is still in the copy,
 *   by root: a text's characters, an array's items, a map's entries (Yjs
 *   types rebuilt as new ones, a text without formatting). Not what other
 *   changes made (even the copy's own, once acknowledged: the delete removed
 *   it), not deletions, and not changes inside an item or entry that was on
 *   the server (it went with the delete).
 * - How: Yjs cannot apply the old changes themselves to the new generation
 *   (they refer to items and clocks of the deleted document), so the
 *   content is inserted again as new changes, by a client id of its own: at
 *   the end of each root as this copy holds it; map entries the new
 *   generation has already are left as they are. Content others add to the
 *   new generation concurrently (and what this copy receives from the server
 *   after the reset) is ordered against it by Yjs, before or after it.
 * - Once: the carried update is stored in the same `setGeneration` write
 *   that switches the stored copy (`append`, with a `carry` record of the
 *   ids it looked at and carried), so a reload either finds the old copy
 *   (and carries it at the next reset) or the new one holding the carried
 *   changes as unsent. The tab (or background delivery) that switches the
 *   stored copy carries its unsent changes, those other tabs stored
 *   included; a tab that finds the copy switched already carries only its
 *   own unsent changes that the `carry` record does not name. Without a
 *   storage each tab carries what it made itself. A storage that does not
 *   store `append` gets the carried update as a change of the tab, after the
 *   switch; one that does not pass decide what it holds cannot arbitrate, so
 *   only the switching tab carries.
 * - Reported: `carried` says whether some of the copy's unsent changes are
 *   on the new generation, whoever carried them: a tab or background
 *   delivery that finds the copy switched reads from the `carry` record
 *   what was carried of its own unsent changes, also when its function
 *   refused. A tab without a storage, or with one that does not pass decide
 *   what it holds, cannot read the record and reports only what it carried.
 *   Otherwise `notCarried` says why none of them is: "off" (no carryOver),
 *   "readonly", "refused" (the function's answer was not true), "failed"
 *   (it threw, the carry-over threw, or, for a background delivery, a
 *   storage that does not pass decide what it holds), "unknown" (this tab
 *   carried nothing and cannot tell whether another did: changes another
 *   tab made, without a storage; no record it can read; a delivery that
 *   finds the copy switched by a tab that recorded nothing) or "nothing"
 *   (they inserted nothing still in the copy that the server lacked, or
 *   only map keys the new generation has); the first that applies.
 * - A read-only copy carries nothing: its changes would never reach the
 *   server. The function is called at most once per reset, inside the
 *   storage's transaction: keep it synchronous and quick. Each tab asks its
 *   own; a refusal holds only for that tab: a tab that accepts and still
 *   holds the changes carries them when it meets the reset, also after a
 *   tab that refused switched the stored copy (which records nothing).
 * - The server sees ordinary updates of the new generation; it needs nothing
 *   new, and refuses them as any other update (they stay unsent).
 */
import { flushMirror, registerChannel } from "./bridge.js";
import { getStore } from "./store.js";
import { createIndexedDBDocumentStorage, createMemoryDocumentStorage, isDocumentStorage } from "./crdt_storage.js";

export { createIndexedDBDocumentStorage, createMemoryDocumentStorage };

const EVENT = "live_slice:crdt";
const REMOTE = Object.freeze({ origin: "live_slice:server" });
const DEFAULT_MAX_UPDATE_BYTES = 16 * 1024 * 1024;
// How long local changes wait to go out together (see "Batching").
const DEFAULT_BATCH_MS = 50;
// Events after which a page may be gone: a waiting batch goes out at once.
const LEAVING_EVENTS = ["pagehide", "beforeunload"];
const RESYNC_DELAY = 1000;
// Exchanges a connection starts on its own after the first one.
const MAX_RESYNCS = 3;
// The longest wait after a rate limit; a longer one is asked for again then.
const MAX_RATE_LIMIT_WAIT = 60_000;
// The longest generation accepted from the server or another tab.
const MAX_GENERATION_LENGTH = 64;

const TYPES = new Set(["map", "array", "text"]);
// The root of a document with a single root type.
const ROOT = "root";
// Stored updates past which the binding compacts them into one.
const COMPACT_AFTER = 100;
const TAB_PREFIX = "live_slice_crdt:";
// Transaction origins of the changes that did not come from `update`.
const PERSISTED = Object.freeze({ origin: "live_slice:persisted" });
const TAB = Object.freeze({ origin: "live_slice:tab" });
// A server update that another tab received and relayed.
const TAB_SERVER = Object.freeze({ origin: "live_slice:tab-server" });
// Unsent changes of a deleted generation, carried onto the new one (see "Carry-over").
const CARRIED = Object.freeze({ origin: "live_slice:carried" });

// Per store, the keys bound to a document: one binding per key at a time.
const boundKeys = new WeakMap();
// The documents the bindings of this page have open, by name, with a count:
// background delivery leaves them to their binding.
const openNames = new Map();

let defaultPersistence;

/**
 * Binds a store key to a Yjs document; see the module documentation.
 *
 * @param {{Y: object, store: object | string, key: string, doc: string | ((state: object) => string | null),
 *   type: "map" | "array" | "text" | Object<string, "map" | "array" | "text">,
 *   persistence?: object | null, BroadcastChannel?: Function | null, statusKey?: string,
 *   maxUpdateBytes?: number, batchMs?: number, window?: object | null,
 *   onReset?: (info: {generation: string | null, previous: string | null, discarded: boolean,
 *     meta: object | null, value: any, unsent: boolean, carried: boolean, carriedValue: any,
 *     notCarried: "off" | "readonly" | "refused" | "failed" | "unknown" | "nothing" | null}) => void,
 *   onLoad?: (info: {name: string}) => void,
 *   carryOver?: boolean | ((info: {name: string, generation: string, previous: string | null,
 *     meta: object | null, value: any, unsent: boolean}) => boolean)}} options
 *   `doc` is the document's name, or a function of the store's state that returns it (or null for
 *   no document), followed as the state changes (see "Following the store"). `persistence` defaults
 *   to IndexedDB when the page has it (none otherwise); `null` keeps the document in memory.
 *   `BroadcastChannel` defaults to the global one; `null` turns the tab relay off. `statusKey` is a
 *   store key that receives `{status, writable, unsent}`. `maxUpdateBytes` bounds the updates accepted from
 *   the server. `batchMs` is how long local changes wait to go out together (50; 0 for each task's at
 *   once). `window` is the window whose hide and leave events send a waiting batch (the global one).
 *   `onReset` is called after the copy was replaced because its document was deleted,
 *   `discarded` telling whether it held something, `meta` the delete's metadata, `value` the
 *   key's value before and `unsent` whether it held unsent changes (see "Generations"),
 *   `carried` whether some of them are on the new generation, `carriedValue` what, in the
 *   key's shape (null when nothing), and `notCarried` why nothing (null when carried; see
 *   "Carry-over"). `carryOver` (false by default) puts the unsent changes of
 *   a deleted copy onto the new generation, for every reset (true) or for those a function
 *   accepts (see "Carry-over").
 *   `onLoad` is called each time a document's local copy has loaded and the key holds it (see
 *   "Following the store").
 * @returns {{readonly doc: object, readonly root: object, readonly name: string | null,
 *   readonly loaded: boolean, ready: Promise<void>, synced: Promise<void>, readonly status: string, readonly writable: boolean,
 *   readonly generation: string | null, readonly unsent: boolean, readonly unsentSince: number | null,
 *   update: (fn: Function) => void, flush: () => Promise<void>,
 *   destroy: () => Promise<void>}}
 */
export function createCollaborativeKey(options = {}) {
  const {
    Y,
    key,
    doc: docOption,
    statusKey,
    maxUpdateBytes = DEFAULT_MAX_UPDATE_BYTES,
    batchMs = DEFAULT_BATCH_MS,
    onReset,
    onLoad,
    carryOver = false,
  } = options;
  const invalid = (problem) => new TypeError(`live_slice: createCollaborativeKey ${problem}`);

  if (!isYjs(Y)) throw invalid("needs the Yjs module as Y (import * as Y from \"yjs\")");
  const store = typeof options.store === "string" ? getStore(options.store) : options.store;
  if (typeof store?.getState !== "function" || typeof store.setState !== "function") {
    throw invalid("needs a store, or the name of an existing store");
  }
  if (typeof key !== "string" || key === "") throw invalid("needs a key, a non-empty string");
  if (typeof docOption !== "function" && (typeof docOption !== "string" || docOption === "")) {
    throw invalid(
      "needs a document name (doc): a non-empty string, or a function of the store's state that returns one or null",
    );
  }
  if (statusKey !== undefined && (typeof statusKey !== "string" || statusKey === "" || statusKey === key)) {
    throw invalid("statusKey must be a non-empty string other than key");
  }
  if (!Number.isInteger(maxUpdateBytes) || maxUpdateBytes < 1) {
    throw invalid("maxUpdateBytes must be a positive integer");
  }
  if (onReset !== undefined && typeof onReset !== "function") throw invalid("onReset must be a function");
  if (onLoad !== undefined && typeof onLoad !== "function") throw invalid("onLoad must be a function");
  if (!Number.isInteger(batchMs) || batchMs < 0) throw invalid("batchMs must be a non-negative integer");
  if (typeof carryOver !== "boolean" && typeof carryOver !== "function") {
    throw invalid("carryOver must be a boolean or a function");
  }
  if (carryOver !== false && !canCarry(Y)) {
    throw invalid("carryOver needs Yjs 13.6 or later (getTypeChildren, decodeStateVector, Skip, ContentString)");
  }
  const win = options.window === undefined ? (globalThis.window ?? null) : options.window;
  const shape = parseType(options.type, invalid);
  const persistence = resolvePersistence(options.persistence, invalid);
  const BroadcastChannelImpl =
    options.BroadcastChannel === undefined ? (globalThis.BroadcastChannel ?? null) : options.BroadcastChannel;
  if (BroadcastChannelImpl !== null && typeof BroadcastChannelImpl !== "function") {
    throw invalid("BroadcastChannel must be a constructor or null");
  }
  const keyLabel =
    typeof docOption === "string" ? `"${store.name}.${key}" (document "${docOption}")` : `"${store.name}.${key}"`;
  guardKey(store, key, keyLabel);
  claimKey(store, key, keyLabel);

  // the binding: which document the key follows, and its status

  let destroyed = false;
  // The bridge's link while it can push (see registerChannel in bridge.js).
  let link = null;
  // The current document (see openDocument), or null when `doc` names none.
  let session = null;
  // Documents being closed: their queued writes still go out. By name, the
  // last close of each, which reopening the name waits for.
  const closing = new Set();
  const closingByName = new Map();

  let status = "offline";
  let writable = true;
  let unsent = false;
  let markSynced;
  const synced = new Promise((resolve) => (markSynced = resolve));
  const statusValue = () => ({ status, writable, unsent });
  const writeStatus = () => {
    if (statusKey !== undefined && !destroyed) store.setState({ [statusKey]: statusValue() });
  };
  // Takes the status of `from` (a document, or null for none); returns
  // whether it changed.
  const takeStatus = (from) => {
    const nextStatus = from ? from.status : "offline";
    const nextWritable = from ? from.writable : true;
    const nextUnsent = from ? from.unsent : false;
    if (nextStatus === "synced") markSynced();
    if (nextStatus === status && nextWritable === writable && nextUnsent === unsent) return false;
    status = nextStatus;
    writable = nextWritable;
    unsent = nextUnsent;
    return true;
  };
  // The status of the binding is the current document's; others are ignored.
  const report = (from) => {
    if (from === session && takeStatus(from)) writeStatus();
  };
  writeStatus();

  // The JSON of an empty document of this type: what the key holds while the
  // binding has no document, and right after it switched to another one.
  const emptyView = () => {
    const empty = (kind) => (kind === "text" ? "" : kind === "map" ? {} : []);
    return shape.single ? empty(shape.single) : Object.fromEntries(shape.fields.map(([field, kind]) => [field, empty(kind)]));
  };

  // An empty document of the shape that is never stored or synced, for
  // `doc` and `root` while there is no document.
  let placeholder = null;
  const emptyDocument = () => {
    if (placeholder) return placeholder;
    const doc = new Y.Doc();
    const rootOf = (field, kind) =>
      kind === "map" ? doc.getMap(field) : kind === "array" ? doc.getArray(field) : doc.getText(field);
    const root = shape.single
      ? rootOf(ROOT, shape.single)
      : Object.fromEntries(shape.fields.map(([field, kind]) => [field, rootOf(field, kind)]));
    placeholder = { doc, root };
    return placeholder;
  };

  // The document name for `state`: `doc` itself, or what the function gives.
  // A function that throws keeps the current document; one that returns
  // something else than a non-empty string or null names none.
  const nameOf = (state) => {
    if (typeof docOption === "string") return docOption;
    let name;
    try {
      name = docOption(state);
    } catch (error) {
      console.error(`live_slice: the doc function of "${store.name}.${key}" threw; keeping its document`, error);
      return session?.name ?? null;
    }
    if (name === null || name === undefined) return null;
    if (typeof name === "string" && name !== "") return name;
    console.error(
      `live_slice: the doc function of "${store.name}.${key}" returned ${String(name)}; ` +
        "a document name is a non-empty string, or null for none",
    );
    return null;
  };

  // Each document of the binding, from opening (loading its local copy) to
  // closing; see "Sync", "Generations" and "Following the store". `after`:
  // the close of an earlier session of the same name, whose queued writes
  // the load waits for.
  function openDocument(name, after = Promise.resolve()) {
    const label = `"${store.name}.${key}" (document "${name}")`;
    const self = { name };
    openNames.set(name, (openNames.get(name) ?? 0) + 1);
    const current = () => session === self && !destroyed;

    // The document, its roots and the undo manager that reverts an update
    // whose function threw (it tracks only the origin of `update` and is
    // cleared after each one). All are replaced when the copy is discarded
    // (see "Generations"); `generation` is the generation of the copy.
    let doc;
    let root;
    let undo;
    let generation = null;
    const local = { origin: "live_slice:update" };
    const holdsContent = () => hasContent(Y.encodeStateVector(doc));

    let closed = false;
    let isReady = false;
    let updating = false;
    const cleanups = [];

    // the JSON view

    // JSON by Yjs type, dropped for the types a transaction changed (Yjs
    // lists them with their ancestors in `changedParentTypes`), so unchanged
    // nested types keep their JSON, and its identity. A changed type whose
    // new JSON holds the same values as before (a change that was reverted)
    // keeps its previous JSON too.
    const cache = new WeakMap();
    const stale = new WeakMap();
    const jsonOf = (value) => {
      if (!(value instanceof Y.AbstractType)) return value;
      if (cache.has(value)) return cache.get(value);

      let json;
      if (value instanceof Y.Map) {
        json = {};
        value.forEach((item, field) => {
          json[field] = jsonOf(item);
        });
      } else if (value instanceof Y.Array) {
        json = value.toArray().map(jsonOf);
      } else {
        json = value.toJSON();
      }
      const previous = stale.get(value);
      stale.delete(value);
      if (previous !== undefined && sameEntries(previous, json)) json = previous;
      cache.set(value, json);
      return json;
    };

    let view;
    const currentView = () => {
      if (shape.single) return jsonOf(root);
      const next = Object.fromEntries(shape.fields.map(([field]) => [field, jsonOf(root[field])]));
      const same = view !== undefined && shape.fields.every(([field]) => Object.is(view[field], next[field]));
      return same ? view : next;
    };

    let dirty = false;
    let scheduled = false;
    // Only the current document writes the key.
    const refresh = () => {
      if (!dirty || !isReady || closed || !current()) return;
      dirty = false;
      const next = currentView();
      if (Object.is(next, view)) return;
      view = next;
      store.setState({ [key]: next });
    };
    const scheduleRefresh = () => {
      dirty = true;
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        refresh();
      });
    };

    const onTransaction = (transaction) => {
      if (transaction.changedParentTypes.size === 0) return;
      for (const type of transaction.changedParentTypes.keys()) {
        if (!cache.has(type)) continue;
        stale.set(type, cache.get(type));
        cache.delete(type);
      }
      scheduleRefresh();
    };

    // status

    self.status = "offline";
    self.writable = true;

    // unsent changes (see "Unsent changes")

    // The local changes the server has not acknowledged, in the order they
    // were made, as `{seq, at, update, own}`: each change takes the next
    // `seq`, and an answer acknowledges every change up to the `seq` its push
    // was sent with. Changes loaded as pending from the storage count as made
    // then. `update` is the change itself (to settle the stored copy and for
    // a carry-over), `own` whether this tab made it (not relayed or loaded).
    let seq = 0;
    let pending = [];
    // Whether the storage may hold pending updates this binding could settle.
    let storedPending = false;
    self.unsent = false;
    self.unsentSince = null;

    const setUnsent = (since) => {
      const next = pending.length > 0;
      let nextSince = null;
      if (next) {
        nextSince = since !== undefined ? since : null;
        if (since === undefined) {
          for (const { at } of pending) if (Number.isFinite(at) && (nextSince === null || at < nextSince)) nextSince = at;
        }
      }
      if (next === self.unsent && nextSince === self.unsentSince) return;
      self.unsent = next;
      self.unsentSince = nextSince;
      report(self);
    };

    // A change the server lacks, made at `at` (null when unknown).
    const notePending = (at, update, own) => {
      seq += 1;
      pending.push({ seq, at, update, own });
      if (persistence !== null) storedPending = true;
      const since = self.unsentSince;
      setUnsent(Number.isFinite(at) && (since === null || at < since) ? at : since);
    };

    // sync (see "Sync")

    let link = null;
    // "idle" (no link, or the server refused), "sync1" (waiting for its
    // reply), "waiting" (a new exchange is scheduled), "named" (the server
    // does not name this document yet: it says so with a resync once it
    // does) or "synced".
    let phase = "idle";
    // Bumped by every exchange and disconnect: answers to older pushes are ignored.
    let exchange = 0;
    // Whether the server confirmed the copy's generation on this connection:
    // until it no longer does, another tab or the storage cannot change it.
    let confirmed = false;
    let inFlight = 0;
    let outgoing = [];
    let sendScheduled = false;
    let sendTimer;
    // False once a push of the current exchange failed: the answers that
    // follow no longer prove that the changes before them arrived.
    let ackable = true;
    let resyncs = 0;
    let resyncTimer;
    const maxBase64Length = Math.ceil(maxUpdateBytes / 3) * 4;

    const setStatus = () => {
      let next = "synced";
      if (link === null || phase === "idle") next = "offline";
      else if (phase === "named") next = "waiting";
      else if (phase !== "synced" || inFlight > 0 || outgoing.length > 0) next = "syncing";
      self.status = next;
      report(self);
    };

    const setWritable = (value) => {
      if (value === self.writable) return;
      self.writable = value;
      report(self);
    };

    // Starts a new exchange of this connection, at once or after `delay`;
    // returns false when the connection already started its share of them.
    const resync = (delay) => {
      if (link === null || closed || resyncs >= MAX_RESYNCS) return false;
      resyncs += 1;
      clearTimeout(resyncTimer);
      if (delay === 0) {
        startSync();
      } else {
        phase = "waiting";
        resyncTimer = setTimeout(startSync, delay);
        setStatus();
      }
      return true;
    };

    // Starts a new exchange once the server's rate limit window is over
    // (`retry_after` milliseconds, kept between one second and a minute, so
    // a server that keeps refusing is asked at most once a second). Not
    // counted as one of the connection's exchanges: the server asked to
    // wait, not to give up.
    const waitForRateLimit = (retryAfter) => {
      if (link === null || closed) return;
      const wait = Number.isFinite(retryAfter)
        ? Math.min(Math.max(retryAfter, RESYNC_DELAY), MAX_RATE_LIMIT_WAIT)
        : RESYNC_DELAY;
      clearTimeout(resyncTimer);
      phase = "waiting";
      resyncTimer = setTimeout(startSync, wait);
      setStatus();
    };

    // Applies a base64 update from the server; reports one that cannot be
    // and starts a new exchange, or goes idle once the connection started its
    // share of them (the updates that follow are dropped, so the status must
    // not say "synced").
    const applyRemote = (text) => {
      let problem;
      let failure;
      if (typeof text !== "string") problem = "it is not a string";
      else if (text.length > maxBase64Length) problem = `it is too large (over maxUpdateBytes, ${maxUpdateBytes} bytes)`;
      else {
        try {
          Y.applyUpdate(doc, fromBase64(text), REMOTE);
          return true;
        } catch (error) {
          problem = "it could not be read";
          failure = error;
        }
      }
      console.error(`live_slice: ignored an update of ${label} from the server: ${problem}`, failure ?? "");
      if (!resync(0)) {
        phase = "idle";
        setStatus();
      }
      return false;
    };

    // The server acknowledged every change up to `upTo`. The stored copy is
    // settled too: what it holds that this copy holds is on the server, but
    // for the changes still unsent (see settleStored).
    const acknowledge = (upTo) => {
      if (!ackable) return;
      const before = pending.length;
      pending = pending.filter((entry) => entry.seq > upTo);
      if (pending.length === before) return;
      setUnsent();
      if (storedPending) settleStored();
    };

    const refused = (what, reply) => {
      const reason = isPlainObject(reply) && reply.ok === false ? reply.reason : "invalid_reply";
      console.error(`live_slice: the server refused ${what} of ${label}: ${JSON.stringify(reason)}`, reply);
      return reason;
    };

    // Pushes local changes: `"update"` as they happen, or `"sync2"` for what
    // the server lacked after `sync1`, which the server bounds by the
    // document size rather than the update size.
    const send = (update, step = "update", upTo = seq) => {
      const sent = exchange;
      inFlight += 1;
      link.push({ doc: name, step, update: toBase64(update) }).then(
        (reply) => {
          if (sent !== exchange) return;
          inFlight -= 1;
          if (isPlainObject(reply) && reply.ok === true) {
            acknowledge(upTo);
            return setStatus();
          }
          ackable = false;
          const reason = refused("an update", reply);
          if (reason === "forbidden") setWritable(false);
          else if (reason === "rate_limited") waitForRateLimit(reply.retry_after);
          else if (!resync(RESYNC_DELAY)) phase = "idle";
          setStatus();
        },
        () => {
          // No answer: the next exchange carries the update.
          if (sent !== exchange) return;
          inFlight -= 1;
          ackable = false;
          if (!resync(RESYNC_DELAY)) phase = "idle";
          setStatus();
        },
      );
      setStatus();
    };

    // Local changes go out once synced, merged into one update: those made
    // within `batchMs` of the first one waiting (those of one task with 0).
    // Before that, the next exchange carries them.
    const sendOutgoing = () => {
      sendScheduled = false;
      clearTimeout(sendTimer);
      const batch = outgoing.splice(0);
      if (batch.length === 0 || phase !== "synced" || link === null) return setStatus();
      send(batch.length === 1 ? batch[0] : Y.mergeUpdates(batch));
    };
    const sendLater = (update) => {
      if (phase !== "synced" || link === null || !self.writable) return;
      outgoing.push(update);
      if (!sendScheduled) {
        sendScheduled = true;
        if (batchMs === 0) queueMicrotask(() => sendScheduled && sendOutgoing());
        else sendTimer = setTimeout(sendOutgoing, batchMs);
      }
      setStatus();
    };
    // Sends a waiting batch now (the page is hidden or left, or the document closes).
    self.sendNow = () => {
      if (sendScheduled && !closed) sendOutgoing();
    };

    // The server said the copy belongs to a deleted generation: discard it
    // and start a new exchange (counted with the others) once the switch is
    // done.
    const resetAndResync = (target, meta) => {
      confirmed = false;
      resetTo(target, meta);
      if (!resync(0)) phase = "idle";
      setStatus();
    };

    // The server does not name this document for the key (the LiveView shows
    // another one, or none yet): the client waits, and the LiveView sends
    // `resync` once its crdt_document/2 names it.
    const NOT_NAMED = new Set(["wrong_document", "no_document"]);

    const onSync1 = (reply) => {
      if (isPlainObject(reply) && reply.ok === false && reply.reason === "reset" && isGeneration(reply.generation)) {
        return resetAndResync(reply.generation, metaOf(reply.meta));
      }
      if (!isPlainObject(reply) || reply.ok !== true) {
        // The document could not be started or stopped meanwhile: worth
        // another try. One the server does not name yet waits for it to.
        // Any other refusal holds until the next connection.
        const reason = refused("to sync", reply);
        if (NOT_NAMED.has(reason)) phase = "named";
        else if (reason !== "unavailable" || !resync(RESYNC_DELAY)) phase = "idle";
        return setStatus();
      }
      const serverGeneration = reply.generation ?? null;
      if (!isGeneration(serverGeneration)) {
        refused("to sync", { ok: false, reason: "invalid_generation" });
        phase = "idle";
        return setStatus();
      }
      if (serverGeneration !== null && serverGeneration !== generation) {
        // A server that knows another generation answers ok only to a copy
        // that held nothing, which takes it; changes made since this sync1
        // left belong to the generation the server deleted. (A server whose
        // generation is null merges every copy, which keeps its own.)
        if (holdsContent()) return resetAndResync(serverGeneration);
        relabel(serverGeneration);
      }
      confirmed = true;
      setWritable(reply.writable !== false);
      if (!applyRemote(reply.update)) return;

      let missing;
      try {
        missing = Y.encodeStateAsUpdate(doc, fromBase64(reply.sv));
      } catch (error) {
        console.error(`live_slice: ignored the state vector of ${label} from the server`, error);
        if (!resync(0)) phase = "idle";
        return setStatus();
      }
      phase = "synced";
      // What the server lacked goes with sync2; without it, the server holds
      // every change made so far. A read-only client's changes stay unsent.
      if (self.writable && hasContent(missing)) send(missing, "sync2");
      else if (self.writable) acknowledge(seq);
      setStatus();
    };

    const startSync = () => {
      clearTimeout(resyncTimer);
      if (link === null || closed || !isReady) return;
      exchange += 1;
      const started = exchange;
      inFlight = 0;
      outgoing = [];
      ackable = true;
      if (switching > 0) {
        // The copy is being switched to another generation: sync it once done.
        phase = "waiting";
        setStatus();
        switches.then(() => started === exchange && startSync());
        return;
      }
      phase = "sync1";
      setStatus();
      // The LiveView often names the document from mirrored keys
      // (crdt_document/2): those whose debounce is still running go first,
      // on the same connection, so the sync1 finds them applied.
      flushMirror(store);
      const sv = toBase64(Y.encodeStateVector(doc));
      link.push({ doc: name, step: "sync1", sv, generation }).then(
        (reply) => started === exchange && onSync1(reply),
        () => {
          if (started !== exchange) return;
          if (!resync(RESYNC_DELAY)) phase = "idle";
          setStatus();
        },
      );
    };

    self.connect = (newLink) => {
      link = newLink;
      resyncs = 0;
      confirmed = false;
      if (isReady) startSync();
      else setStatus();
    };
    self.disconnect = () => {
      link = null;
      exchange += 1;
      confirmed = false;
      phase = "idle";
      inFlight = 0;
      outgoing = [];
      clearTimeout(resyncTimer);
      setStatus();
    };
    self.receive = (payload) => {
      if (closed || payload.doc !== name) return;
      if (payload.step === "update") applyRemote(payload.update);
      else if (payload.step === "resync") onResync();
      else if (payload.step === "reset") onResetEvent(payload);
      else if (payload.step === "refused") onRefused(payload);
    };

    // The server asks for a new exchange: its document process died, or it
    // names now the document it refused. A sync1 already on its way gets a
    // fresh answer anyway. One that answers a refusal counts as one of the
    // connection's exchanges, so a LiveView that keeps changing its mind
    // cannot make the client loop.
    const onResync = () => {
      if (phase === "sync1") return;
      if (phase !== "named") return startSync();
      if (!resync(0)) {
        phase = "idle";
        setStatus();
      }
    };

    // The server stopped sending this document's changes (the LiveView shows
    // another document now, or this client lost read access): nothing is
    // exchanged until the server names the document again (it sends
    // `resync`) or, after any other refusal, until the next connection. The
    // answers to earlier pushes are ignored.
    const onRefused = (payload) => {
      refused("to keep syncing", { ok: false, reason: payload.reason });
      exchange += 1;
      confirmed = false;
      clearTimeout(resyncTimer);
      phase = NOT_NAMED.has(payload.reason) ? "named" : "idle";
      inFlight = 0;
      outgoing = [];
      setStatus();
    };

    // The document was deleted while this client synced it: the server left
    // it, so the client syncs again, after discarding its copy unless it
    // already holds the new generation. Not counted with the exchanges.
    const onResetEvent = (payload) => {
      const target = payload.generation ?? null;
      if (!isGeneration(target)) return;
      confirmed = false;
      if (target !== generation) resetTo(target, metaOf(payload.meta));
      startSync();
    };

    // local persistence

    let storageOff = persistence === null;
    let writes = Promise.resolve();
    let queued = [];
    let writeScheduled = false;
    // Updates in the storage as far as this binding knows: what it loaded
    // and appended since (another tab's appends are not counted).
    let stored = 0;

    const storageFailed = (error) => {
      if (storageOff) return;
      storageOff = true;
      queued = [];
      console.error(`live_slice: the local storage of ${label} failed; the document is kept in memory only`, error);
    };

    // Merges stored updates for compaction, leaving out those that cannot be
    // read (they were skipped when loading too).
    const mergeStored = (updates) => {
      const readable = updates.filter((update) => {
        if (!(update instanceof Uint8Array)) return false;
        try {
          Y.decodeUpdate(update);
          return true;
        } catch {
          return false;
        }
      });
      return Y.mergeUpdates(readable);
    };

    // Appends what was queued under the copy's generation. A storage that
    // holds another generation refuses it: another tab reset the stored copy.
    // Nothing is written while the copy switches generation (the switch
    // writes again once done).
    const write = async () => {
      writeScheduled = false;
      if (storageOff || switching > 0 || queued.length === 0) return;
      const batch = queued.splice(0);
      const at = generation;
      const update = batch.length === 1 ? batch[0].update : Y.mergeUpdates(batch.map((entry) => entry.update));
      const times = batch.filter((entry) => entry.pending).map((entry) => entry.at);
      const info = times.length > 0 ? { pending: true, at: Math.min(...times) } : { pending: false };
      const appended = await persistence.append(name, update, at, info);
      if (appended === false) {
        if (at === generation) await storedElsewhere();
        return;
      }
      stored += 1;
      if (isReady && stored > COMPACT_AFTER) {
        await persistence.compact(name, mergeStored);
        stored = 1;
      }
    };

    const scheduleWrite = () => {
      if (storageOff || writeScheduled || queued.length === 0) return;
      writeScheduled = true;
      writes = writes.then(write).catch(storageFailed);
    };

    // `pending`: the update holds a change the server has not acknowledged,
    // made at `at` (the time unsentSince reports, stored with it).
    const persist = (update, pending, at = Date.now()) => {
      if (storageOff) return;
      queued.push({ update, pending, at });
      scheduleWrite();
    };

    // Marks as acknowledged, in the storage, every pending update the copy
    // holds now and that holds none of its changes still unsent: the server
    // acknowledged the others, and the rest came from the server. So a
    // reload, or a carry-over, does not take a change the server has for
    // unsent because a later one was not answered yet. An update stored
    // with an unsent change (one write, or a compaction, merged them) stays
    // pending, and so do updates another tab stored that this copy lacks.
    // Needs Yjs's snapshotContainsUpdate (13.6); without it, a reload
    // reports the stored changes as unsent until the next sync.
    const settleStored = () => {
      storedPending = pending.length > 0;
      if (storageOff || typeof persistence.settle !== "function") return;
      if (typeof Y.snapshotContainsUpdate !== "function") return;
      if (pending.some((entry) => !(entry.update instanceof Uint8Array))) return;
      const snapshot = Y.snapshot(doc);
      const at = generation;
      const unsentIds = pending.map((entry) => updateIds(Y, entry.update));
      const inserted = unionIds(...unsentIds.map((ids) => ids.inserted));
      const deleted = unionIds(...unsentIds.map((ids) => ids.deleted));
      const contains = (update) => {
        try {
          if (!Y.snapshotContainsUpdate(snapshot, update)) return false;
          if (pending.length === 0) return true;
          const ids = updateIds(Y, update);
          return intersectIds(ids.inserted, inserted).size === 0 && intersectIds(ids.deleted, deleted).size === 0;
        } catch {
          return false;
        }
      };
      writes = writes.then(() => (storageOff ? undefined : persistence.settle(name, contains, at))).catch(storageFailed);
    };

    // Changes the storage holds as pending (all of them for a storage that
    // does not say) count as unsent until a sync proves otherwise.
    const notePendingStored = (result) => {
      const stored = Array.isArray(result?.pending)
        ? result.pending
        : (result?.updates ?? []).map((update) => ({ update, at: null }));
      for (const entry of stored) notePending(Number.isFinite(entry?.at) ? entry.at : null, entry?.update ?? null, false);
    };

    // Applies stored updates, one by one when one of them cannot be read.
    const applyStored = (updates) => {
      if (!Array.isArray(updates) || updates.length === 0) return;
      const unreadable = [];
      try {
        Y.applyUpdate(doc, Y.mergeUpdates(updates.filter((update) => update instanceof Uint8Array)), PERSISTED);
        for (const update of updates) if (!(update instanceof Uint8Array)) unreadable.push(update);
      } catch {
        unreadable.length = 0;
        for (const update of updates) {
          try {
            if (!(update instanceof Uint8Array)) throw new TypeError("not a Uint8Array");
            Y.applyUpdate(doc, update, PERSISTED);
          } catch (error) {
            unreadable.push(error);
          }
        }
      }
      if (unreadable.length > 0) {
        console.error(`live_slice: skipped ${unreadable.length} unreadable stored update(s) of ${label}`, unreadable[0]);
      }
    };

    const load = async () => {
      if (storageOff) return;
      let loaded;
      try {
        loaded = await persistence.load(name);
      } catch (error) {
        storageFailed(error);
        return;
      }
      if (closed) return;
      // A storage written for an earlier version may still resolve with the updates alone.
      const result = Array.isArray(loaded) ? { updates: loaded } : (loaded ?? {});
      const { updates, generation: storedGeneration = null } = result;
      if (isGeneration(storedGeneration)) generation = storedGeneration;
      if (!Array.isArray(updates)) return;
      stored += updates.length;
      applyStored(updates);
      notePendingStored(result);
    };

    // generations (see "Generations")

    // Switches of the storage to another generation run one at a time;
    // while one is pending, nothing is written and no exchange starts.
    let switches = Promise.resolve();
    let switching = 0;

    const createDocument = () => {
      doc = new Y.Doc();
      const rootOf = (field, kind) =>
        kind === "map" ? doc.getMap(field) : kind === "array" ? doc.getArray(field) : doc.getText(field);
      root = shape.single
        ? rootOf(ROOT, shape.single)
        : Object.fromEntries(shape.fields.map(([field, kind]) => [field, rootOf(field, kind)]));
      const roots = shape.single ? [root] : Object.values(root);
      undo = new Y.UndoManager(roots, { trackedOrigins: new Set([local]), captureTimeout: 0 });
      doc.on("afterTransaction", onTransaction);
      doc.on("update", onUpdate);
    };

    // Replaces the document by an empty one of generation `target`; what the
    // old one held and had not stored or sent yet is dropped with it.
    const replaceDocument = (target) => {
      const old = doc;
      old.off("update", onUpdate);
      old.off("afterTransaction", onTransaction);
      undo.destroy();
      createDocument();
      generation = target;
      queued = [];
      outgoing = [];
      stored = 0;
      pending = [];
      storedPending = false;
      setUnsent();
      dirty = true;
      refresh();
      old.destroy();
    };

    // Runs a change of the stored generation after the pending ones; `step`
    // returns the storage's answer, or nothing.
    const switchStorage = (step, then = () => {}) => {
      switching += 1;
      const done = switches
        .then(async () => {
          if (closed) return;
          let result;
          if (!storageOff) {
            try {
              result = await step();
            } catch (error) {
              storageFailed(error);
            }
          }
          if (!closed) then(result);
        })
        .finally(() => {
          switching -= 1;
          scheduleWrite();
        });
      switches = done.catch(() => {});
      return done;
    };

    // What a carry-over of the reset described by `info` needs (see
    // "Carry-over"), taken before the copy is replaced. `decide` plans it
    // inside the storage's setGeneration and returns its change (undefined:
    // no plan, the usual change applies); `finish`, once the switch is done,
    // re-applies the carried content when the storage did not store it with
    // the switch, and returns `{report, reason}`: what was carried of this
    // copy's unsent changes (null when nothing) and otherwise why not (see
    // `notCarried` in "Carry-over").
    const prepareCarry = (info) => {
      // Nothing without carryOver, nor for a read-only copy, whose changes would never reach the server.
      if (carryOver === false || !self.writable) {
        const reason = carryOver === false ? "off" : "readonly";
        return { decide: () => undefined, finish: () => ({ report: null, reason }) };
      }
      // Without a storage nothing tells the tabs apart: each carries what it made.
      const alone = storageOff;
      const mine = alone ? pending.filter((entry) => entry.own) : pending;
      const unsentIds = insertedIds(Y, pending.map((entry) => entry.update));
      const old = {
        state: [Y.encodeStateAsUpdate(doc)],
        own: insertedIds(Y, mine.map((entry) => entry.update)),
        // What this copy holds and does not count as unsent is on the server.
        acked: minusIds(heldIds(Y, doc), unsentIds),
      };
      // Undefined until asked, then null (carry), "refused" or "failed".
      let refusal;
      const wants = (meta) => {
        if (refusal === undefined) refusal = carryRefusal(carryOver, { ...info, meta: info.meta ?? meta ?? null }, label);
        return refusal === null;
      };
      let plan = null;
      let failed = false;
      const planned = (options) => {
        failed = false;
        try {
          plan = planCarry(Y, shape, { ...options, old });
          return plan.change;
        } catch (error) {
          console.error(`live_slice: could not carry the unsent changes of ${label} over`, error);
          plan = null;
          failed = true;
          return undefined;
        }
      };
      // Why none of this copy's unsent changes is on the new generation.
      const reasonNone = () => {
        if (refusal) return refusal;
        if (failed) return "failed";
        // This tab saw no record of what another one carried.
        if (plan === null) return holdsInserted(Y, shape, old.state, unsentIds) ? "unknown" : "nothing";
        // Without a storage, what another tab made is that tab's to carry.
        return alone && holdsInserted(Y, shape, old.state, minusIds(unsentIds, old.own)) ? "unknown" : "nothing";
      };

      return {
        decide(stored, current, target, previous, meta) {
          plan = null;
          failed = false;
          const switching = stored !== target && (stored === previous || newer(target, stored));
          const joining = stored === target || newer(stored, target);
          // A storage that does not pass what it holds cannot say what another tab carried.
          if ((!switching && !joining) || (joining && current === undefined)) return undefined;
          if (!wants(current?.meta)) {
            // This tab carries nothing, but what another tab carried of its
            // unsent changes is on the new generation all the same.
            if (joining) planned({ target: stored, meta, switching: false, current, base: [], take: false });
            return undefined;
          }
          return planned({
            target: switching ? target : stored,
            meta,
            switching,
            current,
            // A newer stored generation replaces this copy's new document.
            base: joining && stored !== target ? [] : [Y.encodeStateAsUpdate(doc)],
          });
        },
        finish(result, meta) {
          if (plan === null && result === undefined && storageOff && !closed && wants(meta)) {
            // No storage (or it failed): no other tab to agree with.
            planned({ target: generation, meta, switching: false, current: undefined, base: [Y.encodeStateAsUpdate(doc)] });
          }
          if (plan === null) return { report: null, reason: reasonNone() };
          const { update, report, target } = plan;
          if (update !== null && !closed && generation === target) {
            if (Array.isArray(result?.updates) && result.updates.some((stored) => sameBytes(stored, update))) {
              // Stored with the switch, and applied with what the storage holds.
              postTab({ type: "update", update, generation });
            } else {
              // A storage that ignored it: stored, sent and relayed as a change of this tab.
              Y.applyUpdate(doc, update, CARRIED);
            }
          }
          return report !== null ? { report, reason: null } : { report: null, reason: reasonNone() };
        },
      };
    };

    // Discards the copy for an empty document of generation `target`, then
    // loads what the storage holds of that generation: another tab may have
    // stored changes of it already, or taken a newer one, which this tab
    // takes instead. Then tells onReset, with whether the copy held
    // something, the value the key held and the metadata of the delete:
    // `meta` when the server gave it, otherwise what the storage holds next
    // to the generation (a tab that learned of the delete from another tab).
    const resetTo = (target, meta) => {
      const previous = generation;
      const held = holdsContent();
      const value = currentView();
      const hadUnsent = pending.length > 0;
      const carry = prepareCarry({ name, generation: target, previous, meta: meta ?? null, value, unsent: hadUnsent });
      replaceDocument(target);
      let storedMeta = null;
      return switchStorage(
        () => {
          if (generation !== target) return undefined;
          return persistence.setGeneration(name, (stored, now) => {
            const change = carry.decide(stored, now, target, previous, meta);
            if (change !== undefined) return change;
            if (stored === target) return null;
            if (stored === previous || newer(target, stored)) return { generation: target, clear: true, meta: meta ?? null };
            return null;
          });
        },
        (result) => {
          if (result && generation === target) {
            if (result.generation !== target && isGeneration(result.generation)) replaceDocument(result.generation);
            stored = Array.isArray(result.updates) ? result.updates.length : 0;
            applyStored(result.updates);
            notePendingStored(result);
            storedMeta = metaOf(result.meta);
          }
          const carried = carry.finish(result, meta ?? storedMeta);
          if (onReset !== undefined && generation !== previous && current()) {
            const info = {
              generation,
              previous,
              discarded: held,
              meta: meta ?? storedMeta,
              value,
              unsent: hadUnsent,
              carried: carried.report !== null,
              carriedValue: carried.report,
              notCarried: carried.reason,
            };
            try {
              onReset(info);
            } catch (error) {
              console.error(`live_slice: onReset of ${label} threw`, error);
            }
          }
        },
      );
    };

    // Takes generation `target`, which the server gave a copy that held
    // nothing. What the storage holds under the previous generation was
    // stored by another tab still on the deleted document since this one
    // loaded: it goes, so that every update stored under a generation was
    // written under that generation.
    const relabel = (target) => {
      const previous = generation;
      generation = target;
      switchStorage(() =>
        persistence.setGeneration(name, (stored) => (stored === previous ? { generation: target, clear: true } : null)),
      );
    };

    // Another tab holds a newer generation: take it, unless the server
    // confirmed this one on the current connection. Then sync it, and ask
    // the other tabs for what this one lacks.
    const catchUp = (target) => {
      if (confirmed || !newer(target, generation)) return;
      resetTo(target).then(() => {
        if (closed || generation !== target) return;
        postTab({ type: "sv", sv: Y.encodeStateVector(doc), generation });
      });
      if (link !== null) startSync();
    };

    // The storage refused to store a change under the copy's generation.
    const storedElsewhere = async () => {
      if (confirmed || storageOff) return;
      const result = await persistence.setGeneration(name, () => null);
      if (!closed && isGeneration(result?.generation)) catchUp(result.generation);
    };

    // tabs

    let channel = null;
    const postTab = (message) => {
      if (channel === null) return;
      try {
        channel.postMessage(message);
      } catch {
        // A closed channel or a value that cannot be cloned: the tabs still
        // converge through the storage and the server.
      }
    };

    // Messages of another generation are not applied: a newer one makes this
    // tab catch up, an older one is answered with this tab's generation.
    const receiveTab = (message) => {
      if (closed || !isReady || typeof message !== "object" || message === null) return;
      const at = message.generation ?? null;
      if (at !== generation) {
        if (!isGeneration(at)) return;
        if (newer(at, generation)) catchUp(at);
        else postTab({ type: "generation", generation });
        return;
      }
      if (message.type === "update" && message.update instanceof Uint8Array) {
        try {
          Y.applyUpdate(doc, message.update, message.fromServer === true ? TAB_SERVER : TAB);
        } catch (error) {
          console.error(`live_slice: ignored an unreadable update of ${label} from another tab`, error);
        }
      } else if (message.type === "sv" && message.sv instanceof Uint8Array) {
        let missing;
        try {
          missing = Y.encodeStateAsUpdate(doc, message.sv);
        } catch {
          return;
        }
        // With nothing pending, everything this copy holds is on the server.
        if (hasContent(missing)) postTab({ type: "update", update: missing, fromServer: pending.length === 0, generation });
      }
    };

    if (BroadcastChannelImpl !== null) {
      try {
        channel = new BroadcastChannelImpl(TAB_PREFIX + name);
        channel.unref?.();
        channel.onmessage = (event) => receiveTab(event?.data);
        cleanups.push(() => {
          channel.onmessage = null;
          channel.close();
          channel = null;
        });
      } catch (error) {
        channel = null;
        console.error(`live_slice: could not open a BroadcastChannel for ${label}; its tabs are not coordinated`, error);
      }
    }

    // Every change is stored and relayed to the other tabs, except what was
    // loaded from the storage and what another tab relayed (it stored it).
    // Every change except the server's goes to the server, also one another
    // tab relayed (the tab that made it may be offline), unless that tab got
    // it from the server: a relayed server update says so.
    function onUpdate(update, origin) {
      if (closed || origin === PERSISTED || origin === TAB_SERVER) return;
      const local = origin !== REMOTE;
      const at = Date.now();
      if (local) {
        notePending(at, update, origin !== TAB);
        sendLater(update);
      }
      if (origin === TAB) return;
      persist(update, local, at);
      postTab(
        origin === REMOTE
          ? { type: "update", update, fromServer: true, generation }
          : { type: "update", update, generation },
      );
    }

    createDocument();

    // update

    self.update = (fn) => {
      if (typeof fn !== "function") throw new TypeError(`live_slice: update of ${label} needs a function`);
      if (updating) throw new Error(`live_slice: update of ${label} called inside another update`);
      if (!self.writable) {
        throw new Error(`live_slice: ${label} is read-only for this client: the server refuses its changes`);
      }

      updating = true;
      try {
        doc.transact(() => {
          // The previous update's undo step, dropped in this transaction
          // rather than in one of its own; it is never undone.
          undo.clear();
          fn(root, Y);
        }, local);
      } catch (error) {
        undo.undo();
        throw error;
      } finally {
        updating = false;
        refresh();
      }
    };

    // lifecycle

    // Writes wait for the load, so they go out under the stored generation.
    // The sync starts once the stored document is loaded, so the first
    // exchange already covers it. `onLoad` hears of it once the key holds
    // the copy, if this is still the current document.
    const loading = after.then(load);
    writes = loading;
    self.loaded = false;
    self.ready = loading.then(() => {
      if (closed) return;
      isReady = true;
      // Already true for the listeners of the key write that follows.
      self.loaded = true;
      dirty = true;
      refresh();
      if (onLoad !== undefined && current()) {
        try {
          onLoad({ name });
        } catch (error) {
          console.error(`live_slice: onLoad of ${label} threw`, error);
        }
      }
      if (closed) return;
      postTab({ type: "sv", sv: Y.encodeStateVector(doc), generation });
      if (link !== null) startSync();
    });

    Object.defineProperties(self, {
      doc: { get: () => doc },
      root: { get: () => root },
      generation: { get: () => generation },
    });
    self.flush = () => self.ready.then(() => switches).then(() => writes);

    // Stops the document: no more sync, relay or key writes. Queued writes
    // still go out; the Y.Doc is destroyed after them.
    let closedWrites = null;
    self.close = () => {
      if (closedWrites) return closedWrites;
      self.sendNow();
      clearTimeout(sendTimer);
      const count = (openNames.get(name) ?? 1) - 1;
      if (count > 0) openNames.set(name, count);
      else openNames.delete(name);
      for (const cleanup of cleanups.splice(0).reverse()) cleanup();
      closed = true;
      exchange += 1;
      link = null;
      clearTimeout(resyncTimer);
      const last = doc;
      last.off("update", onUpdate);
      last.off("afterTransaction", onTransaction);
      undo.destroy();
      closedWrites = writes.then(() => last.destroy());
      return closedWrites;
    };

    return self;
  }

  // following the store (see "Following the store")

  // Leaves the current document for the one named `name` (null for none):
  // the key holds an empty document's JSON at once, then the new document's
  // local copy once it is loaded; the new document syncs once it is.
  //
  // The new document is opened before the key is written, so the listeners
  // that write notifies (and those of the change that made the switch, which
  // it notifies again) read the new `name`, `doc` and `root`, and the status
  // key, written in the same `setState`, already describes the new document.
  const switchTo = (name) => {
    if (destroyed || name === (session?.name ?? null)) return;
    const old = session;
    if (old) {
      const done = old.close().catch(() => {});
      closing.add(done);
      closingByName.set(old.name, done);
      done.then(() => {
        closing.delete(done);
        if (closingByName.get(old.name) === done) closingByName.delete(old.name);
      });
    }
    // A document reopened while its previous session still writes loads
    // after those writes, so it holds every change and reports them unsent.
    const next = name === null ? null : openDocument(name, closingByName.get(name));
    session = next;
    const written = { [key]: emptyView() };
    if (takeStatus(next) && statusKey !== undefined) written[statusKey] = statusValue();
    store.setState(written);
    // A listener of that write may have switched again (or destroyed the
    // binding): the later switch has done the rest.
    if (session !== next || destroyed) return;
    if (next !== null && link !== null) next.connect(link);
    report(next);
  };

  const first = nameOf(store.getState());
  if (first !== null) session = openDocument(first);
  const ready = (session ? session.ready : Promise.resolve()).then(() => {
    if (!destroyed && session === null && first === null) store.setState({ [key]: emptyView() });
  });
  const unsubscribe = typeof docOption === "function" ? store.subscribe(nameOf, switchTo) : () => {};

  // What the bridge carries (see registerChannel in bridge.js): the current
  // document's sync.
  const serverChannel = {
    kind: "crdt",
    key,
    event: EVENT,
    connect(newLink) {
      link = newLink;
      session?.connect(newLink);
      report(session);
    },
    disconnect() {
      link = null;
      session?.disconnect();
      report(session);
    },
    receive(payload) {
      if (!destroyed) session?.receive(payload);
    },
  };
  const unregister = registerChannel(store, serverChannel);

  // A batch waiting when the page is hidden or left goes out at once (see "Batching").
  const sendNow = () => session?.sendNow();
  const onVisibility = () => {
    if (win?.document?.visibilityState === "hidden") sendNow();
  };
  if (typeof win?.addEventListener === "function") {
    for (const event of LEAVING_EVENTS) win.addEventListener(event, sendNow);
    win.document?.addEventListener?.("visibilitychange", onVisibility);
  }
  const stopListening = () => {
    if (typeof win?.removeEventListener !== "function") return;
    for (const event of LEAVING_EVENTS) win.removeEventListener(event, sendNow);
    win.document?.removeEventListener?.("visibilitychange", onVisibility);
  };

  const update = (fn) => {
    if (typeof fn !== "function") throw new TypeError(`live_slice: update of "${store.name}.${key}" needs a function`);
    if (destroyed) throw new Error(`live_slice: the collaborative key "${store.name}.${key}" was destroyed`);
    if (session === null) {
      throw new Error(`live_slice: the collaborative key "${store.name}.${key}" names no document now (doc gave null)`);
    }
    session.update(fn);
  };

  let destroying = null;
  const destroy = () => {
    if (destroying) return destroying;
    session?.sendNow();
    unsubscribe();
    unregister();
    stopListening();
    destroyed = true;
    const last = session;
    session = null;
    releaseKey(store, key);
    destroying = Promise.all([...closing, last?.close()]).then(() => undefined);
    return destroying;
  };

  return {
    /** The current Y.Doc (a new one after a reset or a switch). Change it through `update`, which reverts a throwing function. */
    get doc() {
      return session ? session.doc : emptyDocument().doc;
    },
    /** The root type, or an object of root types for a shape, of the current Y.Doc. */
    get root() {
      return session ? session.root : emptyDocument().root;
    },
    /** The name of the current document, or null while `doc` names none. */
    get name() {
      return session?.name ?? null;
    },
    /** Whether the key holds the current document's local copy: false while it loads and while `doc` names none. */
    get loaded() {
      return session?.loaded ?? false;
    },
    /** Resolves once the first document's local copy was loaded and the key written. Never rejects. */
    ready,
    /** Resolves the first time the document is in sync with the server. Never rejects. */
    synced,
    /** "offline", "waiting", "syncing" or "synced" (see "Sync"). */
    get status() {
      return status;
    },
    /** False once the server said this client may only read the document. */
    get writable() {
      return writable;
    },
    /** The generation of the copy, null until it met a deleted document (see "Generations"). */
    get generation() {
      return session?.generation ?? null;
    },
    /** Whether the copy holds changes the server has not acknowledged (see "Unsent changes"). */
    get unsent() {
      return session?.unsent ?? false;
    },
    /** When the oldest unsent change was made (milliseconds since the epoch), or null. */
    get unsentSince() {
      return session?.unsentSince ?? null;
    },
    update,
    /** Resolves once the changes made so far are stored locally. Never rejects. */
    flush: () => ready.then(() => Promise.all([...closing, session?.flush()])).then(() => undefined),
    destroy,
  };
}

/**
 * Lists the local copies that hold changes the server has not acknowledged
 * (see "Unsent changes"), whether a binding has them open or not, the oldest
 * first: `[{name, since}]`, `since` being when the oldest unsent change was
 * made (null when the storage did not record it).
 *
 * @param {{persistence?: object}} [options] the document storage, IndexedDB by default; it needs
 *   `listPending` (both storages of live_slice have it; IndexedDB's needs `indexedDB.databases()`)
 * @returns {Promise<Array<{name: string, since: number | null}>>}
 */
export async function listUnsentDocuments({ persistence } = {}) {
  const invalid = (problem) => new TypeError(`live_slice: listUnsentDocuments ${problem}`);
  const storage = resolvePersistence(persistence, invalid);
  if (storage === null || typeof storage.listPending !== "function") {
    throw invalid("needs a document storage that can list its documents (listPending)");
  }
  const found = await storage.listPending();
  return found
    .filter((entry) => typeof entry?.doc === "string")
    .map(({ doc, since }) => ({ name: doc, since: Number.isFinite(since) ? since : null }))
    .sort((a, b) => (a.since ?? Infinity) - (b.since ?? Infinity) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Delivers in the background the unsent changes of local copies that no
 * binding of the page has open (text typed offline into a document that was
 * not opened again), over the bridge that carries the collaborative `key` of
 * `store`, without a binding or any UI: one document after the other, the
 * oldest first, at most `limit` per call. A copy the LiveView refuses for
 * good (`"not_deliverable"`, `"forbidden"`) is reported but does not count
 * against `limit`, so it never holds the newer copies back; it stays unsent
 * until the application drops it with `dropUnsentDocument`.
 *
 *   await deliverUnsentDocuments({ Y, store: "notes", key: "notes", filter: (name) => name.startsWith("notes:") });
 *
 * For each copy it pushes `{step: "deliver1", doc, sv, generation}`; the
 * LiveView answers `{ok: true, sv, generation}` only for a document its
 * `accept_crdt_delivery/3` accepts and `authorize_crdt/3` lets this client
 * read and write, without subscribing it to the document. The client then
 * pushes `{step: "deliver2", doc, update}` with what the server lacks (once
 * per deliver1, bounded like a sync2 and refused if the document was deleted
 * in between), and marks the stored changes as acknowledged. A copy of a
 * deleted generation is answered `{ok: false, reason: "reset", generation,
 * meta}`: it is never delivered, the storage takes the new generation and
 * drops the copy, and the result reports it.
 *
 * With `carryOver` (as the binding's option, see "Carry-over"; it needs
 * `type`), the unsent changes of such a copy go onto the new generation in
 * the same write, unless a tab or another call already switched the copy
 * (then what that one carried is read from the storage's record and
 * reported), and the copy is delivered right after.
 *
 * Resolves with `{delivered, reset, failed, skipped}`: the names delivered;
 * `{name, generation, meta, value}` for the copies dropped (`value` is the
 * copy's JSON when `type` is given; with `carryOver`, also `carried`,
 * `carriedValue` and `notCarried`, as `onReset` has them); `{name, reason}`
 * for those the server refused or that got no answer (they stay unsent, for
 * the next call); the names left to the bindings that have them open. Never
 * rejects for one document; rejects for invalid options or a storage that
 * cannot list.
 *
 * @param {{Y: object, store: object | string, key: string, persistence?: object,
 *   filter?: (name: string) => boolean, limit?: number, timeout?: number,
 *   type?: "map" | "array" | "text" | Object<string, "map" | "array" | "text">,
 *   carryOver?: boolean | ((info: object) => boolean)}} options
 *   `limit` defaults to 20; `timeout` is how long to wait for the bridge to connect (5000 ms).
 * @returns {Promise<{delivered: string[], reset: object[], failed: object[], skipped: string[]}>}
 */
export async function deliverUnsentDocuments(options = {}) {
  const { Y, key, filter, limit = 20, timeout = 5000, carryOver = false } = options;
  const invalid = (problem) => new TypeError(`live_slice: deliverUnsentDocuments ${problem}`);
  if (!isYjs(Y)) throw invalid('needs the Yjs module as Y (import * as Y from "yjs")');
  const store = typeof options.store === "string" ? getStore(options.store) : options.store;
  if (typeof store?.getState !== "function") throw invalid("needs a store, or the name of an existing store");
  if (typeof key !== "string" || key === "") throw invalid("needs a key, a non-empty string");
  if (filter !== undefined && typeof filter !== "function") throw invalid("filter must be a function");
  if (!Number.isInteger(limit) || limit < 1) throw invalid("limit must be a positive integer");
  if (!Number.isInteger(timeout) || timeout < 0) throw invalid("timeout must be a non-negative integer");
  if (typeof carryOver !== "boolean" && typeof carryOver !== "function") {
    throw invalid("carryOver must be a boolean or a function");
  }
  const shape = options.type === undefined ? null : parseType(options.type, invalid);
  if (carryOver !== false && shape === null) throw invalid("needs type with carryOver (the roots to carry)");
  if (carryOver !== false && !canCarry(Y)) {
    throw invalid("carryOver needs Yjs 13.6 or later (getTypeChildren, decodeStateVector, Skip, ContentString)");
  }
  const storage = resolvePersistence(options.persistence, invalid);

  const result = { delivered: [], reset: [], failed: [], skipped: [] };
  const candidates = [];
  for (const { name } of await listUnsentDocuments({ persistence: storage ?? undefined })) {
    if (filter !== undefined && !filter(name)) continue;
    if (openNames.has(name)) result.skipped.push(name);
    else candidates.push(name);
  }
  if (candidates.length === 0) return result;

  // A channel of its own on the bridge that carries the key, next to the
  // binding's (see registerChannel in bridge.js).
  let link = null;
  let linked;
  const connected = new Promise((resolve) => (linked = resolve));
  const unregister = registerChannel(store, {
    kind: "crdt",
    key,
    event: EVENT,
    topic: `crdt-delivery:${key}`,
    connect(newLink) {
      link = newLink;
      linked();
    },
    disconnect() {
      link = null;
    },
    receive() {},
  });
  let timer;
  try {
    if (link === null) await Promise.race([connected, new Promise((resolve) => (timer = setTimeout(resolve, timeout)))]);
    let counted = 0;
    for (const name of candidates) {
      if (counted >= limit) break;
      if (link === null) {
        result.failed.push({ name, reason: "not_connected" });
        counted += 1;
        continue;
      }
      try {
        await deliverOne(Y, storage, link, name, shape, result, carryOver);
      } catch (error) {
        console.error(`live_slice: could not deliver the unsent changes of "${name}"`, error);
        result.failed.push({ name, reason: "error" });
      }
      const failure = result.failed.at(-1);
      if (!(failure?.name === name && REFUSED_FOR_GOOD.has(failure.reason))) counted += 1;
    }
  } finally {
    clearTimeout(timer);
    unregister();
  }
  return result;
}

// Refusals of a background delivery that a later call would get again: they
// do not count against `limit` (see deliverUnsentDocuments).
const REFUSED_FOR_GOOD = new Set(["not_deliverable", "forbidden"]);

/**
 * Drops the local copy of document `name`: every change stored for it,
 * unsent ones included, while its generation stays. For a copy the server
 * refuses for good (see `deliverUnsentDocuments`), or that a person decided
 * to give up. It is never done for the application: a copy is only dropped
 * on this call, or when the server deleted its document (see "Generations").
 *
 *   const { value } = await dropUnsentDocument("notes:42", { Y, type: "map" });
 *
 * Rejects when a binding of the page has the document open (destroy it, or
 * switch it to another name, first). Resolves with `{name, generation,
 * value}`: `value` is the dropped copy's JSON when `Y` and `type` are given
 * (to show or keep it), undefined otherwise.
 *
 * @param {string} name
 * @param {{persistence?: object, Y?: object,
 *   type?: "map" | "array" | "text" | Object<string, "map" | "array" | "text">}} [options]
 * @returns {Promise<{name: string, generation: string | null, value?: any}>}
 */
export async function dropUnsentDocument(name, options = {}) {
  const invalid = (problem) => new TypeError(`live_slice: dropUnsentDocument ${problem}`);
  if (typeof name !== "string" || name === "") throw invalid("needs the document's name, a non-empty string");
  const shape = options.type === undefined ? null : parseType(options.type, invalid);
  if (shape !== null && !isYjs(options.Y)) throw invalid('needs the Yjs module as Y with type (import * as Y from "yjs")');
  const storage = resolvePersistence(options.persistence, invalid);
  if (storage === null) throw invalid("needs a document storage");
  if (openNames.has(name)) {
    throw new Error(`live_slice: dropUnsentDocument: "${name}" is open in a binding of this page; close it first`);
  }

  const loaded = await storage.load(name);
  const dropped = { name, generation: isGeneration(loaded?.generation ?? null) ? (loaded?.generation ?? null) : null };
  if (shape !== null) {
    const doc = new options.Y.Doc();
    try {
      for (const update of Array.isArray(loaded?.updates) ? loaded.updates : []) {
        try {
          if (update instanceof Uint8Array) options.Y.applyUpdate(doc, update, PERSISTED);
        } catch {
          // Skipped, as a binding skips it when loading.
        }
      }
      dropped.value = jsonView(doc, shape);
    } finally {
      doc.destroy();
    }
  }
  const meta = loaded?.meta ?? null;
  await storage.setGeneration(name, (stored) => ({ generation: stored, clear: true, meta }));
  return dropped;
}

// Delivers one stored copy; see deliverUnsentDocuments. A copy whose unsent
// changes were carried onto a new generation is delivered right after,
// once (`carried`).
async function deliverOne(Y, storage, link, name, shape, result, carryOver, carried = false) {
  const loaded = await storage.load(name);
  const updates = Array.isArray(loaded?.updates) ? loaded.updates : [];
  const generation = isGeneration(loaded?.generation ?? null) ? (loaded?.generation ?? null) : null;
  const doc = new Y.Doc();
  try {
    for (const update of updates) {
      try {
        if (update instanceof Uint8Array) Y.applyUpdate(doc, update, PERSISTED);
      } catch {
        // Skipped, as a binding skips it when loading.
      }
    }
    const ask = (payload) =>
      link.push({ doc: name, ...payload }).then(
        (reply) => (isPlainObject(reply) ? reply : { ok: false, reason: "invalid_reply" }),
        () => ({ ok: false, reason: "no_answer" }),
      );

    const first = await ask({ step: "deliver1", sv: toBase64(Y.encodeStateVector(doc)), generation });
    if (first.ok === false && first.reason === "reset" && isGeneration(first.generation)) {
      const target = first.generation;
      const meta = metaOf(first.meta);
      const value = shape !== null ? jsonView(doc, shape) : undefined;
      // The copy's unsent changes go onto the new generation in the same
      // write that switches it (see "Carry-over"); never when another tab
      // or binding switched it first.
      let plan = null;
      // When nothing of the copy's unsent changes is on the new generation,
      // why (see `notCarried`); null for nothing to carry.
      let reason = null;
      // Undefined until asked, then null (carry), "refused" or "failed".
      let refusal;
      const info = { name, generation: target, previous: generation, meta, value, unsent: true };
      const label = `"${name}" (background delivery)`;
      // What the copy's unsent changes inserted (every stored update when the storage does not say).
      const unsentIds =
        carryOver === false
          ? new Map()
          : insertedIds(Y, Array.isArray(loaded?.pending) ? loaded.pending.map((entry) => entry?.update) : updates);
      await storage.setGeneration(name, (stored, current) => {
        plan = null;
        reason = null;
        if (stored !== generation && !newer(target, stored)) {
          // Another tab or delivery switched the copy first: what its
          // carry-over took of this copy's unsent changes (its record says)
          // is on the new generation. Of what no record names, this call
          // cannot tell whether a tab still holding it carries it.
          if (carryOver !== false) {
            reason = "unknown";
            try {
              if (current !== undefined) {
                const old = { state: updates, own: unsentIds, acked: new Map() };
                plan = planCarry(Y, shape, { target: stored, meta, switching: false, current, old, base: [], take: false });
                if (!plan.left) reason = null;
              } else if (!holdsInserted(Y, shape, updates, unsentIds)) {
                reason = null;
              }
            } catch (error) {
              console.error(`live_slice: could not read what was carried of ${label}`, error);
            }
          }
          return null;
        }
        if (carryOver !== false) {
          if (current === undefined) {
            // A storage that does not pass what it holds cannot take part.
            reason = "failed";
          } else {
            if (refusal === undefined) refusal = carryRefusal(carryOver, info, label);
            reason = refusal;
            if (refusal === null) {
              try {
                plan = planCarry(Y, shape, {
                  target,
                  meta,
                  switching: true,
                  current,
                  old: { state: [], own: new Map(), acked: new Map() },
                  base: [],
                });
                return plan.change;
              } catch (error) {
                console.error(`live_slice: could not carry the unsent changes of ${label} over`, error);
                plan = null;
                reason = "failed";
              }
            }
          }
        }
        return { generation: target, clear: true, meta };
      });
      const reset = { name, generation: target, meta };
      if (shape !== null) reset.value = value;
      if (carryOver !== false) {
        const report = plan?.report ?? null;
        const notCarried = report !== null ? null : (reason ?? "nothing");
        Object.assign(reset, { carried: report !== null, carriedValue: report, notCarried });
      }
      result.reset.push(reset);
      if (plan?.update && !carried) await deliverOne(Y, storage, link, name, shape, result, carryOver, true);
      return;
    }
    if (first.ok !== true || typeof first.sv !== "string") {
      result.failed.push({ name, reason: typeof first.reason === "string" ? first.reason : "invalid_reply" });
      return;
    }

    const missing = Y.encodeStateAsUpdate(doc, fromBase64(first.sv));
    if (hasContent(missing)) {
      const second = await ask({ step: "deliver2", update: toBase64(missing) });
      if (second.ok !== true) {
        result.failed.push({ name, reason: typeof second.reason === "string" ? second.reason : "invalid_reply" });
        return;
      }
    }
    // The server holds everything this copy held: settle what it contains.
    if (typeof storage.settle === "function" && typeof Y.snapshotContainsUpdate === "function") {
      const snapshot = Y.snapshot(doc);
      await storage.settle(
        name,
        (update) => {
          try {
            return Y.snapshotContainsUpdate(snapshot, update);
          } catch {
            return false;
          }
        },
        generation,
      );
    }
    result.delivered.push(name);
  } finally {
    doc.destroy();
  }
}

// carry-over (see "Carry-over")

// Sets of Yjs ids: by client, the sorted ranges of clocks `[start, end)`.
function addIds(ids, client, start, end) {
  if (!(end > start)) return;
  const ranges = ids.get(client);
  if (ranges) ranges.push([start, end]);
  else ids.set(client, [[start, end]]);
}

// Sorts and merges the ranges of each client, dropping clients without any.
function tidyIds(ids) {
  for (const [client, ranges] of ids) {
    ranges.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const [start, end] of ranges) {
      const last = merged.at(-1);
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    if (merged.length > 0) ids.set(client, merged);
    else ids.delete(client);
  }
  return ids;
}

function unionIds(...sets) {
  const ids = new Map();
  for (const set of sets) for (const [client, ranges] of set) for (const [start, end] of ranges) addIds(ids, client, start, end);
  return tidyIds(ids);
}

// `a` without what `b` holds (`b` tidy).
function minusIds(a, b) {
  const ids = new Map();
  for (const [client, ranges] of a) {
    const cuts = b.get(client) ?? [];
    for (const [from, end] of ranges) {
      let start = from;
      for (const [cutStart, cutEnd] of cuts) {
        if (cutEnd <= start || cutStart >= end) continue;
        if (cutStart > start) addIds(ids, client, start, cutStart);
        start = Math.max(start, cutEnd);
        if (start >= end) break;
      }
      addIds(ids, client, start, end);
    }
  }
  return tidyIds(ids);
}

const intersectIds = (a, b) => minusIds(a, minusIds(a, b));
const hasId = (ids, client, clock) => (ids.get(client) ?? []).some(([start, end]) => clock >= start && clock < end);

// As stored next to a generation: `{client: [[start, end], ...]}`.
const idsToJSON = (ids) => Object.fromEntries([...ids].map(([client, ranges]) => [String(client), ranges.map((range) => [...range])]));

// Anything that is not such an object reads as no ids.
function idsFromJSON(json) {
  const ids = new Map();
  if (!isPlainObject(json)) return ids;
  for (const [client, ranges] of Object.entries(json)) {
    const id = Number(client);
    if (!Number.isSafeInteger(id) || id < 0 || !Array.isArray(ranges)) continue;
    for (const range of ranges) {
      if (Array.isArray(range) && Number.isSafeInteger(range[0]) && Number.isSafeInteger(range[1])) addIds(ids, id, range[0], range[1]);
    }
  }
  return tidyIds(ids);
}

// The ids of the content an update inserts and of what it deletes;
// unreadable updates give none.
function updateIds(Y, update) {
  const inserted = new Map();
  const deleted = new Map();
  try {
    const { structs, ds } = Y.decodeUpdate(update);
    for (const struct of structs) {
      if (!(struct instanceof Y.Skip)) addIds(inserted, struct.id.client, struct.id.clock, struct.id.clock + struct.length);
    }
    for (const [client, items] of ds.clients) for (const { clock, len } of items) addIds(deleted, client, clock, clock + len);
  } catch {
    // Skipped, as a binding skips it when loading.
  }
  return { inserted: tidyIds(inserted), deleted: tidyIds(deleted) };
}

const insertedIds = (Y, updates) =>
  unionIds(...updates.filter((update) => update instanceof Uint8Array).map((update) => updateIds(Y, update).inserted));

// Every id a document holds: from 0 to its state vector's clock, by client.
function heldIds(Y, doc) {
  const ids = new Map();
  for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(doc))) addIds(ids, client, 0, clock);
  return ids;
}

// A document of the given updates (unreadable ones skipped).
function docOf(Y, updates) {
  const doc = new Y.Doc();
  for (const update of updates) {
    try {
      if (update instanceof Uint8Array) Y.applyUpdate(doc, update, PERSISTED);
    } catch {
      // Skipped, as a binding skips it when loading.
    }
  }
  return doc;
}

const fieldsOf = (shape) => (shape.single ? [[ROOT, shape.single]] : shape.fields);
const rootOf = (doc, field, kind) => (kind === "map" ? doc.getMap(field) : kind === "array" ? doc.getArray(field) : doc.getText(field));

// What the changes with ids in `ids` inserted into `doc` and is still there,
// by root: a text's characters, the items of an array, the entries of a map,
// each in the document's order. Content inside an item or an entry that
// other changes inserted goes with that item or entry, or not at all.
// Subdocuments, which the key does not show, are left out.
function unsentPieces(Y, shape, doc, ids) {
  const subdocument = (item) => typeof Y.ContentDoc === "function" && item.content instanceof Y.ContentDoc;
  const pieces = {};
  for (const [field, kind] of fieldsOf(shape)) {
    const type = rootOf(doc, field, kind);
    if (kind === "map") {
      const entries = [];
      // The current item of each key (Yjs keeps them in `_map`).
      for (const [entry, item] of type._map instanceof Map ? type._map : []) {
        if (item.deleted || subdocument(item) || !hasId(ids, item.id.client, item.id.clock + item.length - 1)) continue;
        entries.push([entry, type.get(entry)]);
      }
      pieces[field] = entries;
      continue;
    }
    const values = [];
    for (const item of Y.getTypeChildren(type)) {
      if (item.deleted || !item.countable || subdocument(item) || !ids.has(item.id.client)) continue;
      if (kind === "text" && !(item.content instanceof Y.ContentString)) continue;
      const start = item.id.clock;
      const end = start + item.length;
      let content = null;
      for (const [from, to] of ids.get(item.id.client)) {
        if (to <= start || from >= end) continue;
        content ??= item.content.getContent();
        for (let clock = Math.max(from, start); clock < Math.min(to, end); clock++) values.push(content[clock - start]);
      }
    }
    pieces[field] = kind === "text" ? values.join("") : values;
  }
  return pieces;
}

const hasPieces = (pieces) => Object.values(pieces).some((piece) => piece.length > 0);

// A copy of a value for another document: Yjs types are rebuilt as new
// ones (a text without its formatting), anything else is kept.
function cloneValue(Y, value) {
  if (value instanceof Y.Map) {
    const map = new Y.Map();
    value.forEach((entry, key) => map.set(key, cloneValue(Y, entry)));
    return map;
  }
  if (value instanceof Y.Array) {
    const array = new Y.Array();
    array.push(value.toArray().map((entry) => cloneValue(Y, entry)));
    return array;
  }
  if (value instanceof Y.Text) return new Y.Text(value.toString());
  if (value instanceof Y.AbstractType) return value.toJSON();
  return value;
}

// Writes `pieces` into `doc` in one transaction, at the end of each root;
// a map entry is left out when the document holds that key already. Returns
// what it wrote.
function writePieces(Y, shape, doc, pieces) {
  const written = {};
  doc.transact(() => {
    for (const [field, kind] of fieldsOf(shape)) {
      const type = rootOf(doc, field, kind);
      const piece = pieces[field];
      if (kind === "text") {
        if (piece !== "") type.insert(type.length, piece);
        written[field] = piece;
      } else if (kind === "array") {
        if (piece.length > 0) type.push(piece.map((value) => cloneValue(Y, value)));
        written[field] = piece;
      } else {
        written[field] = piece.filter(([entry]) => !type.has(entry));
        for (const [entry, value] of written[field]) type.set(entry, cloneValue(Y, value));
      }
    }
  });
  return written;
}

// Pieces as the key shows them: a text, the items of an array, the entries
// of a map as an object; an object of those by root for a shape.
function piecesJSON(Y, shape, pieces) {
  const plain = (value) => (value instanceof Y.AbstractType ? value.toJSON() : value);
  const json = (kind, piece) => {
    if (kind === "text") return piece;
    if (kind === "array") return piece.map(plain);
    return Object.fromEntries(piece.map(([entry, value]) => [entry, plain(value)]));
  };
  if (shape.single) return json(shape.single, pieces[ROOT]);
  return Object.fromEntries(shape.fields.map(([field, kind]) => [field, json(kind, pieces[field])]));
}

// Joins two sets of pieces of the same shape.
function joinPieces(shape, a, b) {
  return Object.fromEntries(
    fieldsOf(shape).map(([field, kind]) => [field, kind === "text" ? a[field] + b[field] : [...a[field], ...b[field]]]),
  );
}

/**
 * Plans a carry-over inside a storage's `setGeneration` (see "Carry-over"),
 * whose `decide` got `current`, what the storage holds.
 *
 * - `switching`: this change moves the stored copy from an earlier
 *   generation to `target` and drops it; the unsent changes it holds are
 *   candidates. Otherwise the stored copy is of `target` already (another
 *   tab, or a background delivery, switched it): only the caller's own
 *   unsent changes are, less those a carry-over onto `target` handled.
 * - `old`: what the caller knew before the reset: `state`, the updates of
 *   its copy; `own`, the ids of the changes it held as unsent; `acked`, the
 *   ids it knows the server holds.
 * - `base`: the updates the new generation holds in the caller's memory; the
 *   carried content goes after them (and after what the storage holds of
 *   `target`).
 * - `take`: false when the caller carries nothing itself (not switching:
 *   its `carryOver` refused, or it is a background delivery) and only asks
 *   what an earlier carry-over took of its own unsent changes.
 *
 * Returns `{change, update, target, report, left}`: the change for decide
 * to return (the carry record grows with what was seen and carried), the
 * update that re-applies the carried content (null when there is none), the
 * pieces that concern the caller (null when none), and, not taking, whether
 * some of its own unsent changes that no record names inserted content
 * still in its copy (they are on the new generation only if someone else
 * still carries them).
 */
function planCarry(Y, shape, { target, meta, switching, current, old, base, take = true }) {
  const record = isPlainObject(current?.carry) ? current.carry : {};
  const seenBefore = idsFromJSON(record.seen);
  const carriedBefore = idsFromJSON(record.carried);
  const storedUpdates = Array.isArray(current?.updates) ? current.updates : [];

  let candidates;
  let seen;
  let sources;
  let targetUpdates;
  if (switching) {
    const stored = insertedIds(Y, storedUpdates);
    const storedPending = insertedIds(Y, (Array.isArray(current?.pending) ? current.pending : []).map((entry) => entry?.update));
    const settled = minusIds(stored, storedPending);
    candidates = minusIds(unionIds(storedPending, old.own), unionIds(settled, old.acked, seenBefore));
    seen = unionIds(seenBefore, stored, old.own, old.acked);
    sources = [...old.state, ...storedUpdates];
    targetUpdates = base;
  } else {
    candidates = minusIds(old.own, unionIds(old.acked, seenBefore));
    seen = unionIds(seenBefore, old.own, old.acked);
    sources = old.state;
    targetUpdates = [...base, ...storedUpdates];
  }

  const source = docOf(Y, sources);
  const scratch = docOf(Y, targetUpdates);
  let update = null;
  let report = null;
  let left = false;
  try {
    const pieces = unsentPieces(Y, shape, source, candidates);
    let written = take ? pieces : noPieces(shape);
    if (!take) left = hasPieces(pieces);
    else if (hasPieces(pieces)) {
      const before = Y.encodeStateVector(scratch);
      written = writePieces(Y, shape, scratch, pieces);
      const made = Y.encodeStateAsUpdate(scratch, before);
      if (hasContent(made)) update = made;
    }
    // Not switching, the caller's own unsent changes that an earlier
    // carry-over took are reported too: they are on the new generation.
    const concerned = switching ? written : joinPieces(shape, written, unsentPieces(Y, shape, source, intersectIds(old.own, carriedBefore)));
    if (hasPieces(concerned)) report = piecesJSON(Y, shape, concerned);
  } finally {
    source.destroy();
    scratch.destroy();
  }

  return {
    target,
    update,
    report,
    left,
    change: {
      generation: target,
      clear: switching,
      meta: switching ? (meta ?? null) : (current?.meta ?? null),
      carry: { seen: idsToJSON(seen), carried: idsToJSON(take ? unionIds(carriedBefore, candidates) : carriedBefore) },
      append: update ? [{ update, pending: true, at: Date.now() }] : [],
    },
  };
}

// Empty pieces of `shape`.
const noPieces = (shape) => Object.fromEntries(fieldsOf(shape).map(([field, kind]) => [field, kind === "text" ? "" : []]));

// Whether the changes with ids `ids` inserted content that is still in the
// document of `updates` (see unsentPieces); true when it cannot tell.
function holdsInserted(Y, shape, updates, ids) {
  let doc;
  try {
    doc = docOf(Y, updates);
    return hasPieces(unsentPieces(Y, shape, doc, ids));
  } catch {
    return true;
  } finally {
    doc?.destroy();
  }
}

// Asks a `carryOver` option whether to carry: null for yes, otherwise why
// not, "refused" (a function's answer was not true) or "failed" (it threw).
function carryRefusal(carryOver, info, label) {
  if (carryOver === true) return null;
  if (typeof carryOver !== "function") return "off";
  try {
    return carryOver(info) === true ? null : "refused";
  } catch (error) {
    console.error(`live_slice: carryOver of ${label} threw; nothing is carried`, error);
    return "failed";
  }
}

// Yjs functions a carry-over needs besides those of isYjs.
function canCarry(Y) {
  return ["getTypeChildren", "decodeStateVector", "Skip", "ContentString"].every((name) => typeof Y[name] === "function");
}

function sameBytes(a, b) {
  return a instanceof Uint8Array && b instanceof Uint8Array && a.length === b.length && a.every((byte, i) => byte === b[i]);
}

// The JSON of a document's roots, as a binding of that type shows it.
function jsonView(doc, shape) {
  const json = (field, kind) =>
    kind === "map"
      ? doc.getMap(field).toJSON()
      : kind === "array"
        ? doc.getArray(field).toJSON()
        : doc.getText(field).toString();
  return shape.single
    ? json(ROOT, shape.single)
    : Object.fromEntries(shape.fields.map(([field, kind]) => [field, json(field, kind)]));
}

function isYjs(Y) {
  return (
    typeof Y === "object" &&
    Y !== null &&
    ["Doc", "Map", "Array", "Text", "AbstractType", "UndoManager"].every((name) => typeof Y[name] === "function") &&
    ["applyUpdate", "encodeStateAsUpdate", "encodeStateVector", "mergeUpdates", "decodeUpdate"].every(
      (name) => typeof Y[name] === "function",
    )
  );
}

// `{single: kind}` for one root type, `{fields: [[field, kind], ...]}` for a shape.
function parseType(type, invalid) {
  const expected = 'type must be "map", "array", "text", or an object of those by root name';
  if (typeof type === "string") {
    if (!TYPES.has(type)) throw invalid(expected);
    return { single: type };
  }
  if (typeof type !== "object" || type === null || Array.isArray(type)) throw invalid(expected);
  const fields = Object.entries(type);
  if (fields.length === 0 || fields.some(([field, kind]) => field === "" || !TYPES.has(kind))) {
    throw invalid(expected);
  }
  return { fields };
}

function resolvePersistence(persistence, invalid) {
  if (persistence === null) return null;
  if (persistence === undefined) {
    if (typeof globalThis.indexedDB?.open !== "function") return null;
    defaultPersistence ??= createIndexedDBDocumentStorage();
    return defaultPersistence;
  }
  if (!isDocumentStorage(persistence)) {
    throw invalid("persistence must be a document storage ({load, append, compact, setGeneration}) or null");
  }
  return persistence;
}

// The document has its own persistence and sync: its JSON must not also go
// through the store's record or the mirror (as for chunk loaders, data.js).
function guardKey(store, key, label) {
  if (Array.isArray(store.persistedKeys) && store.persistedKeys.includes(key)) {
    throw new TypeError(
      `live_slice: createCollaborativeKey refuses ${label}, which the store persists (persist.keys): ` +
        "the document is stored locally on its own. Remove the key from persist.keys.",
    );
  }

  const document = globalThis.document;
  if (typeof document?.querySelectorAll !== "function") return;
  for (const el of document.querySelectorAll("[data-store][data-mirror]")) {
    if (el.getAttribute("data-store") !== store.name) continue;
    let mirror;
    try {
      mirror = JSON.parse(el.getAttribute("data-mirror"));
    } catch {
      continue;
    }
    if (typeof mirror === "object" && mirror !== null && Object.hasOwn(mirror, key)) {
      throw new TypeError(
        `live_slice: createCollaborativeKey refuses ${label}, which #${el.id} mirrors to the server: ` +
          "the document syncs on its own. Remove the key from :mirror.",
      );
    }
  }
}

function claimKey(store, key, label) {
  const keys = boundKeys.get(store) ?? new Set();
  boundKeys.set(store, keys);
  if (keys.has(key)) {
    throw new Error(`live_slice: ${label} is already bound to a document; destroy that binding first`);
  }
  keys.add(key);
}

function releaseKey(store, key) {
  boundKeys.get(store)?.delete(key);
}

// Whether two JSON objects or arrays hold the same values, compared one level
// deep by identity (nested values that did not change keep theirs).
function sameEntries(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((field) => Object.hasOwn(b, field) && Object.is(a[field], b[field]))
  );
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The metadata of a delete: a plain object, or null for anything else.
function metaOf(meta) {
  return isPlainObject(meta) ? meta : null;
}

// A generation: null, or a non-empty string of at most 64 characters.
function isGeneration(value) {
  return value === null || (typeof value === "string" && value !== "" && value.length <= MAX_GENERATION_LENGTH);
}

// Generations are ordered by the number they start with (the server makes
// each one larger than the last); null comes first, a generation without a
// number counts as 0, and two with the same number are ordered by their text.
function generationNumber(generation) {
  if (generation === null) return -1;
  const number = Number.parseInt(generation, 10);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function newer(generation, than) {
  const [a, b] = [generationNumber(generation), generationNumber(than)];
  return a !== b ? a > b : (generation ?? "") > (than ?? "");
}

// Base64 with the standard alphabet and padding (Elixir's Base.encode64).
// btoa works on binary strings, built in slices to keep the argument list short.
function toBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

// Throws on a string that is not base64.
function fromBase64(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// An update without structs or deletions encodes as [0, 0], an empty state
// vector as [0]; one that holds something is longer.
function hasContent(bytes) {
  return bytes.length > 2;
}
