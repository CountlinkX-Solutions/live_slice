/**
 * live_slice/offline: the page side of an offline cold start.
 *
 * - `registerServiceWorker` registers the worker of `live_slice/sw` (served by
 *   `LiveSlice.ServiceWorker`) and reports updates and failed installs;
 *   `offlineReadiness` tells whether the caches hold what a page needs to
 *   open offline; `unregisterServiceWorker` removes the worker, and
 *   `clearUserCaches` deletes the pages and data it kept for the signed-in
 *   user.
 * - `createOfflineMount` runs chosen hooks against a page that has no server
 *   to join, and hands them over to LiveView when it joins.
 *
 * ## Offline mount
 *
 * LiveView mounts hooks only after their LiveView joined (`execNewMounted`
 * after the join patch, `applyJoinPatch` in view.ts of LiveView 1.2), so on a
 * page served by the worker without a server, no hook runs and client stores
 * have nothing to draw into. The offline mount fills that gap for the hooks an
 * app lists as safe without a server: hooks that only read and write client
 * stores and the DOM they own (and the LiveSlice bridge).
 *
 *   const offline = createOfflineMount({ hooks: { LiveSlice: LiveSliceHook, TaskList, TaskForm } });
 *   const liveSocket = new LiveSocket("/live", Socket, { hooks: { ...otherHooks, ...offline.hooks } });
 *   offline.start(liveSocket);
 *   liveSocket.connect();
 *
 * - When: only on a page with a LiveView (an element with `data-phx-session`,
 *   the selector LiveView itself joins), and only until it joined for the
 *   first time. The listed hooks mount at once if `navigator.onLine` is false
 *   when `start` is called, or as soon as the browser goes offline, the
 *   socket reports an error (`liveSocket.getSocket().onError`), or `timeout`
 *   milliseconds (3000 by default) pass without a join.
 * - What: every element whose `phx-hook` (or `data-phx-hook`) names a listed
 *   hook gets an instance, in document order, unless LiveView already
 *   mounted that hook on it (hooks outside the LiveView mount without a
 *   server). An element whose hook is not mounted offline (not listed, or a
 *   hook class) is reported with `console.warn`, once per hook name, unless
 *   the name is in `exclude` or is one of LiveView's own (`Phoenix.`). With `mountAll: true`, `hooks` is every hook
 *   of the LiveSocket and each object hook among them is mounted (minus
 *   `exclude`); hook classes pass through `hooks` to LiveView unchanged.
 *   The instance is a copy of the hook object, like LiveView makes,
 *   with `el`, `liveSocket` (what `start` received), `offline: true`, and a
 *   stand-in for the server: `pushEvent` and `pushEventTo` reject with an
 *   offline error, or do nothing when given a reply callback (as LiveView does
 *   while disconnected); `handleEvent` registers nothing (no server event can
 *   come); `upload` throws; `js()` returns the LiveSocket's public `js()`
 *   commands plus `exec`.
 * - State: while offline instances are mounted, the root element carries the
 *   `attribute` (`data-live-slice-offline` by default), for a "showing saved
 *   data" style, and `onChange(true)` / `onChange(false)` report it.
 * - Handover: `hooks` holds the listed hooks, wrapped: when LiveView mounts
 *   one, the offline instance on the same element is destroyed first (its
 *   `destroyed()` runs), in the same task, so nothing renders twice. When
 *   the main LiveView joined (`phx:page-loading-stop` with kind "initial"),
 *   the offline instances left are destroyed, last mounted first, the
 *   attribute is removed, and the offline mount stops watching for good.
 * - Object hooks only: a hook class (a ViewHook subclass) cannot be
 *   instantiated without LiveView.
 *
 * Development: a service worker serves cached assets and pages, which can
 * hide a change until the cache is refreshed. `registerServiceWorker` has no
 * default for `enabled`, so each app decides, typically from a server flag
 * that is off in development. Turned off, it also removes a worker an earlier
 * page registered from the same URL, and the live_slice caches (only the
 * record that there is no generation stays): the next load (a reload) is back
 * to no worker at all. From the browser console, with the
 * function exposed by the app:
 *
 *   await unregisterServiceWorker({ url: "/sw.js", clearCaches: true }); location.reload();
 */
