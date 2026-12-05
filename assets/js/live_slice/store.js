/**
 * A small synchronous store shared by LiveView hooks on the same page.
 *
 * Stores live in a module-level registry keyed by name, so any hook can look a
 * store up with `getStore(name)` without importing the module that created it.
 *
 * @example
 *   const catalog = createStore("catalog", {
 *     state: { selectedId: null },
 *     actions: { select: (_state, id) => ({ selectedId: id }) },
 *   });
 *   catalog.subscribe((s) => s.selectedId, (next, prev) => console.log(next, prev));
 *   catalog.actions.select(42); // logs "42 null" synchronously
 *
 * ## Server actions
 *
 * An action is either a function, which changes the state in the browser only,
 * or a server action `{ apply, server }`. Calling a server action applies
 * `apply` at once (optimistically), records a pending mutation
 * `{id, action, server, args}` and returns a promise. A transport, normally the
 * bridge hook, sends the mutation to the LiveView as `server` and settles it
 * with `confirm(id, serverState)` or `reject(id, reason)`. Without a transport
 * the mutation simply stays pending.
 *
 * @example
 *   const cart = createStore("cart", {
 *     state: { items: [] },
 *     actions: {
 *       addItem: { apply: (state, sku) => ({ items: [...state.items, sku] }), server: "add_item" },
 *     },
 *   });
 *   cart.actions.addItem("tea"); // items is ["tea"] at once
 *   cart.onRejected(({ action, reason }) => console.warn(action, reason));
 *
 * The store keeps a confirmed state and the pending mutations in call order.
 * The visible state (`getState()`) is the confirmed state with every pending
 * `apply` replayed on top, in order:
 *
 * - `setState`, client-only actions and server patches write the confirmed
 *   state; pending mutations are then replayed on top of it. A client-only
 *   action still receives the visible state. For a key that a pending mutation
 *   also writes, the replayed value is what stays visible until the mutation
 *   settles, so keep keys owned by server actions apart from client-only keys.
 * - `confirm` folds the mutation into the confirmed state and merges the
 *   server's state over it, so the server wins.
 * - `reject` drops the mutation and replays the rest: that is the rollback.
 *   Later pending mutations stay applied.
 * - An `apply` that throws when the action is called throws to the caller and
 *   records nothing. One that throws while being replayed (because the state
 *   under it changed) rejects that mutation with the error as reason, and is
 *   reported with `console.error`. Every `apply` must be a pure function of the
 *   state and its arguments, since it can run several times.
 *
 * Subscribers are only notified when their selected value changes. Replaying
 * a mutation that produces a value equal in content to the visible one keeps
 * the visible value, so confirming a mutation the server accepted unchanged
 * notifies nobody.
 *
 * ## The confirmed state
 *
 * `getConfirmedState()` returns the confirmed state, `getConfirmed(key)` one
 * of its keys, and `subscribeConfirmed(selector, listener)` follows it as
 * `subscribe` follows the visible state: its listeners are called when the
 * confirmed state changes (before those of `subscribe`), never for a pending
 * mutation applied or rolled back.
 *
 * A key derived from a key the server writes (a server patch of a delta key
 * folded into a larger key, for example) must be derived on the confirmed
 * state, or the optimistic values of pending mutations get written into the
 * confirmed state and survive their rollback. `reducers` does that:
 *
 * @example
 *   createStore("assets", {
 *     state: { changes: {}, latestChanges: null },
 *     // Called whenever latestChanges is written to the confirmed state.
 *     reducers: { latestChanges: (confirmed, latest) => ({ changes: fold(confirmed.changes, latest) }) },
 *   });
 *
 * - `reducers[key](confirmedState, value)` is called after every write of
 *   `key` to the confirmed state (`setState`, which is what server patches
 *   and invalidates use, a client-only action, and the server state of a
 *   reply or a conflict), with the confirmed state that holds the new value,
 *   and returns a partial state merged into the confirmed state in the same
 *   write, or null or undefined for nothing. Pending mutations are then
 *   replayed on top, so an action may write the folded key optimistically
 *   and its rollback leaves what the reducer folded. A reducer that throws
 *   is reported with `console.error` and skipped. Reducers do not run on
 *   hydration (the stored keys were reduced already) nor on the keys they
 *   return.
 *
 * ## Persistence
 *
 * With `persist: { keys, version }`, the confirmed values of `keys` are kept
 * in the browser (IndexedDB by default, see `storage.js`) and restored when
 * the store is created again, for example after a reload:
 *
 * @example
 *   const settings = createStore("settings", {
 *     state: { theme: "light", sidebarOpen: true, draft: "" },
 *     persist: { keys: ["theme", "sidebarOpen"], version: 1 },
 *   });
 *   await settings.ready; // theme and sidebarOpen now hold the stored values
 *
 * - Restoring is asynchronous. Until it finished, `hydrated` is false and the
 *   state holds the initial values; `ready` resolves once it finished, also
 *   when there was nothing to restore or the storage failed. Stores without
 *   `persist` are hydrated at once.
 * - A persisted key written before hydration finished (by `setState`, a
 *   client-only action, a server patch or a confirmed server action) keeps
 *   that newer value: the stored value is ignored for that key. Pending server
 *   actions called before hydration are replayed on the hydrated state.
 * - Only confirmed values are written, never optimistic ones. Writes are
 *   coalesced: the first change schedules one write shortly after (100 ms)
 *   that carries every change made until then. A scheduled write is flushed
 *   when the page is hidden (`pagehide`, `visibilitychange`), and `flush()`
 *   writes it at once. Nothing is written until a persisted key's confirmed
 *   value or the queue changes: a change of another key, also before
 *   hydration finished, writes no record (and leaves a clear's marker).
 * - The state of a stored record with another `version` is discarded, unless
 *   `migrate` is given: `migrate(storedState, storedVersion)` returns the
 *   state to use.
 * - Pending server mutations are persisted with the state, as
 *   `{id, action, args, attempts, at}` (plus `base` and `record` for an
 *   action that declares them, `resubmits` for a resubmitted call and
 *   `parked` for a parked one, see "Conflicts", and `failures` and `retries`,
 *   see "Failed pushes"), and
 *   restored on hydration: before the
 *   mutations called while hydrating, with their ids and attempt counts,
 *   replayed on the hydrated state and announced through `onPending`. Their
 *   promises belong to the page that called them: after a reload,
 *   `onRejected` and `onSettled` are the only way to learn how they ended.
 * - On a version change, the stored mutations are kept when `migrate` is
 *   given and dropped otherwise, unless `migratePending(entry, storedVersion)`
 *   is given: it returns the entry to keep (possibly with changed `args`) or
 *   `null` to drop it. `persist.version` versions the state, while the server
 *   must accept the arguments of older pages anyway.
 * - A stored mutation that is dropped is reported like a rejected one,
 *   through `onRejected` and `onSettled`: with the reason
 *   `"version_mismatch"` when a version change drops it, and
 *   `"unknown_action"` when its action is no longer a server action of the
 *   store (`apply` is looked up by action name; `server` is then `null`).
 *   These reports, like `onPending` for restored mutations, happen during
 *   hydration: register the listeners right after `createStore`, before
 *   awaiting `ready`. Invalid stored mutations are dropped with
 *   `console.error` only.
 * - Persisted values must survive the structured clone algorithm (no
 *   functions, DOM nodes or class instances with behavior); plain JSON data
 *   always does. A storage failure (quota, private mode, a value that cannot
 *   be cloned) is reported once with `console.error`, and the store keeps
 *   working in memory, without persisting anything more. The IndexedDB
 *   storage reopens a connection that another tab or the browser closed and
 *   tries such a call once more, so a closed connection is not a failure.
 *
 * ## Multiple tabs
 *
 * Every tab of an origin that creates a persisted store with the same name
 * shares one stored record, so a write never replaces it blindly. It is a
 * read-modify-write (the storage's atomic `update`, see `storage.js`):
 *
 * - Pending mutations are merged by id. The record keeps the mutations of
 *   other tabs, drops the ones this tab settled, and gets this tab's new ones
 *   appended in call order; the queue order is the order in which mutations
 *   first reached the record. Attempt counts only grow.
 * - Persisted keys are merged per key, last write wins: a tab writes only the
 *   keys whose confirmed value it changed since it last wrote or restored
 *   them, and leaves the others as the record holds them. A record with
 *   another `version` (or none) is replaced with this tab's whole state.
 *
 * Where the browser has Web Locks and BroadcastChannel, the tabs also
 * coordinate (see `tabs.js`): one tab at a time sends the queue (the one whose
 * transport holds `claimQueue`), and it adopts the mutations other tabs
 * persist, announced over the channel after each write. Every settled
 * mutation is announced too, so the tab that called it settles it as well:
 * its promise and its `onSettled` and `onRejected` listeners fire there.
 * Persisted keys are shared live (`persist.share`, true by default): after
 * each write the tab posts `{type: "values", values, stamps}` with the keys
 * it wrote, and the other tabs take each value whose stamp is newer than the
 * one they hold, without writing it back. The stamp is the record's write
 * counter (`seq` and per key `stamps`, kept in the record within the atomic
 * update), so every tab ends on the value the record holds, whatever order
 * the announcements arrive in. A key a tab changed and has not written yet
 * keeps its value; its write then wins. `removeStore(name, {clearPersisted:
 * true})` posts `{type: "cleared"}`: the other tabs stop persisting the
 * store, release their claim, put their persisted keys back to the initial
 * state and call `onCleared` listeners; their pending server actions stay in
 * memory, no longer stored.
 *
 * Tabs share the queue and the persisted keys, not the rest of their state: a
 * tab shows the changes it made and restored until the server's answers or
 * patches reach it. Without those
 * APIs (or with `persist.locks` or `persist.BroadcastChannel` set to `null`),
 * every tab sends the mutations it holds, so a mutation restored by a reload
 * while the tab that called it is still open can be sent by both; delivery is
 * at least once anyway.
 *
 * ## The offline queue
 *
 * The bridge sends pending mutations one at a time and keeps them while the
 * LiveView is disconnected (see `bridge.js`). It records each push with
 * `recordAttempt(id)`, and gives up on a mutation pushed `maxAttempts` times
 * (a store option, 3 by default) without a reply with `pushFailed(id)`, which
 * keeps it as failed (see "Failed pushes"), or rejects it with
 * `"push_failed"` with `keepFailed: false`. `onSettled` reports every
 * confirmed or rejected mutation, which with `onPending` and `onFailed` is
 * enough to show what is still unsaved.
 *
 * ## Failed pushes
 *
 * By default (`keepFailed`, true), a mutation the transport gave up on
 * (`pushFailed(id)` once it is `exhausted(id)`) is not rejected: it stays
 * pending and applied, with its id, arguments, base and record, its promise
 * waiting, marked failed (`failed: true` in `pending()`, and `onFailed`), until
 * the application calls `retry(id)` (sent again with the same id, base and
 * record, for `maxAttempts` more pushes; `onRetry`) or `discard(id)` (rolled
 * back, its promise rejected and `onSettled` called with `"discarded"`). A
 * failed mutation blocks every later one that may concern the same record (the
 * same `record`, or either declares none): they are listed with `blocked:
 * true` and a transport does not send them until it is retried or discarded;
 * later mutations of other records go on. The failure and retry counts are
 * persisted with the mutation and only grow (failed while failures exceed
 * retries), and tabs announce failures, retries and discards to each other.
 * Nothing retries or discards on its own: until the application does, a
 * failed mutation stays applied, pending (persisted, so also after a reload)
 * and blocking. When the store keeps it by default and no onFailed listener
 * hears of it, that is said once with `console.warn`. `keepFailed: false`
 * rejects it with `"push_failed"` instead, rolled back, and so does a store
 * created with it for a mutation stored as failed by a page that kept it.
 *
 * ## Queued calls
 *
 * The promise of a server action settles with the server's answer, so it
 * waits as long as the call does, also offline. It carries two more fields:
 * `id`, the mutation id of the call (for `cancel`, or to find it in
 * `pending()`; a resubmission goes on under a new id, see "Conflicts"), and
 * `queued`, a promise that resolves once: with true when a transport reports
 * that the call waits for a connection (`markQueued(id)`: offline,
 * disconnected, or waiting for a reconnect after a push without a reply),
 * with false when the call settles first. The onQueued listeners are called
 * at that report, once per call on a page, also for calls restored after a
 * reload. Without a transport nothing is reported: `queued` then resolves
 * when the call settles. `pending()` entries carry `at`, the time the call
 * was made (`Date.now()`, milliseconds), persisted and shared with the call
 * and kept by its resubmissions; an entry stored by an older page has none.
 * Every listener event about a call (onPending, onQueued, onFailed, onRetry,
 * onConflict, onRejected, onSettled) and the context of an `onConflict`
 * resolver carry the same `at`, also after a reload and in a tab that adopted
 * the call or heard of it from another one.
 *
 * @example
 *   const call = store.actions.save(draft);
 *   call.queued.then((queued) => queued && showNotice("Saved on this device, sent when online"));
 *   await call; // the server's answer, whenever it comes
 *
 * ## Connection
 *
 * `store.connection` is the state of the link to the server, as the
 * store's transports report it with `setConnection(status)`: "connected",
 * "connecting" (a bridge is expected but not mounted yet, or one was mounted
 * offline before its LiveView joined), "reconnecting" (the LiveView was lost
 * while the browser is online), "offline" (the browser reports no network)
 * or "detached" (no bridge of the page will connect the store; see
 * "connection" in bridge.js for when a store is "connecting" or "detached"
 * without a bridge). A new store starts with what the bridge tells for the
 * page (`setInitialConnection`), "connecting" without it.
 * `store.serverAt` is when the store last received server data on this page
 * (a patch, an invalidate, a reply, a channel message; reported with
 * `noteServerData()`), in milliseconds, or null. `onConnection(listener)`
 * receives `{status, serverAt}` when the status changes and whenever server
 * data arrives. With `connectionKeys: {status, serverAt}` (either may be left
 * out) the store also writes them into those keys of its state, so the page
 * can render them like any other key: the status key starts as the store's
 * first status and the time key as null, whatever `state` says. Persist the
 * time key to tell, after a reload offline, how old the data is.
 *
 * ## Cancelling
 *
 * `cancel(id)` drops a pending mutation that was never pushed (queued
 * offline, or waiting behind other calls), which is enough for an undo:
 * rolled back, its promise rejected with `"cancelled"`, reported to
 * onSettled with that status (not to onRejected), removed from the persisted
 * queue and announced to the other tabs. Later mutations stay queued, with
 * their bases, and are replayed without it. It returns false for a mutation
 * pushed at least once: it may have reached the server, so its effect is
 * undone with another action once it settled. A tab that receives the
 * announcement for a mutation it pushed already keeps it (it settles with the
 * server's answer there); call `cancel` in the tab that sends the queue for
 * a certain answer.
 *
 * ## Conflicts
 *
 * A server action may declare the version of the data it changes, so the
 * server can refuse a call made on data that changed since:
 *
 * @example
 *   rename: {
 *     apply: (state, id, title) => ({ tasks: rename(state.tasks, id, title) }),
 *     server: "rename_task",
 *     // Read from the confirmed state; sent as `meta.base`.
 *     base: (state, id) => state.tasks.find((task) => task.id === id)?.version ?? null,
 *     // Optional: the record the call changes, from its arguments; stays on the client.
 *     record: (id) => ["task", id],
 *     // Optional: resubmit on the server's state, or return null to give up.
 *     onConflict: ({ args, state }) => (exists(state, args[0]) ? { args } : null),
 *   }
 *
 * - `base(confirmedState, ...args)` is evaluated when the action is called,
 *   on the confirmed state (what the server last confirmed, not the
 *   optimistic state), and kept as a JSON copy (`undefined` becomes `null`)
 *   on the pending mutation: `pending()` lists it, it is persisted and
 *   adopted with the mutation, and the transport sends it. A `base` that
 *   throws on the call throws to the caller and records nothing.
 * - `record(...args)` names the one record the call changes (any JSON value;
 *   null or undefined names none). It is evaluated when the action is
 *   called, also for an action without `base`, and kept as a JSON copy on the
 *   pending mutation like `base`: `pending()` lists it, it is persisted and
 *   adopted with the mutation (so it holds after a reload and when another tab
 *   takes the queue over, and is never evaluated again), but it is not sent.
 *   Two calls concern the same record only when both declared one and the
 *   two are equal by content: equal versions say nothing, since two records
 *   can be at the same version. Records are compared across every action of
 *   the store, so a record must identify its record among all of them (name
 *   the kind as well as the id, `["task", id]`, not the bare id) and must be
 *   the record whose version `base` reads. A `record` that throws on the call
 *   throws to the caller and records nothing.
 * - While the mutation waits, an earlier mutation of the queue that is
 *   confirmed moves its base: if the base the mutation holds equals what
 *   `base` gives on the confirmed state before that confirmation, it is
 *   evaluated again on the confirmed state after it (the server's reply
 *   included). So edits made one after the other, or queued offline, do not
 *   conflict with each other, while a version that a patch or another tab
 *   changed first is kept, and the edit conflicts. When both declared a
 *   record and the records differ, the base does not move: a change of this
 *   record inside a confirmation of another one came from elsewhere. When
 *   both declared the same record, the base also moves when it equals the
 *   base the confirmed mutation was sent with and both `base` functions read
 *   the same version before and after the confirmation: the earlier call's
 *   own effect may have reached the confirmed state before its confirmation
 *   (a patch from its handler, the mount patch after its reply was lost, or
 *   this tab's patch before another tab's settlement). Without a record on
 *   both, that second rule does not apply, and such a call conflicts.
 *   Hydration moves the bases of mutations called before it finished by the
 *   first rule. Once a mutation was pushed, its base no longer moves: every
 *   attempt sends the same one, since the server may have applied an earlier
 *   attempt.
 * - `conflict(id, serverState, reason)` settles a mutation the server
 *   refused as a conflict: it drops the mutation, merges `serverState` into
 *   the confirmed state (the server wins) and calls the `onConflict`
 *   listeners. Then, if the action has an `onConflict` resolver and the call
 *   was resubmitted fewer than `maxResubmits` times (a store option, 3 by
 *   default), the resolver is called with `{id, action, args, at, base,
 *   reason, serverState, state}` (`state` is the new confirmed state). It returns
 *   `{args}` to resubmit the call: a new mutation with a new id and a base
 *   evaluated on the new confirmed state takes the place of the old one in
 *   the queue, so call order is kept, and the promise of the call follows
 *   it; the old one is reported to `onSettled` with status `"resubmitted"`
 *   and `resubmittedAs`. Without a resolver, when it returns null or
 *   undefined, or when it throws (reported with `console.error`), the
 *   promise rejects with `{conflict: true, reason, state}`, and `onRejected`
 *   and `onSettled` report the rejection with `conflict: true` and `state`.
 *   `reason` defaults to `"conflict"`, `state` to null.
 * - With tab coordination, the settlement announcement carries the conflict
 *   and any resubmission, so the tab that made the call settles it the same
 *   way; only the tab that got the reply runs the resolver.
 * - A conflict can wait for a person. With `onConflict: "park"`, or a
 *   resolver that returns `"park"` or a promise, the call is parked: it
 *   stays in its place in the queue, not applied (the server's state shows)
 *   and not sent, its promise waiting, listed by `pending()` with
 *   `parked: {reason, state}` and reported to onConflict with it (not to
 *   onSettled). It blocks later calls that may concern its record, as a
 *   failed call does (see "Failed pushes"), is persisted with the queue (a
 *   reload restores it parked and announces it through onPending) and is
 *   announced to the other tabs. `resolveConflict(id, "mine", {args?})`
 *   resubmits it as a new mutation with a new id (the server answered the
 *   old one) and a base evaluated on the confirmed state now, which the
 *   promise of the call follows, as a resolver's `{args}` does; later calls
 *   of the same record based on the same version follow the choice and
 *   have their base moved too. `resolveConflict(id, "theirs")` gives up, as
 *   a resolver's null does. A resolver's promise resolves the call the same
 *   way when it settles, unless it was resolved meanwhile; after a reload
 *   it is gone, and only `resolveConflict` remains. `maxResubmits` does not
 *   limit "park" nor the person's "mine".
 */
