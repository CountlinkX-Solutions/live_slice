import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  GENERATION_KEY,
  META_CACHE,
  cacheNames,
  classify,
  defineServiceWorker,
  installServiceWorker,
  isCacheable,
  isDigested,
} from "../js/live_slice/sw.js";
import {
  clearUserCaches,
  offlineReadiness,
  registerServiceWorker,
  unregisterServiceWorker,
} from "../js/live_slice/offline.js";
import {
  FakeRegistration,
  FakeWorker,
  ORIGIN,
  createServiceWorkerContainer,
  createWorkerScope,
  extendableEvent,
  fakeWindowClient,
  fetchEvent,
  html,
  settle,
  withResponseProperties,
} from "./support/fake_service_worker.js";

const VERSION = "v1";
const names = cacheNames(VERSION);

// Wires the worker into a fake scope; `respond` answers its fetches. `caches`
// shares the Cache storage of another scope: a restarted worker, or another
// version of the same origin.
function worker(config = {}, respond, { caches, windows } = {}) {
  const scope = createWorkerScope({ respond, windows });
  if (caches) scope.caches = caches;
  installServiceWorker(scope, { version: VERSION, ...config });
  return scope;
}

// The same, once installed. As in a browser, a worker handles requests only
// after its install, which records the generation it keeps answers under.
async function installed(config, respond, options) {
  const scope = worker(config, respond, options);
  await install(scope);
  return scope;
}

// Dispatches a fetch event; returns the response, or null when the worker
// let the browser handle the request.
async function request(scope, url, options) {
  const event = scope.dispatch("fetch", fetchEvent(url, options));
  if (event.response === null) return { event, response: null };
  const response = await event.response;
  await event.done();
  return { event, response };
}

const navigate = (scope, url) => request(scope, url, { mode: "navigate" });

async function install(scope) {
  const event = scope.dispatch("install", extendableEvent());
  await event.done();
}

async function activate(scope) {
  const event = scope.dispatch("activate", extendableEvent());
  await event.done();
}

const config = (overrides = {}) => defineServiceWorker({ version: VERSION, ...overrides });
const classifyUrl = (url, overrides, options) => classify(fetchEvent(url, options).request, config(overrides), ORIGIN);

describe("classify", () => {
  test("same-origin GET navigations are pages", () => {
    assert.deepEqual(classifyUrl("/tasks?filter=open", {}, { mode: "navigate" }), { kind: "page" });
  });

  test("files under /assets/ and precached URLs are static; digested names are recognized", () => {
    assert.deepEqual(classifyUrl("/assets/js/app.js"), { kind: "static", digested: false });
    assert.deepEqual(classifyUrl(`/assets/js/app-${"a1".repeat(16)}.js?vsn=d`), { kind: "static", digested: true });
    assert.deepEqual(classifyUrl("/favicon.ico", { precache: ["/favicon.ico"] }), { kind: "static", digested: false });
    assert.equal(classifyUrl("/favicon.ico"), null);
  });

  test("only listed data URLs are cached, with their strategy (network-first by default)", () => {
    const data = [/^\/api\/logs\?/, { match: "/api/tiles", strategy: "cache-first" }];

    assert.deepEqual(classifyUrl("/api/logs?page=2", { data }), { kind: "data", strategy: "network-first" });
    assert.deepEqual(classifyUrl("/api/tiles/3/4/2?v=1", { data }), { kind: "data", strategy: "cache-first" });
    assert.equal(classifyUrl("/api/tilesets", { data }), null);
    assert.equal(classifyUrl("/api/features", { data }), null);
  });

  test("everything else passes through: other methods, other origins, sockets, ranges, exclusions", () => {
    const data = ["/api"];

    assert.equal(classifyUrl("/api/logs", { data }, { method: "POST" }), null);
    assert.equal(classifyUrl("/tasks", {}, { mode: "navigate", method: "POST" }), null);
    assert.equal(classifyUrl("https://tiles.example/style.json", { data: [/style/] }), null);
    assert.equal(classifyUrl("https://other.example/tasks", {}, { mode: "navigate" }), null);
    assert.equal(classifyUrl("/live/longpoll?vsn=2.0.0", { data: [/./] }), null);
    assert.equal(classifyUrl("/phoenix/live_reload/frame", {}, { mode: "navigate" }), null);
    assert.equal(classifyUrl("/assets/video.mp4", {}, { headers: { range: "bytes=0-99" } }), null);
    assert.equal(classifyUrl("/users/log-out", { exclude: ["/users/log-out"] }, { mode: "navigate" }), null);
    // A string pattern covers its path and what is below it, not other names.
    assert.deepEqual(classifyUrl("/lively", {}, { mode: "navigate" }), { kind: "page" });
  });
});

describe("isCacheable and isDigested", () => {
  test("only complete, same-origin 200 answers that allow storing are cacheable", () => {
    assert.equal(isCacheable(html("ok")), true);
    assert.equal(isCacheable(html("missing", { status: 404 })), false);
    assert.equal(isCacheable(new Response("part", { status: 206 })), false);
    assert.equal(isCacheable(html("ok", { headers: { "cache-control": "private, no-store" } })), false);
    assert.equal(isCacheable(withResponseProperties(html("login page"), { redirected: true })), false);
    assert.equal(isCacheable(withResponseProperties(new Response(null), { type: "opaqueredirect" })), false);
    assert.equal(isCacheable(withResponseProperties(new Response(null), { type: "opaque" })), false);
    assert.equal(isCacheable(withResponseProperties(html("ok"), { type: "cors" })), false);
    assert.equal(isCacheable(withResponseProperties(html("ok"), { type: "basic" })), true);
  });

  test("isDigested recognizes the names mix phx.digest writes", () => {
    assert.equal(isDigested(`/assets/css/app-${"0123456789abcdef".repeat(2)}.css`), true);
    assert.equal(isDigested("/assets/css/app.css"), false);
    assert.equal(isDigested("/assets/css/app-1234.css"), false);
  });
});

