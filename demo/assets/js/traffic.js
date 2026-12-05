// Counts what the page does, so the saving is visible: every change of the map
// store happens in the browser, but only mirror events reach the websocket and
// only invalidated data goes over HTTP. The counts live in a store of their own.
import { createStore, getStore } from "live_slice";

// The event name the live_slice bridge uses for mirror pushes.
const MIRROR_EVENT = "live_slice:mirror";

export function createTraffic() {
  return createStore("traffic", {
    state: { storeUpdates: 0, mirrorEvents: 0, fetches: 0 },
    actions: { count: (state, name) => ({ [name]: state[name] + 1 }) },
  });
}

// Counts each state change of `store`. Returns the unsubscribe function.
export function countStoreUpdates(store, traffic) {
  return store.subscribe(() => traffic.actions.count("storeUpdates"));
}

// Wraps a bridge hook so every mirror event it pushes is counted.
export function countMirrorEvents(hook, traffic) {
  return {
    ...hook,
    mounted() {
      const pushEvent = this.pushEvent;
      this.pushEvent = function (event, payload, onReply) {
        if (event === MIRROR_EVENT) traffic.actions.count("mirrorEvents");
        return pushEvent.call(this, event, payload, onReply);
      };
      hook.mounted.call(this);
    },
  };
}

// Wraps a fetch function so every request is counted.
export function countFetches(fetch, traffic) {
  return (...args) => {
    traffic.actions.count("fetches");
    return fetch(...args);
  };
}

// Shows the counts in the `[data-count]` children of its element.
export const TrafficCounterHook = {
  mounted() {
    const render = (counts) => {
      for (const el of this.el.querySelectorAll("[data-count]")) {
        el.textContent = String(counts[el.dataset.count] ?? 0);
      }
    };
    const traffic = getStore("traffic");
    this.unsubscribe = traffic.subscribe(render);
    render(traffic.getState());
  },
  destroyed() {
    this.unsubscribe?.();
  },
};
