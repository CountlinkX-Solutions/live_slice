// DOM helpers of the library's tests (jsdom); the LiveView fake itself is part
// of the package's test support entry (live_slice/testing).
import { JSDOM } from "jsdom";

export { FakeLiveView, deferred, jsonResponse, nextTurn } from "../../js/live_slice/testing/fake_live_view.js";

// The page lives at https://app.example/, so relative URLs resolve there.
export const PAGE_URL = "https://app.example/catalog";

export function createDom(body = "") {
  return new JSDOM(`<!DOCTYPE html><html><body>${body}</body></html>`, { url: PAGE_URL }).window;
}

// Sets what `navigator.onLine` reports in a jsdom window, and dispatches the
// matching `online` or `offline` event, as a browser does.
export function setOnline(window, online) {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => online });
  window.dispatchEvent(new window.Event(online ? "online" : "offline"));
}