describe("defineServiceWorker", () => {
  test("needs a version and valid options", () => {
    assert.throws(() => defineServiceWorker({}), /version/);
    assert.throws(() => defineServiceWorker({ version: "" }), /version/);
    assert.throws(() => defineServiceWorker({ version: "1", data: [{ match: "/api", strategy: "fastest" }] }), /strategy/);
    assert.throws(() => defineServiceWorker({ version: "1", data: [42] }), /pattern/);
    assert.throws(() => defineServiceWorker({ version: "1", networkTimeout: -1 }), /networkTimeout/);
    assert.throws(() => defineServiceWorker({ version: "1", maxPages: 0 }), /maxPages/);
  });

  test("cacheNames are versioned, except the data cache", () => {
    assert.deepEqual(cacheNames("abc"), {
      static: "live_slice:abc:static",
      pages: "live_slice:abc:pages",
      data: "live_slice:data",
    });
  });
});

describe("install and activate", () => {
  test("install precaches the static list, bypassing the HTTP cache, and keeps waiting by default", async () => {
    const scope = worker({ precache: ["/assets/js/app.js", "/favicon.ico"] }, (req) => new Response(`body of ${new URL(req.url).pathname}`));

    await install(scope);

    const cache = scope.caches.get(names.static);
    assert.deepEqual(cache.urls(), [`${ORIGIN}/assets/js/app.js`, `${ORIGIN}/favicon.ico`]);
    assert.equal(await cache.text("/favicon.ico"), "body of /favicon.ico");
    assert.deepEqual(
      scope.fetched.map((req) => req.cache),
      ["reload", "reload"],
    );
    assert.equal(scope.skippedWaiting, 0);
  });

  test("a static file that cannot be precached fails the install", async () => {
    const scope = worker({ precache: ["/assets/js/app.js", "/assets/gone.js"] }, (req) =>
      req.url.endsWith("gone.js") ? new Response("", { status: 404 }) : new Response("ok"),
    );

    await assert.rejects(install(scope), /\/assets\/gone\.js/);
  });

  test("essential must list patterns", () => {
    assert.throws(() => defineServiceWorker({ version: "1", essential: "all" }), /essential/);
    assert.throws(() => defineServiceWorker({ version: "1", essential: [42] }), /essential/);
  });

  test("pages are precached when they answer, and skipped otherwise", async (t) => {
    t.mock.method(console, "warn", () => {});
    const scope = worker({ pages: ["/tasks", "/admin", "/down"] }, (req) => {
      if (req.url.endsWith("/admin")) return withResponseProperties(html("login"), { redirected: true });
      if (req.url.endsWith("/down")) throw new TypeError("network error");
      return html("tasks page");
    });

    await install(scope);

    assert.deepEqual(scope.caches.get(names.pages).urls(), [`${ORIGIN}/tasks`]);
  });

  // A server where nobody is signed in: `/admin` redirects to the sign-in
  // page, which a request that follows redirects then fetches as well. Other
  // paths answer with the status (or throw the error) given in `failing`, or
  // with a page.
  const signedOut = (failing = {}) => (req) => {
    const path = new URL(req.url).pathname;
    if (failing[path] instanceof Error) throw failing[path];
    if (failing[path]) return html("refused", { status: failing[path] });
    if (path !== "/admin") return html(`page ${path}`);
    if (req.redirect === "manual") return withResponseProperties(new Response(null), { type: "opaqueredirect", status: 0 });
    return withResponseProperties(html("sign-in page"), { redirected: true });
  };

  test("a page the server redirects is not followed, not kept, and reported as redirected without a warning", async (t) => {
    const warnings = [];
    t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
    const page = fakeWindowClient();
    const scope = worker({ pages: ["/tasks", "/admin"] }, signedOut(), { windows: [page] });

    await install(scope);

    assert.deepEqual(scope.caches.get(names.pages).urls(), [`${ORIGIN}/tasks`]);
    assert.equal(page.messages[0].ok, true);
    assert.deepEqual(page.messages[0].failures, [
      { url: "/admin", kind: "page", essential: false, status: null, error: "redirected" },
    ]);
    assert.deepEqual(warnings, []);
  });

  test("pages refused or unreachable are still warned about, and a redirected one is left out of the warning", async (t) => {
    const warnings = [];
    t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
    const page = fakeWindowClient();
    const scope = worker(
      { pages: ["/admin", "/secret", "/down"] },
      signedOut({ "/secret": 403, "/down": new TypeError("network error") }),
      { windows: [page] },
    );

    await install(scope);

    assert.deepEqual(page.messages[0].failures, [
      { url: "/admin", kind: "page", essential: false, status: null, error: "redirected" },
      { url: "/secret", kind: "page", essential: false, status: 403 },
      { url: "/down", kind: "page", essential: false, status: null, error: "network error" },
    ]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /installed without \/secret \(HTTP 403\), \/down \(network error\)$/);
  });

  test("immediate takes over at once", async () => {
    const scope = worker({ immediate: true });
    await install(scope);
    assert.equal(scope.skippedWaiting, 1);
  });

  test("activate deletes the caches of other versions, keeps the data cache, its records and foreign caches, and claims", async () => {
    const scope = worker();
    for (const name of ["live_slice:v0:static", "live_slice:v0:pages", names.static, names.data, META_CACHE, "other-app"]) {
      await scope.caches.open(name);
    }

    await activate(scope);

    assert.deepEqual((await scope.caches.keys()).sort(), [names.data, names.static, META_CACHE, "other-app"].sort());
    assert.equal(scope.claimed, 1);
  });

  test("activate leaves the caches of a version that began installing after it, which deletes the older ones in turn", async () => {
    const v2 = await installed({ version: "v2", precache: ["/assets/app.js"] }, () => new Response("app v2"));
    let release;
    const v3 = worker(
      { version: "v3", precache: ["/assets/app.js"] },
      () => new Promise((resolve) => (release = () => resolve(new Response("app v3")))),
      { caches: v2.caches },
    );
    const installing = v3.dispatch("install", extendableEvent());
    await settle();

    // The page lets v2 take over while v3 is still installing.
    await activate(v2);
    release();
    await installing.done();
    assert.equal(await v2.caches.get("live_slice:v3:static")?.text("/assets/app.js"), "app v3");

    await activate(v3);
    const versioned = (await v2.caches.keys()).filter((name) => /^live_slice:v\d:/.test(name)).sort();
    assert.deepEqual(versioned, ["live_slice:v3:pages", "live_slice:v3:static"]);
  });

  test("a skip-waiting message makes the waiting worker take over", async () => {
    const scope = worker();
    const event = scope.dispatch("message", extendableEvent({ data: { type: "live_slice:skip-waiting" } }));
    await event.done();
    scope.dispatch("message", extendableEvent({ data: "something else" }));

    assert.equal(scope.skippedWaiting, 1);
  });
});

