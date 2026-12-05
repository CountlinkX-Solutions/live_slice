import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { clearUserCaches, registerServiceWorker, unregisterServiceWorker } from "../js/live_slice/offline.js";
import { GENERATION_KEY, META_CACHE, NO_GENERATION_KEY } from "../js/live_slice/sw.js";
import {
  FakeCacheStorage,
  FakeRegistration,
  FakeWorker,
  ORIGIN,
  createServiceWorkerContainer,
  settle,
} from "./support/fake_service_worker.js";

const SCRIPT = `${ORIGIN}/sw.js`;

// A page whose document finished loading, unless `loaded` is false.
function fakeWindow({ loaded = true } = {}) {
  const listeners = {};
  return {
    location: new URL(`${ORIGIN}/tasks`),
    document: { readyState: loaded ? "complete" : "interactive" },
    addEventListener(type, listener) {
      (listeners[type] ??= []).push(listener);
    },
    fire(type) {
      for (const listener of listeners[type] ?? []) listener({});
    },
  };
}

async function cachesWith(...names) {
  const caches = new FakeCacheStorage();
  for (const name of names) await caches.open(name);
  return caches;
}

// The names `caches.delete` is called with, in call order.
function recordDeletes(caches) {
  const order = [];
  const remove = caches.delete.bind(caches);
  caches.delete = (name) => {
    order.push(name);
    return remove(name);
  };
  return order;
}

function register(container, options = {}) {
  return registerServiceWorker({
    url: "/sw.js",
    enabled: true,
    navigator: { serviceWorker: container },
    caches: new FakeCacheStorage(),
    window: fakeWindow(),
    ...options,
  });
}

