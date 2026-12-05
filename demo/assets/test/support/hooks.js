// Minimal stand-ins for the LiveView hook runtime used by the demo tests.
import { JSDOM } from "jsdom";

export function createDom(body = "") {
  return new JSDOM(`<!DOCTYPE html><html><body>${body}</body></html>`).window;
}

// Mounts an object hook on `el` the way LiveView does: the hook's callbacks
// are copied onto an instance that has `el` and `pushEvent`.
export function mountHook(hook, el) {
  const instance = {
    el,
    pushed: [],
    pushEvent(event, payload) {
      this.pushed.push({ event, payload });
    },
    // Server events are not exercised by the demo tests.
    handleEvent(event) {
      return { event };
    },
    removeHandleEvent() {},
    ...hook,
  };
  instance.mounted();
  return instance;
}