import {
  ACTIVE_KEY,
  GENERATION_KEY,
  INSTALL_MESSAGE,
  INSTALL_REPORT_PREFIX,
  META_CACHE,
  NO_GENERATION_KEY,
  SKIP_WAITING,
  cacheNames,
  describeInstallFailures,
  failuresToWarnAbout,
  isLiveSliceCache,
  isUserCache,
  newGeneration,
} from "./sw.js";

// The containers LiveView joins (`PHX_VIEW_SELECTOR` in constants.ts).
const LIVE_VIEW_SELECTOR = "[data-phx-session]";

/**
 * Mounts the listed hooks while the LiveView cannot join; see "Offline mount" above.
 *
 * @param {{hooks: Object<string, object | Function>, mountAll?: boolean, exclude?: string[],
 *   timeout?: number, attribute?: string, bindingPrefix?: string, onChange?: (active: boolean) => void,
 *   document?: Document}} options
 *   `hooks` lists the hooks to mount offline, object hooks only, unless `mountAll` is true: `hooks` is
 *   then every hook of the LiveSocket, each object hook among them is mounted offline and the others
 *   (hook classes) are returned in `hooks` unchanged, for LiveView alone. `exclude` names hooks never
 *   mounted offline and never reported: a hooked element of the page whose hook is not mounted offline
 *   is otherwise reported once per hook name with `console.warn`. `bindingPrefix` is LiveSocket's
 *   (`"phx-"` by default). `document` defaults to the global one.
 * @returns {{hooks: Object<string, object | Function>, start: (liveSocket?: object) => void,
 *   stop: () => void, readonly active: boolean}}
 */
