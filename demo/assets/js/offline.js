// The demo's service worker on the page side: registered only when the
// server's flag is on (`:service_worker` in config/runtime.exs, passed in the
// root layout's <meta name="service-worker">), so development stays free of
// cached assets unless DEMO_SERVICE_WORKER=1. With the flag off, a worker an
// earlier page registered is removed with its caches.
import { registerServiceWorker } from "live_slice/offline";

// Served by LiveSlice.ServiceWorker (endpoint.ex).
export const SERVICE_WORKER_URL = "/sw.js";

/**
 * Registers or removes the service worker, as the page's meta tag says. A new
 * version waiting to take over shows `#sw-update` (root layout); its button
 * lets the new worker take over, and the page then reloads onto the new assets.
 *
 * @returns {Promise<ServiceWorkerRegistration | null>}
 */
export function setupServiceWorker({
  document = globalThis.document,
  register = registerServiceWorker,
  reload = () => document.defaultView.location.reload(),
} = {}) {
  const enabled = document.querySelector(`meta[name="service-worker"]`)?.getAttribute("content") === "enabled";

  let registering;
  try {
    registering = register({
      url: SERVICE_WORKER_URL,
      enabled,
      onUpdateReady(activate) {
        const notice = document.getElementById("sw-update");
        if (!notice) return;
        notice.querySelector("[data-action=activate-update]")?.addEventListener("click", () => activate(), { once: true });
        notice.hidden = false;
      },
      onControllerChange: reload,
    });
  } catch (error) {
    registering = Promise.reject(error);
  }

  return Promise.resolve(registering).catch((error) => {
    console.warn("demo: the service worker could not be registered", error);
    return null;
  });
}