describe("registerServiceWorker", () => {
  test("needs an explicit enabled flag and a URL", () => {
    assert.throws(() => registerServiceWorker({ url: "/sw.js" }), /enabled/);
    assert.throws(() => registerServiceWorker({ url: "/sw.js", enabled: "yes" }), /enabled/);
    assert.throws(() => registerServiceWorker({ enabled: true }), /url/);
  });

  test("does nothing where service workers are not available", async () => {
    assert.equal(await registerServiceWorker({ url: "/sw.js", enabled: true, navigator: {} }), null);
  });

  test("registers the worker for the scope, always checking the network for updates", async () => {
    const container = createServiceWorkerContainer();

    const registration = await register(container, { scope: "/app/" });

    assert.ok(registration instanceof FakeRegistration);
    assert.deepEqual(container.registered, [{ url: "/sw.js", options: { scope: "/app/", updateViaCache: "none" } }]);
  });

  test("waits for the page's load event before registering", async () => {
    const container = createServiceWorkerContainer();
    const window = fakeWindow({ loaded: false });

    const registering = register(container, { window });
    await settle();
    assert.equal(container.registered.length, 0);

    window.fire("load");
    await registering;
    assert.equal(container.registered.length, 1);
  });

  test("when disabled, removes a worker registered from that URL and the live_slice caches", async () => {
    const ours = new FakeRegistration(`${ORIGIN}/`, { active: new FakeWorker(SCRIPT, "activated") });
    const other = new FakeRegistration(`${ORIGIN}/push/`, { active: new FakeWorker(`${ORIGIN}/push.js`, "activated") });
    const container = createServiceWorkerContainer({ registrations: [ours, other] });
    const caches = await cachesWith("live_slice:v1:static", "live_slice:data", "other-app");

    const result = await register(container, { enabled: false, caches });

    assert.equal(result, null);
    assert.deepEqual(container.registered, []);
    assert.equal(ours.unregistered, true);
    assert.equal(other.unregistered, false);
    assert.deepEqual(await caches.keys(), ["other-app"]);
  });

  test("reports a worker already waiting, and activate() asks it to take over", async () => {
    const waiting = new FakeWorker(SCRIPT, "installed");
    const registration = new FakeRegistration(`${ORIGIN}/`, { active: new FakeWorker(SCRIPT, "activated"), waiting });
    const container = createServiceWorkerContainer({ controller: registration.active, registrations: [registration] });
    const ready = [];

    await register(container, { onUpdateReady: (activate) => ready.push(activate) });

    assert.equal(ready.length, 1);
    ready[0]();
    assert.deepEqual(waiting.messages, [{ type: "live_slice:skip-waiting" }]);
  });

  test("a first install is not an update: with no worker in control of the page, onUpdateReady stays silent", async () => {
    const ready = [];
    const first = createServiceWorkerContainer();
    const registration = await register(first, { onUpdateReady: (activate) => ready.push(activate) });
    await settle(); // updatefound for the first worker
    registration.installing.becomes("installed");
    assert.equal(ready.length, 0);

    // The same worker is watched: had a worker controlled the page, it would be an update.
    const controlled = createServiceWorkerContainer();
    const other = await register(controlled, { onUpdateReady: (activate) => ready.push(activate) });
    await settle();
    controlled.controller = new FakeWorker(SCRIPT, "activated");
    other.installing.becomes("installed");
    assert.equal(ready.length, 1);
  });

  test("reports an update that was already installing when the page registered", async () => {
    const active = new FakeWorker(SCRIPT, "activated");
    const installing = new FakeWorker(SCRIPT, "installing");
    const registration = new FakeRegistration(`${ORIGIN}/`, { active, installing });
    const container = createServiceWorkerContainer({ controller: active, registrations: [registration] });
    const ready = [];

    await register(container, { onUpdateReady: (activate) => ready.push(activate) });
    installing.becomes("installed");

    assert.equal(ready.length, 1);
    ready[0]();
    assert.deepEqual(installing.messages, [{ type: "live_slice:skip-waiting" }]);
  });

  test("reports each update once, also when updatefound comes for a worker already seen installing", async () => {
    const active = new FakeWorker(SCRIPT, "activated");
    const installing = new FakeWorker(SCRIPT, "installing");
    const registration = new FakeRegistration(`${ORIGIN}/`, { active, installing });
    const container = createServiceWorkerContainer({ controller: active, registrations: [registration] });
    const ready = [];

    await register(container, { onUpdateReady: (activate) => ready.push(activate) });
    registration.findUpdate(installing);
    installing.becomes("installed");

    assert.equal(ready.length, 1);
  });

  test("reports an update found later, once it is installed", async () => {
    const active = new FakeWorker(SCRIPT, "activated");
    const registration = new FakeRegistration(`${ORIGIN}/`, { active });
    const container = createServiceWorkerContainer({ controller: active, registrations: [registration] });
    const ready = [];
    await register(container, { onUpdateReady: (activate) => ready.push(activate) });

    const update = new FakeWorker(SCRIPT);
    registration.findUpdate(update);
    assert.equal(ready.length, 0);
    update.becomes("installed");
    assert.equal(ready.length, 1);
  });

  test("onControllerChange fires when a worker replaces the one in control, not for the first one", async () => {
    const container = createServiceWorkerContainer();
    const changes = [];
    await register(container, { onControllerChange: () => changes.push(container.controller.scriptURL) });

    container.changeController(new FakeWorker(SCRIPT, "activated"));
    assert.deepEqual(changes, []);

    container.changeController(new FakeWorker(`${SCRIPT}?2`, "activated"));
    assert.deepEqual(changes, [`${SCRIPT}?2`]);
  });

  test("an install that failed reaches onInstallFailed and console.error, naming each URL and its status", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args.join(" ")));
    const container = createServiceWorkerContainer();
    const failed = [];
    await register(container, { onInstallFailed: (report) => failed.push(report) });

    const failures = [
      { url: "/assets/js/app-0a.js", kind: "static", essential: true, status: 404 },
      { url: "/offline.html", kind: "offlinePage", essential: false, status: null, error: "Failed to fetch" },
    ];
    container.deliver({ type: "live_slice:install", version: "v2", ok: false, failures });

    assert.deepEqual(failed, [{ version: "v2", failures }]);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /v2/);
    assert.match(errors[0], /\/assets\/js\/app-0a\.js \(HTTP 404\)/);
    assert.match(errors[0], /\/offline\.html \(Failed to fetch\)/);
  });

  test("an install report posted before the page's load event is heard too", async (t) => {
    t.mock.method(console, "error", () => {});
    const container = createServiceWorkerContainer();
    const window = fakeWindow({ loaded: false });
    const failed = [];

    const registering = register(container, { window, onInstallFailed: (report) => failed.push(report.version) });
    // The browser checked for an update as the page loaded; its install ended before load.
    container.deliver({ type: "live_slice:install", version: "v2", ok: false, failures: [] });
    window.fire("load");
    await registering;

    assert.deepEqual(failed, ["v2"]);
  });

  test("an install that skipped files is reported with console.warn, and other messages are ignored", async (t) => {
    const warnings = [];
    const errors = [];
    t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
    t.mock.method(console, "error", (...args) => errors.push(args.join(" ")));
    const container = createServiceWorkerContainer();
    const failed = [];
    await register(container, { onInstallFailed: (report) => failed.push(report) });

    const skipped = [{ url: "/favicon-0a.ico", kind: "static", essential: false, status: 404 }];
    container.deliver({ type: "live_slice:install", version: "v2", ok: true, failures: skipped });
    container.deliver({ type: "live_slice:install", version: "v3", ok: true, failures: [] });
    container.deliver({ type: "something else", ok: false });
    container.deliver(null);

    assert.deepEqual(failed, []);
    assert.deepEqual(errors, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /\/favicon-0a\.ico \(HTTP 404\)/);
  });

  test("a page skipped because the server redirected it is not warned about; any other skipped file still is", async (t) => {
    const warnings = [];
    t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
    const container = createServiceWorkerContainer();
    await register(container);
    const redirected = { url: "/", kind: "page", essential: false, status: null, error: "redirected" };
    // As a worker that followed the redirect reports it.
    const followed = { url: "/tasks", kind: "page", essential: false, status: 200, error: "redirected" };
    const refused = { url: "/admin", kind: "page", essential: false, status: 403 };
    const unreachable = { url: "/notes", kind: "page", essential: false, status: null, error: "Failed to fetch" };
    const redirectedFile = { url: "/robots.txt", kind: "static", essential: false, status: 200, error: "redirected" };

    container.deliver({ type: "live_slice:install", version: "v2", ok: true, failures: [redirected, followed] });
    assert.deepEqual(warnings, []);

    container.deliver({ type: "live_slice:install", version: "v3", ok: true, failures: [redirected, refused] });
    container.deliver({ type: "live_slice:install", version: "v4", ok: true, failures: [unreachable, redirectedFile] });
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /v3 installed without \/admin \(HTTP 403\)$/);
    assert.match(warnings[1], /v4 installed without \/notes \(Failed to fetch\), \/robots\.txt \(HTTP 200, redirected\)$/);
  });
});