export function createOfflineMount({
  hooks,
  mountAll = false,
  exclude = [],
  timeout = 3000,
  attribute = "data-live-slice-offline",
  bindingPrefix = "phx-",
  onChange,
  document = globalThis.document,
} = {}) {
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) {
    throw new TypeError("live_slice: createOfflineMount needs hooks, an object of hook objects by name");
  }
  const isObjectHook = (definition) => typeof definition === "object" && definition !== null;
  for (const [name, definition] of Object.entries(hooks)) {
    if (!isObjectHook(definition) && !(mountAll === true && typeof definition === "function")) {
      throw new TypeError(
        `live_slice: the offline mount supports object hooks only; ${name} is not an object ` +
          "(with mountAll: true, hook classes are left to LiveView)",
      );
    }
  }
  if (!Array.isArray(exclude) || !exclude.every((name) => typeof name === "string")) {
    throw new TypeError("live_slice: the offline mount's exclude must be an array of hook names");
  }
  if (!Number.isFinite(timeout) || timeout < 0) {
    throw new TypeError("live_slice: the offline mount's timeout must be a number of milliseconds, 0 or more");
  }
  const excluded = new Set(exclude);
  // The hooks mounted offline, by name.
  const offlineHooks = Object.fromEntries(
    Object.entries(hooks).filter(([name, definition]) => isObjectHook(definition) && !excluded.has(name)),
  );
  // Hook names already reported as not mounted offline.
  const reported = new Set();
  // LiveView's own hooks (`Phoenix.LiveFileUpload`, `Phoenix.FocusWrap`, ...)
  // are its business: never reported.
  const report = (name, el) => {
    if (reported.has(name) || excluded.has(name) || name.startsWith("Phoenix.")) return;
    reported.add(name);
    const why = Object.hasOwn(hooks, name)
      ? "it is a hook class, which cannot be built without LiveView"
      : "it is not one of the offline mount's hooks";
    console.warn(
      `live_slice: the hook "${name}" of #${el.id} does not run while the page is offline: ${why}. ` +
        "List an object hook that works without a server in createOfflineMount({hooks}), or name it in " +
        "exclude to silence this.",
    );
  };

  // Offline instances by element, in mount order.
  const instances = new Map();
  // Elements whose hook LiveView mounted (and did not destroy yet).
  const live = new WeakSet();
  const cleanups = [];
  let liveSocket;
  let state = "idle"; // "idle", "watching", then "joined" or "stopped"
  let active = false;

  const setActive = (value) => {
    if (active === value) return;
    active = value;
    if (value) document.documentElement.setAttribute(attribute, "");
    else document.documentElement.removeAttribute(attribute);
    try {
      onChange?.(value);
    } catch (error) {
      console.error("live_slice: onChange of the offline mount threw", error);
    }
  };

  const destroyOffline = (el) => {
    const instance = instances.get(el);
    if (!instance) return;
    instances.delete(el);
    try {
      instance.destroyed?.();
    } catch (error) {
      console.error(`live_slice: an offline hook of #${el.id} threw in destroyed()`, error);
    }
  };

  const mountOffline = () => {
    if (state !== "watching" || active) return;
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", mountOffline, { once: true });
      return;
    }

    setActive(true);
    for (const el of document.querySelectorAll(`[${bindingPrefix}hook], [data-${bindingPrefix}hook]`)) {
      const name = el.getAttribute(`${bindingPrefix}hook`) ?? el.getAttribute(`data-${bindingPrefix}hook`);
      if (live.has(el) || instances.has(el)) continue;
      if (!Object.hasOwn(offlineHooks, name)) {
        report(name, el);
        continue;
      }

      const instance = standIn(el, offlineHooks[name], liveSocket);
      instances.set(el, instance);
      try {
        instance.mounted?.();
      } catch (error) {
        console.error(`live_slice: the ${name} hook of #${el.id} threw while mounting offline`, error);
      }
    }
  };

  const handOver = () => {
    for (const el of [...instances.keys()].reverse()) destroyOffline(el);
    setActive(false);
  };

  const finish = (next) => {
    if (state !== "watching") return;
    state = next;
    for (const cleanup of cleanups.splice(0)) cleanup();
    handOver();
  };

  const wrapped = {};
  for (const [name, definition] of Object.entries(hooks)) {
    if (!Object.hasOwn(offlineHooks, name)) {
      wrapped[name] = definition;
      continue;
    }
    wrapped[name] = {
      ...definition,
      mounted() {
        live.add(this.el);
        destroyOffline(this.el);
        return definition.mounted?.call(this);
      },
      destroyed() {
        live.delete(this.el);
        return definition.destroyed?.call(this);
      },
    };
  }

  return {
    hooks: wrapped,
    get active() {
      return active;
    },
    /**
     * Starts watching for a join. Call it before `liveSocket.connect()`.
     * `liveSocket` is given to the offline instances and its socket's errors
     * mount them early; without it, only `navigator.onLine` and the timeout do.
     */
    start(socket) {
      if (state !== "idle" || !document.querySelector(LIVE_VIEW_SELECTOR)) return;
      state = "watching";
      liveSocket = socket;
      const window = document.defaultView;

      // LiveView dispatches it once the main LiveView's join patch is applied
      // and its hooks are mounted (`withPageLoading` in live_socket.ts).
      const onLoaded = (event) => {
        if (event.detail?.kind === "initial") finish("joined");
      };
      window.addEventListener("phx:page-loading-stop", onLoaded);
      window.addEventListener("offline", mountOffline);
      cleanups.push(() => window.removeEventListener("phx:page-loading-stop", onLoaded));
      cleanups.push(() => window.removeEventListener("offline", mountOffline));

      const phoenixSocket = socket?.getSocket?.();
      if (typeof phoenixSocket?.onError === "function") {
        const ref = phoenixSocket.onError(() => mountOffline());
        cleanups.push(() => phoenixSocket.off?.([ref]));
      }

      const timer = setTimeout(mountOffline, timeout);
      cleanups.push(() => clearTimeout(timer));

      if (window.navigator?.onLine === false) mountOffline();
    },
    /** Destroys the offline instances and stops watching. */
    stop() {
      if (state === "idle") state = "stopped";
      finish("stopped");
    },
  };
}

