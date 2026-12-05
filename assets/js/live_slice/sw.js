/**
 * live_slice/sw: a service worker that lets a LiveView app start without a
 * network. It is optional; an app that does not register it behaves as
 * before. The app's own worker file imports it and is bundled as its own
 * esbuild entry:
 *
 *   // assets/js/sw.js
 *   import { installServiceWorker } from "live_slice/sw";
 *
 *   installServiceWorker(self, {
 *     ...self.LIVE_SLICE_SW, // {version, precache}, written by LiveSlice.ServiceWorker
 *     pages: ["/", "/tasks"],
 *     data: [/^\/api\/logs\?/],
 *   });
 *
 * What it handles (everything else is passed through untouched and never
 * cached: other methods than GET, other origins, requests with a `Range`
 * header, the LiveView socket paths `/live` and `/phoenix`, the `exclude`
 * patterns, and any URL that is neither a page, a static file nor listed
 * data):
 *
 * - pages: same-origin GET navigations, network-first; only HTML answers are
 *   kept (see `isPage`), so a download or a JSON document opened in a tab is
 *   passed on and never kept. The network gets `networkTimeout` milliseconds
 *   (3000 by default); when it fails or is slower, the copy kept for that URL
 *   is served, then the `offlinePage`, if configured, then a network error
 *   (the browser's offline page). Without a kept copy, a slow network is
 *   waited for. A late answer still refreshes the
 *   kept copy. Only complete answers are kept (see `isCacheable`): a redirect,
 *   such as one to a login page, is passed on to the browser and never kept
 *   as the page that redirected. A redirect, 401, 403, 404 or 410 also drops
 *   the copy kept for that URL, since it may belong to a session that ended;
 *   a server error (5xx) keeps it. A 502, 503 or 504 (a proxy in front of a
 *   restarting app, an overloaded server) counts as no answer: the kept copy
 *   is served, then the `offlinePage`, then that answer. A 500 is the page's
 *   own error and is passed on. `maxPages` (50 by default) bounds the kept
 *   pages, oldest written first out.
 *
 *   The `offlinePage` is fetched at install without cookies, so it holds
 *   nothing of the signed-in user (it must be reachable without a session),
 *   and is kept with the static files of the version: neither `maxPages` nor
 *   `clearUserCaches()` removes it. The `pages` are fetched with the session,
 *   so they are the user's: they go to the pages cache, which a sign-out
 *   clears.
 *
 *   A kept page carries the CSRF token and LiveView session of the moment it
 *   was kept. When the server is back, LiveView joins with them: if they are
 *   still valid (same session cookie, signed less than two weeks ago), the
 *   join succeeds and nothing reloads; if not, LiveView answers the join with
 *   "stale" or "unauthorized" and the client navigates to the same URL
 *   (`onJoinError` in view.ts), which this worker sends to the network for a
 *   fresh page. If the network is slower than `networkTimeout` then, the kept
 *   copy is served once more, while the late answer replaces it, so the next
 *   join gets a fresh page: a bounded repeat, not a loop.
 * - static files: the `static` patterns (`/assets/` by default) and the
 *   `precache` URLs, cache-first. The query string is ignored, so
 *   `app-<digest>.js?vsn=d` finds the precached `app-<digest>.js`. A file whose
 *   name carries a `mix phx.digest` digest never changes and is not fetched
 *   again; any other one is served from the cache and refreshed in the
 *   background, so the next load gets the new copy.
 * - data: only the `data` allow-list, by full URL (query included), with each
 *   rule's strategy: "network-first" (the default, like pages, without an
 *   offline page), "cache-first" (for URLs that carry their own version) or
 *   "stale-while-revalidate". `maxDataEntries` (200 by default) bounds them.
 *
 * A Cache Storage that fails (a full quota, a private window, a broken
 * profile) holds nothing and keeps nothing: every request goes to the
 * network.
 *
 * Patterns are strings, which match that path and everything below it
 * ("/api/logs" matches "/api/logs" and "/api/logs/2", not "/api/logsets"), or
 * regular expressions, tested against the path and query string.
 *
 * Caches are named `live_slice:<version>:static`, `live_slice:<version>:pages`
 * and `live_slice:data`, plus `live_slice:meta` for the generation, the
 * install order of the versions, the install reports and the active version.
 * `install` records a generation if there is
 * none (a new one after a reset, then lifts that reset) and takes the next
 * place in the install order, notes the generation for the pages, then
 * precaches `precache` into the static cache (see "Install reports" for what
 * a file that cannot be fetched does), then the `offlinePage` there too and
 * `pages` into the pages cache (both best effort), the pages only if the
 * generation it noted is still the current one. `activate` deletes the static and pages caches of the versions
 * installed before it (and their install reports), records itself as the
 * active version and claims the open pages; those of a version that
 * began installing after it are left alone (it may still be installing, and
 * deletes them in turn when it activates). Versions are opaque strings, so
 * "before" is the install order, not a comparison of versions. The data cache
 * is not versioned: data URLs carry their own versions (as chunk URLs do), and
 * it survives an update.
 *
 * Install reports: every `precache` URL is tried. One that matches an
 * `essential` pattern (by default scripts, stylesheets and WebAssembly,
 * `DEFAULT_ESSENTIAL`) and cannot be fetched with a 200 fails the install: a
 * page kept for offline use would not run without it, so the version stays
 * out (an earlier active version keeps serving, with its own files). Any
 * other one (an icon, an image, a font, a text file) is skipped: it is fetched
 * from the network when asked for, like a file never precached. The offline
 * page and `pages` never fail the install (pages are fetched with the user's
 * session, and a signed-out visitor gets redirects); the `pages` are fetched
 * without following redirects, so a redirected page is skipped without
 * fetching the page it points to. Either way the install ends with a report
 * `{type: "live_slice:install", version, ok, failures}` posted to every page
 * of the origin, controlled or not, and kept in `live_slice:meta` for
 * `offlineReadiness()` (live_slice/offline); each failure is `{url, kind,
 * essential, status, error?}`, `kind` being `"static"`, `"offlinePage"` or
 * `"page"`, `status` the HTTP status, or null when the request itself failed
 * or a page was redirected (a redirect not followed hides its status), and
 * `error` what else was wrong. A failed install is logged with
 * `console.error` and rejects with an error naming every failing URL; skipped
 * files are logged with `console.warn`, except pages skipped because they
 * were redirected (the normal case for a visitor who is not signed in), which
 * only the report lists. A failed install does not fetch the offline page and
 * the pages.
 *
 * Generations: `clearUserCaches()` (live_slice/offline) deletes the kept
 * pages and data on sign-out, and `unregisterServiceWorker({clearCaches:
 * true})` every live_slice cache. A request still in flight must not write its
 * answer back afterwards, which a plain `caches.open` would allow: it creates
 * a deleted cache again. So the page records a new generation in
 * `live_slice:meta` before it deletes anything, and a reset records that there
 * is no generation (the "none" marker, `NO_GENERATION_KEY`, holding a token of
 * that reset) first; the meta cache itself is never deleted, so a page that
 * records a generation at the same time cannot recreate it without the marker.
 * Before a request whose answer may be kept goes out, the worker notes the
 * generation and opens the cache; it keeps the answer only if the generation
 * is still the same, and through the Cache object it opened then. A cache
 * deleted after that is out of that object's reach (the object keeps working,
 * on the deleted cache), so a write that passed the check just before a clear
 * lands where nothing reads it. While a reset is in force (from its marker
 * until a new install records a new generation and then records the marker's
 * token as lifted), there is no generation, whatever the generation record
 * says, and the worker keeps nothing. The marker is never removed, only
 * overwritten by the next reset's token, which no install lifted yet: a reset
 * that lands while an install lifts an earlier one stays in force.
 * `clearUserCaches()` writes only the generation record, so it never lifts a
 * reset. The records live in the Cache storage, not in the worker's memory, so
 * they hold when the browser restarts the worker, and they are written from
 * any page of the origin, with or without a worker in control.
 *
 * Update policy: a new version installs in the background and waits until no
 * page uses the old one, so a page never mixes the assets of two versions.
 * `registerServiceWorker` (live_slice/offline) reports the waiting worker
 * through `onUpdateReady(activate)`; calling `activate()` posts the
 * `live_slice:skip-waiting` message, the new worker takes over, and
 * `onControllerChange` lets the page reload. With `immediate: true` the new
 * worker takes over as soon as it is installed instead: simpler, but a page
 * loaded with the old assets keeps running while the caches it may still need
 * (lazy chunks, a page it navigates to) are replaced.
 *
 * Kept pages are per user: they carry the user's data and the CSRF token of
 * their session. Call `clearUserCaches()` (live_slice/offline) on sign-out,
 * right before the sign-out request: a request that begins between the two
 * still carries the old session, and its answer is kept.
 */