describe("install reports", () => {
  const DIGESTED_FAVICON = `/favicon-${"0a".repeat(16)}.ico`;
  // Answers each path with the status (or throws the error) given for it in
  // `failing`, and with its own body otherwise.
  const answer = (failing) => (req) => {
    const path = new URL(req.url).pathname;
    if (failing[path] instanceof Error) throw failing[path];
    if (failing[path]) return new Response("", { status: failing[path] });
    return req.mode === "navigate" || path.endsWith(".html") || !path.includes(".")
      ? html(`page ${path}`)
      : new Response(`body of ${path}`);
  };

  test("a file other than a script or a stylesheet that cannot be precached is skipped and reported", async (t) => {
    const warnings = [];
    t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
    const page = fakeWindowClient();
    const scope = worker(
      { precache: ["/assets/js/app.js", DIGESTED_FAVICON, "/images/logo.svg"] },
      answer({ [DIGESTED_FAVICON]: 404 }),
      { windows: [page] },
    );

    await install(scope);

    assert.deepEqual(scope.caches.get(names.static).urls(), [`${ORIGIN}/assets/js/app.js`, `${ORIGIN}/images/logo.svg`]);
    assert.deepEqual(page.messages, [
      {
        type: "live_slice:install",
        version: VERSION,
        ok: true,
        failures: [{ url: DIGESTED_FAVICON, kind: "static", essential: false, status: 404 }],
      },
    ]);
    assert.match(warnings.join("\n"), /favicon-0a0a.*\.ico \(HTTP 404\)/);
  });

  test("a script or a stylesheet that cannot be precached fails the install, which names every failing URL", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args.join(" ")));
    const pages = [fakeWindowClient(`${ORIGIN}/tasks`), fakeWindowClient(`${ORIGIN}/notes`)];
    const scope = worker(
      {
        precache: ["/assets/js/app.js", "/assets/css/app.css", DIGESTED_FAVICON, "/assets/js/ok.js"],
        pages: ["/tasks"],
        offlinePage: "/offline.html",
      },
      answer({
        "/assets/js/app.js": 404,
        "/assets/css/app.css": new TypeError("Failed to fetch"),
        [DIGESTED_FAVICON]: 404,
      }),
      { windows: pages },
    );

    await assert.rejects(install(scope), (error) => {
      assert.match(error.message, /\/assets\/js\/app\.js \(HTTP 404\)/);
      assert.match(error.message, /\/assets\/css\/app\.css \(Failed to fetch\)/);
      return true;
    });

    const failures = [
      { url: "/assets/js/app.js", kind: "static", essential: true, status: 404 },
      { url: "/assets/css/app.css", kind: "static", essential: true, status: null, error: "Failed to fetch" },
      { url: DIGESTED_FAVICON, kind: "static", essential: false, status: 404 },
    ];
    for (const page of pages) {
      assert.deepEqual(page.messages, [{ type: "live_slice:install", version: VERSION, ok: false, failures }]);
    }
    // A failed install keeps nothing more: no page, no offline page.
    assert.equal(scope.fetched.some((req) => /\/(tasks|offline\.html)$/.test(req.url)), false);
    assert.match(errors.join("\n"), /could not install.*\/assets\/js\/app\.js \(HTTP 404\)/s);
  });

  test("essential decides which files fail the install: every one with [\"/\"], none with []", async (t) => {
    t.mock.method(console, "warn", () => {});
    t.mock.method(console, "error", () => {});

    const strict = worker({ precache: [DIGESTED_FAVICON], essential: ["/"] }, answer({ [DIGESTED_FAVICON]: 404 }));
    await assert.rejects(install(strict), /favicon/);

    const lenient = worker({ precache: ["/assets/js/app.js"], essential: [] }, answer({ "/assets/js/app.js": 500 }));
    await install(lenient);
    assert.deepEqual(lenient.caches.get(names.static).urls(), []);
  });

  test("the offline page and pages that cannot be kept are reported, and never fail the install", async (t) => {
    t.mock.method(console, "warn", () => {});
    const page = fakeWindowClient();
    const scope = worker(
      { pages: ["/tasks", "/admin"], offlinePage: "/offline.html" },
      answer({ "/offline.html": 404, "/admin": 403 }),
      { windows: [page] },
    );

    await install(scope);

    assert.deepEqual(page.messages[0].failures, [
      { url: "/offline.html", kind: "offlinePage", essential: false, status: 404 },
      { url: "/admin", kind: "page", essential: false, status: 403 },
    ]);
    assert.equal(page.messages[0].ok, true);
  });
});