describe("unregisterServiceWorker", () => {
  test("removes the registrations of that script, or all of them without a URL", async () => {
    const make = (script) => new FakeRegistration(`${ORIGIN}/`, { active: new FakeWorker(`${ORIGIN}${script}`, "activated") });
    const [ours, other] = [make("/sw.js"), make("/push.js")];
    const container = createServiceWorkerContainer({ registrations: [ours, other] });
    const options = { navigator: { serviceWorker: container }, caches: new FakeCacheStorage(), window: fakeWindow() };

    assert.deepEqual(await unregisterServiceWorker({ url: "/sw.js", ...options }), { unregistered: 1, deletedCaches: [] });
    assert.equal(other.unregistered, false);
    assert.deepEqual(await unregisterServiceWorker(options), { unregistered: 1, deletedCaches: [] });
    assert.equal(other.unregistered, true);
  });

  test("clearCaches deletes the live_slice caches only", async () => {
    const caches = await cachesWith("live_slice:v1:static", "live_slice:v1:pages", "live_slice:data", "other-app");

    const result = await unregisterServiceWorker({ clearCaches: true, navigator: {}, caches, window: fakeWindow() });

    assert.deepEqual(result.deletedCaches.sort(), ["live_slice:data", "live_slice:v1:pages", "live_slice:v1:static"]);
    assert.deepEqual(await caches.keys(), ["other-app"]);
  });
});