import { jsonEqual } from "./json_equal.js";
import { getDefaultStorage, isStorage } from "./storage.js";
import { connectTabs, defaultTabApis } from "./tabs.js";

const registry = new Map();
// Per store: `stop(detach)` stops its scheduled writes, page lifecycle
// listeners, queue claims and tab channel, drops its subscribers and
// listeners when `detach` is true, and resolves once the storage call in
// flight, if any, finished.
const stoppers = new Map();

// How long the first change of a persisted key waits for more changes to
// write together.
const PERSIST_DELAY = 100;
const DEFAULT_MAX_ATTEMPTS = 3;
// Mutations restored after a reload have no caller waiting on a promise.
const NO_CALLER = { resolve() {}, reject() {}, queued() {} };
// How many settled mutation ids a persisted store remembers, so that it
// neither writes back nor adopts a mutation that another tab still lists.
const SETTLED_IDS_KEPT = 1000;
// Per store name, the clear of its record in flight in this tab (see
// removeStore): a store created again under the name reads the record after it.
const clearing = new Map();

// Calls this tab cancelled or discarded, kept in case the sending tab had
// pushed them meanwhile and answers them (see confirmDropped).
const DROPPED_KEPT = 50;
// The synced value of a persisted key written before hydration finished: it
// differs from every value, so the key is written.
const UNSYNCED = Symbol("unsynced");
// Rejection reasons of stored mutations dropped on hydration.
const VERSION_MISMATCH = "version_mismatch";
const UNKNOWN_ACTION = "unknown_action";
// The reason of a conflict the server gave no reason for.
const CONFLICT = "conflict";
const DEFAULT_MAX_RESUBMITS = 3;
// The reason of a mutation a transport pushed `maxAttempts` times without a reply.
const PUSH_FAILED = "push_failed";
// How a failed mutation that the application dropped is settled.
const DISCARDED = "discarded";
// How a mutation the application cancelled before it was pushed is settled.
const CANCELLED = "cancelled";
// An `onConflict` that parks the call for a person (see "Conflicts"), and the
// choices of resolveConflict.
const PARK = "park";
const MINE = "mine";
const THEIRS = "theirs";
// The connection states a transport reports (see "Connection").
const CONNECTING = "connecting";
const DETACHED = "detached";
const CONNECTION_STATES = Object.freeze(["connected", CONNECTING, "reconnecting", "offline", DETACHED]);
// A new store's connection before any transport reported: "connecting", or
// "detached" when the page will not connect the store. The bridge sets it
// (see `setInitialConnection`); without it, a store starts "connecting".
let initialConnection = () => CONNECTING;

/**
 * Internal, for the bridge (bridge.js), which knows what a bridge looks like
 * on a page: `probe(name)` tells the connection a store created under `name`
 * starts with, "connecting" or "detached" (see "Connection"). Not part of the
 * package entry.
 *
 * @param {(name: string) => string} probe
 */
export function setInitialConnection(probe) {
  initialConnection = probe;
}

function firstConnection(name) {
  try {
    return initialConnection(name) === DETACHED ? DETACHED : CONNECTING;
  } catch (error) {
    console.error(`live_slice: could not tell the first connection of store "${name}"`, error);
    return CONNECTING;
  }
}

/**
 * Creates a store and registers it under `name`.
 *
 * @param {string} name unique store name; creating a second store with the same name throws (see
 *   `ensureStore` and `removeStore` for stores that come and go with an element)
 * @param {{state?: object, actions?: Object<string, Function | {apply?: Function, server: string,
 *     base?: Function, record?: Function, onConflict?: Function | "park"}>,
 *   persist?: {keys: string[], version?: number, storage?: object, migrate?: Function,
 *     migratePending?: Function, locks?: object | null, BroadcastChannel?: Function | null, share?: boolean | string[]},
 *   maxAttempts?: number, maxResubmits?: number, keepFailed?: boolean,
 *   reducers?: Object<string, (confirmedState: object, value: any) => (object | null | undefined)>,
 *   connectionKeys?: {status?: string, serverAt?: string}}} [options]
 *   `state` is the initial state (copied, never mutated). A function action receives the visible
 *   state plus its call arguments and returns a partial state that is shallow-merged, or
 *   `undefined` to change nothing. A server action `{ apply, server }` has an `apply` with the
 *   same signature (optional: without it, nothing changes until the server answers) and the
 *   action name `server` declared by the LiveView. Arguments of server actions must be
 *   JSON-serializable. A server action may also declare `base(confirmedState, ...args)`, the
 *   version it is based on, `record(...args)`, the record it changes, and an `onConflict(context)`
 *   resolver, or `onConflict: "park"` to let a person decide (see "Conflicts" above).
 *   `persist` keeps the confirmed values of `keys` and the pending mutations
 *   in `storage` (see "Persistence" above); `version` is an integer, 1 by default; `migrate` and
 *   `migratePending` carry the state and the pending mutations across a version change. `locks` and
 *   `BroadcastChannel` default to `navigator.locks` and the global `BroadcastChannel`, which
 *   coordinate tabs (see "Multiple tabs" above); pass other implementations for tests, or `null`
 *   to turn coordination off. `share` (true by default) shows the persisted keys other tabs write;
 *   an array of persisted keys shares only those (`false` none).
 *   `maxAttempts` (a positive integer or `Infinity`, 3 by default) is how many times a transport
 *   pushes a mutation without getting a reply before giving up on it (see `keepFailed`).
 *   `maxResubmits` (a non-negative integer, 3 by default) is how many times the `onConflict`
 *   resolvers may resubmit one call.
 *   `keepFailed` (true by default) keeps a mutation the transport gave up on as failed, for
 *   `retry` or `discard`; `false` rejects it with `"push_failed"` (see "Failed pushes" above).
 *   `reducers` maps a key to a function that derives other keys of the confirmed state whenever
 *   that key is written to it (see "The confirmed state" above).
 *   `connectionKeys` names the store keys that hold the connection's status and the time of the
 *   last server data (see "Connection" above).
 * @returns {{name: string, getState: () => object, getInitialState: () => object,
 *   getConfirmedState: () => object, getConfirmed: (key: string) => any,
 *   setState: (partial: object) => void,
 *   actions: Object<string, (...args: any[]) => (void | Promise<void> & {id: string, queued: Promise<boolean>})>,
 *   subscribe: Function, subscribeConfirmed: Function,
 *   ready: Promise<void>, hydrated: boolean, persistedKeys: string[], flush: () => Promise<void>,
 *   maxAttempts: number, maxResubmits: number, keepFailed: boolean,
 *   pending: () => Array<{id: string, action: string, server: string, args: any[], at?: number,
 *     base?: any, record?: any, failed?: true, blocked?: true, parked?: {reason: any, state: object | null}}>,
 *   confirm: (id: string, serverState?: object) => boolean,
 *   reject: (id: string, reason?: any) => boolean,
 *   conflict: (id: string, serverState?: object, reason?: any) => boolean,
 *   recordAttempt: (id: string) => number,
 *   attempts: (id: string) => number,
 *   exhausted: (id: string) => boolean,
 *   pushFailed: (id: string, reason?: any) => boolean,
 *   retry: (id: string) => boolean,
 *   discard: (id: string) => boolean,
 *   cancel: (id: string) => boolean,
 *   resolveConflict: (id: string, choice: "mine" | "theirs", options?: {args?: any[]}) => boolean,
 *   claimQueue: (onGranted: () => void) => () => void,
 *   onPending: (listener: Function) => () => void,
 *   onRejected: (listener: Function) => () => void,
 *   onSettled: (listener: Function) => () => void,
 *   onConflict: (listener: Function) => () => void,
 *   onFailed: (listener: Function) => () => void,
 *   onRetry: (listener: Function) => () => void,
 *   markQueued: (id: string) => boolean,
 *   onQueued: (listener: Function) => () => void,
 *   connection: "connected" | "connecting" | "reconnecting" | "offline" | "detached", serverAt: number | null,
 *   onConnection: (listener: Function) => () => void, onCleared: (listener: Function) => () => void,
 *   setConnection: (status: string) => void,
 *   noteServerData: (at?: number) => void}}
 */