describe("offlineReadiness", () => {
  const PAGE = `${ORIGIN}/tasks`;
  // A page at /tasks whose origin has the caches of `scope` and the given
  // registrations.
  const pageOf = (scope, registrations = []) => ({
    navigator: { serviceWorker: createServiceWorkerContainer({ registrations }) },
    caches: scope.caches,
    window: { location: new URL(PAGE) },
  });
  const activeRegistration = () =>
    new FakeRegistration(`${ORIGIN}/`, { active: new FakeWorker(`${ORIGIN}/sw.js`, "activated") });
  const site = (req) => {
    const path = new URL(req.url).pathname;
    if (path === "/assets/js/gone.js") return new Response("", { status: 404 });
    return path.startsWith("/assets/") ? new Response(`body of ${path}`) : html(`page ${path}`);
  };

  test("is not ready where service workers or the Cache API are missing", async () => {
    assert.deepEqual(await offlineReadiness({ navigator: {}, caches: undefined, window: {} }), {
      ready: false,
      reason: "unsupported",
      version: null,
      missing: [],
      failures: [],
    });
  });

  test("is not ready while no worker is registered, or one is still installing", async () => {
    const scope = worker({}, site);

    assert.equal((await offlineReadiness(pageOf(scope))).reason, "not_registered");

    const installing = new FakeRegistration(`${ORIGIN}/`, { installing: new FakeWorker(`${ORIGIN}/sw.js`) });
    assert.equal((await offlineReadiness(pageOf(scope, [installing]))).reason, "installing");
  });

  test("is ready once the active version's scripts and styles and the page are kept", async () => {
    const scope = worker({ precache: ["/assets/js/app.js", "/assets/css/app.css"], pages: ["/tasks"] }, site);
    await install(scope);
    await activate(scope);

    assert.deepEqual(await offlineReadiness(pageOf(scope, [activeRegistration()])), {
      ready: true,
      reason: null,
      version: VERSION,
      missing: [],
      failures: [],
    });
  });

  test("reflects the caches: a file the browser evicted or a page not kept makes it not ready", async () => {
    const scope = worker({ precache: ["/assets/js/app.js", "/assets/css/app.css"], pages: ["/tasks"] }, site);
    await install(scope);
    await activate(scope);
    const page = pageOf(scope, [activeRegistration()]);

    assert.deepEqual(await offlineReadiness({ ...page, pages: ["/tasks", "/notes"] }), {
      ready: false,
      reason: "missing_pages",
      version: VERSION,
      missing: ["/notes"],
      failures: [],
    });

    await scope.caches.get(names.static).delete(`${ORIGIN}/assets/css/app.css`);
    const evicted = await offlineReadiness(page);
    assert.equal(evicted.ready, false);
    assert.equal(evicted.reason, "missing_files");
    assert.deepEqual(evicted.missing, ["/assets/css/app.css"]);
  });

  test("reports a failed first install with its failures", async (t) => {
    t.mock.method(console, "error", () => {});
    const scope = worker({ precache: ["/assets/js/gone.js"] }, site);
    await assert.rejects(install(scope));

    // The browser drops a registration whose first install failed.
    const readiness = await offlineReadiness(pageOf(scope));
    assert.equal(readiness.ready, false);
    assert.equal(readiness.reason, "install_failed");
    assert.equal(readiness.version, VERSION);
    assert.deepEqual(readiness.failures, [{ url: "/assets/js/gone.js", kind: "static", essential: true, status: 404 }]);
  });

  test("an update that failed leaves the active version ready, and reports its failures", async (t) => {
    t.mock.method(console, "error", () => {});
    const v1 = worker({ precache: ["/assets/js/app.js"], pages: ["/tasks"] }, site);
    await install(v1);
    await activate(v1);
    const v2 = worker({ version: "v2", precache: ["/assets/js/gone.js"] }, site, { caches: v1.caches });
    await assert.rejects(install(v2));

    const readiness = await offlineReadiness(pageOf(v1, [activeRegistration()]));
    assert.equal(readiness.ready, true);
    assert.equal(readiness.version, VERSION);
    assert.deepEqual(readiness.failures.map(({ url }) => url), ["/assets/js/gone.js"]);
  });

  for (const [label, clock] of [
    ["in the same millisecond", [1000, 1000]],
    ["after the clock moved back", [5000, 4000]],
  ]) {
    test(`an update that failed ${label} as the active version installed is still reported`, async (t) => {
      t.mock.method(console, "error", () => {});
      const times = [...clock];
      t.mock.method(Date, "now", () => (times.length > 1 ? times.shift() : times[0]));
      const v1 = worker({ precache: ["/assets/js/app.js"], pages: ["/tasks"] }, site);
      await install(v1);
      await activate(v1);
      const v2 = worker({ version: "v2", precache: ["/assets/js/gone.js"] }, site, { caches: v1.caches });
      await assert.rejects(install(v2));

      const readiness = await offlineReadiness(pageOf(v1, [activeRegistration()]));
      assert.equal(readiness.ready, true);
      assert.deepEqual(readiness.failures.map(({ url }) => url), ["/assets/js/gone.js"]);
    });
  }

  test("unregisterServiceWorker({clearCaches: true}) forgets the install reports of the workers it removed", async (t) => {
    t.mock.method(console, "error", () => {});
    const scope = worker({ precache: ["/assets/js/gone.js"] }, site);
    await assert.rejects(install(scope));
    assert.equal((await offlineReadiness(pageOf(scope))).reason, "install_failed");

    await unregisterServiceWorker({ clearCaches: true, ...pageOf(scope) });

    assert.equal((await offlineReadiness(pageOf(scope))).reason, "not_registered");
  });

  test("an offline page the server refused (best effort) does not make the version not ready", async (t) => {
    t.mock.method(console, "warn", () => {});
    const respond = (req) => (new URL(req.url).pathname === "/offline.html" ? new Response("", { status: 404 }) : site(req));
    const scope = worker({ precache: ["/assets/js/app.js"], pages: ["/tasks"], offlinePage: "/offline.html" }, respond);
    await install(scope);
    await activate(scope);

    const readiness = await offlineReadiness(pageOf(scope, [activeRegistration()]));
    assert.equal(readiness.ready, true, JSON.stringify(readiness));
  });

  test("an offline page with a query string is found where the worker keeps it", async () => {
    const scope = worker({ precache: ["/assets/js/app.js"], pages: ["/tasks"], offlinePage: "/offline?lang=en" }, site);
    await install(scope);
    await activate(scope);

    const page = pageOf(scope, [activeRegistration()]);
    assert.equal((await offlineReadiness(page)).ready, true);

    // Evicted, it is missing.
    for (const key of await scope.caches.get(names.static).keys()) {
      if (new URL(key.url).pathname === "/offline") await scope.caches.get(names.static).delete(key);
    }
    const evicted = await offlineReadiness(page);
    assert.equal(evicted.reason, "missing_files");
    assert.deepEqual(evicted.missing, ["/offline?lang=en"]);
  });
});