describe("clearUserCaches", () => {
  test("deletes the kept pages and data of every version, and keeps the static files", async () => {
    const caches = await cachesWith(
      "live_slice:v1:static",
      "live_slice:v1:pages",
      "live_slice:v0:pages",
      "live_slice:data",
      "other-app",
    );

    const deleted = await clearUserCaches({ caches });

    assert.deepEqual(deleted.sort(), ["live_slice:data", "live_slice:v0:pages", "live_slice:v1:pages"]);
    assert.deepEqual((await caches.keys()).sort(), ["live_slice:v1:static", "other-app"]);
  });

  test("does nothing without the Cache API", async () => {
    assert.deepEqual(await clearUserCaches({ caches: undefined }), []);
  });

  test("starts a new generation first, where a worker recorded one, and keeps that record", async () => {
    const caches = await cachesWith("live_slice:v1:static", "live_slice:v1:pages");
    await (await caches.open(META_CACHE)).put(GENERATION_KEY, new Response("first"));
    const order = recordDeletes(caches);
    let generationWhenDeleting;
    const remove = caches.delete.bind(caches);
    caches.delete = async (name) => {
      generationWhenDeleting ??= await caches.get(META_CACHE).text(GENERATION_KEY);
      return remove(name);
    };

    await clearUserCaches({ caches });

    const generation = await caches.get(META_CACHE).text(GENERATION_KEY);
    assert.notEqual(generation, "first");
    assert.equal(generationWhenDeleting, generation);
    assert.deepEqual(order, ["live_slice:v1:pages"]);
  });

  test("writes the generation under the origin's URL, whatever the page's <base href>", async (t) => {
    const caches = await cachesWith(META_CACHE);
    const meta = await caches.open(META_CACHE);
    const keys = [];
    const put = meta.put.bind(meta);
    meta.put = (key, response) => (keys.push(key), put(key, response));
    // A relative key would be resolved against the page's base URL.
    globalThis.location = new URL(`${ORIGIN}/tasks`);
    t.after(() => delete globalThis.location);

    await clearUserCaches({ caches });

    assert.deepEqual(keys, [`${ORIGIN}${GENERATION_KEY}`]);
  });

  test("leaves no record in a browser where no worker recorded a generation", async () => {
    const caches = await cachesWith("live_slice:v1:pages");

    await clearUserCaches({ caches });

    assert.deepEqual(await caches.keys(), []);
  });

  test("leaves the no-generation marker of a reset in place", async () => {
    const caches = await cachesWith("live_slice:v1:pages");
    await unregisterServiceWorker({ clearCaches: true, navigator: {}, caches: await withMeta(caches), window: fakeWindow() });
    const marker = await caches.get(META_CACHE).text(NO_GENERATION_KEY);

    await clearUserCaches({ caches });

    assert.ok(marker);
    assert.equal(await caches.get(META_CACHE).text(NO_GENERATION_KEY), marker);
  });
});

// `caches` with the record of a worker that recorded a generation.
async function withMeta(caches) {
  await (await caches.open(META_CACHE)).put(`${ORIGIN}${GENERATION_KEY}`, new Response("first"));
  return caches;
}

describe("resetting the caches", () => {
  test("unregisterServiceWorker({clearCaches: true}) marks no generation before it deletes the other caches", async () => {
    const caches = await withMeta(await cachesWith("live_slice:v1:static", "live_slice:v1:pages", "live_slice:data"));
    const order = recordDeletes(caches);
    let markedWhenDeleting;
    const remove = caches.delete.bind(caches);
    caches.delete = async (name) => {
      markedWhenDeleting ??= (await caches.get(META_CACHE).text(NO_GENERATION_KEY)) !== undefined;
      return remove(name);
    };

    const result = await unregisterServiceWorker({ clearCaches: true, navigator: {}, caches, window: fakeWindow() });

    assert.equal(markedWhenDeleting, true);
    // The meta cache stays, with the marker: a page that writes a generation later cannot undo the reset.
    assert.deepEqual(order.sort(), ["live_slice:data", "live_slice:v1:pages", "live_slice:v1:static"]);
    assert.deepEqual(result.deletedCaches.sort(), ["live_slice:data", "live_slice:v1:pages", "live_slice:v1:static"]);
    assert.deepEqual(await caches.keys(), [META_CACHE]);
  });

  // An install lifts only the reset whose marker it read, so a later reset must not look the same.
  test("each reset leaves a marker of its own", async () => {
    const caches = await withMeta(await cachesWith("live_slice:v1:pages"));

    await unregisterServiceWorker({ clearCaches: true, navigator: {}, caches, window: fakeWindow() });
    const first = await caches.get(META_CACHE).text(NO_GENERATION_KEY);
    await unregisterServiceWorker({ clearCaches: true, navigator: {}, caches, window: fakeWindow() });
    const second = await caches.get(META_CACHE).text(NO_GENERATION_KEY);

    assert.ok(first);
    assert.ok(second);
    assert.notEqual(second, first);
  });

  test("a reset in a browser where no worker recorded a generation leaves no cache", async () => {
    const caches = await cachesWith("live_slice:v1:static");

    await unregisterServiceWorker({ clearCaches: true, navigator: {}, caches, window: fakeWindow() });

    assert.deepEqual(await caches.keys(), []);
  });
});