export const CACHE_PREFIX = "live_slice";
export const SKIP_WAITING = "live_slice:skip-waiting";
/**
 * The cache of live_slice's own records, shared by every version and by the
 * page: the generation (see "Generations" above).
 */
export const META_CACHE = `${CACHE_PREFIX}:meta`;
/** The key of the generation in `META_CACHE`; never requested from the network. */
export const GENERATION_KEY = "/__live_slice__/generation";
/**
 * The key of the "none" marker in `META_CACHE`, which each reset writes with
 * a token of its own: until an install lifts that token, there is no
 * generation and the worker keeps nothing (see "Generations" above). Never
 * requested from the network.
 */
export const NO_GENERATION_KEY = "/__live_slice__/no-generation";

/**
 * The message an install posts to every page of the origin, controlled or
 * not, when it ends: `{type, version, ok, failures}` (see "Install reports").
 */
export const INSTALL_MESSAGE = "live_slice:install";
/**
 * The prefix of the install reports in `META_CACHE`, one per version (the
 * version follows, URI-encoded), and the key of the version that activated
 * last. Never requested from the network.
 */
export const INSTALL_REPORT_PREFIX = "/__live_slice__/install/";
export const ACTIVE_KEY = "/__live_slice__/active";
/**
 * What fails an install by default: scripts, stylesheets and WebAssembly,
 * without which a page kept for offline use would not run.
 */