describe("pages (network-first)", () => {
  test("a navigation goes to the network and the answer is kept for later", async () => {
    const scope = await installed({}, () => html("fresh tasks"));

    const { response } = await navigate(scope, "/tasks");

    assert.equal(await response.text(), "fresh tasks");
    assert.equal(await scope.caches.get(names.pages).text("/tasks"), "fresh tasks");
  });

  test("without a network, the kept copy of the same URL is served", async () => {
    let online = true;
    const scope = await installed({}, (req) => {
      if (!online) throw new TypeError("Failed to fetch");
      return html(`page ${new URL(req.url).pathname}`);
    });
    await navigate(scope, "/tasks");
    await navigate(scope, "/logs");

    online = false;
    const { response } = await navigate(scope, "/tasks");

    assert.equal(await response.text(), "page /tasks");
  });

  test("a redirect or a refusal is passed on and never kept as the page", async () => {
    const answers = [
      withResponseProperties(new Response(null), { type: "opaqueredirect", status: 0 }),
      html("server error", { status: 500 }),
      html("secret", { headers: { "cache-control": "no-store" } }),
    ];
    const scope = await installed({}, () => answers.shift());

    for (let i = 0; i < 3; i++) await navigate(scope, "/tasks");

    assert.equal(scope.caches.get(names.pages)?.urls().length ?? 0, 0);
  });

  test("a kept page the server now redirects or refuses is dropped, so it is not shown offline", async () => {
    const answers = {
      "/a": withResponseProperties(new Response(null), { type: "opaqueredirect", status: 0 }),
      "/b": withResponseProperties(html("login page"), { redirected: true }),
      "/c": html("sign in first", { status: 401 }),
      "/d": html("forbidden", { status: 403 }),
      "/e": html("gone", { status: 404 }),
      "/f": html("server trouble", { status: 500 }),
    };
    let phase = "online";
    const scope = await installed({}, (req) => {
      const path = new URL(req.url).pathname;
      if (phase === "online") return html(`kept ${path}`);
      if (phase === "changed") return answers[path];
      throw new TypeError("Failed to fetch");
    });
    const paths = Object.keys(answers);
    for (const path of paths) await navigate(scope, path);

    phase = "changed";
    for (const path of paths) await navigate(scope, path);
    phase = "offline";
    const offline = [];
    for (const path of paths) offline.push((await navigate(scope, path)).response);

    assert.deepEqual(
      offline.map((response) => response.type),
      ["error", "error", "error", "error", "error", "default"],
    );
    assert.equal(await offline[5].text(), "kept /f");
  });

  test("without a network or a copy, the offline page is served, or else a network error", async () => {
    const scope = worker({ offlinePage: "/offline.html" }, (req) => {
      if (req.url.endsWith("/offline.html")) return html("you are offline");
      throw new TypeError("Failed to fetch");
    });
    await install(scope);

    const { response } = await navigate(scope, "/never-visited");
    assert.equal(await response.text(), "you are offline");

    const bare = worker({}, () => {
      throw new TypeError("Failed to fetch");
    });
    const { response: error } = await navigate(bare, "/never-visited");
    assert.equal(error.type, "error");
  });

  test("only HTML answers are kept as pages, not downloads or other documents opened in a tab", async (t) => {
    t.mock.method(console, "warn", () => {});
    const answers = {
      "/export.csv": () => new Response("id,amount", { headers: { "content-type": "text/csv", "content-disposition": "attachment" } }),
      "/report": () => html("report", { headers: { "content-disposition": `attachment; filename="report.html"` } }),
      "/me.json": () => Response.json({ name: "A" }),
      "/paper.pdf": () => new Response("%PDF", { headers: { "content-type": "application/pdf" } }),
      "/tasks": () => html("tasks", { headers: { "content-type": "Text/HTML; charset=utf-8" } }),
      "/inline": () => html("inline", { headers: { "content-disposition": "inline" } }),
    };
    const respond = (req) => answers[new URL(req.url).pathname]();
    const scope = await installed({}, respond);

    for (const path of Object.keys(answers)) await navigate(scope, path);
    const precached = await installed({ pages: ["/me.json", "/tasks"] }, respond);

    assert.deepEqual(scope.caches.get(names.pages).urls(), [`${ORIGIN}/tasks`, `${ORIGIN}/inline`]);
    assert.deepEqual(precached.caches.get(names.pages).urls(), [`${ORIGIN}/tasks`]);
  });

  test("a navigation answered 502, 503 or 504 gets the kept copy, then the offline page, then that answer", async () => {
    let status = 200;
    const scope = await installed({ offlinePage: "/offline" }, (req) => {
      if (req.url.endsWith("/offline")) return html("you are offline");
      return status === 200 ? html(`kept ${new URL(req.url).pathname}`) : html(`proxy says ${status}`, { status });
    });
    await navigate(scope, "/tasks");

    for (const code of [502, 503, 504]) {
      status = code;
      assert.equal(await (await navigate(scope, "/tasks")).response.text(), "kept /tasks", `${code}, kept copy`);
      assert.equal(await (await navigate(scope, "/new")).response.text(), "you are offline", `${code}, offline page`);
    }

    const bare = await installed({}, () => html("proxy says 503", { status: 503 }));
    const { response } = await navigate(bare, "/tasks");
    assert.equal(response.status, 503);
    assert.equal(await response.text(), "proxy says 503");
  });

  test("a 500 is the page's own error: it is passed on, and the kept copy stays", async () => {
    let status = 200;
    const scope = await installed({}, () => (status === 200 ? html("kept") : html("crash", { status })));
    await navigate(scope, "/tasks");

    status = 500;
    const { response } = await navigate(scope, "/tasks");

    assert.equal(response.status, 500);
    assert.equal(await scope.caches.get(names.pages).text("/tasks"), "kept");
  });

  test("the offline page is kept with the static files, fetched without cookies, so neither maxPages nor a sign-out removes it", async () => {
    let online = true;
    const scope = await installed({ offlinePage: "/offline", maxPages: 2 }, (req) => {
      if (!online) throw new TypeError("Failed to fetch");
      return html(req.url.endsWith("/offline") ? "you are offline" : `page ${req.url}`);
    });
    for (const path of ["/a", "/b", "/c"]) await navigate(scope, path);
    await clearUserCaches({ caches: scope.caches });

    online = false;
    const { response } = await navigate(scope, "/never-visited");

    assert.equal(await response.text(), "you are offline");
    assert.equal(scope.fetched.find((req) => req.url.endsWith("/offline")).credentials, "omit");
  });

  test("the precached pages are fetched with the user's session, so a sign-out removes them", async () => {
    let online = true;
    const scope = await installed({ pages: ["/"] }, () => {
      if (!online) throw new TypeError("Failed to fetch");
      return html("home of user A");
    });
    assert.equal(scope.fetched[0].credentials, "same-origin");

    await clearUserCaches({ caches: scope.caches });
    online = false;
    const { response } = await navigate(scope, "/");

    assert.equal(response.type, "error");
  });

  test("the precached pages are fetched without following redirects; static files and the offline page follow them", async () => {
    const scope = await installed(
      { precache: ["/assets/js/app.js"], pages: ["/"], offlinePage: "/offline.html" },
      (req) => (req.url.endsWith(".js") ? new Response("app") : html("page")),
    );

    const redirects = Object.fromEntries(scope.fetched.map((req) => [new URL(req.url).pathname, req.redirect]));
    assert.deepEqual(redirects, { "/assets/js/app.js": "follow", "/offline.html": "follow", "/": "manual" });
  });

  test("a network slower than networkTimeout gets the kept copy, and its late answer refreshes it", async (t) => {
    let release;
    let slow = false;
    const scope = await installed({ networkTimeout: 3000 }, () => {
      if (!slow) return html("old copy");
      return new Promise((resolve) => (release = () => resolve(html("new copy"))));
    });
    await navigate(scope, "/tasks");

    t.mock.timers.enable({ apis: ["setTimeout"] });
    slow = true;
    const event = scope.dispatch("fetch", fetchEvent("/tasks", { mode: "navigate" }));
    await settle();
    t.mock.timers.tick(3000);
    const response = await event.response;

    assert.equal(await response.text(), "old copy");
    release();
    await event.done();
    assert.equal(await scope.caches.get(names.pages).text("/tasks"), "new copy");
  });

  test("a slow network without a kept copy is waited for", async (t) => {
    let release;
    const scope = worker({ networkTimeout: 3000 }, () => new Promise((resolve) => (release = () => resolve(html("late")))));

    t.mock.timers.enable({ apis: ["setTimeout"] });
    const event = scope.dispatch("fetch", fetchEvent("/tasks", { mode: "navigate" }));
    await settle();
    t.mock.timers.tick(3000);
    await settle();
    release();

    assert.equal(await (await event.response).text(), "late");
  });

  test("maxPages bounds the kept pages, dropping the oldest", async () => {
    const scope = await installed({ maxPages: 2 }, (req) => html(req.url));

    for (const path of ["/a", "/b", "/c"]) await navigate(scope, path);

    assert.deepEqual(scope.caches.get(names.pages).urls(), [`${ORIGIN}/b`, `${ORIGIN}/c`]);
  });
});