// The instance of an offline hook: a copy of the hook object with what
// LiveView gives a hook, minus the server.
function standIn(el, definition, liveSocket) {
  const offlineError = (what) => new Error(`live_slice: offline (the LiveView has not joined yet), ${what}`);
  const push = (event, onReply) =>
    typeof onReply === "function" ? undefined : Promise.reject(offlineError(`cannot push "${event}"`));

  return {
    ...definition,
    el,
    liveSocket,
    offline: true,
    pushEvent: (event, _payload, onReply) => push(event, onReply),
    pushEventTo: (_target, event, _payload, onReply) => push(event, onReply),
    handleEvent: (event, callback) => ({ event, callback }),
    removeHandleEvent() {},
    upload() {
      throw offlineError("cannot upload");
    },
    uploadTo() {
      throw offlineError("cannot upload");
    },
    js() {
      if (!liveSocket) throw offlineError("js() needs the LiveSocket given to start()");
      return { ...liveSocket.js(), exec: (encoded) => liveSocket.execJS(el, encoded) };
    },
  };
}

/**
 * Registers the service worker at `url` once the page has loaded.
 *
 * @param {{url: string, enabled: boolean, scope?: string,
 *   onUpdateReady?: (activate: () => void) => void, onControllerChange?: () => void,
 *   onInstallFailed?: (report: {version: string, failures: object[]}) => void,
 *   navigator?: Navigator, caches?: CacheStorage, window?: Window}} options
 *   `enabled` is required: with `false`, the worker registered from `url` (if any) is unregistered
 *   and the live_slice caches are deleted instead. `onUpdateReady(activate)` is called when a new
 *   version is installed and waits for the page to let it take over (see "Update policy" in
 *   live_slice/sw), also for one that was already waiting or still installing when the page
 *   registered: `activate()` lets it. `onControllerChange()` is called when a new worker replaced
 *   the one that controlled the page (not for the first one), so the page can reload onto the new
 *   assets. With `immediate: true` in the worker, `onUpdateReady` may still be called just before
 *   the takeover; `activate()` is then harmless. `onInstallFailed({version, failures})` is called
 *   when an install of the worker failed while this page was open, after it was reported with
 *   `console.error`; `failures` lists `{url, kind, essential, status, error?}` (see "Install
 *   reports" in live_slice/sw). An install that skipped files is reported with `console.warn`,
 *   except pages skipped because the server redirected them.
 *   `navigator`, `caches` and `window` default to the globals (for tests).
 * @returns {Promise<ServiceWorkerRegistration | null>} null when disabled or unsupported
 */
export function registerServiceWorker({
  url,
  enabled,
  scope = "/",
  onUpdateReady,
  onControllerChange,
  onInstallFailed,
  navigator = globalThis.navigator,
  caches = globalThis.caches,
  window = globalThis.window,
} = {}) {
  if (typeof url !== "string" || url === "") {
    throw new TypeError("live_slice: registerServiceWorker needs the url of the worker, such as \"/sw.js\"");
  }
  if (typeof enabled !== "boolean") {
    throw new TypeError(
      "live_slice: pass enabled: true or false to registerServiceWorker; there is no default, so that " +
        "development stays free of cached assets unless an app turns the worker on",
    );
  }

  const container = navigator?.serviceWorker;
  if (!enabled) {
    return unregisterServiceWorker({ url, clearCaches: true, navigator, caches, window }).then(() => null);
  }
  if (!container) return Promise.resolve(null);

  // Installs report how they ended to every page of the origin; listened to
  // at once, before the load event: an update the browser checked for as
  // the page loaded may end before it (the page's messages flow from the end
  // of parsing on), and before registering, so the first install is heard too.
  container.addEventListener("message", (event) => reportInstall(event?.data, onInstallFailed));

  return loaded(window).then(async () => {

    // Whether a worker controls the page: only then is a new one an update.
    let controlled = Boolean(container.controller);
    container.addEventListener("controllerchange", () => {
      const replaced = controlled;
      controlled = Boolean(container.controller);
      if (replaced) onControllerChange?.();
    });

    const registration = await container.register(url, { scope, updateViaCache: "none" });

    // A new worker is an update only if one controls the page; the first one
    // installs without a prompt.
    const announce = (worker) => {
      if (worker && container.controller) onUpdateReady?.(() => worker.postMessage({ type: SKIP_WAITING }));
    };
    // Watches an installing worker until it is installed. A worker may be
    // seen twice: installing when `register` resolves, then in the
    // `updatefound` that a browser fires after a new registration.
    const watched = new WeakSet();
    const watch = (worker) => {
      if (!worker || watched.has(worker)) return;
      watched.add(worker);
      worker.addEventListener("statechange", () => {
        if (worker.state === "installed") announce(worker);
      });
    };

    if (registration.waiting) announce(registration.waiting);
    // An update the browser found before this page registered: its
    // `updatefound` has already fired.
    watch(registration.installing);
    registration.addEventListener("updatefound", () => watch(registration.installing));

    return registration;
  });
}

