/**
 * Cross-tab coordination of a persisted store (see "Multiple tabs" in
 * `store.js`). Every tab of an origin that creates a persisted store named
 * `name` shares one stored record. Two browser APIs keep those tabs from
 * stepping on each other:
 *
 * - a Web Lock named `live_slice:<name>` (`navigator.locks`) lets one tab at a
 *   time send the store's pending server actions;
 * - a BroadcastChannel named `live_slice:<name>` tells the other tabs that the
 *   record changed, and how a pending server action ended.
 *
 * Both are injectable for tests and unusual hosts (`persist.locks` and
 * `persist.BroadcastChannel`); when either is missing or `null`, there is no
 * coordination and every tab sends its own pending actions.
 */

const PREFIX = "live_slice:";

/** The APIs used when a persisted store does not name its own. */
export function defaultTabApis() {
  return {
    locks: globalThis.navigator?.locks ?? null,
    BroadcastChannel: globalThis.BroadcastChannel ?? null,
  };
}

/**
 * Connects a store to the other tabs. Returns `null` when the APIs are
 * missing, otherwise `{post, lock, close}`:
 *
 * - `post(message)` sends a structured-clonable message to the other tabs and
 *   returns false when it could not be sent (for example a value that cannot
 *   be cloned);
 * - `lock(onGranted)` requests the store's lock, calls `onGranted()` once it
 *   is held, and returns a function that releases it (or withdraws the
 *   request while it waits);
 * - `close()` stops listening.
 *
 * @param {string} name the store name
 * @param {{locks: object | null, BroadcastChannel: Function | null}} apis
 * @param {(message: any) => void} onMessage called with every message another tab posts
 */
export function connectTabs(name, { locks, BroadcastChannel }, onMessage) {
  if (typeof locks?.request !== "function" || typeof BroadcastChannel !== "function") return null;

  let channel;
  try {
    channel = new BroadcastChannel(PREFIX + name);
  } catch (error) {
    console.error(
      `live_slice: could not open a BroadcastChannel for store "${name}"; its tabs are not coordinated`,
      error,
    );
    return null;
  }
  // Node keeps the process alive while a channel is open; browsers have no unref.
  channel.unref?.();
  channel.onmessage = (event) => onMessage(event?.data);

  return {
    post(message) {
      try {
        channel.postMessage(message);
        return true;
      } catch {
        return false;
      }
    },
    lock(onGranted) {
      const controller = new AbortController();
      let unlock;
      const held = new Promise((resolve) => (unlock = resolve));

      locks
        .request(PREFIX + name, { signal: controller.signal }, () => {
          onGranted();
          return held;
        })
        // An aborted request (released while it waited) rejects; nothing to do.
        .catch(() => {});

      return () => {
        controller.abort();
        unlock();
      };
    },
    close() {
      channel.onmessage = null;
      channel.close();
    },
  };
}