describe("static files (cache-first)", () => {
  const digested = `/assets/js/app-${"ab".repeat(16)}.js`;

  test("a cached digested file is served without the network, whatever its query string", async () => {
    const scope = worker({ precache: [digested] }, () => new Response("v1 bundle"));
    await install(scope);
    scope.fetched.length = 0;

    const { response } = await request(scope, `${digested}?vsn=d`);

    assert.equal(await response.text(), "v1 bundle");
    assert.equal(scope.fetched.length, 0);
  });

  test("a cached file without a digest is served at once and refreshed in the background", async () => {
    let body = "old app.js";
    const scope = worker({ precache: ["/assets/js/app.js"] }, () => new Response(body));
    await install(scope);
    body = "new app.js";

    const first = await request(scope, "/assets/js/app.js");
    const second = await request(scope, "/assets/js/app.js");

    assert.equal(await first.response.text(), "old app.js");
    assert.equal(await second.response.text(), "new app.js");
  });

  test("a file not cached yet is fetched and kept; a failed answer is not", async () => {
    const scope = await installed({}, (req) => (req.url.includes("missing") ? new Response("", { status: 404 }) : new Response("font")));

    await request(scope, "/assets/fonts/a.woff2");
    await request(scope, "/assets/missing.js");

    assert.deepEqual(scope.caches.get(names.static).urls(), [`${ORIGIN}/assets/fonts/a.woff2`]);
  });
});

describe("data (allow-listed URLs)", () => {
  test("network-first keeps each answer under its full URL and serves it when the network fails", async () => {
    let online = true;
    const scope = await installed({ data: [/^\/api\/logs\?/] }, (req) => {
      if (!online) throw new TypeError("Failed to fetch");
      return Response.json({ page: new URL(req.url).searchParams.get("page") });
    });

    await request(scope, "/api/logs?page=1");
    await request(scope, "/api/logs?page=2");
    online = false;
    const { response } = await request(scope, "/api/logs?page=2");

    assert.deepEqual(await response.json(), { page: "2" });
    const { response: missing } = await request(scope, "/api/logs?page=3");
    assert.equal(missing.type, "error");
  });

  test("cache-first answers from the cache once a URL is kept", async () => {
    const scope = await installed({ data: [{ match: "/api/tiles", strategy: "cache-first" }] }, () => new Response("tile"));

    await request(scope, "/api/tiles/1/0/0?v=1");
    await request(scope, "/api/tiles/1/0/0?v=1");

    assert.equal(scope.fetched.length, 1);
  });

  test("stale-while-revalidate answers from the cache and refreshes it", async () => {
    let n = 0;
    const scope = await installed({ data: [{ match: "/api/stats", strategy: "stale-while-revalidate" }] }, () => new Response(`v${++n}`));

    const answers = [];
    for (let i = 0; i < 3; i++) answers.push(await (await request(scope, "/api/stats")).response.text());

    assert.deepEqual(answers, ["v1", "v1", "v2"]);
  });

  test("answers that forbid storing are not kept, and maxDataEntries drops the oldest", async () => {
    const scope = await installed({ data: ["/api"], maxDataEntries: 2 }, (req) =>
      req.url.includes("private") ? new Response("x", { headers: { "cache-control": "no-store" } }) : new Response("x"),
    );

    for (const path of ["/api/private", "/api/a", "/api/b", "/api/c"]) await request(scope, path);

    assert.deepEqual(scope.caches.get(names.data).urls(), [`${ORIGIN}/api/b`, `${ORIGIN}/api/c`]);
  });
});