// An install report posted by the worker (see "Install reports" in
// live_slice/sw): a failed install is logged and handed to `onInstallFailed`,
// one that skipped files is logged as a warning, leaving out the pages skipped
// because they were redirected. Other messages are ignored.
function reportInstall(data, onInstallFailed) {
  if (typeof data !== "object" || data === null || data.type !== INSTALL_MESSAGE) return;
  const failures = Array.isArray(data.failures) ? data.failures : [];

  if (data.ok === true) {
    const warned = failuresToWarnAbout(failures);
    if (warned.length > 0) {
      console.warn(`live_slice: the service worker ${data.version} installed without ${describeInstallFailures(warned)}`);
    }
    return;
  }
  console.error(
    `live_slice: the service worker ${data.version} could not install: ${describeInstallFailures(failures)}. ` +
      "Pages do not open offline with it; see offlineReadiness().",
  );
  try {
    onInstallFailed?.({ version: data.version, failures });
  } catch (error) {
    console.error("live_slice: onInstallFailed threw", error);
  }
}

/**
 * Whether this device can open pages of the origin without a network now, as
 * the caches hold them: a worker is active for the page, its version's
 * scripts and stylesheets (the files that failed its install had they been
 * missing, see `essential` in live_slice/sw) are still in the Cache Storage
 * (a browser may evict them), and so are the `pages` asked about.
 *
 * Resolves to `{ready, reason, version, missing, failures}`: `reason` is null
 * when ready, otherwise `"unsupported"` (no service worker or Cache API),
 * `"not_registered"`, `"installing"`, `"install_failed"` (no worker is active
 * and the last install failed), `"no_record"` (the active worker wrote no
 * install report: a worker of an earlier live_slice), `"missing_files"` or
 * `"missing_pages"`. `version` is the active version (or the one whose
 * install failed), `missing` the URLs not in the caches, and `failures` those
 * of the last install that failed after the active version installed (an
 * update that failed leaves the active version in place, still ready).
 *
 * @param {{pages?: string[], navigator?: Navigator, caches?: CacheStorage, window?: Window}} [options]
 *   `pages` defaults to the current page's URL.
 * @returns {Promise<{ready: boolean, reason: string | null, version: string | null, missing: string[],
 *   failures: object[]}>}
 */