export const DEFAULT_ESSENTIAL = [/\.(?:m?js|css|wasm)(?:\?|$)/i];

// The key of the token of the last reset an install lifted, in `META_CACHE`.
const LIFTED_RESET_KEY = "/__live_slice__/lifted-reset";
// The key of the install order of the versions in `META_CACHE`.
const INSTALLS_KEY = "/__live_slice__/installs";

const STRATEGIES = ["network-first", "cache-first", "stale-while-revalidate"];
// The LiveView socket (websocket and long poll) and Phoenix's own endpoints,
// such as the live reload frame in development.
const ALWAYS_EXCLUDED = ["/live", "/phoenix"];
// `mix phx.digest` writes `name-<32 hex digits of md5>.ext`.
const DIGESTED = /-[0-9a-f]{32}\.[A-Za-z0-9]+$/;
// Answers to a navigation that drop the kept copy of the page.
const DROPPED_PAGE_STATUSES = [401, 403, 404, 410];
// Answers to a navigation that mean the server could not answer now (a proxy
// in front of a restarting app, an overloaded server): the kept copy is
// served instead. A 500 is the page's own error and is passed on.
const UNAVAILABLE_STATUSES = [502, 503, 504];
const TIMED_OUT = Symbol("timed out");

/** The cache names of `version`; the data cache is shared by every version. */
export function cacheNames(version) {
  return {
    static: `${CACHE_PREFIX}:${version}:static`,
    pages: `${CACHE_PREFIX}:${version}:pages`,
    data: `${CACHE_PREFIX}:data`,
  };
}

/** Whether `name` is a cache this worker owns. */
export function isLiveSliceCache(name) {
  return typeof name === "string" && name.startsWith(`${CACHE_PREFIX}:`);
}

/** Whether `name` holds per-user answers (pages and data), as opposed to static files. */
export function isUserCache(name) {
  return isLiveSliceCache(name) && (name.endsWith(":pages") || name === `${CACHE_PREFIX}:data`);
}

/** A new generation: a value no earlier generation had. */
export function newGeneration() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** Whether `pathname` ends in a file name written by `mix phx.digest`. */
export function isDigested(pathname) {
  return DIGESTED.test(pathname);
}

/**
 * Whether `response` may be kept: a complete 200 answer of this origin
 * (`basic`, or `default` for one built by code), not the end of a redirect,
 * and without `Cache-Control: no-store`.
 *
 * Browsers hide `Set-Cookie` from service workers, so a cookie-setting answer
 * cannot be told apart here: what keeps private API answers out of the cache
 * is that only the `data` allow-list is ever cached.
 */
export function isCacheable(response) {
  if (!response || response.status !== 200 || response.redirected) return false;
  if (response.type !== "basic" && response.type !== "default") return false;
  return !/\bno-store\b/i.test(response.headers.get("cache-control") ?? "");
}

/**
 * Whether `response` to a navigation may be kept as a page: cacheable (see
 * `isCacheable`), `text/html`, and not a download (`Content-Disposition:
 * attachment`). A CSV export, a PDF or JSON opened in a tab is passed on and
 * never kept.
 */
export function isPage(response) {
  if (!isCacheable(response)) return false;
  const type = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  return type === "text/html" && !/^\s*attachment\b/i.test(response.headers.get("content-disposition") ?? "");
}

/**
 * Validates the options of `installServiceWorker` and fills in the defaults.
 *
 * @param {{version: string, precache?: string[], pages?: string[], offlinePage?: string,
 *   static?: Array<string|RegExp>, data?: Array<string|RegExp|{match: string|RegExp, strategy?: string}>,
 *   exclude?: Array<string|RegExp>, essential?: Array<string|RegExp>, networkTimeout?: number,
 *   maxPages?: number, maxDataEntries?: number, immediate?: boolean}} options
 *   `essential` lists the patterns of the `precache` URLs that fail the install when they cannot be
 *   fetched (`DEFAULT_ESSENTIAL`, scripts, stylesheets and WebAssembly, by default; `["/"]` for
 *   every URL, `[]` for none); the others are skipped and reported (see "Install reports").
 */