describe("a failing Cache Storage", () => {
  // Breaks `method` of the worker's Cache Storage, as a full quota, a private window or a broken profile can.
  const breakCaches = (scope, ...methods) => {
    for (const method of methods) {
      scope.caches[method] = async () => {
        throw new DOMException("The operation failed for an unknown transient reason", "UnknownError");
      };
    }
  };

  test("an online navigation still gets the network's answer when reading the generation fails", async () => {
    const scope = await installed({}, () => html("fresh tasks"));
    breakCaches(scope, "match");

    const { response } = await navigate(scope, "/tasks");

    assert.equal(await response.text(), "fresh tasks");
  });

  test("an online navigation still gets the network's answer when opening the cache fails", async () => {
    const scope = await installed({}, () => html("fresh tasks"));
    breakCaches(scope, "open");

    const { response } = await navigate(scope, "/tasks");

    assert.equal(await response.text(), "fresh tasks");
    assert.deepEqual(scope.caches.get(names.pages)?.urls() ?? [], []);
  });

  test("a slow online navigation waits for the network instead of failing on the cache lookup", async (t) => {
    let release;
    const scope = await installed({ networkTimeout: 3000 }, () => new Promise((resolve) => (release = resolve)));
    breakCaches(scope, "match", "open");

    t.mock.timers.enable({ apis: ["setTimeout"] });
    const event = scope.dispatch("fetch", fetchEvent("/tasks", { mode: "navigate" }));
    await settle();
    t.mock.timers.tick(3000);
    await settle();
    release(html("slow tasks"));

    assert.equal(await (await event.response).text(), "slow tasks");
  });

  test("static files and data are still fetched", async () => {
    const scope = await installed({ data: [{ match: "/api/stats", strategy: "cache-first" }] }, (req) =>
      new Response(`network ${new URL(req.url).pathname}`),
    );
    breakCaches(scope, "match", "open");

    const file = await request(scope, "/assets/fonts/a.woff2");
    const stats = await request(scope, "/api/stats");

    assert.equal(await file.response.text(), "network /assets/fonts/a.woff2");
    assert.equal(await stats.response.text(), "network /api/stats");
  });
});

describe("pass-through", () => {
  test("requests the worker does not handle never reach respondWith or the cache", async () => {
    const scope = await installed({ data: ["/api/logs"] }, () => new Response("answer"));
    const before = (await scope.caches.keys()).sort();

    for (const [url, options] of [
      ["/api/features", undefined],
      ["/api/logs", { method: "POST" }],
      ["/live/longpoll", undefined],
      ["https://tiles.example/0/0/0.png", undefined],
    ]) {
      const { response } = await request(scope, url, options);
      assert.equal(response, null, url);
    }
    assert.deepEqual((await scope.caches.keys()).sort(), before);
    assert.deepEqual(scope.caches.get(names.static).urls(), []);
  });
});