export async function offlineReadiness({
  pages,
  navigator = globalThis.navigator,
  caches = globalThis.caches,
  window = globalThis.window,
} = {}) {
  const outcome = (reason, { version = null, missing = [], failures = [] } = {}) => ({
    ready: reason === null,
    reason,
    version,
    missing,
    failures,
  });
  const container = navigator?.serviceWorker;
  if (!container || !caches) return outcome("unsupported");

  const { active: activeVersion, reports } = await readInstallRecords(caches);
  const registration =
    typeof container.getRegistration === "function"
      ? await container.getRegistration()
      : (await container.getRegistrations())[0];
  const current = reports.find(({ version, ok }) => ok && version === activeVersion);
  const lastFailed = reports.find(({ ok }) => !ok);

  if (!registration?.active) {
    if (registration?.installing || registration?.waiting) return outcome("installing");
    if (lastFailed) return outcome("install_failed", { version: lastFailed.version, failures: lastFailed.failures });
    return outcome("not_registered");
  }
  if (!current) return outcome("no_record", { version: activeVersion });

  const version = current.version;
  const failures = lastFailed && installedAfter(lastFailed, current) ? lastFailed.failures : [];
  const origin = window?.location?.origin ?? globalThis.location?.origin;
  const names = cacheNames(version);
  const kept = async (cacheName, url, ignoreSearch) => {
    const key = new URL(url, origin);
    key.hash = "";
    if (ignoreSearch) key.search = "";
    return Boolean(await caches.match(key.href, { cacheName, ignoreVary: true }));
  };

  // The worker keeps static files without their query string, and the
  // offline page with it. An offline page its install could not keep (best
  // effort) is not required.
  const offlinePage =
    current.offlinePage && !current.failures.some(({ kind }) => kind === "offlinePage") ? current.offlinePage : null;
  const missingFiles = [];
  for (const url of current.essential) if (!(await kept(names.static, url, true))) missingFiles.push(url);
  if (offlinePage && !(await kept(names.static, offlinePage, false))) missingFiles.push(offlinePage);
  if (missingFiles.length > 0) return outcome("missing_files", { version, missing: missingFiles, failures });

  const missingPages = [];
  const asked = pages ?? (window?.location?.href ? [window.location.href] : []);
  for (const url of asked) if (!(await kept(names.pages, url, false))) missingPages.push(url);
  if (missingPages.length > 0) return outcome("missing_pages", { version, missing: missingPages, failures });

  return outcome(null, { version, failures });
}

// Whether install report `a` comes after `b` in the install order: by their
// ranks (the worker's install order), or by their times for reports written
// before ranks existed.
function installedAfter(a, b) {
  if (Number.isFinite(a.rank) && Number.isFinite(b.rank)) return a.rank > b.rank;
  return (a.at ?? 0) > (b.at ?? 0);
}

// The version that activated last and the install reports (newest first)
// recorded in `live_slice:meta`, read without creating that cache.
async function readInstallRecords(caches) {
  try {
    if (!(await caches.has(META_CACHE))) return { active: null, reports: [] };
    const meta = await caches.open(META_CACHE);
    const activeRecord = await meta.match(metaKey(ACTIVE_KEY));
    const reports = [];
    for (const request of await meta.keys()) {
      if (!new URL(request.url).pathname.startsWith(INSTALL_REPORT_PREFIX)) continue;
      try {
        const report = await (await meta.match(request)).json();
        if (typeof report?.version === "string" && Array.isArray(report.failures)) reports.push(report);
      } catch {
        // an unreadable report says nothing
      }
    }
    reports.sort((a, b) => (installedAfter(a, b) ? -1 : installedAfter(b, a) ? 1 : 0));
    for (const report of reports) report.essential = Array.isArray(report.essential) ? report.essential : [];
    return { active: activeRecord ? await activeRecord.text() : null, reports };
  } catch {
    return { active: null, reports: [] };
  }
}

/**
 * Unregisters the service worker registered from `url`, or every service
 * worker of the origin without one. With `clearCaches`, also deletes the
 * live_slice caches, except the record that there is no generation any more
 * (see "Generations" in live_slice/sw), which it leaves first, where a worker
 * recorded one: a worker still in control keeps nothing from then on. The
 * page stays controlled until it unloads: reload it to be back to no worker.
 *
 * @param {{url?: string, clearCaches?: boolean, navigator?: Navigator, caches?: CacheStorage,
 *   window?: Window}} [options]
 * @returns {Promise<{unregistered: number, deletedCaches: string[]}>} `deletedCaches` lists the caches
 *   deleted, so never `live_slice:meta`
 */