export function defineServiceWorker(options = {}) {
  const {
    version,
    precache = [],
    pages = [],
    offlinePage = null,
    static: staticPatterns = ["/assets/"],
    data = [],
    exclude = [],
    essential = DEFAULT_ESSENTIAL,
    networkTimeout = 3000,
    maxPages = 50,
    maxDataEntries = 200,
    immediate = false,
  } = options;

  if (typeof version !== "string" || version === "") {
    throw new TypeError(
      "live_slice: the service worker needs a version, a non-empty string (LiveSlice.ServiceWorker writes one)",
    );
  }
  if (!Number.isFinite(networkTimeout) || networkTimeout < 0) {
    throw new TypeError("live_slice: networkTimeout must be a number of milliseconds, 0 or more");
  }
  for (const [name, value] of [
    ["maxPages", maxPages],
    ["maxDataEntries", maxDataEntries],
  ]) {
    if (!Number.isInteger(value) || value < 1) throw new TypeError(`live_slice: ${name} must be a positive integer`);
  }
  if (offlinePage !== null && typeof offlinePage !== "string") {
    throw new TypeError("live_slice: offlinePage must be a URL path");
  }

  return {
    version,
    precache: urls("precache", precache),
    pages: urls("pages", pages),
    offlinePage,
    static: patterns("static", staticPatterns),
    data: list("data", data).map(dataRule),
    exclude: patterns("exclude", [...ALWAYS_EXCLUDED, ...list("exclude", exclude)]),
    essential: patterns("essential", essential),
    networkTimeout,
    maxPages,
    maxDataEntries,
    immediate: immediate === true,
    precachePaths: new Set(urls("precache", precache).map((url) => new URL(url, "http://x").pathname)),
  };
}

/**
 * How the worker handles `request`: `{kind: "page"}`, `{kind: "static",
 * digested}`, `{kind: "data", strategy}`, or `null` to let the browser handle
 * it untouched.
 *
 * @param {Request} request
 * @param {object} config the result of `defineServiceWorker`
 * @param {string} origin the worker's origin
 */
export function classify(request, config, origin) {
  if (request.method !== "GET" || request.headers.has("range")) return null;

  const url = new URL(request.url);
  if (url.origin !== origin || config.exclude.some((pattern) => matches(pattern, url))) return null;
  if (request.mode === "navigate") return { kind: "page" };

  const rule = config.data.find(({ match }) => matches(match, url));
  if (rule) return { kind: "data", strategy: rule.strategy };

  if (config.precachePaths.has(url.pathname) || config.static.some((pattern) => matches(pattern, url))) {
    return { kind: "static", digested: isDigested(url.pathname) };
  }
  return null;
}

/**
 * Wires the worker into the service worker global scope `self`: `install`,
 * `activate`, `fetch` and `message`. Requests it does not handle get no
 * `respondWith`, so a fetch listener the app adds afterwards can answer them.
 *
 * @param {ServiceWorkerGlobalScope} self
 * @param {object} options see `defineServiceWorker`
 */
export function installServiceWorker(self, options) {
  const config = defineServiceWorker(options);
  const worker = createWorker(
    {
      caches: self.caches,
      fetch: (request) => self.fetch(request),
      origin: self.location.origin,
      skipWaiting: () => self.skipWaiting(),
      claim: () => self.clients.claim(),
      // Every page of the origin, also one no worker controls yet (a first
      // install happens before any page is controlled).
      windows: () => self.clients.matchAll({ includeUncontrolled: true, type: "window" }),
    },
    config,
  );

  self.addEventListener("install", (event) => event.waitUntil(worker.install()));
  self.addEventListener("activate", (event) => event.waitUntil(worker.activate()));
  self.addEventListener("fetch", (event) => {
    const response = worker.handleFetch(event);
    if (response) event.respondWith(response);
  });
  self.addEventListener("message", (event) => {
    if (event.data?.type === SKIP_WAITING) event.waitUntil(worker.skipWaiting());
  });
}