export function createStore(
  name,
  {
    state = {},
    actions = {},
    persist,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    maxResubmits = DEFAULT_MAX_RESUBMITS,
    keepFailed: keepFailedOption,
    reducers = {},
    connectionKeys,
  } = {},
) {
  if (typeof name !== "string" || name === "") {
    throw new TypeError("live_slice: a store name must be a non-empty string");
  }
  if (registry.has(name)) {
    throw new Error(`live_slice: a store named "${name}" already exists`);
  }
  if (!(Number.isInteger(maxAttempts) || maxAttempts === Infinity) || maxAttempts < 1) {
    throw new TypeError(`live_slice: maxAttempts of store "${name}" must be a positive integer or Infinity`);
  }
  if (!Number.isInteger(maxResubmits) || maxResubmits < 0) {
    throw new TypeError(`live_slice: maxResubmits of store "${name}" must be a non-negative integer`);
  }
  if (keepFailedOption !== undefined && typeof keepFailedOption !== "boolean") {
    throw new TypeError(`live_slice: keepFailed of store "${name}" must be true or false`);
  }
  // True by default; `keepFailedOption` tells whether the application chose.
  const keepFailed = keepFailedOption ?? true;
  if (!isPlainObject(reducers) || !Object.values(reducers).every((reducer) => typeof reducer === "function")) {
    throw new TypeError(`live_slice: reducers of store "${name}" must be an object of functions, by key`);
  }
  const keyReducers = { ...reducers };
  // The state the store was created with: what persisted keys go back to
  // when another tab clears the record.
  const initialState = state;
  const statusKeys = defineConnectionKeys(name, connectionKeys);

  const definitions = defineActions(name, actions);
  const persistence = persist === undefined ? null : definePersist(name, persist);

  // What the transports report (see "Connection"), from the first status the
  // bridge tells for this page.
  let connection = firstConnection(name);
  let serverAt = null;
  // `initial` is never replaced or mutated, so it keeps the state the store
  // was created with (and the connection keys, see "Connection").
  const initial = { ...state };
  if (statusKeys.status) initial[statusKeys.status] = connection;
  if (statusKeys.serverAt) initial[statusKeys.serverAt] = null;
  // The confirmed state: the initial state plus setState calls, server patches
  // and confirmed mutations.
  let confirmed = initial;
  // Pending server mutations in call order. Each caches the state after
  // applying it (`state`) and the keys its apply returned (`keys`), so
  // confirming the oldest one reuses its state without replaying anything.
  // A mutation of an action that declares `base` holds its version in
  // `base`, and one that declares `record` its record in `record` (see
  // "Conflicts"); `resubmits` counts the resubmissions of its
  // call, and `replaces` lists the ids of the mutations it was resubmitted
  // for, oldest first, so it takes their place in the stored queue.
  const mutations = [];
  // The visible state: always `confirmed` or the cached state of the last mutation.
  let current = initial;
  let subscriptions = [];
  // Subscriptions to the confirmed state (subscribeConfirmed).
  let confirmedSubscriptions = [];
  const pendingListeners = new Set();
  const rejectedListeners = new Set();
  const settledListeners = new Set();
  const conflictListeners = new Set();
  const failedListeners = new Set();
  const retryListeners = new Set();
  const queuedListeners = new Set();
  const connectionListeners = new Set();
  const clearedListeners = new Set();
  // Bumped whenever the pending mutations or their attempt counts change, so
  // a write is not skipped when only they changed.
  let pendingVersion = 0;

  const getState = () => current;
  const getInitialState = () => initial;
  /**
   * The confirmed state: what the server confirmed or sent, plus `setState`
   * and client-only actions, without the pending server actions applied (see
   * "The confirmed state").
   */
  const getConfirmedState = () => confirmed;
  /** The confirmed value of one key (see `getConfirmedState`). */
  const getConfirmed = (key) => confirmed[key];

  // persistence

  let hydrated = persistence === null;
  let markReady;
  const ready = hydrated ? Promise.resolve() : new Promise((resolve) => (markReady = resolve));
  // Keys written to the confirmed state before hydration finished: they keep
  // the newer value instead of the stored one.
  const writtenEarly = new Set();
  let changedEarly = false;
  // Set once the storage failed or the store was reset: nothing more is written.
  let persistenceOff = persistence === null;
  // Set when the store was reset: it no longer talks to other tabs.
  let stopped = false;
  let writeTimer;
  let writing = Promise.resolve();
  // The persisted keys as this tab last wrote or restored them. A key whose
  // confirmed value is another one now was changed by this tab and gets
  // written; the others are left as the record holds them, since another tab
  // may have written them meanwhile.
  let synced = {};
  // Per persisted key, the stamp of the write that set the value this tab
  // holds (see "Multiple tabs"): the record's write counter at that write.
  let stamps = {};
  // Values announced by other tabs before this one was hydrated.
  let earlyValues = [];
  // `pendingVersion` as of the last write; -1 forces the next write.
  let writtenPendingVersion = -1;
  // Ids of the mutations this tab settled or learned were settled by another
  // tab, oldest first: they leave the record and are never adopted again.
  const settledIds = new Set();
  // Calls this tab dropped (cancel, discard), by id, the newest last.
  const droppedHere = new Map();
  // The clear the record this store hydrated from descends from (see
  // removeStore), or null; and whether a write found a newer clear.
  let epoch = null;
  let clearedMeanwhile = false;
  // Cross-tab coordination (see "Multiple tabs"), or null.
  const tabs = persistence && connectTabs(name, persistence.tabApis, (message) => onTabMessage(message));
  // Release functions of the queue claims of this tab, and how many of them
  // hold the lock (normally at most one).
  const claims = new Set();
  let holding = 0;

  const persistedState = () => {
    const saved = {};
    for (const key of persistence.keys) {
      if (Object.hasOwn(confirmed, key)) saved[key] = confirmed[key];
    }
    return saved;
  };

  const remember = (id) => {
    if (persistence === null) return;
    settledIds.delete(id);
    settledIds.add(id);
    if (settledIds.size > SETTLED_IDS_KEPT) settledIds.delete(settledIds.values().next().value);
  };

  const storageFailed = (error) => {
    if (persistenceOff) return;
    persistenceOff = true;
    clearTimeout(writeTimer);
    console.error(`live_slice: the storage of store "${name}" failed; its state is kept in memory only`, error);
  };

  // Chains storage calls so they reach the storage in the order they were
  // made. Calls still queued when the store is reset are skipped.
  const enqueue = (call) => {
    writing = writing.then(() => (stopped ? undefined : call())).catch(storageFailed);
    return writing;
  };

  const changedKeys = (state) => Object.keys(state).filter((key) => !Object.is(state[key], synced[key]));

  const hasChanges = () => pendingVersion !== writtenPendingVersion || changedKeys(persistedState()).length > 0;

  // The record to store in place of `stored`, which is what the storage holds
  // right now, or undefined when there is nothing to write. Returns the
  // persisted state and pending version it was built from as well.
  const nextRecord = (stored) => {
    if (!hasChanges()) return undefined;
    // The record was cleared (by `removeStore` with `clearPersisted`) after
    // this store read it: a write that started before this tab heard of it
    // must not bring it back.
    const storedEpoch = recordEpoch(stored);
    if (storedEpoch !== null && storedEpoch !== epoch) {
      clearedMeanwhile = true;
      return undefined;
    }

    const state = persistedState();
    const valid = isRecord(stored);
    const sameVersion = valid && stored.version === persistence.version;
    const merged = sameVersion ? { ...stored.state } : {};
    const written = sameVersion ? changedKeys(state) : Object.keys(state);
    for (const key of written) merged[key] = state[key];
    // Each write counts up; the keys it writes take that count as their
    // stamp. The count goes past every stamp this tab knows (the record's and
    // the ones it took) and is at least the time: a tab of an older version
    // of the library rewrites the record without `seq` and `stamps`, and the
    // next write must still be newer than what the other tabs hold.
    const recordStamps = sameVersion && isPlainObject(stored.stamps) ? { ...stored.stamps } : {};
    const known = [sameVersion ? stored.seq : 0, ...Object.values(recordStamps), ...Object.values(stamps)];
    const highest = Math.max(0, ...known.filter(Number.isSafeInteger));
    const seq = Math.max(highest + 1, Date.now());
    for (const key of written) recordStamps[key] = seq;

    const record = {
      version: persistence.version,
      state: merged,
      pending: mergePending(valid ? (stored.pending ?? []) : []),
      seq,
      stamps: recordStamps,
    };
    if (epoch !== null) record.epoch = epoch;
    return {
      record,
      state,
      written,
      seq,
      pendingVersion,
    };
  };

  // The stored mutations in their stored order, minus the ones this tab
  // settled and with this tab's copy of the ones it holds (a resubmitted
  // mutation in the place of the one it replaces), then this tab's other
  // pending mutations in call order. Attempt, failure and retry counts only
  // grow.
  const mergePending = (stored) => {
    const held = heldMutations();
    const entries = stored.filter(isEntry);
    const storedEntries = new Map();
    for (const entry of entries) if (!storedEntries.has(entry.id)) storedEntries.set(entry.id, entry);

    const merged = [];
    const listed = new Set();
    const placed = new Set();
    const place = (mutation) => {
      if (placed.has(mutation)) return;
      placed.add(mutation);
      merged.push(toEntry(mutation, storedEntries.get(mutation.id)));
    };

    for (const entry of entries) {
      if (listed.has(entry.id)) continue;
      listed.add(entry.id);
      const mutation = held.get(entry.id);
      if (mutation) place(mutation);
      else if (!settledIds.has(entry.id)) merged.push(entry);
    }
    for (const mutation of mutations) place(mutation);
    return merged;
  };

  // This tab's pending mutations by id, and by the ids of the mutations they
  // were resubmitted for.
  const heldMutations = () => {
    const held = new Map();
    for (const mutation of mutations) {
      for (const id of mutation.replaces) if (!held.has(id)) held.set(id, mutation);
    }
    for (const mutation of mutations) held.set(mutation.id, mutation);
    return held;
  };

  const toEntry = ({ id, action, args, attempts, at, base, record, resubmits, failures, retries, parked }, stored) => {
    const entry = { id, action, args: [...args], attempts: Math.max(attempts, attemptCount(stored?.attempts)) };
    if (at !== undefined) entry.at = at;
    if (base !== undefined) entry.base = base;
    if (record !== undefined) entry.record = record;
    if (resubmits > 0) entry.resubmits = resubmits;
    const failed = Math.max(failures, attemptCount(stored?.failures));
    const retried = Math.max(retries, attemptCount(stored?.retries));
    if (failed > 0) entry.failures = failed;
    if (retried > 0) entry.retries = retried;
    // Parked only grows until the call is resolved, which removes the entry.
    const parkedInfo = parked ?? parkedOf(stored);
    if (parkedInfo) entry.parked = parkedInfo;
    return entry;
  };

  // A read-modify-write of the record: atomic with a storage that has
  // `update`, a get then a set otherwise.
  const updateRecord = async (build) => {
    const { storage } = persistence;
    if (typeof storage.update === "function") return storage.update(name, build);

    const next = build(await storage.get(name));
    if (next !== undefined) await storage.set(name, next);
  };

  const writeNow = () => {
    clearTimeout(writeTimer);
    writeTimer = undefined;
    if (persistenceOff || !hydrated || !hasChanges()) return writing;

    return enqueue(async () => {
      let written;
      await updateRecord((stored) => {
        written = nextRecord(stored);
        return written?.record;
      });
      if (clearedMeanwhile) {
        clearedMeanwhile = false;
        clearedByTab();
        return;
      }
      if (!written) return;

      // A value another tab wrote after this write committed may have been
      // announced while it completed (applyValues kept it in `synced`, with
      // its newer stamp): it is what the record holds. It is shown unless
      // this tab changed the key again meanwhile, whose next write wins.
      const announced = synced;
      synced = { ...written.state };
      const newer = {};
      for (const key of Object.keys(stamps)) {
        if (stamps[key] > written.seq && Object.hasOwn(announced, key)) {
          synced[key] = announced[key];
          if (written.written.includes(key) && Object.is(confirmed[key], written.state[key])) {
            newer[key] = announced[key];
          }
        }
      }
      writtenPendingVersion = written.pendingVersion;
      tabs?.post({ type: "changed" });
      // The values written, for the other tabs to show (see "Multiple tabs").
      const sharedWritten = written.written.filter((key) => persistence.shared.has(key));
      for (const key of written.written) stamps[key] = Math.max(stamps[key] ?? 0, written.seq);
      if (sharedWritten.length > 0) {
        const values = {};
        const valueStamps = {};
        for (const key of sharedWritten) {
          values[key] = written.state[key];
          valueStamps[key] = written.seq;
        }
        tabs?.post({ type: "values", values, stamps: valueStamps });
      }
      if (Object.keys(newer).length > 0) {
        mergeConfirmed(newer);
        rejectAll(recompute(0, Object.keys(newer)));
        for (const key of Object.keys(newer)) synced[key] = confirmed[key];
      }
    });
  };

  // Called after every change of the confirmed state.
  const schedulePersist = () => {
    if (persistenceOff) return;
    if (!hydrated) {
      changedEarly = true;
      return;
    }
    writeTimer ??= setTimeout(writeNow, PERSIST_DELAY);
  };

  const noteWritten = (keys) => {
    if (hydrated) return;
    for (const key of keys) writtenEarly.add(key);
  };

  // Reads a stored record. Returns undefined when nothing was stored, or
  // `{saved, pending, dropped, remove, rewrite}`: the persisted state to merge
  // (undefined when it is discarded), the stored mutations to restore, the
  // ones a version change dropped, and whether the record is to be removed or
  // written again.
  const readRecord = (record) => {
    if (record === undefined || record === null || isCleared(record)) return undefined;
    if (!isRecord(record)) {
      console.error(`live_slice: ignoring an invalid stored record of store "${name}"`, record);
      return { pending: [], dropped: [], remove: true };
    }
    const pending = record.pending ?? [];
    if (record.version === persistence.version) return { saved: record.state, pending, dropped: [] };

    const saved = migrateState(record);
    const { kept, dropped } = migrateEntries(pending, record.version);
    if (saved === undefined && kept.length === 0) return { pending: [], dropped, remove: true };
    return { saved, pending: kept, dropped, rewrite: true };
  };

  // The state of a record with another version, as `migrate` returns it, or
  // undefined when it is discarded.
  const migrateState = ({ state, version }) => {
    if (!persistence.migrate) return undefined;

    try {
      const saved = persistence.migrate(state, version);
      if (isPlainObject(saved)) return saved;
      throw new TypeError("migrate must return a plain object");
    } catch (error) {
      console.error(`live_slice: could not migrate the stored state of store "${name}" from version ${version}`, error);
      return undefined;
    }
  };

  // The stored mutations that survive a version change: all of them when
  // `migrate` is given, none otherwise, unless `migratePending` decides: it
  // returns the entry to keep (possibly changed) or null to drop it. Dropped
  // ones are reported with "version_mismatch".
  const migrateEntries = (pending, version) => {
    const kept = [];
    const dropped = [];

    for (const entry of pending) {
      if (!isEntry(entry)) {
        console.error(`live_slice: dropping an invalid stored mutation of store "${name}"`, entry);
        continue;
      }

      let next = persistence.migrate ? entry : null;
      if (persistence.migratePending) {
        try {
          next = persistence.migratePending({ ...entry, args: [...entry.args] }, version) ?? null;
        } catch (error) {
          console.error(
            `live_slice: migratePending of store "${name}" threw for the stored mutation ${entry.id}; dropping it`,
            error,
          );
          next = null;
        }
      }
      if (next === null) dropped.push({ entry, reason: VERSION_MISMATCH });
      else kept.push(next);
    }
    return { kept, dropped };
  };

  // Turns stored mutations back into pending ones, looking `apply` up by
  // action name. Ids and attempt counts are kept, so the server sees the same
  // id again. A mutation whose action is no longer a server action is
  // dropped and reported with "unknown_action"; an invalid one is dropped.
  const restorePending = (saved) => {
    const known = new Set(mutations.map(({ id }) => id));
    const restored = [];
    const dropped = [];
    let invalid = false;

    for (const entry of saved) {
      if (!isEntry(entry)) {
        console.error(`live_slice: dropping an invalid stored mutation of store "${name}"`, entry);
        invalid = true;
        continue;
      }
      if (!isServerAction(entry.action)) {
        console.error(
          `live_slice: dropping the stored mutation ${entry.id} of store "${name}": ` +
            `"${entry.action}" is not a server action of this store anymore`,
        );
        dropped.push({ entry, reason: UNKNOWN_ACTION });
        continue;
      }
      // Another tab may have settled it while this one was hydrating.
      if (known.has(entry.id) || settledIds.has(entry.id)) continue;

      known.add(entry.id);
      restored.push(restoredMutation(entry));
    }
    return { restored, dropped, invalid };
  };

  // Reports stored mutations that were dropped instead of restored, like
  // rejected ones, so the next write removes them from the record.
  const reportDropped = (dropped) => {
    for (const { entry, reason } of dropped) {
      remember(entry.id);
      const described = {
        id: entry.id,
        action: entry.action,
        server: isServerAction(entry.action) ? definitions[entry.action].server : null,
        args: [...entry.args],
      };
      if (Number.isFinite(entry.at)) described.at = entry.at;
      emit(rejectedListeners, { ...described, reason }, "onRejected");
      emit(settledListeners, { ...described, status: "rejected", reason }, "onSettled");
      announceSettled(entry.id, { status: "rejected", reason });
    }
  };

  const isServerAction = (action) => Object.hasOwn(definitions, action) && !definitions[action].client;

  // A pending mutation for a stored entry: it has no caller waiting on it.
  // An entry stored without a base, of an action that declares one, gets
  // `null`: its version is unknown. The record is the one computed when the
  // call was made, never computed again; an entry stored without one has
  // none.
  const restoredMutation = (entry) => ({
    id: entry.id,
    action: entry.action,
    args: entry.args,
    attempts: attemptCount(entry.attempts),
    at: Number.isFinite(entry.at) ? entry.at : undefined,
    queued: false,
    base: definitions[entry.action].base ? (entry.base ?? null) : undefined,
    record: entry.record ?? undefined,
    resubmits: attemptCount(entry.resubmits),
    failures: attemptCount(entry.failures),
    retries: attemptCount(entry.retries),
    parked: parkedOf(entry),
    replaces: [],
    keys: [],
    state: undefined,
    settle: NO_CALLER,
  });

  const hydrate = async () => {
    let record;
    try {
      await clearing.get(name);
      record = await persistence.storage.get(name);
      epoch = recordEpoch(record);
    } catch (error) {
      storageFailed(error);
    }

    try {
      const read = persistenceOff ? undefined : readRecord(record);
      if (read?.remove) enqueue(() => persistence.storage.remove(name));

      const partial = {};
      for (const key of persistence.keys) {
        if (read?.saved && Object.hasOwn(read.saved, key) && !writtenEarly.has(key)) partial[key] = read.saved[key];
      }
      if (read?.saved && !read.rewrite && isPlainObject(record?.stamps)) {
        for (const [key, stamp] of Object.entries(record.stamps)) if (Number.isInteger(stamp)) stamps[key] = stamp;
      }
      const { restored, dropped, invalid } = restorePending(read?.pending ?? []);
      dropped.unshift(...(read?.dropped ?? []));
      const before = confirmed;
      confirmed = { ...confirmed, ...partial };
      // Restored mutations were called on an earlier page, so they come first.
      mutations.unshift(...restored);
      hydrated = true;
      // The mutations called while hydrating saw the initial state, not the
      // restored one.
      refreshBases(restored.length, before);
      const failed = recompute(0, Object.keys(partial));
      // What the record holds now. Keys written before hydration kept the
      // newer value, which still has to be written.
      synced = {};
      for (const [key, value] of Object.entries(persistedState())) {
        synced[key] = writtenEarly.has(key) ? UNSYNCED : value;
      }
      for (const mutation of restored) {
        if (mutations.includes(mutation)) emit(pendingListeners, describe(mutation), "onPending");
      }
      // Listeners registered before `ready` resolved learn about these.
      reportDropped(dropped);
      rejectAll(failed);

      // Values other tabs announced while this one hydrated, newer than the record.
      for (const message of earlyValues.splice(0)) applyValues(message);

      // A record that was kept but changed is written again; a removed one is gone.
      const rewrite = !read?.remove && (invalid || read?.rewrite || dropped.length > 0);
      if (rewrite || failed.length > 0) {
        schedulePersist();
      } else {
        // The record holds this store's queue unless a call was made or
        // changed while it hydrated (`pendingVersion` moved from 0). So an
        // unchanged record is not written back, and a change made early to a
        // key that is not persisted writes no record of the initial values
        // (none in place of nothing, or of a clear's marker).
        if (!changedEarly || pendingVersion === 0) writtenPendingVersion = pendingVersion;
        if (changedEarly) schedulePersist();
      }
    } finally {
      hydrated = true;
      markReady();
    }
  };

  /**
   * Writes a scheduled change of the persisted keys at once. Resolves when
   * the storage has it (after hydration, if it has not finished yet), and at
   * once for a store without `persist`.
   */
  const flush = () => ready.then(writeNow);

  const setState = (partial) => {
    if (partial === undefined || partial === null) return;

    noteWritten(mergeConfirmed(partial));
    rejectAll(recompute(0));
    schedulePersist();
  };

  // Merges `partial` into the confirmed state, then, for each of its keys
  // that has a reducer, the partial state that reducer returns for the new
  // confirmed state and the key's value (see "The confirmed state"). A
  // reducer that throws, or returns something else than an object, null or
  // undefined, is reported and skipped. Returns every key written.
  const mergeConfirmed = (partial) => {
    const keys = Object.keys(partial);
    confirmed = { ...confirmed, ...partial };
    for (const key of Object.keys(partial)) {
      if (!Object.hasOwn(keyReducers, key)) continue;
      try {
        const reduced = keyReducers[key](confirmed, partial[key]);
        if (reduced === undefined || reduced === null) continue;
        if (!isPlainObject(reduced)) throw new TypeError("a reducer must return a partial state, null or undefined");
        confirmed = { ...confirmed, ...reduced };
        keys.push(...Object.keys(reduced));
      } catch (error) {
        console.error(`live_slice: the reducer of "${name}.${key}" threw; skipping it`, error);
      }
    }
    return keys;
  };

  // Dispatch over a snapshot so listeners may subscribe or unsubscribe while
  // being notified; a subscription removed mid-dispatch is skipped.
  // Selectors always read the latest state, so a listener that calls setState
  // re-entrantly never leaves later subscribers on an intermediate value.
  const notify = () => dispatch(subscriptions, () => current);

  // The same for the subscriptions to the confirmed state.
  const notifyConfirmed = () => dispatch(confirmedSubscriptions, () => confirmed);

  const dispatch = (list, read) => {
    for (const subscription of list.slice()) {
      if (!subscription.active) continue;

      try {
        const selected = subscription.selector(read());
        if (subscription.equals(selected, subscription.last)) continue;

        const previous = subscription.last;
        subscription.last = selected;
        subscription.listener(selected, previous);
      } catch (error) {
        console.error(`live_slice: a listener of store "${name}" threw`, error);
      }
    }
  };

  // Makes `state` the visible state. Keys in `touched` whose content did not
  // change keep their previous value, and a state in which no key changed
  // keeps the previous object, so nobody is notified about a mere copy.
  const commit = (state, touched) => {
    let next = state;
    for (const key of touched) {
      if (!Object.is(next[key], current[key]) && jsonEqual(next[key], current[key])) {
        if (next === state) next = { ...state };
        next[key] = current[key];
      }
    }
    if (sameValues(next, current)) next = current;

    if (mutations.length > 0) mutations[mutations.length - 1].state = next;
    else confirmed = next;

    // The state is complete before anyone is called: a listener's setState
    // commits again, and nothing here may overwrite that afterwards.
    const changed = next !== current;
    current = next;
    // Subscribers of the confirmed state first: a listener that folds a
    // confirmed key into another one with setState runs before the visible
    // state's subscribers see the change. Both read the latest state.
    notifyConfirmed();
    if (changed) notify();
  };

  // A parked mutation (see "Conflicts") is not applied: the server refused it,
  // and its value shows again only once the person keeps it.
  const applyMutation = (state, mutation) => {
    if (mutation.parked) {
      mutation.keys = [];
      return state;
    }
    const partial = definitions[mutation.action].apply(state, ...mutation.args);
    if (partial === undefined || partial === null) {
      mutation.keys = [];
      return state;
    }
    mutation.keys = Object.keys(partial);
    return { ...state, ...partial };
  };

  // Replays the pending mutations from `index` on and commits the result.
  // Returns the mutations whose apply threw, which are no longer pending, so
  // the caller rejects them once the state is consistent again.
  const recompute = (index, keys = []) => {
    let state = index === 0 ? confirmed : mutations[index - 1].state;
    const touched = new Set(keys);
    const failed = [];

    for (let i = index; i < mutations.length; ) {
      const mutation = mutations[i];
      try {
        state = applyMutation(state, mutation);
        mutation.state = state;
        for (const key of mutation.keys) touched.add(key);
        i += 1;
      } catch (error) {
        console.error(
          `live_slice: "${name}.${mutation.action}" threw while being replayed; rejecting it`,
          error,
        );
        mutations.splice(i, 1);
        pendingVersion += 1;
        failed.push({ mutation, reason: error });
      }
    }

    commit(state, touched);
    return failed;
  };

  // A pending mutation as the listeners and pending() see it. `at` is the
  // time the call was made (see "Queued calls"), absent for an entry stored by
  // an older page.
  const describe = (mutation) => {
    const { id, action, args, at, base, record } = mutation;
    const described = { id, action, server: definitions[action].server, args: [...args] };
    if (at !== undefined) described.at = at;
    if (base !== undefined) described.base = copyJson(base);
    if (record !== undefined) described.record = copyJson(record);
    if (isFailed(mutation)) described.failed = true;
    if (mutation.parked) described.parked = copyJson(mutation.parked);
    return described;
  };

  // A mutation is failed while a transport gave up on it more often than the
  // application retried it (see "Failed pushes"). Both counts only grow, so
  // the tabs that share it agree whatever order they learn them in. A store
  // created with `keepFailed: false` has no failed mutations: one stored as
  // failed by a page that kept them is given up on (rejected) by its
  // transport.
  const isFailed = (mutation) => keepFailed && mutation.failures > mutation.retries;

  // Rejections are announced to the other tabs unless they came from one. A
  // conflict (`conflict: {state}`) rejects the promise with
  // `{conflict: true, reason, state}` and is reported with those fields.
  const rejectAll = (rejections) => {
    for (const { mutation, reason, fromTab = false, conflict } of rejections) {
      remember(mutation.id);
      const outcome = conflict ? { reason, conflict: true, state: conflict.state } : { reason };
      mutation.settle.reject(conflict ? { conflict: true, reason, state: conflict.state } : reason);
      const described = describe(mutation);
      emit(rejectedListeners, { ...described, ...outcome }, "onRejected");
      emit(settledListeners, { ...described, status: "rejected", ...outcome }, "onSettled");
      // A parked conflict merged its state when it was parked: the other
      // tabs must not merge it again.
      if (!fromTab) {
        announceSettled(mutation.id, { status: "rejected", ...outcome, ...(mutation.parked ? { parked: true } : {}) });
      }
    }
  };

  // Tells the other tabs how a mutation ended, so the tab that called it
  // settles it too. A reason or state that cannot be cloned is dropped, or
  // sent as text for a reason.
  const announceSettled = (id, outcome) => {
    if (!tabs || tabs.post({ type: "settled", id, ...outcome })) return;

    const fallback = { type: "settled", id, status: outcome.status };
    if (Object.hasOwn(outcome, "reason")) fallback.reason = String(outcome.reason);
    if (outcome.conflict) fallback.conflict = true;
    if (outcome.parked) fallback.parked = true;
    if (outcome.resubmitted) fallback.resubmitted = outcome.resubmitted;
    tabs.post(fallback);
  };

  const emit = (listeners, value, kind) => {
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue;

      try {
        listener(value);
      } catch (error) {
        console.error(`live_slice: an ${kind} listener of store "${name}" threw`, error);
      }
    }
  };

  const listen = (listeners, listener, kind) => {
    if (typeof listener !== "function") {
      throw new TypeError(`live_slice: ${kind} expects a listener function`);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  // The version a mutation is based on, read from `state` by its action's
  // `base` (see "Conflicts"), as a JSON copy.
  const baseOf = (mutation, state) => jsonValue(definitions[mutation.action].base(state, ...mutation.args));

  // The record a call changes, from its action's `record` (see "Conflicts"),
  // as a JSON copy, or undefined when the action declares none or it gives
  // null or undefined for these arguments.
  const recordOf = (action, args) => {
    if (!definitions[action].record) return undefined;
    const record = jsonValue(definitions[action].record(...args));
    return record === null ? undefined : record;
  };

  // A new pending mutation, based on the confirmed state. Throws when `base`
  // or `record` does.
  const newMutation = (action, args, settle, { resubmits = 0, replaces = [], at = Date.now() } = {}) => {
    const mutation = {
      id: newMutationId(),
      action,
      args,
      attempts: 0,
      at,
      queued: false,
      base: undefined,
      record: recordOf(action, args),
      resubmits,
      failures: 0,
      retries: 0,
      parked: undefined,
      replaces,
      keys: [],
      state: undefined,
      settle,
    };
    if (definitions[action].base) mutation.base = baseOf(mutation, confirmed);
    return mutation;
  };

  // Moves the base of the pending mutations from `from` on that were based on
  // `before`, the confirmed state before it changed, to the confirmed state
  // now: an earlier mutation of this queue was confirmed (or the state was
  // restored), so the version they expect moved with it. A mutation whose base
  // differs from what `before` gives saw an older version, which a change
  // from elsewhere replaced: it keeps its base and so conflicts, unless it
  // follows `confirmedMutation`, the mutation whose confirmation this is (see
  // `follows`). A mutation that declared another record than
  // `confirmedMutation` keeps its base: that confirmation changed another
  // record, so a change of this one inside it came from elsewhere. Mutations
  // already pushed keep the base they were sent with (see "Conflicts").
  const refreshBases = (from, before, confirmedMutation) => {
    for (const mutation of mutations.slice(from)) {
      if (mutation.base === undefined || mutation.attempts > 0) continue;
      if (confirmedMutation !== undefined && otherRecords(mutation, confirmedMutation)) continue;
      try {
        const seenBefore = jsonEqual(baseOf(mutation, before), mutation.base);
        if (!seenBefore && !follows(mutation, confirmedMutation, before)) continue;
        const next = baseOf(mutation, confirmed);
        if (jsonEqual(next, mutation.base)) continue;
        mutation.base = next;
        pendingVersion += 1;
      } catch (error) {
        console.error(`live_slice: the base of "${name}.${mutation.action}" threw; keeping the one it has`, error);
      }
    }
  };

  // Whether `mutation` and `earlier` both declared the record they change,
  // and it is the same one (compared by content), or another one. Equal
  // versions are no evidence of the same record: two records can be at the
  // same version.
  const sameRecord = (mutation, earlier) =>
    mutation.record !== undefined && earlier.record !== undefined && jsonEqual(mutation.record, earlier.record);
  const otherRecords = (mutation, earlier) =>
    mutation.record !== undefined && earlier.record !== undefined && !jsonEqual(mutation.record, earlier.record);

  // Whether `mutation` changes the record `earlier` changed, based on the
  // version `earlier` was sent with, so the change of that version in
  // `before` may be `earlier`'s own effect, which reached the confirmed state
  // before its confirmation: a patch from the handler, the mount patch after a
  // lost reply, or the patch of this tab's LiveView before another tab's
  // settlement announcement. Only calls that both declared the same record
  // follow each other; the record and `earlier`'s base are kept with the call
  // (persisted and shared between tabs), so this also holds after a reload or
  // a takeover. The two `base` functions must also read the same version
  // before and after the confirmation.
  const follows = (mutation, earlier, before) =>
    earlier !== undefined &&
    earlier.base !== undefined &&
    sameRecord(mutation, earlier) &&
    jsonEqual(mutation.base, earlier.base) &&
    jsonEqual(baseOf(mutation, before), baseOf(earlier, before)) &&
    jsonEqual(baseOf(mutation, confirmed), baseOf(earlier, confirmed));

  const callServerAction = (action, args) => {
    // A throwing base or apply propagates to the caller before anything is recorded.
    const mutation = newMutation(action, args, undefined);
    const state = applyMutation(current, mutation);
    mutation.state = state;

    // `queued` resolves once: true when a transport reports that the call
    // waits for a connection (markQueued), false when it settles first.
    let resolveQueued;
    const queued = new Promise((resolve) => (resolveQueued = resolve));
    const promise = new Promise((resolve, reject) => {
      mutation.settle = {
        resolve: (value) => {
          resolveQueued(false);
          resolve(value);
        },
        reject: (reason) => {
          resolveQueued(false);
          reject(reason);
        },
        queued: () => resolveQueued(true),
      };
    });
    // Callers may ignore the promise: a rejection is also reported through
    // onRejected, so it must not surface as an unhandled rejection.
    promise.catch(() => {});
    promise.id = mutation.id;
    promise.queued = queued;

    mutations.push(mutation);
    pendingVersion += 1;
    commit(state, []);
    emit(pendingListeners, describe(mutation), "onPending");
    schedulePersist();
    return promise;
  };

  /**
   * Subscribes to a slice of the state.
   *
   * `subscribe(selector, listener, {equals})` calls `listener(next, prev)` synchronously after
   * a state change only when the selected value changed according to `equals` (`Object.is`
   * by default). `subscribe(listener)` subscribes to the whole state.
   *
   * @returns {() => void} an idempotent unsubscribe function
   */
  const subscribe = (selectorOrListener, maybeListener, { equals = Object.is } = {}) => {
    const subscription = newSubscription("subscribe", selectorOrListener, maybeListener, equals, current);
    subscriptions.push(subscription);

    return () => {
      if (!subscription.active) return;
      subscription.active = false;
      subscriptions = subscriptions.filter((s) => s !== subscription);
    };
  };

  /**
   * Subscribes to a slice of the confirmed state, as `subscribe` does to the
   * visible one: `listener(next, prev)` is called synchronously after the
   * confirmed state changed (a server patch, `setState`, a client-only
   * action, a confirmed or conflicting server action, hydration) and the
   * selected value changed, never for a pending action applied or rolled back.
   * Its listeners run before those of `subscribe`.
   *
   * @returns {() => void} an idempotent unsubscribe function
   */
  const subscribeConfirmed = (selectorOrListener, maybeListener, { equals = Object.is } = {}) => {
    const subscription = newSubscription("subscribeConfirmed", selectorOrListener, maybeListener, equals, confirmed);
    confirmedSubscriptions.push(subscription);

    return () => {
      if (!subscription.active) return;
      subscription.active = false;
      confirmedSubscriptions = confirmedSubscriptions.filter((s) => s !== subscription);
    };
  };

  const newSubscription = (kind, selectorOrListener, maybeListener, equals, state) => {
    const wholeState = maybeListener === undefined;
    const selector = wholeState ? (s) => s : selectorOrListener;
    const listener = wholeState ? selectorOrListener : maybeListener;

    if (typeof selector !== "function" || typeof listener !== "function") {
      throw new TypeError(`live_slice: ${kind} expects (selector, listener) or (listener)`);
    }
    return { selector, listener, equals, last: selector(state), active: true };
  };

  /**
   * The pending server mutations in call order, as plain data
   * `{id, action, server, args, at?, base?, record?}`: `action` is the store
   * action name, `server` the action name sent to the LiveView, `at` the time
   * the call was made (milliseconds; see "Queued calls"), `base` the version of
   * an action that declares `base` and `record` the record of an action that
   * declares `record` (see "Conflicts"). A mutation a transport gave up on
   * and kept as failed carries `failed: true` (see "Failed pushes"); one
   * parked on a conflict carries `parked: {reason, state}` (see
   * "Conflicts"); one that must wait behind either `blocked: true`. The list,
   * its arguments, bases and records are copies.
   */
  const pending = () => {
    const heldSoFar = [];
    return mutations.map((mutation) => {
      const described = describe(mutation);
      if (heldSoFar.some((held) => !otherRecords(mutation, held))) described.blocked = true;
      if (isFailed(mutation) || mutation.parked) heldSoFar.push(mutation);
      return described;
    });
  };

  /**
   * Settles a pending mutation as accepted by the server: folds it into the
   * confirmed state, merges `serverState` (if any) over it, and resolves the
   * promise of the call. Returns `false` for an unknown or already settled id.
   */
  const confirm = (id, serverState) => confirmMutation(id, serverState, false);

  const confirmMutation = (id, serverState, fromTab) => {
    const index = mutations.findIndex((mutation) => mutation.id === id);
    if (index === -1) return false;

    const [mutation] = mutations.splice(index, 1);
    pendingVersion += 1;
    const hasServerState = serverState !== undefined && serverState !== null;
    const before = confirmed;

    if (index === 0 && !hasServerState) {
      // The oldest mutation was applied on the confirmed state, so its cached
      // state is the new confirmed state, and the states cached by the later
      // mutations stay valid: the visible state does not change.
      noteWritten(mutation.keys);
      confirmed = mutation.state;
      refreshBases(index, before, mutation);
      notifyConfirmed();
      settled(mutation, undefined, fromTab);
      schedulePersist();
      return true;
    }

    const keys = [...mutation.keys];
    confirmed = index === 0 ? mutation.state : foldIn(mutation);
    if (hasServerState) keys.push(...mergeConfirmed(serverState));
    noteWritten(keys);
    refreshBases(index, before, mutation);
    const failed = recompute(0, keys);
    settled(mutation, hasServerState ? serverState : undefined, fromTab);
    rejectAll(failed);
    schedulePersist();
    return true;
  };

  const settled = (mutation, serverState, fromTab) => {
    remember(mutation.id);
    mutation.settle.resolve();
    emit(settledListeners, { ...describe(mutation), status: "confirmed" }, "onSettled");
    if (fromTab) return;
    announceSettled(
      mutation.id,
      serverState === undefined ? { status: "confirmed" } : { status: "confirmed", state: serverState },
    );
  };

  // A mutation confirmed before older pending ones is applied again on the
  // confirmed state alone. If that throws, the server state is what remains.
  const foldIn = (mutation) => {
    try {
      return applyMutation(confirmed, mutation);
    } catch (error) {
      console.error(`live_slice: "${name}.${mutation.action}" threw while being confirmed`, error);
      mutation.keys = [];
      return confirmed;
    }
  };

  /**
   * Settles a pending mutation as refused: drops it, replays the others (the
   * rollback), rejects the promise of the call with `reason` and calls the
   * onRejected listeners. Returns `false` for an unknown or already settled id.
   */
  const reject = (id, reason) => rejectMutation(id, reason, false);

  const rejectMutation = (id, reason, fromTab) => {
    const index = mutations.findIndex((mutation) => mutation.id === id);
    if (index === -1) return false;

    const [mutation] = mutations.splice(index, 1);
    pendingVersion += 1;
    const failed = recompute(index, mutation.keys);
    rejectAll([{ mutation, reason, fromTab }, ...failed]);
    schedulePersist();
    return true;
  };

  /**
   * Settles a pending mutation that the server refused because it conflicts
   * with what the server holds (see "Conflicts"): drops it, merges
   * `serverState` (if any) over the confirmed state, so the server wins, and
   * calls the onConflict listeners. The action's `onConflict` resolver may
   * resubmit the call as a new mutation in its place, which the promise of
   * the call then follows; otherwise the promise rejects with
   * `{conflict: true, reason, state}` and the conflict is reported to
   * onRejected and onSettled like a rejection. `reason` defaults to
   * `"conflict"`. Returns `false` for an unknown or already settled id.
   */
  const conflict = (id, serverState, reason) => conflictMutation(id, serverState, reason, null);

  // `fromTab` is set for a conflict another tab settled: `{resubmitted}`
  // holds the stored entry of the mutation it resubmitted, if any. Only the
  // tab that got the reply runs the resolver.
  const conflictMutation = (id, serverState, reason, fromTab) => {
    const index = mutations.findIndex((mutation) => mutation.id === id);
    // A parked mutation got its answer already.
    if (index === -1 || mutations[index].parked) return false;

    const [mutation] = mutations.splice(index, 1);
    pendingVersion += 1;
    const state = isPlainObject(serverState) ? serverState : null;
    const outcome = { reason: reason ?? CONFLICT, conflict: true, state };
    const keys = [...mutation.keys];
    if (state) {
      const written = mergeConfirmed(state);
      keys.push(...written);
      noteWritten(written);
    }

    const resolution = fromTab
      ? { replacement: resubmittedInTab(mutation, fromTab.resubmitted) }
      : resubmission(mutation, state, outcome.reason);
    if (resolution.park) {
      park(index, mutation, outcome, keys, false);
      if (resolution.answer) awaitAnswer(mutation.id, resolution.answer);
      return true;
    }

    const { replacement } = resolution;
    const added = replacement && !mutations.includes(replacement);
    if (added) mutations.splice(index, 0, replacement);
    const failed = recompute(state ? 0 : index, keys);
    const described = describe(mutation);

    if (replacement) {
      remember(mutation.id);
      const resubmitted = { ...outcome, resubmittedAs: replacement.id };
      emit(conflictListeners, { ...described, ...resubmitted }, "onConflict");
      emit(settledListeners, { ...described, status: "resubmitted", ...resubmitted }, "onSettled");
      if (!fromTab) {
        announceSettled(mutation.id, { status: "resubmitted", ...outcome, resubmitted: toEntry(replacement) });
      }
      if (added && mutations.includes(replacement)) emit(pendingListeners, describe(replacement), "onPending");
    } else {
      emit(conflictListeners, { ...described, ...outcome }, "onConflict");
      rejectAll([{ mutation, reason: outcome.reason, conflict: { state }, fromTab: fromTab !== null }]);
    }
    rejectAll(failed);
    schedulePersist();
    return true;
  };

  // Asks the action's resolver about a conflict. Returns `{replacement}`, the
  // mutation that resubmits the call, based on the confirmed state that now
  // holds the server's state, or null to give up: without a resolver, once
  // the call was resubmitted `maxResubmits` times, or when the resolver
  // fails. Returns `{park: true}` to park the call (an `onConflict` of
  // "park", or a resolver that returns "park"), with `answer` when the
  // resolver returned a promise.
  const resubmission = (mutation, serverState, reason) => {
    const { onConflict } = definitions[mutation.action];
    if (onConflict === PARK) return { park: true };
    if (!onConflict || mutation.resubmits >= maxResubmits) return { replacement: null };

    const context = { id: mutation.id, action: mutation.action, args: [...mutation.args] };
    if (mutation.at !== undefined) context.at = mutation.at;
    if (mutation.base !== undefined) context.base = copyJson(mutation.base);
    Object.assign(context, { reason, serverState, state: confirmed });
    try {
      const resolution = onConflict(context);
      if (resolution === PARK) return { park: true };
      if (typeof resolution?.then === "function") return { park: true, answer: resolution };
      return {
        replacement: resubmitWith(mutation, resolution, {
          resubmits: mutation.resubmits + 1,
          replaces: [...mutation.replaces, mutation.id],
          at: mutation.at,
        }),
      };
    } catch (error) {
      console.error(`live_slice: the onConflict resolver of "${name}.${mutation.action}" failed; giving up`, error);
      return { replacement: null };
    }
  };

  // The mutation that resubmits `mutation` for a resolver's answer
  // (`{args}`), or null for null or undefined. Throws for anything else, and
  // when `base` or `record` throws.
  const resubmitWith = (mutation, resolution, options) => {
    if (resolution === undefined || resolution === null) return null;
    if (!isPlainObject(resolution) || !Array.isArray(resolution.args)) {
      throw new TypeError('onConflict must return null, undefined, { args: [...] }, "park" or a promise of those');
    }
    return newMutation(mutation.action, [...resolution.args], mutation.settle, options);
  };

  // Keeps `mutation`, which the server refused as a conflict, in its place
  // in the queue, parked (not applied, not sent, blocking later calls that may
  // concern its record) until `resolveConflict`. The server's state was
  // merged by the caller.
  const park = (index, mutation, outcome, keys, fromTab) => {
    mutation.parked = { reason: copyJson(outcome.reason), state: outcome.state && copyJson(outcome.state) };
    if (!mutations.includes(mutation)) mutations.splice(index, 0, mutation);
    pendingVersion += 1;
    const failed = recompute(outcome.state ? 0 : index, keys);
    emit(conflictListeners, { ...describe(mutation), ...outcome }, "onConflict");
    if (!fromTab) {
      const announced = { type: "parked", id: mutation.id, reason: outcome.reason, state: outcome.state };
      if (tabs && !tabs.post(announced)) tabs.post({ type: "parked", id: mutation.id, reason: String(outcome.reason) });
    }
    rejectAll(failed);
    schedulePersist();
  };

  // A resolver's promise: its answer resolves the call, unless it was
  // resolved meanwhile (by hand, or in another tab).
  const awaitAnswer = (id, answer) => {
    Promise.resolve(answer).then(
      (resolution) => {
        if (!findMutation(id)?.parked || resolution === PARK) return;
        try {
          if (resolution === undefined || resolution === null) {
            resolveConflict(id, THEIRS);
          } else if (isPlainObject(resolution) && Array.isArray(resolution.args)) {
            resolveConflict(id, MINE, { args: resolution.args });
          } else {
            throw new TypeError('onConflict must resolve to null, undefined, { args: [...] } or "park"');
          }
        } catch (error) {
          console.error(`live_slice: the onConflict answer for ${id} of store "${name}" failed; accepting theirs`, error);
          resolveConflict(id, THEIRS);
        }
      },
      (error) => {
        if (!findMutation(id)?.parked) return;
        console.error(`live_slice: the onConflict resolver for ${id} of store "${name}" failed; accepting theirs`, error);
        resolveConflict(id, THEIRS);
      },
    );
  };

  /**
   * Resolves a call parked on a conflict (see "Conflicts"). `"mine"` sends it
   * again: a new mutation with a new id (the server answered the old id
   * already) and a base evaluated on the confirmed state now, in its place in
   * the queue, with `args` when given and the call's arguments otherwise; the
   * promise of the call follows it, and the old one is reported to onSettled
   * with the status `"resubmitted"`. Later calls of the same record that were
   * based on the same version as the parked call, and never pushed, have
   * their base moved too: the person kept their change. `"theirs"` drops it:
   * the promise rejects with `{conflict: true, reason, state}` and onRejected
   * and onSettled report it as a conflict. Both are announced to the other
   * tabs. Returns `false` for an id that is not parked here; throws for
   * another choice, for `args` that are not an array, and when the action's
   * `base` or `record` throws for them.
   *
   * @param {string} id
   * @param {"mine" | "theirs"} choice
   * @param {{args?: any[]}} [options]
   */
  const resolveConflict = (id, choice, { args } = {}) => {
    if (choice !== MINE && choice !== THEIRS) {
      throw new TypeError('live_slice: resolveConflict expects the choice "mine" or "theirs"');
    }
    if (args !== undefined && !Array.isArray(args)) throw new TypeError("live_slice: resolveConflict expects args to be an array");
    const index = mutations.findIndex((mutation) => mutation.id === id);
    const mutation = mutations[index];
    if (!mutation?.parked) return false;

    if (choice === THEIRS) {
      acceptTheirs(index, mutation, false);
      return true;
    }
    const replacement = resubmitWith(mutation, { args: args ?? [...mutation.args] }, {
      resubmits: mutation.resubmits,
      replaces: [...mutation.replaces, mutation.id],
      at: mutation.at,
    });
    keepMine(index, mutation, replacement, false);
    return true;
  };

  const acceptTheirs = (index, mutation, fromTab) => {
    mutations.splice(index, 1);
    pendingVersion += 1;
    const failed = recompute(index);
    const { reason, state } = mutation.parked;
    rejectAll([{ mutation, reason, conflict: { state }, fromTab }, ...failed]);
    schedulePersist();
  };

  const keepMine = (index, mutation, replacement, fromTab) => {
    // The person's later calls of the same record, made on the version the
    // parked call was based on, follow the choice.
    for (const later of mutations.slice(index + 1)) {
      if (later.attempts > 0 || later.base === undefined || !sameRecord(later, mutation)) continue;
      if (!jsonEqual(later.base, mutation.base)) continue;
      try {
        later.base = baseOf(later, confirmed);
      } catch (error) {
        console.error(`live_slice: the base of "${name}.${later.action}" threw; keeping the one it has`, error);
      }
    }
    mutations.splice(index, 1, replacement);
    pendingVersion += 1;
    remember(mutation.id);
    const failed = recompute(index);
    emit(settledListeners, { ...describe(mutation), status: "resubmitted", resubmittedAs: replacement.id }, "onSettled");
    if (!fromTab) {
      announceSettled(mutation.id, { status: "resubmitted", parked: true, resubmitted: toEntry(replacement) });
    }
    if (mutations.includes(replacement)) emit(pendingListeners, describe(replacement), "onPending");
    rejectAll(failed);
    schedulePersist();
  };

  // Another tab parked a mutation this tab holds: the same, without asking
  // the resolver.
  const parkFromTab = (id, reason, serverState) => {
    const index = mutations.findIndex((mutation) => mutation.id === id);
    const mutation = mutations[index];
    if (!mutation || mutation.parked) return;
    const state = isPlainObject(serverState) ? serverState : null;
    const keys = [...mutation.keys];
    if (state) {
      const written = mergeConfirmed(state);
      keys.push(...written);
      noteWritten(written);
    }
    park(index, mutation, { reason: reason ?? CONFLICT, conflict: true, state }, keys, true);
  };

  // Another tab resolved a parked mutation this tab holds: kept as a
  // resubmission, or dropped. The server's state was merged when it was
  // parked, so it is not merged again.
  const resolvedInTab = (message) => {
    const index = mutations.findIndex((mutation) => mutation.id === message.id);
    const mutation = mutations[index];
    if (!mutation) return;
    const replacement = message.status === "resubmitted" ? resubmittedInTab(mutation, message.resubmitted) : null;
    if (replacement) {
      keepMine(index, mutation, replacement, true);
      return;
    }
    const state = isPlainObject(message.state) ? message.state : (mutation.parked?.state ?? null);
    mutation.parked = { reason: message.reason ?? mutation.parked?.reason ?? CONFLICT, state };
    acceptTheirs(index, mutation, true);
  };

  // The mutation another tab resubmitted for `mutation`, carrying on its call
  // here, or null when the announcement has none.
  const resubmittedInTab = (mutation, entry) => {
    if (!isEntry(entry) || entry.action !== mutation.action) return null;
    // Adopted from the record already (this tab got the queue before the
    // announcement): it takes the call's place and its caller.
    const adopted = findMutation(entry.id);
    if (adopted) {
      adopted.replaces = [...new Set([...adopted.replaces, ...mutation.replaces, mutation.id])];
      if (adopted.settle === NO_CALLER) adopted.settle = mutation.settle;
      return adopted;
    }
    return { ...restoredMutation(entry), replaces: [...mutation.replaces, mutation.id], settle: mutation.settle };
  };

  const findMutation = (id) => mutations.find((mutation) => mutation.id === id);

  /**
   * Counts one more push of a pending mutation to the server and returns the
   * new count (1 for the first push), or 0 for an unknown or settled id. The
   * count is persisted with the mutation, so it survives a reload.
   */
  const recordAttempt = (id) => {
    const mutation = findMutation(id);
    if (!mutation) return 0;

    mutation.attempts += 1;
    pendingVersion += 1;
    schedulePersist();
    // The other tabs learn that it went to the server: `cancel` refuses it there.
    tabs?.post({ type: "attempted", id, attempts: mutation.attempts });
    return mutation.attempts;
  };

  /** How many times a pending mutation was pushed (0 for an unknown or settled id). */
  const attempts = (id) => findMutation(id)?.attempts ?? 0;

  /**
   * Whether a pending mutation used up its pushes: `maxAttempts` of them, and
   * `maxAttempts` more after each `retry` (false for an unknown or settled id).
   */
  const exhausted = (id) => {
    const mutation = findMutation(id);
    return mutation !== undefined && mutation.attempts >= maxAttempts * (1 + mutation.retries);
  };

  /**
   * A transport gave up pushing a pending mutation (it is `exhausted`). The
   * mutation stays pending and applied, marked failed, until `retry(id)` or
   * `discard(id)`, and the onFailed listeners are called (see "Failed
   * pushes"). With `keepFailed: false`, it is rejected with `reason`
   * (`"push_failed"` by default) and rolled back instead. Returns `false` for
   * an unknown or settled id.
   */
  const pushFailed = (id, reason = PUSH_FAILED) => {
    if (!keepFailed) return rejectMutation(id, reason, false);
    const mutation = findMutation(id);
    if (!mutation) return false;
    if (isFailed(mutation)) return true;

    mutation.failures = mutation.retries + 1;
    pendingVersion += 1;
    schedulePersist();
    if (failedListeners.size === 0) warnUnheardFailure(mutation);
    emit(failedListeners, { ...describe(mutation), reason }, "onFailed");
    tabs?.post({ type: "failed", id, failures: mutation.failures });
    return true;
  };

  // A failed call waits for retry or discard, and holds back later calls of
  // its record (see "Failed pushes"): said once per store and page when the
  // store keeps it by default (the application did not set keepFailed) and no
  // onFailed listener hears of it, since an application that offers neither
  // retry nor discard leaves it, and what it blocks, waiting for good.
  let failureWarned = false;
  const warnUnheardFailure = (mutation) => {
    if (failureWarned || keepFailedOption !== undefined) return;
    failureWarned = true;
    console.warn(
      `live_slice: a call to "${mutation.action}" of store "${name}" got no reply after ${maxAttempts} push(es) and ` +
        "is kept as failed (keepFailed, the default): it stays applied and pending until retry(id) or discard(id), " +
        "and later calls that may concern the same record wait behind it. Listen with onFailed to offer both, or " +
        "create the store with keepFailed: false to roll such calls back with \"push_failed\".",
    );
  };

  /**
   * Makes a failed mutation sendable again, with the same id, arguments, base
   * and record, so a server that remembers mutation ids recognizes it, and
   * `maxAttempts` more pushes. Calls the onRetry listeners (a transport sends
   * it from there). Returns `false` for an id that is not a failed mutation.
   */
  const retry = (id) => {
    const mutation = findMutation(id);
    if (!mutation || !isFailed(mutation)) return false;
    mergeFailures(mutation, mutation.failures, mutation.failures);
    schedulePersist();
    tabs?.post({ type: "retried", id, retries: mutation.retries });
    return true;
  };

  // Takes the larger of each count, from another tab or the stored record,
  // and tells the listeners when the mutation became failed (onFailed) or
  // sendable again (onRetry).
  const mergeFailures = (mutation, failures, retries) => {
    const wasFailed = isFailed(mutation);
    const before = [mutation.failures, mutation.retries];
    mutation.failures = Math.max(mutation.failures, failures);
    mutation.retries = Math.max(mutation.retries, retries);
    if (mutation.failures !== before[0] || mutation.retries !== before[1]) pendingVersion += 1;
    if (!wasFailed && isFailed(mutation)) {
      emit(failedListeners, { ...describe(mutation), reason: PUSH_FAILED }, "onFailed");
    } else if (wasFailed && !isFailed(mutation)) {
      emit(retryListeners, describe(mutation), "onRetry");
    }
  };

  // A failure or a retry another tab announced.
  const mergeFromTab = (id, failures, retries) => {
    const mutation = findMutation(id);
    if (mutation) mergeFailures(mutation, failures, retries);
  };

  /**
   * Drops a failed mutation: rolls it back, rejects the promise of the call
   * with `"discarded"` and reports it to the onSettled listeners with the
   * status `"discarded"` (not to onRejected: the application chose it).
   * Returns `false` for an id that is not a failed mutation.
   */
  const discard = (id) => {
    const mutation = findMutation(id);
    if (!mutation || !isFailed(mutation)) return false;
    return dropMutation(id, DISCARDED, false);
  };

  /**
   * Cancels a pending server action that was never pushed (offline, or
   * waiting behind other calls): rolls it back, rejects the promise of the
   * call with `"cancelled"` and reports it to the onSettled listeners with
   * the status `"cancelled"` (not to onRejected). It leaves the persisted
   * queue and is announced to the other tabs. Later calls stay queued and are
   * replayed without it. `id` may also be the id of the call before a
   * conflict resubmitted it (see "Cancelling").
   *
   * Returns `false` for an unknown or settled id, and for a call pushed at
   * least once (in flight, or sent without a reply), by this tab or by the
   * tab that sends the queue, which may have reached the server: undo its
   * effect with another action once it settled. A failed call is dropped with
   * `discard`, a parked one with `resolveConflict`.
   */
  const cancel = (id) => {
    const mutation = mutations.find((candidate) => candidate.id === id || candidate.replaces.includes(id));
    if (!mutation || mutation.attempts > 0 || mutation.failures > 0 || mutation.parked) return false;
    return dropMutation(mutation.id, CANCELLED, false);
  };

  // Rolls a mutation back and settles it as dropped by the application:
  // its promise rejects with `status` ("discarded" or "cancelled"), which is
  // also its onSettled status.
  const dropMutation = (id, status, fromTab) => {
    const index = mutations.findIndex((mutation) => mutation.id === id);
    if (index === -1) return false;

    const [mutation] = mutations.splice(index, 1);
    pendingVersion += 1;
    const failed = recompute(index, mutation.keys);
    remember(mutation.id);
    mutation.settle.reject(status);
    emit(settledListeners, { ...describe(mutation), status }, "onSettled");
    if (!fromTab) announceSettled(mutation.id, { status });
    if (!fromTab && tabs) {
      // The tab that sends the queue may have pushed it meanwhile and keep it
      // (see onTabMessage): its answer is then applied here too.
      droppedHere.set(mutation.id, mutation);
      if (droppedHere.size > DROPPED_KEPT) droppedHere.delete(droppedHere.keys().next().value);
    }
    rejectAll(failed);
    schedulePersist();
    return true;
  };

  /**
   * Claims the right to send this store's pending mutations. A transport
   * calls it before sending and sends only once `onGranted()` was called.
   * Returns a function that gives the claim up (or withdraws it while it
   * waits).
   *
   * Without cross-tab coordination (a store without `persist`, or a browser
   * without Web Locks or BroadcastChannel), `onGranted` is called at once.
   * With it, one tab at a time holds the claim of a store name: `onGranted`
   * is called once this tab holds it, after the store was hydrated and has
   * adopted the mutations other tabs persisted. While it holds the claim, the
   * store also adopts the mutations other tabs persist later (announcing them
   * through `onPending`). Giving the claim up writes the attempt counts.
   *
   * @param {() => void} onGranted
   * @returns {() => void} gives the claim up; idempotent
   */
  const claimQueue = (onGranted) => {
    if (typeof onGranted !== "function") throw new TypeError("live_slice: claimQueue expects a function");
    if (!tabs || stopped) {
      onGranted();
      return () => {};
    }

    const claim = { active: true, holding: false };
    const release = () => {
      if (!claim.active) return;
      claim.active = false;
      claims.delete(release);
      if (claim.holding) {
        holding -= 1;
        writeNow();
      }
      unlock();
    };
    const unlock = tabs.lock(() => {
      if (!claim.active) return;
      claim.holding = true;
      holding += 1;
      ready.then(sync).then(() => {
        if (claim.active) onGranted();
      });
    });
    claims.add(release);
    return release;
  };

  // Reads the record and adopts the mutations other tabs persisted.
  const sync = () =>
    enqueue(async () => {
      if (!persistenceOff) adopt(await persistence.storage.get(name));
    });

  // Takes the stored mutations this tab neither holds nor settled into the
  // pending ones, in the record's order (the mutations this tab holds but the
  // record does not list yet follow in call order, a resubmitted one in the
  // place of the one it replaces), and announces them. Stored mutations whose
  // action this tab does not know are left to a tab that does.
  const adopt = (record) => {
    if (!isRecord(record) || !Array.isArray(record.pending)) return;

    const held = heldMutations();
    const unplaced = new Set(mutations);
    const ordered = [];
    const adopted = [];
    const listed = new Set();
    const toPark = [];
    for (const entry of record.pending) {
      if (!isEntry(entry) || listed.has(entry.id)) continue;
      listed.add(entry.id);

      const mutation = held.get(entry.id);
      if (mutation) {
        if (mutation.id === entry.id) {
          mutation.attempts = Math.max(mutation.attempts, attemptCount(entry.attempts));
          mergeFailures(mutation, attemptCount(entry.failures), attemptCount(entry.retries));
          // Parked by a tab whose announcement did not reach this one.
          const parked = parkedOf(entry);
          if (parked && !mutation.parked) toPark.push([mutation.id, parked]);
        }
        if (unplaced.delete(mutation)) ordered.push(mutation);
      } else if (!settledIds.has(entry.id) && isServerAction(entry.action)) {
        const restored = restoredMutation(entry);
        ordered.push(restored);
        adopted.push(restored);
      }
    }
    for (const [id, parked] of toPark) parkFromTab(id, parked.reason, parked.state);
    if (adopted.length === 0) return;

    mutations.splice(0, mutations.length, ...ordered, ...unplaced);
    pendingVersion += 1;
    const failed = recompute(0);
    for (const mutation of adopted) {
      if (mutations.includes(mutation)) emit(pendingListeners, describe(mutation), "onPending");
    }
    rejectAll(failed);
  };

  // Values of persisted keys another tab wrote (see "Multiple tabs"): each
  // is taken when its stamp is newer than the one of the value this tab
  // holds, as the value written last and as what the record holds, so it is
  // not written back. A key this tab changed and has not written yet keeps
  // its value, which its write (with a newer stamp) then gives the others.
  const applyValues = ({ values, stamps: valueStamps }) => {
    if (!isPlainObject(values) || !isPlainObject(valueStamps)) return;
    const partial = {};
    for (const key of persistence.shared) {
      const stamp = valueStamps[key];
      if (!Object.hasOwn(values, key) || !Number.isInteger(stamp) || stamp <= (stamps[key] ?? 0)) continue;
      stamps[key] = stamp;
      const unwritten = Object.hasOwn(confirmed, key) && !Object.is(confirmed[key], synced[key]);
      synced[key] = values[key];
      if (!unwritten) partial[key] = values[key];
    }
    if (Object.keys(partial).length === 0) return;
    mergeConfirmed(partial);
    rejectAll(recompute(0, Object.keys(partial)));
    // A value equal to the one held keeps the held one (see commit): that is
    // the one the record has now.
    for (const key of Object.keys(partial)) if (Object.hasOwn(confirmed, key)) synced[key] = confirmed[key];
  };

  // Another tab removed the store with `clearPersisted` (see "Multiple
  // tabs"): this one stops writing the record, so it does not bring it back,
  // and its persisted keys go back to the store's initial values.
  const clearedByTab = () => {
    persistenceOff = true;
    clearTimeout(writeTimer);
    stopWatching();
    for (const release of [...claims]) release();
    stopped = true;
    tabs?.close();
    const partial = {};
    for (const key of persistence.keys) partial[key] = Object.hasOwn(initialState, key) ? initialState[key] : undefined;
    mergeConfirmed(partial);
    rejectAll(recompute(0, Object.keys(partial)));
    emit(clearedListeners, undefined, "onCleared");
  };

  // A call this tab cancelled or discarded that the sending tab had pushed
  // meanwhile and kept, then saw confirmed: its change and the server's
  // state are applied here after all, and reported to onSettled.
  const confirmDropped = (mutation, serverState) => {
    const keys = [...mutation.keys];
    confirmed = foldIn(mutation);
    if (isPlainObject(serverState)) keys.push(...mergeConfirmed(serverState));
    noteWritten(keys);
    const failed = recompute(0, keys);
    emit(settledListeners, { ...describe(mutation), status: "confirmed" }, "onSettled");
    rejectAll(failed);
    schedulePersist();
  };

  // Messages from the other tabs (see tabs.js).
  const onTabMessage = (message) => {
    if (stopped || !isPlainObject(message)) return;

    if (message.type === "settled" && typeof message.id === "string" && droppedHere.has(message.id)) {
      const mutation = droppedHere.get(message.id);
      droppedHere.delete(message.id);
      if (message.status === "confirmed") {
        confirmDropped(mutation, message.state);
        return;
      }
      if (message.conflict === true && isPlainObject(message.state)) {
        const keys = mergeConfirmed(message.state);
        noteWritten(keys);
        rejectAll(recompute(0, keys));
        schedulePersist();
        return;
      }
    }

    if (message.type === "values") {
      if (persistence.shared.size === 0) return;
      if (hydrated) applyValues(message);
      else earlyValues.push(message);
    } else if (message.type === "cleared") {
      clearedByTab();
    } else if (message.type === "changed") {
      if (holding > 0) sync();
    } else if (message.type === "attempted" && typeof message.id === "string") {
      const mutation = findMutation(message.id);
      if (mutation) mutation.attempts = Math.max(mutation.attempts, attemptCount(message.attempts));
    } else if (message.type === "failed" && typeof message.id === "string") {
      mergeFromTab(message.id, attemptCount(message.failures), 0);
    } else if (message.type === "retried" && typeof message.id === "string") {
      mergeFromTab(message.id, 0, attemptCount(message.retries));
    } else if (message.type === "parked" && typeof message.id === "string") {
      parkFromTab(message.id, message.reason, message.state);
    } else if (message.type === "settled" && typeof message.id === "string" && message.parked === true) {
      remember(message.id);
      resolvedInTab(message);
    } else if (message.type === "settled" && typeof message.id === "string") {
      // A call this tab pushed already went to the server: another tab's
      // cancel came too late for it here, so it is kept and settles with the
      // server's answer (see "Cancelling").
      if (message.status === CANCELLED && findMutation(message.id)?.attempts > 0) return;
      // A discard decided on a failed call that this tab retried since (and
      // may have in flight) came too late: it is kept, and its answer settles
      // it here and in the tab that discarded it.
      const held = findMutation(message.id);
      if (message.status === DISCARDED && held && !isFailed(held)) return;
      remember(message.id);
      if (message.status === DISCARDED || message.status === CANCELLED) {
        dropMutation(message.id, message.status, true);
      } else if (message.status === "confirmed") {
        confirmMutation(message.id, isPlainObject(message.state) ? message.state : undefined, true);
      } else if (message.conflict === true && (message.status === "rejected" || message.status === "resubmitted")) {
        conflictMutation(message.id, message.state, message.reason, { resubmitted: message.resubmitted });
      } else if (message.status === "rejected") {
        rejectMutation(message.id, message.reason, true);
      }
    }
  };

  /**
   * Calls `listener({id, action, server, args, at?, base?, record?})` synchronously after
   * each new pending mutation was applied, for each mutation restored by
   * hydration, and for each resubmission of a conflicting call. This is how a
   * transport learns what to send.
   *
   * @returns {() => void} an unsubscribe function
   */
  const onPending = (listener) => listen(pendingListeners, listener, "onPending");

  /**
   * Calls `listener({id, action, server, args, at?, base?, record?, reason})` after a
   * mutation was rejected and rolled back. A conflict that was not
   * resubmitted also carries `conflict: true` and the server's `state` (or
   * null).
   *
   * @returns {() => void} an unsubscribe function
   */
  const onRejected = (listener) => listen(rejectedListeners, listener, "onRejected");

  /**
   * Calls `listener({id, action, server, args, at?, base?, record?, status, reason?})` after
   * every mutation was settled: `status` is `"confirmed"`, `"rejected"` or,
   * for a conflicting call that the action's resolver resubmitted as the
   * mutation `resubmittedAs`, `"resubmitted"`. A rejection carries its
   * `reason`, and a conflict `conflict: true` and the server's `state`.
   * Rejections are reported to onRejected listeners first. Together with
   * onPending it tells what is still unsaved, including mutations restored
   * after a reload, whose promises are gone.
   *
   * @returns {() => void} an unsubscribe function
   */
  const onSettled = (listener) => listen(settledListeners, listener, "onSettled");

  /**
   * Calls `listener({id, action, server, args, at?, base?, record?, reason, conflict: true,
   * state, resubmittedAs?})` after the server answered a mutation with a
   * conflict: the mutation was rolled back and the server's `state` (or null)
   * merged into the confirmed state. `resubmittedAs` is the id of the new
   * mutation when the action's resolver resubmitted the call. Called before
   * onRejected and onSettled.
   *
   * @returns {() => void} an unsubscribe function
   */
  const onConflict = (listener) => listen(conflictListeners, listener, "onConflict");

  /**
   * Calls `listener({id, action, server, args, at?, base?, record?, failed: true, reason})` when a
   * transport gave up on a mutation and it was kept as failed (here or in another tab that holds
   * it; never with `keepFailed: false`). A failed mutation restored after a reload is announced
   * through onPending with `failed: true` instead.
   *
   * @returns {() => void} an unsubscribe function
   */
  const onFailed = (listener) => listen(failedListeners, listener, "onFailed");

  /**
   * Calls `listener({id, action, server, args, at?, base?, record?})` when a failed mutation was retried
   * (here, or in another tab that holds it) and can be sent again. A transport sends it from there.
   *
   * @returns {() => void} an unsubscribe function
   */
  const onRetry = (listener) => listen(retryListeners, listener, "onRetry");

  /**
   * A transport reports that it holds a pending mutation because it cannot
   * reach the server now (offline, disconnected, or waiting for a reconnect
   * after a push without a reply). The first report of a mutation resolves
   * the `queued` promise of its call with true and calls the onQueued
   * listeners; returns `false` for an unknown or settled id and for one
   * reported already (see "Queued calls").
   */
  const markQueued = (id) => {
    const mutation = findMutation(id);
    if (!mutation || mutation.queued) return false;
    mutation.queued = true;
    mutation.settle.queued();
    emit(queuedListeners, describe(mutation), "onQueued");
    return true;
  };

  /**
   * Calls `listener({id, action, server, args, at?, base?, record?})` when a
   * transport reports, for the first time on this page, that a pending
   * mutation waits for a connection (see "Queued calls").
   *
   * @returns {() => void} an unsubscribe function
   */
  const onQueued = (listener) => listen(queuedListeners, listener, "onQueued");

  /**
   * A transport reports the state of its connection to the server, one of
   * "connected", "connecting", "reconnecting", "offline" and "detached" (the
   * bridge reports the best of the page's bridges for this store, or
   * "detached" when none will connect it; see "Connection"). Throws for
   * another value.
   */
  const setConnection = (status) => {
    if (!CONNECTION_STATES.includes(status)) {
      throw new TypeError(`live_slice: a connection is one of ${CONNECTION_STATES.join(", ")}, got ${String(status)}`);
    }
    if (status === connection) return;
    connection = status;
    if (statusKeys.status) setState({ [statusKeys.status]: status });
    emit(connectionListeners, { status, serverAt }, "onConnection");
  };

  /**
   * A transport reports that the store received data from the server (a
   * patch, an invalidate, a reply, a channel message), at `at` (now by
   * default, in milliseconds).
   */
  const noteServerData = (at = Date.now()) => {
    serverAt = at;
    if (statusKeys.serverAt) setState({ [statusKeys.serverAt]: at });
    emit(connectionListeners, { status: connection, serverAt }, "onConnection");
  };

  /**
   * Calls `listener({status, serverAt})` when the connection status changes
   * and whenever server data arrives (see "Connection").
   *
   * @returns {() => void} an unsubscribe function
   */
  const onConnection = (listener) => listen(connectionListeners, listener, "onConnection");

  /**
   * Calls `listener()` once another tab removed this store with
   * `clearPersisted` (see "Multiple tabs"): this tab no longer persists it,
   * and its persisted keys are back to their initial values.
   *
   * @returns {() => void} an unsubscribe function
   */
  const onCleared = (listener) => listen(clearedListeners, listener, "onCleared");

  const boundActions = {};
  for (const [actionName, definition] of Object.entries(definitions)) {
    boundActions[actionName] = definition.client
      ? (...args) => setState(definition.client(current, ...args))
      : (...args) => callServerAction(actionName, args);
  }

  const store = {
    name,
    getState,
    getInitialState,
    getConfirmedState,
    getConfirmed,
    setState,
    actions: boundActions,
    subscribe,
    subscribeConfirmed,
    /** Resolves once the persisted state was restored (at once without `persist`). Never rejects. */
    ready,
    /** Whether the persisted state was restored (always true without `persist`). */
    get hydrated() {
      return hydrated;
    },
    /**
     * The keys kept by `persist`, as a new array (empty without `persist`), so
     * code that writes large values to a key can refuse a persisted one.
     */
    get persistedKeys() {
      return persistence ? [...persistence.keys] : [];
    },
    flush,
    /** How many pushes a server action gets before a transport gives up on it. */
    maxAttempts,
    /** How many times the `onConflict` resolvers may resubmit one call. */
    maxResubmits,
    /** Whether a mutation a transport gave up on is kept as failed instead of rejected. */
    keepFailed,
    pending,
    confirm,
    reject,
    conflict,
    recordAttempt,
    attempts,
    exhausted,
    pushFailed,
    retry,
    discard,
    cancel,
    resolveConflict,
    claimQueue,
    onPending,
    onRejected,
    onSettled,
    onConflict,
    onFailed,
    onRetry,
    markQueued,
    onQueued,
    /**
     * The connection of the store's bridges: "connected", "connecting",
     * "reconnecting", "offline" or "detached" (see "Connection").
     */
    get connection() {
      return connection;
    },
    /** When the store last received server data on this page (milliseconds), or null. */
    get serverAt() {
      return serverAt;
    },
    onConnection,
    onCleared,
    setConnection,
    noteServerData,
  };
  registry.set(name, store);

  const stopWatching = persistence ? watchPageHidden(() => writeNow()) : () => {};
  stoppers.set(name, ({ detach = false, clearPersisted = false } = {}) => {
    if (detach) {
      for (const subscription of [...subscriptions, ...confirmedSubscriptions]) subscription.active = false;
      subscriptions = [];
      confirmedSubscriptions = [];
      pendingListeners.clear();
      rejectedListeners.clear();
      settledListeners.clear();
      conflictListeners.clear();
      failedListeners.clear();
      retryListeners.clear();
      queuedListeners.clear();
      connectionListeners.clear();
      clearedListeners.clear();
    }
    if (!persistence) return Promise.resolve();

    persistenceOff = true;
    clearTimeout(writeTimer);
    stopWatching();
    for (const release of [...claims]) release();
    stopped = true;
    // The other tabs stop writing the record before it goes (see "Multiple tabs").
    if (clearPersisted) tabs?.post({ type: "cleared" });
    tabs?.close();
    if (!clearPersisted) return writing;
    // `writing` never rejects; the record is cleared once the call in flight
    // finished: replaced by a marker of this clear, which a write another tab
    // started before it heard of the clear finds in its atomic update (see
    // nextRecord), and which a store created afterwards starts from.
    const cleared = writing.then(() => updateRecord(() => ({ cleared: newMutationId() })));
    const settled = cleared.catch(() => {});
    clearing.set(name, settled);
    settled.then(() => {
      if (clearing.get(name) === settled) clearing.delete(name);
    });
    return cleared;
  });
  if (persistence) hydrate();
  return store;
}

/**
 * Returns the store registered under `name`, creating it with `definition`
 * (the options of `createStore`) when there is none. The definition of an
 * existing store is not applied again: the first call that creates the store
 * decides its state, actions and persistence. For stores that follow an
 * element that mounts and unmounts, with `removeStore` when it goes.
 *
 * @param {string} name
 * @param {object} [definition] the options of `createStore`, used only to create the store
 */
export function ensureStore(name, definition) {
  return registry.get(name) ?? createStore(name, definition);
}

/**
 * Removes the store registered under `name`, and only that one, as
 * `resetStores` does for every store: a persisted store stops persisting and
 * talking to other tabs (a write still scheduled or queued is dropped, so
 * `await store.flush()` first to keep it) and gives up its queue claim. Its
 * subscribers and its `onPending`, `onRejected` and `onSettled` listeners are
 * dropped too, so nothing that subscribed to it is called again. A store can
 * be created again under the name at once.
 *
 * The stored record of a persisted store is kept, so a store created again
 * under the name restores it, including its pending server actions, unless
 * `clearPersisted` is true: the record is then replaced by a marker of the
 * clear, `{cleared: id}`, once the storage call in flight finished. The
 * record is shared by the tabs of the origin, so clearing it clears it for
 * all of them, and they are told (see "Multiple tabs" in createStore): they
 * stop persisting the store. A write another tab started before it heard of
 * the clear finds the marker in its atomic update and writes nothing. A store
 * created again under the name, here or in another tab, starts from the
 * marker, empty. Pending server actions of the removed store stay pending:
 * their promises do not settle.
 *
 * A store object kept after its removal still works in memory, unseen: a
 * bridge mounted on it stops pushing and applying anything (see bridge.js).
 *
 * @param {string} name
 * @param {{clearPersisted?: boolean}} [options]
 * @returns {Promise<void>} resolves once the storage calls already in flight
 *   finished (and, with `clearPersisted`, the record was cleared), after
 *   which nothing more is written for the removed store. Never rejects: a
 *   failure to remove the record is reported with `console.error`.
 */
export function removeStore(name, { clearPersisted = false } = {}) {
  if (!registry.has(name)) return Promise.resolve();

  const stop = stoppers.get(name);
  stoppers.delete(name);
  registry.delete(name);

  // Only removing the record can fail: `stop` resolves its write chain, which never rejects.
  return stop({ detach: true, clearPersisted }).then(
      () => undefined,
      (error) => {
        console.error(`live_slice: could not remove the stored record of store "${name}"`, error);
      },
    );
}

/**
 * Returns the store registered under `name`, or `undefined`.
 *
 * @param {string} name
 */
export function getStore(name) {
  return registry.get(name);
}

/**
 * Removes every store from the registry. Intended for tests and for pages
 * that rebuild their stores from scratch. Persisted stores stop persisting
 * and stop talking to other tabs: a write still scheduled or queued is
 * dropped, so `await store.flush()` first to keep it. Unlike `removeStore`,
 * it leaves the subscribers of the stores in place.
 *
 * @returns {Promise<void>} resolves once the storage calls already in flight
 *   finished, after which nothing more is written: await it before removing
 *   stored records, or a write in flight can bring a record back
 */
export function resetStores() {
  const stopping = [...stoppers.values()].map((stop) => stop());
  stoppers.clear();
  registry.clear();
  return Promise.all(stopping).then(() => undefined);
}

// `connectionKeys`: `{status?, serverAt?}`, the store keys that hold the
// connection's status and the time of the last server data.
function defineConnectionKeys(storeName, connectionKeys) {
  if (connectionKeys === undefined) return {};
  const valid =
    isPlainObject(connectionKeys) &&
    Object.entries(connectionKeys).every(
      ([field, key]) => (field === "status" || field === "serverAt") && typeof key === "string" && key !== "",
    );
  if (!valid) {
    throw new TypeError(
      `live_slice: connectionKeys of store "${storeName}" must be { status?, serverAt? } with non-empty key names`,
    );
  }
  return { ...connectionKeys };
}

function definePersist(storeName, persist) {
  const invalid = (problem) =>
    new TypeError(`live_slice: the persist option of store "${storeName}" ${problem}`);

  if (!isPlainObject(persist)) throw invalid("must be an object { keys, version?, storage?, migrate? }");

  const { keys, version = 1, storage, migrate, migratePending, locks, BroadcastChannel, share = true } = persist;
  if (!Array.isArray(keys) || !keys.every((key) => typeof key === "string" && key !== "")) {
    throw invalid("needs keys, an array of key names");
  }
  const sharesList = Array.isArray(share) && share.every((key) => keys.includes(key));
  if (typeof share !== "boolean" && !sharesList) {
    throw invalid("needs share to be true, false or an array of its persisted keys");
  }
  if (!Number.isInteger(version)) throw invalid("needs an integer version");
  if (storage !== undefined && !isStorage(storage)) {
    throw invalid("needs a storage with get, set and remove functions");
  }
  if (migrate !== undefined && typeof migrate !== "function") throw invalid("needs migrate to be a function");
  if (migratePending !== undefined && typeof migratePending !== "function") {
    throw invalid("needs migratePending to be a function");
  }
  if (locks !== undefined && locks !== null && typeof locks?.request !== "function") {
    throw invalid("needs locks to be a LockManager (navigator.locks) or null");
  }
  if (BroadcastChannel !== undefined && BroadcastChannel !== null && typeof BroadcastChannel !== "function") {
    throw invalid("needs BroadcastChannel to be a constructor or null");
  }

  const defaults = defaultTabApis();
  return {
    keys: [...new Set(keys)],
    version,
    storage: storage ?? getDefaultStorage(),
    migrate,
    migratePending,
    // The persisted keys shared live between tabs (see "Multiple tabs").
    shared: new Set(share === true ? keys : share === false ? [] : share),
    tabApis: {
      locks: locks === undefined ? defaults.locks : locks,
      BroadcastChannel: BroadcastChannel === undefined ? defaults.BroadcastChannel : BroadcastChannel,
    },
  };
}

// Calls `callback` when the page is being hidden or unloaded, where the
// environment has those events. Returns a function that stops listening.
function watchPageHidden(callback) {
  const page = globalThis;
  const document = globalThis.document;
  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden") callback();
  };

  if (typeof page.addEventListener === "function") page.addEventListener("pagehide", callback);
  if (typeof document?.addEventListener === "function") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  return () => {
    if (typeof page.removeEventListener === "function") page.removeEventListener("pagehide", callback);
    if (typeof document?.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };
}

function isPlainObject(value) {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// The marker a cleared record is replaced with: `{cleared: id}`.
function isCleared(record) {
  return isPlainObject(record) && typeof record.cleared === "string";
}

// The clear a stored record descends from: the id of a marker, the `epoch`
// of a record written after one, or null.
function recordEpoch(record) {
  if (isCleared(record)) return record.cleared;
  return isPlainObject(record) && typeof record.epoch === "string" ? record.epoch : null;
}

// A stored record: `{version, state, pending?}`.
function isRecord(record) {
  return (
    isPlainObject(record) &&
    Number.isInteger(record.version) &&
    isPlainObject(record.state) &&
    (record.pending === undefined || Array.isArray(record.pending))
  );
}

// A stored pending mutation: `{id, action, args, attempts?}`.
function isEntry(entry) {
  return (
    isPlainObject(entry) &&
    typeof entry.id === "string" &&
    entry.id !== "" &&
    typeof entry.action === "string" &&
    Array.isArray(entry.args)
  );
}

function attemptCount(attempts) {
  return Number.isInteger(attempts) && attempts > 0 ? attempts : 0;
}

// The parked conflict of a stored entry, `{reason, state}`, or undefined.
function parkedOf(entry) {
  const parked = entry?.parked;
  if (!isPlainObject(parked) || !(parked.state === null || parked.state === undefined || isPlainObject(parked.state))) {
    return undefined;
  }
  return { reason: parked.reason ?? CONFLICT, state: parked.state ?? null };
}

function defineActions(storeName, actions) {
  const definitions = {};

  for (const [actionName, action] of Object.entries(actions)) {
    if (typeof action === "function") {
      definitions[actionName] = { client: action };
      continue;
    }

    const optionalFunction = (member) => action[member] === undefined || typeof action[member] === "function";
    const valid =
      typeof action === "object" &&
      action !== null &&
      typeof action.server === "string" &&
      action.server !== "" &&
      optionalFunction("apply") &&
      optionalFunction("base") &&
      optionalFunction("record") &&
      (optionalFunction("onConflict") || action.onConflict === PARK);

    if (!valid) {
      throw new TypeError(
        `live_slice: action "${actionName}" of store "${storeName}" must be a function ` +
          "or { apply, server, base, record, onConflict } with a non-empty server action name and functions " +
          'for the optional apply, base and record, and a function or "park" for onConflict',
      );
    }
    definitions[actionName] = {
      apply: action.apply ?? (() => undefined),
      server: action.server,
      base: action.base,
      record: action.record,
      onConflict: action.onConflict,
    };
  }
  return definitions;
}

// A JSON copy of a value, `null` for undefined. Throws a TypeError for a value
// that has no JSON form (a BigInt, a function, a cyclic object).
function jsonValue(value) {
  if (value === undefined) return null;
  const text = JSON.stringify(value);
  if (text === undefined) throw new TypeError(`live_slice: ${String(value)} cannot be sent as JSON`);
  return JSON.parse(text);
}

// A copy of a JSON value, so callers cannot change the one the store keeps.
function copyJson(value) {
  return typeof value === "object" && value !== null ? JSON.parse(JSON.stringify(value)) : value;
}

function sameValues(a, b) {
  if (a === b) return true;

  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.hasOwn(b, key) && Object.is(a[key], b[key]));
}

// Mutation ids must stay unique across page loads, since pending mutations
// can outlive the page that created them. `crypto.randomUUID` only exists in
// secure contexts, so fall back to a random version 4 UUID.
function newMutationId() {
  const crypto = globalThis.crypto;
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();

  const bytes = new Uint8Array(16);
  if (typeof crypto?.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