export async function unregisterServiceWorker({
  url,
  clearCaches = false,
  navigator = globalThis.navigator,
  caches = globalThis.caches,
  window = globalThis.window,
} = {}) {
  let unregistered = 0;
  const container = navigator?.serviceWorker;

  if (container) {
    const script = url === undefined ? null : new URL(url, window?.location?.href);
    for (const registration of await container.getRegistrations()) {
      const workers = [registration.active, registration.waiting, registration.installing].filter(Boolean);
      if (script !== null && !workers.some((worker) => sameScript(worker.scriptURL, script))) continue;
      if (await registration.unregister()) unregistered++;
    }
  }

  const deletedCaches = clearCaches ? await deleteCaches(caches, isLiveSliceCache) : [];
  return { unregistered, deletedCaches };
}

/**
 * Deletes the pages and data the service worker kept, for every version, and
 * keeps the static files. Call it on sign-out, right before the sign-out
 * request: kept pages carry the user's data and session token, and would
 * otherwise be shown offline to whoever uses the browser next.
 *
 * It first starts a new generation (see "Generations" in live_slice/sw), so
 * that the worker keeps no answer to a request that began before: a late
 * answer, a background refresh or an install in progress cannot write the
 * user's pages back. After a reset it leaves the "none" marker as it is, so
 * the worker keeps nothing until a new install. It works from any page of the
 * origin, with or without a worker in control.
 *
 * @param {{caches?: CacheStorage}} [options]
 * @returns {Promise<string[]>} the names of the deleted caches
 */
export async function clearUserCaches({ caches = globalThis.caches } = {}) {
  if (!caches) return [];
  await startGeneration(caches);
  return deleteCaches(caches, isUserCache);
}

// Only where a live_slice worker recorded a generation (the meta cache
// exists): without one, no worker keeps anything, and creating the record
// would leave a cache behind in a browser that never ran the worker. The meta
// cache is never deleted (a reset leaves the "none" marker in it instead), so
// it cannot be recreated here between the check and the write. Only the
// generation record is written: a "none" marker stays, and with it the reset.
async function startGeneration(caches) {
  if (!(await caches.has(META_CACHE))) return;
  const meta = await caches.open(META_CACHE);
  await meta.put(metaKey(GENERATION_KEY), text(newGeneration()));
}

// Deletes the matching caches, except the meta cache: when it is one of them
// (a reset), it gets the "none" marker first, so from then on the worker keeps
// nothing and a request in flight cannot write back a cache deleted next. The
// marker holds a token of this reset: an install lifts only the token it read,
// so it cannot lift a reset that lands while it runs (see "Generations" in
// live_slice/sw). Returns the names of the deleted caches.
async function deleteCaches(caches, predicate) {
  if (!caches) return [];
  const names = (await caches.keys()).filter(predicate);
  if (names.includes(META_CACHE)) {
    const meta = await caches.open(META_CACHE);
    await meta.put(metaKey(NO_GENERATION_KEY), text(newGeneration()));
    // The install reports and the active version were those of the workers
    // whose caches go now: offlineReadiness() must not report them.
    for (const request of await meta.keys()) {
      const path = new URL(request.url).pathname;
      if (path.startsWith(INSTALL_REPORT_PREFIX) || path === ACTIVE_KEY) await meta.delete(request);
    }
  }
  const deleted = names.filter((name) => name !== META_CACHE);
  await Promise.all(deleted.map((name) => caches.delete(name)));
  return deleted;
}

// A key of the meta cache, against the origin, as the worker reads it: a
// relative key would follow a `<base href>` of the page.
function metaKey(path) {
  const origin = globalThis.location?.origin;
  return origin ? new URL(path, origin).href : path;
}

function text(body) {
  return new Response(body, { headers: { "content-type": "text/plain" } });
}

function sameScript(scriptURL, script) {
  const url = new URL(scriptURL);
  return url.origin === script.origin && url.pathname === script.pathname;
}

// Resolves once the page's load event fired, so that precaching does not
// compete with the page's own requests.
function loaded(window) {
  if (!window?.document || window.document.readyState === "complete") return Promise.resolve();
  return new Promise((resolve) => window.addEventListener("load", resolve, { once: true }));
}
