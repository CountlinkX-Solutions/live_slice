// Stand-ins for the browser APIs live_slice uses to coordinate tabs: a
// LockManager (`navigator.locks`) and `BroadcastChannel`. One
// `createFakeTabs()` is one browser profile: stores given its `locks` and
// `BroadcastChannel` share them, as the tabs of one origin do.
//
// Like the real APIs, locks are exclusive and granted in request order, a
// request can be withdrawn with an AbortSignal until it is granted, and
// messages are cloned and delivered asynchronously to every other open
// channel with the same name, never to the sender.
//
// `openTab()` opens one more tab of the profile: a store registry of its own
// (a separate instance of store.js), whose persisted stores share the
// profile's `storage`, `locks` and `BroadcastChannel`.
import { createMemoryStorage } from "../storage.js";

// Each tab imports store.js under its own query string: a module instance,
// and so a store registry, of its own, as each tab of a browser has.
let tabCount = 0;

/**
 * @param {{storage?: object}} [options] the storage the tabs share (a memory storage by default)
 * @returns {{locks: object, BroadcastChannel: Function, channels: Set<object>, storage: object,
 *   openTab: () => Promise<object>}}
 */
export function createFakeTabs({ storage = createMemoryStorage() } = {}) {
  const queues = new Map();
  const channels = new Set();

  const grant = (name) => {
    const queue = queues.get(name);
    const waiter = queue?.[0];
    if (!waiter || waiter.granted) return;

    waiter.granted = true;
    setImmediate(async () => {
      try {
        waiter.resolve(await waiter.callback({ name, mode: "exclusive" }));
      } catch (error) {
        waiter.reject(error);
      } finally {
        queue.shift();
        grant(name);
      }
    });
  };

  const locks = {
    request(name, options, callback) {
      if (typeof options === "function") {
        callback = options;
        options = {};
      }
      return new Promise((resolve, reject) => {
        const { signal } = options;
        if (signal?.aborted) {
          reject(abortError());
          return;
        }

        const waiter = { callback, resolve, reject, granted: false };
        const queue = queues.get(name) ?? [];
        queues.set(name, queue);
        queue.push(waiter);

        signal?.addEventListener(
          "abort",
          () => {
            if (waiter.granted) return;
            queue.splice(queue.indexOf(waiter), 1);
            reject(abortError());
          },
          { once: true },
        );
        grant(name);
      });
    },
    // Test helper: whether a lock is held right now.
    isHeld(name) {
      return queues.get(name)?.[0]?.granted === true;
    },
  };

  class FakeBroadcastChannel {
    constructor(name) {
      this.name = String(name);
      this.onmessage = null;
      this.closed = false;
      channels.add(this);
    }

    postMessage(data) {
      if (this.closed) throw new Error("InvalidStateError: the channel is closed");
      const copy = structuredClone(data);

      for (const other of channels) {
        if (other === this || other.name !== this.name) continue;
        setImmediate(() => {
          if (!other.closed) other.onmessage?.({ data: structuredClone(copy) });
        });
      }
    }

    close() {
      this.closed = true;
      channels.delete(this);
    }
  }

  // A definition that persists gets the profile's storage, locks and
  // channel, unless it names its own (`null` included).
  const inProfile = (definition) => {
    const persist = definition?.persist;
    if (persist === null || typeof persist !== "object" || Array.isArray(persist)) return definition;
    return {
      ...definition,
      persist: {
        ...persist,
        storage: persist.storage === undefined ? storage : persist.storage,
        locks: persist.locks === undefined ? locks : persist.locks,
        BroadcastChannel: persist.BroadcastChannel === undefined ? FakeBroadcastChannel : persist.BroadcastChannel,
      },
    };
  };

  // One more tab of this profile: store.js's functions over a registry of
  // its own. Bridges and collaborative keys of live_slice look stores up in
  // the registry of the module they import (the test's own), not in a tab's.
  const openTab = async () => {
    tabCount += 1;
    const module = await import(`../store.js?tab=${tabCount}`);
    return {
      ...module,
      createStore: (name, definition) => module.createStore(name, inProfile(definition)),
      ensureStore: (name, definition) => module.ensureStore(name, inProfile(definition)),
    };
  };

  return { locks, BroadcastChannel: FakeBroadcastChannel, channels, storage, openTab };
}

function abortError() {
  const error = new Error("The request was aborted");
  error.name = "AbortError";
  return error;
}