describe("signing out and resetting", () => {
  // A worker whose answers wait for `release()` while `slow` is on. Every
  // answer carries the signed-in user's name.
  async function slowWorker(config = {}) {
    const control = { slow: false, release: null, user: "user A" };
    const scope = await installed(config, (req) => {
      const body = `${control.user} ${new URL(req.url).pathname}`;
      const answer = () => (req.mode === "navigate" ? html(body) : new Response(body));
      if (!control.slow) return answer();
      return new Promise((resolve) => (control.release = () => resolve(answer())));
    });
    return { scope, control };
  }

  test("a late answer to a navigation that began before clearUserCaches() is not kept", async (t) => {
    const { scope, control } = await slowWorker({ networkTimeout: 3000 });
    await navigate(scope, "/settings");

    t.mock.timers.enable({ apis: ["setTimeout"] });
    control.slow = true;
    const event = scope.dispatch("fetch", fetchEvent("/settings", { mode: "navigate" }));
    await settle();
    t.mock.timers.tick(3000);
    assert.equal(await (await event.response).text(), "user A /settings");

    await clearUserCaches({ caches: scope.caches });
    control.release();
    await event.done();

    assert.equal(await scope.caches.has(names.pages), false);
  });

  test("a stale-while-revalidate refresh that began before the clear is not kept", async () => {
    const { scope, control } = await slowWorker({ data: [{ match: "/api/me", strategy: "stale-while-revalidate" }] });
    await request(scope, "/api/me");

    control.slow = true;
    const event = scope.dispatch("fetch", fetchEvent("/api/me"));
    assert.equal(await (await event.response).text(), "user A /api/me");
    await settle();
    await clearUserCaches({ caches: scope.caches });
    control.release();
    await event.done();

    assert.equal(await scope.caches.has(names.data), false);
  });

  test("pages precached by an install that overlaps the clear are not kept", async () => {
    const control = { release: null };
    const scope = worker({ pages: ["/settings"] }, () => new Promise((resolve) => (control.release = () => resolve(html("user A settings")))));

    const installing = scope.dispatch("install", extendableEvent());
    await settle();
    await clearUserCaches({ caches: scope.caches });
    control.release();
    await installing.done();

    assert.equal(scope.caches.get(names.pages)?.urls().length ?? 0, 0);
  });

  test("a clear between the worker's generation read and its cache open keeps nothing", async () => {
    const scope = await installed({}, () => html("user A page"));
    // The sign-out lands after the worker noted the generation, before it opened the pages cache: the cache it
    // opens is the live one, created again, so only the generation check before the write keeps the page out.
    const open = scope.caches.open.bind(scope.caches);
    let armed = true;
    scope.caches.open = async (name) => {
      if (armed && name === names.pages) {
        armed = false;
        await clearUserCaches({ caches: { has: (n) => scope.caches.has(n), open, keys: () => scope.caches.keys(), delete: (n) => scope.caches.delete(n) } });
      }
      return open(name);
    };

    const { response } = await navigate(scope, "/secret");

    assert.equal(await response.text(), "user A page");
    assert.equal(await scope.caches.match(`${ORIGIN}/secret`, { cacheName: names.pages }), undefined);
  });

  test("pages of an install whose static precache overlaps the clear are not kept", async () => {
    const control = { release: null };
    const scope = worker({ precache: ["/assets/js/app.js"], pages: ["/settings"] }, (req) =>
      req.url.endsWith("/app.js")
        ? new Promise((resolve) => (control.release = () => resolve(new Response("bundle"))))
        : html("user A settings"),
    );

    // The sign-out happens while the static files are fetched, before any page is.
    const installing = scope.dispatch("install", extendableEvent());
    await settle();
    await clearUserCaches({ caches: scope.caches });
    control.release();
    await installing.done();

    assert.equal(scope.caches.get(names.pages)?.urls().length ?? 0, 0);
    assert.equal(await scope.caches.get(names.static).text("/assets/js/app.js"), "bundle");
  });

  test("answers to requests that begin after the clear are kept, also by a restarted worker", async () => {
    const { scope, control } = await slowWorker();
    await navigate(scope, "/settings");

    await clearUserCaches({ caches: scope.caches });
    control.user = "user B";
    await navigate(scope, "/settings");
    assert.equal(await scope.caches.get(names.pages).text("/settings"), "user B /settings");

    // The browser stops an idle worker and starts it again for the next
    // request: the generation lives in the Cache storage, not in its memory.
    const restarted = worker({}, () => html("user B /tasks"), { caches: scope.caches });
    await navigate(restarted, "/tasks");
    assert.equal(await scope.caches.get(names.pages).text("/tasks"), "user B /tasks");
  });

  test("after unregisterServiceWorker({clearCaches: true}), the worker still in control keeps nothing", async (t) => {
    const { scope, control } = await slowWorker({ networkTimeout: 3000, data: ["/api"] });
    await navigate(scope, "/settings");

    t.mock.timers.enable({ apis: ["setTimeout"] });
    control.slow = true;
    const late = scope.dispatch("fetch", fetchEvent("/settings", { mode: "navigate" }));
    await settle();
    t.mock.timers.tick(3000);
    await late.response;

    await unregisterServiceWorker({ clearCaches: true, navigator: {}, caches: scope.caches });
    control.release();
    await late.done();
    control.slow = false;
    await navigate(scope, "/tasks");
    await request(scope, "/api/stats");
    await request(scope, "/assets/js/app.js");
    // Nor once restarted by the browser.
    await navigate(worker({}, () => html("page"), { caches: scope.caches }), "/tasks");

    // Only the record that there is no generation is left.
    assert.deepEqual(await scope.caches.keys(), [META_CACHE]);
  });

  test("after registerServiceWorker({enabled: false}), the worker still in control keeps nothing", async () => {
    const { scope } = await slowWorker();
    await navigate(scope, "/settings");
    const registration = new FakeRegistration(`${ORIGIN}/`, { active: new FakeWorker(`${ORIGIN}/sw.js`, "activated") });
    const container = createServiceWorkerContainer({ controller: registration.active, registrations: [registration] });

    await registerServiceWorker({
      url: "/sw.js",
      enabled: false,
      navigator: { serviceWorker: container },
      caches: scope.caches,
      window: { location: new URL(`${ORIGIN}/settings`) },
    });
    await navigate(scope, "/settings");

    assert.equal(registration.unregistered, true);
    assert.deepEqual(await scope.caches.keys(), [META_CACHE]);
  });

  test("a sign-out in one tab racing a reset in another does not let the worker keep answers again", async () => {
    const { scope } = await slowWorker();
    await navigate(scope, "/settings");
    // clearUserCaches() checks that a worker recorded a generation; another tab resets the caches right after.
    const racing = {
      has: async (name) => {
        const present = await scope.caches.has(name);
        await unregisterServiceWorker({ clearCaches: true, navigator: {}, caches: scope.caches });
        return present;
      },
      open: (name) => scope.caches.open(name),
      keys: () => scope.caches.keys(),
      delete: (name) => scope.caches.delete(name),
    };

    await clearUserCaches({ caches: racing });
    await navigate(scope, "/tasks");
    await navigate(worker({}, () => html("page"), { caches: scope.caches }), "/logs");

    assert.deepEqual(await scope.caches.keys(), [META_CACHE]);
  });

  test("an install after a reset keeps answers again, but none of a request that began before the reset", async (t) => {
    const { scope, control } = await slowWorker({ networkTimeout: 3000 });
    await navigate(scope, "/settings");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    control.slow = true;
    const late = scope.dispatch("fetch", fetchEvent("/settings", { mode: "navigate" }));
    await settle();
    t.mock.timers.tick(3000);
    await late.response;

    await unregisterServiceWorker({ clearCaches: true, navigator: {}, caches: scope.caches });
    // The app registers the worker again: a new install.
    const again = worker({}, (req) => html(`user B ${new URL(req.url).pathname}`), { caches: scope.caches });
    await install(again);
    control.release();
    await late.done();
    t.mock.timers.reset();
    await navigate(again, "/tasks");

    assert.deepEqual(scope.caches.get(names.pages).urls(), [`${ORIGIN}/tasks`]);
  });

  test("a reset that lands while an install lifts an earlier reset stays in force", async () => {
    const { scope } = await slowWorker();
    await navigate(scope, "/settings");
    const storage = scope.caches;
    await unregisterServiceWorker({ clearCaches: true, navigator: {}, caches: storage });

    // The app registers the worker again. A second reset (another tab) lands right after the install wrote its new
    // generation, before it is done with the first reset's marker.
    let reset = false;
    const racing = {
      open: async (name) => {
        const cache = await storage.open(name);
        if (name !== META_CACHE) return cache;
        return {
          match: (...args) => cache.match(...args),
          keys: (...args) => cache.keys(...args),
          delete: (...args) => cache.delete(...args),
          put: async (key, response) => {
            await cache.put(key, response);
            if (!reset && String(key).endsWith(GENERATION_KEY)) {
              reset = true;
              await unregisterServiceWorker({ clearCaches: true, navigator: {}, caches: storage });
            }
          },
        };
      },
      match: (...args) => storage.match(...args),
      has: (...args) => storage.has(...args),
      delete: (...args) => storage.delete(...args),
      keys: (...args) => storage.keys(...args),
    };
    const again = worker({}, (req) => html(`user B ${new URL(req.url).pathname}`), { caches: racing });
    await install(again);
    assert.equal(reset, true);

    await navigate(again, "/tasks");
    // Nor once restarted by the browser.
    await navigate(worker({}, () => html("page"), { caches: storage }), "/logs");

    assert.equal(await storage.has(names.pages), false);
  });

  test("an install after the one that lifted a reset keeps the generation", async () => {
    const { scope } = await slowWorker();
    await unregisterServiceWorker({ clearCaches: true, navigator: {}, caches: scope.caches });
    await install(worker({}, () => html("page"), { caches: scope.caches }));
    const generation = await scope.caches.get(META_CACHE).text(GENERATION_KEY);

    // A new version installs: the reset was lifted already, so answers in flight are still kept.
    const next = createWorkerScope({ respond: () => html("user B /tasks") });
    next.caches = scope.caches;
    installServiceWorker(next, { version: "v2" });
    await install(next);
    await navigate(next, "/tasks");

    assert.equal(await scope.caches.get(META_CACHE).text(GENERATION_KEY), generation);
    assert.deepEqual(scope.caches.get(cacheNames("v2").pages).urls(), [`${ORIGIN}/tasks`]);
  });
});