function createWorker(scope, config) {
  const names = cacheNames(config.version);
  const open = (name) => scope.caches.open(name);
  const generationUrl = absolute(GENERATION_KEY, scope.origin);
  const noGenerationUrl = absolute(NO_GENERATION_KEY, scope.origin);
  const liftedResetUrl = absolute(LIFTED_RESET_KEY, scope.origin);
  const installsUrl = absolute(INSTALLS_KEY, scope.origin);
  const offlineKey = config.offlinePage === null ? null : withoutFragment(absolute(config.offlinePage, scope.origin));

  // Reads never create a cache (`open` would, also one deleted a moment ago).
  // A Cache Storage that fails (a full quota, a private window, a broken
  // profile) holds nothing, so the request goes to the network.
  const match = async (cacheName, key) => {
    try {
      return await scope.caches.match(key, { cacheName, ignoreVary: true });
    } catch {
      return undefined;
    }
  };

  // The token of the last reset (`unregisterServiceWorker({clearCaches:
  // true})` writes the "none" marker first) when no install lifted it since,
  // otherwise null.
  const pendingReset = async () => {
    const [marker, lifted] = await Promise.all([
      scope.caches.match(noGenerationUrl, { cacheName: META_CACHE }),
      scope.caches.match(liftedResetUrl, { cacheName: META_CACHE }),
    ]);
    if (!marker) return null;
    const token = await marker.text();
    return lifted && (await lifted.text()) === token ? null : token;
  };

  // The current generation, or null when there is none: the caches were
  // reset and no install lifted that reset since (this worker keeps nothing
  // until a new install), or no install recorded one. The generation is read
  // only after the marker: an install writes its new generation before it
  // lifts a reset, so a marker read as lifted comes with that generation or
  // a later one, never with the one from before the reset.
  const readGeneration = async () => {
    if ((await pendingReset()) !== null) return null;
    const record = await scope.caches.match(generationUrl, { cacheName: META_CACHE });
    return record ? record.text() : null;
  };

  // Starts a write to `cacheName`, before the request whose answer it keeps
  // goes out: notes the generation and opens the cache. Null when this worker
  // keeps nothing, also when the Cache Storage fails: the request still goes
  // out, and its answer is not kept. See "Generations" above for why the
  // write is safe.
  const begin = async (cacheName) => {
    try {
      const generation = await readGeneration();
      return generation === null ? null : { generation, cache: await open(cacheName) };
    } catch {
      return null;
    }
  };

  // Keeps a copy of `response` if it is cacheable, through `writer` (from
  // `begin`), unless the generation changed since. The copy is taken at once,
  // before the caller hands the response on and its body gets read.
  const keep = (writer, key, response, maxEntries) => {
    if (writer === null || !isCacheable(response)) return Promise.resolve();
    const copy = response.clone();
    return (async () => {
      if ((await readGeneration()) !== writer.generation) return;
      await writer.cache.put(key, copy);
      await trim(writer.cache, maxEntries);
    })();
  };

  // Fetches `request` and keeps its answer: a background refresh.
  const refresh = async (cacheName, key, request, maxEntries) => {
    const writer = await begin(cacheName);
    await keep(writer, key, await scope.fetch(request), maxEntries);
  };

  // Fetches the request of `event`, answers with it and keeps it.
  const fetchAndKeep = async (event, cacheName, key, maxEntries) => {
    const writer = await begin(cacheName);
    const response = await scope.fetch(event.request);
    extend(event, keep(writer, key, response, maxEntries));
    return response;
  };

  // Network first: the network gets `networkTimeout` ms; on failure or
  // timeout the kept copy is served, and so on an answer that `unavailable`
  // says came from a server that could not answer now. The answer is
  // remembered whenever it comes, also after a timeout, so a late answer
  // refreshes the copy.
  const networkFirst = async (event, { cacheName, key, remember, fallback, unavailable = () => false }) => {
    const writer = await begin(cacheName);
    const network = scope.fetch(event.request);
    extend(
      event,
      network.then(
        (response) => remember(writer, response),
        () => {},
      ),
    );

    let answer;
    let failure;
    try {
      answer = await withTimeout(network, config.networkTimeout);
      if (!unavailable(answer)) return answer;
    } catch (error) {
      failure = error;
    }

    const cached = await match(cacheName, key);
    if (cached) return cached;
    if (failure === TIMED_OUT) {
      try {
        answer = await network;
        if (!unavailable(answer)) return answer;
      } catch {
        // fall through to the fallback
      }
    }
    return (await fallback?.()) ?? answer ?? Response.error();
  };

  // A page the server now redirects (to a login page, say), refuses or no
  // longer has is dropped: it may belong to a session that ended, and must
  // not be shown offline. Server errors (5xx) leave the kept copy alone.
  const rememberPage = async (writer, key, response) => {
    if (isPage(response)) return keep(writer, key, response, config.maxPages);
    if (response.type === "opaqueredirect" || response.redirected || DROPPED_PAGE_STATUSES.includes(response.status)) {
      await writer?.cache.delete(key);
    }
  };

  const page = (event) => {
    const key = withoutFragment(event.request.url);
    return networkFirst(event, {
      cacheName: names.pages,
      key,
      remember: (writer, response) => rememberPage(writer, key, response),
      unavailable: (response) => UNAVAILABLE_STATUSES.includes(response.status),
      fallback: () => (offlineKey === null ? undefined : match(names.static, offlineKey)),
    });
  };

  // Cache first; a file without a digest is refreshed in the background.
  const staticFile = async (event, { digested }) => {
    const key = withoutSearch(event.request.url);
    const cached = await match(names.static, key);
    if (cached) {
      if (!digested) extend(event, refresh(names.static, key, event.request, Infinity).catch(() => {}));
      return cached;
    }
    return fetchAndKeep(event, names.static, key, Infinity);
  };

  const data = async (event, { strategy }) => {
    const key = withoutFragment(event.request.url);
    if (strategy === "network-first") {
      return networkFirst(event, {
        cacheName: names.data,
        key,
        remember: (writer, response) => keep(writer, key, response, config.maxDataEntries),
      });
    }

    const cached = await match(names.data, key);
    if (cached) {
      if (strategy === "stale-while-revalidate") {
        extend(event, refresh(names.data, key, event.request, config.maxDataEntries).catch(() => {}));
      }
      return cached;
    }
    return fetchAndKeep(event, names.data, key, config.maxDataEntries);
  };

  const handlers = { page, static: staticFile, data };

  // Fetches `url` and keeps it in `cache` under `key` when `accept` takes the
  // answer. Returns null, or the failure to report (see "Install reports").
  const precacheOne = async (url, { kind, essential, cache, key, request, accept = isCacheable }) => {
    try {
      const response = await scope.fetch(request);
      if (!accept(response)) return { url, kind, essential, ...refusal(response) };
      await cache.put(key, response);
      return null;
    } catch (error) {
      return { url, kind, essential, status: null, error: errorText(error) };
    }
  };

  // The offline page is fetched without cookies, so it holds nothing of the
  // signed-in user, and kept with the static files of this version: neither
  // `maxPages` nor `clearUserCaches()` removes it. Best effort, like `pages`.
  const precacheOfflinePage = (staticCache) =>
    precacheOne(config.offlinePage, {
      kind: "offlinePage",
      essential: false,
      cache: staticCache,
      key: offlineKey,
      request: reload(config.offlinePage, scope.origin, { credentials: "omit" }),
    });

  // Records the outcome of this install in `live_slice:meta`, for
  // `offlineReadiness()`, and posts it to every page of the origin. A Cache
  // Storage or a client that fails does not change the outcome.
  // `rank` is the install's place in the install order (a clock may give two
  // installs the same time, or go back); `offlinePage` is the page kept, or
  // null when it could not be (it is best effort, so it is not required).
  const report = async (ok, failures) => {
    const message = { type: INSTALL_MESSAGE, version: config.version, ok, failures };
    const record = {
      version: config.version,
      ok,
      failures,
      at: Date.now(),
      rank: installRank,
      essential: config.precache.filter((url) => isEssential(url) && !failures.some((f) => f.url === url)),
      offlinePage: failures.some(({ kind }) => kind === "offlinePage") ? null : config.offlinePage,
    };
    try {
      const meta = await open(META_CACHE);
      await meta.put(absolute(INSTALL_REPORT_PREFIX + encodeURIComponent(config.version), scope.origin), json(record));
    } catch {
      // nothing kept: offlineReadiness() then knows nothing of this install
    }
    try {
      for (const client of await scope.windows()) client.postMessage(message);
    } catch {
      // no page to tell
    }
  };

  const isEssential = (url) => config.essential.some((pattern) => matches(pattern, new URL(url, scope.origin)));

  // Records this version as the active one, for `offlineReadiness()`, and
  // drops the install reports of the versions `older` says were installed
  // before it (their caches are gone).
  const recordActive = async (older) => {
    try {
      const meta = await open(META_CACHE);
      await meta.put(absolute(ACTIVE_KEY, scope.origin), text(config.version));
      const prefix = absolute(INSTALL_REPORT_PREFIX, scope.origin);
      for (const request of await meta.keys()) {
        if (!request.url.startsWith(prefix)) continue;
        if (older(decodeURIComponent(request.url.slice(prefix.length)))) await meta.delete(request);
      }
    } catch {
      // offlineReadiness() then cannot tell which version is active
    }
  };

  // The install order of the versions, from `live_slice:meta`: {version:
  // rank}, a higher rank installed later. Read without creating the cache.
  const readInstalls = async () => {
    const record = await scope.caches.match(installsUrl, { cacheName: META_CACHE });
    try {
      return record ? await record.json() : {};
    } catch {
      return {};
    }
  };

  // A new install records a generation if there is none, and a new one
  // after a reset it has not lifted yet, which it then lifts by recording
  // that reset's token, so that a worker registered again keeps answers. The
  // new generation is written before the token: a request that began before
  // the reset then finds another generation than the one it noted, and its
  // answer is not kept. The marker itself is never removed: a reset that
  // lands meanwhile (another tab) writes a new token, which stays in force,
  // whatever order the writes run in; the Cache API has no conditional
  // delete, so removing the marker "if it is still the one read" could
  // remove a newer one. The install also takes the next rank in the install
  // order, before it creates any cache: a version that activates meanwhile
  // then knows these caches are a newer version's. Versions whose caches are
  // gone leave the record. Installs of one registration never run at the
  // same time, so these reads and writes cannot interleave with another
  // install's.
  let installRank = null;
  const recordInstall = async () => {
    const meta = await open(META_CACHE);
    const reset = await pendingReset();
    if (reset !== null || !(await meta.match(generationUrl))) await meta.put(generationUrl, text(newGeneration()));
    if (reset !== null) await meta.put(liftedResetUrl, text(reset));

    const installs = await readInstalls();
    const present = new Set((await scope.caches.keys()).map(versionOf));
    const record = Object.fromEntries(
      Object.entries(installs).filter(([version]) => version !== config.version && present.has(version)),
    );
    record[config.version] = Math.max(0, ...Object.values(installs).filter(Number.isFinite)) + 1;
    installRank = record[config.version];
    const body = JSON.stringify(record);
    await meta.put(installsUrl, new Response(body, { headers: { "content-type": "application/json" } }));
  };

  return {
    handleFetch(event) {
      const route = classify(event.request, config, scope.origin);
      return route ? handlers[route.kind](event, route) : null;
    },

    async install() {
      await recordInstall();
      // The generation is taken once, before anything is fetched, for the
      // pages: they are fetched with the session, so a sign-out at any point
      // of the install (`clearUserCaches()` changes the generation) keeps
      // none of them.
      const pages = await begin(names.pages);
      const staticCache = await open(names.static);
      // Every file is tried, so the report names every one that failed.
      const failures = (
        await Promise.all(
          config.precache.map((url) =>
            precacheOne(url, {
              kind: "static",
              essential: isEssential(url),
              cache: staticCache,
              key: withoutSearch(absolute(url, scope.origin)),
              request: reload(url, scope.origin),
            }),
          ),
        )
      ).filter(Boolean);

      if (failures.some(({ essential }) => essential)) {
        await report(false, failures);
        const message = `live_slice: the service worker ${config.version} could not install: ${describeInstallFailures(failures)}`;
        console.error(message);
        throw new Error(message);
      }

      if (config.offlinePage !== null) failures.push(await precacheOfflinePage(staticCache));

      // The pages are the user's: fetched with the session, kept in the pages
      // cache, which a sign-out clears. A redirect is not followed: a visitor
      // who is not signed in is sent to the sign-in page, whose answer would
      // not be kept anyway, and fetching it could replace the session cookie
      // of the page that is open.
      const pageFailures = await Promise.all(
        config.pages.map((url) =>
          precacheOne(url, {
            kind: "page",
            essential: false,
            cache: { put: (key, response) => keep(pages, key, response, config.maxPages) },
            key: withoutFragment(absolute(url, scope.origin)),
            request: reload(url, scope.origin, { redirect: "manual" }),
            accept: isPage,
          }),
        ),
      );
      const skipped = [...failures, ...pageFailures].filter(Boolean);
      const warned = failuresToWarnAbout(skipped);
      if (warned.length > 0) {
        console.warn(`live_slice: the service worker ${config.version} installed without ${describeInstallFailures(warned)}`);
      }
      await report(true, skipped);

      if (config.immediate) await scope.skipWaiting();
    },

    // Deletes the static and pages caches of the versions installed before
    // this one, and of versions without a rank (from before ranks existed).
    // Those of a version that began installing after this one are its own: it
    // may still be installing, and deletes these in turn when it activates.
    // Versions are opaque strings, so the order comes from the install ranks.
    // The caches are listed before the ranks are read: a newer version creates
    // its caches only after writing its rank, so each listed cache has its
    // rank in what is read next.
    async activate() {
      const cacheList = await scope.caches.keys();
      const installs = await readInstalls();
      const rank = (version) => (Number.isFinite(installs[version]) ? installs[version] : -Infinity);
      const mine = Number.isFinite(installs[config.version]) ? installs[config.version] : Infinity;
      const older = (version) => version !== null && version !== config.version && rank(version) < mine;
      const stale = cacheList.filter((name) => older(versionOf(name)));
      await Promise.all(stale.map((name) => scope.caches.delete(name)));
      await recordActive(older);
      await scope.claim();
    },

    skipWaiting: () => scope.skipWaiting(),
  };
}

// Deletes the oldest entries beyond `maxEntries`. The Cache API lists keys in
// insertion order, and a put moves its key to the end.
async function trim(cache, maxEntries) {
  if (!Number.isFinite(maxEntries)) return;
  const keys = await cache.keys();
  for (const key of keys.slice(0, Math.max(0, keys.length - maxEntries))) await cache.delete(key);
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(TIMED_OUT), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// waitUntil throws once the event has nothing left to wait for; the work then
// simply runs without extending the worker's lifetime.
function extend(event, promise) {
  try {
    event.waitUntil(promise);
  } catch {
    // too late to extend
  }
}

// A request that skips the HTTP cache, so precaching stores what the server
// serves now. `credentials: "omit"` sends it without the session cookie;
// `redirect: "manual"` does not follow a redirect, whose answer is then an
// opaque redirect (never kept).
function reload(url, origin, { credentials = "same-origin", redirect = "follow" } = {}) {
  return new Request(absolute(url, origin), { cache: "reload", credentials, redirect });
}

function text(body) {
  return new Response(body, { headers: { "content-type": "text/plain" } });
}

function json(value) {
  return new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
}

// Why an answer was not kept, for an install report: its status, and what
// else was wrong with a 200 (see `isCacheable` and `isPage`). A redirect that
// was not followed hides its status (the answer says 0), so it has none.
function refusal(response) {
  const { status } = response;
  if (response.type === "opaqueredirect") return { status: null, error: "redirected" };
  if (response.redirected) return { status, error: "redirected" };
  if (status !== 200) return { status };
  if (response.type !== "basic" && response.type !== "default") return { status, error: `a ${response.type} response` };
  if (/\bno-store\b/i.test(response.headers.get("cache-control") ?? "")) {
    return { status, error: "Cache-Control: no-store" };
  }
  if (/^\s*attachment\b/i.test(response.headers.get("content-disposition") ?? "")) return { status, error: "a download" };
  return { status, error: `not an HTML page (${response.headers.get("content-type") ?? "no content type"})` };
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The failures of an install report as text, for a log line:
 * `"/favicon-….ico (HTTP 404), /assets/js/app.js (Failed to fetch)"`.
 */
export function describeInstallFailures(failures) {
  return failures
    .map(({ url, status, error }) => {
      if (status === null || status === undefined) return `${url} (${error ?? "failed"})`;
      return `${url} (HTTP ${status}${error ? `, ${error}` : ""})`;
    })
    .join(", ");
}

/**
 * The failures of an install report that are worth a warning: all but the
 * `pages` skipped because the server redirected them, which is what a visitor
 * who is not signed in gets (see "Install reports").
 */
export function failuresToWarnAbout(failures) {
  return failures.filter(({ kind, error }) => !(kind === "page" && error === "redirected"));
}

function absolute(url, origin) {
  return new URL(url, origin).href;
}

// The version in the name of a static or pages cache, or null for any other
// cache (the data cache, the records, caches of other code).
function versionOf(name) {
  const prefix = `${CACHE_PREFIX}:`;
  if (typeof name !== "string" || !name.startsWith(prefix)) return null;
  const match = /^(.+):(?:static|pages)$/.exec(name.slice(prefix.length));
  return match ? match[1] : null;
}

function withoutFragment(url) {
  const parsed = new URL(url);
  parsed.hash = "";
  return parsed.href;
}

function withoutSearch(url) {
  const parsed = new URL(url);
  parsed.hash = "";
  parsed.search = "";
  return parsed.href;
}

function matches(pattern, url) {
  if (pattern instanceof RegExp) {
    pattern.lastIndex = 0;
    return pattern.test(url.pathname + url.search);
  }
  const prefix = pattern.endsWith("/") ? pattern : `${pattern}/`;
  return url.pathname === pattern || url.pathname.startsWith(prefix);
}

function list(name, value) {
  if (!Array.isArray(value)) throw new TypeError(`live_slice: ${name} must be an array`);
  return value;
}

function urls(name, value) {
  for (const url of list(name, value)) {
    if (typeof url !== "string" || url === "") throw new TypeError(`live_slice: ${name} must list URL paths`);
  }
  return value;
}

function patterns(name, value) {
  for (const pattern of list(name, value)) checkPattern(name, pattern);
  return value;
}

function checkPattern(name, pattern) {
  if (!(pattern instanceof RegExp) && !(typeof pattern === "string" && pattern.startsWith("/"))) {
    throw new TypeError(`live_slice: each ${name} pattern must be a RegExp or a path starting with "/"`);
  }
}

function dataRule(rule) {
  const { match, strategy = "network-first" } =
    typeof rule === "string" || rule instanceof RegExp ? { match: rule } : (rule ?? {});
  checkPattern("data", match);
  if (!STRATEGIES.includes(strategy)) {
    throw new TypeError(`live_slice: unknown data strategy "${strategy}"; use one of ${STRATEGIES.join(", ")}`);
  }
  return { match, strategy };
}
