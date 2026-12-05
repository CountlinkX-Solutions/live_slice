// Test doubles for the service worker global scope: CacheStorage, Cache,
// fetch, clients and fetch events. Node has Request and Response, but no
// Cache API and no way to build a navigation request, so these fill the gap.
//
// The fake Cache stores the bytes of each response, like the real one: `put`
// reads the body (and fails on a body that was already read, which catches a
// missing `clone()`), and `match` returns a new Response every time.

export const ORIGIN = "https://app.example";

// The cache key of a request or URL: the absolute URL without its fragment.
function keyOf(request) {
  const url = new URL(typeof request === "string" ? request : request.url, ORIGIN);
  url.hash = "";
  return url.href;
}

function withoutSearch(key) {
  const url = new URL(key);
  url.search = "";
  return url.href;
}

export class FakeCache {
  constructor() {
    // key -> {status, statusText, headers, body}, in insertion order. A put
    // of an existing key moves it to the end, as the Cache API does.
    this.entries = new Map();
  }

  async match(request, { ignoreSearch = false } = {}) {
    const key = keyOf(request);
    let entry = this.entries.get(key);
    if (!entry && ignoreSearch) {
      const wanted = withoutSearch(key);
      for (const [storedKey, stored] of this.entries) {
        if (withoutSearch(storedKey) === wanted) {
          entry = stored;
          break;
        }
      }
    }
    if (!entry) return undefined;
    return new Response(entry.body.slice(), { status: entry.status, statusText: entry.statusText, headers: entry.headers });
  }

  async put(request, response) {
    if (response.bodyUsed) throw new TypeError("FakeCache.put: the response body was already used");
    const key = keyOf(request);
    const body = new Uint8Array(await response.arrayBuffer());
    this.entries.delete(key);
    this.entries.set(key, {
      status: response.status,
      statusText: response.statusText,
      headers: [...response.headers],
      body,
    });
  }

  async delete(request) {
    return this.entries.delete(keyOf(request));
  }

  async keys() {
    return [...this.entries.keys()].map((url) => new Request(url));
  }

  // For assertions: the cached URLs, oldest first.
  urls() {
    return [...this.entries.keys()];
  }

  async text(url) {
    const response = await this.match(url);
    return response ? response.text() : undefined;
  }
}

// Like the real CacheStorage, `open` creates a cache that does not exist
// (also one deleted a moment ago), while `match` never creates one. A Cache
// object opened before its cache was deleted keeps working, but on a cache
// that is no longer in the storage: what is written to it is never seen by a
// later `open` or `match` (the Service Workers specification keeps such
// objects "functional" after `delete`).
export class FakeCacheStorage {
  constructor() {
    this.caches = new Map();
  }

  async open(name) {
    if (!this.caches.has(name)) this.caches.set(name, new FakeCache());
    return this.caches.get(name);
  }

  // `cacheName` limits the lookup to that cache, if it exists; otherwise the
  // caches are searched in creation order.
  async match(request, { cacheName, ...options } = {}) {
    if (cacheName !== undefined) return this.caches.get(cacheName)?.match(request, options);
    for (const cache of this.caches.values()) {
      const response = await cache.match(request, options);
      if (response) return response;
    }
    return undefined;
  }

  async has(name) {
    return this.caches.has(name);
  }

  async delete(name) {
    return this.caches.delete(name);
  }

  async keys() {
    return [...this.caches.keys()];
  }

  // For assertions: the cache named `name`, or undefined.
  get(name) {
    return this.caches.get(name);
  }
}

// A window client of the worker (a page of its origin): records what the
// worker posts to it.
export function fakeWindowClient(url = `${ORIGIN}/`) {
  const client = {
    url,
    type: "window",
    messages: [],
    postMessage(message) {
      client.messages.push(structuredClone(message));
    },
  };
  return client;
}

/**
 * A fake `self` of a service worker at https://app.example/sw.js.
 *
 * `fetch` answers with `respond(request)` (a Response, a promise of one, or a
 * thrown error for a network failure) and records every request in `fetched`.
 * `windows` are the pages of the origin, controlled or not, which
 * `clients.matchAll({includeUncontrolled: true, type: "window"})` returns.
 */
export function createWorkerScope({ respond = () => new Response("", { status: 404 }), windows = [] } = {}) {
  const listeners = new Map();
  const scope = {
    location: new URL(`${ORIGIN}/sw.js`),
    caches: new FakeCacheStorage(),
    fetched: [],
    respond,
    windows,
    skippedWaiting: 0,
    claimed: 0,
    async fetch(request) {
      const req = request instanceof Request ? request : new Request(new URL(request, ORIGIN));
      scope.fetched.push(req);
      return scope.respond(req);
    },
    async skipWaiting() {
      scope.skippedWaiting++;
    },
    clients: {
      async claim() {
        scope.claimed++;
      },
      async matchAll({ includeUncontrolled = false, type = "window" } = {}) {
        return includeUncontrolled && (type === "window" || type === "all") ? [...scope.windows] : [];
      },
    },
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    },
    listeners,
    // Dispatches `event` to the listeners of `type`, like the browser does.
    dispatch(type, event) {
      for (const listener of listeners.get(type) ?? []) listener(event);
      return event;
    },
  };
  return scope;
}

// An extendable event (install, activate, message) that records waitUntil.
export function extendableEvent(properties = {}) {
  const event = {
    extended: [],
    waitUntil(promise) {
      event.extended.push(Promise.resolve(promise));
    },
    // Resolves once every promise passed to waitUntil settled; rejects with
    // the first rejection, like a failed install.
    async done() {
      let seen = 0;
      while (seen < event.extended.length) {
        const batch = event.extended.slice(seen);
        seen = event.extended.length;
        await Promise.all(batch);
      }
    },
    ...properties,
  };
  return event;
}

/**
 * A FetchEvent for `url` (resolved against https://app.example). `mode:
 * "navigate"` makes a navigation request, which Node's Request constructor
 * refuses to build.
 */
export function fetchEvent(url, { mode, method = "GET", headers } = {}) {
  const request = new Request(new URL(url, ORIGIN), { method, headers });
  if (mode !== undefined) Object.defineProperty(request, "mode", { value: mode });

  const event = extendableEvent({
    request,
    response: null,
    respondWith(promise) {
      if (event.response !== null) throw new Error("respondWith called twice");
      event.response = Promise.resolve(promise);
    },
  });
  return event;
}

export function html(body, { status = 200, headers = {} } = {}) {
  return new Response(body, { status, headers: { "content-type": "text/html", ...headers } });
}

// A response with a type Node cannot construct, such as "opaqueredirect" or
// "opaque", or one that followed a redirect (`redirected: true`).
export function withResponseProperties(response, properties) {
  for (const [name, value] of Object.entries(properties)) {
    Object.defineProperty(response, name, { value });
  }
  return response;
}

// Lets the promise callbacks and timers queued so far run.
export function settle() {
  return new Promise((resolve) => setImmediate(resolve));
}

// A fake ServiceWorker (the page-side handle of a worker).
export class FakeWorker {
  constructor(scriptURL, state = "installing") {
    this.scriptURL = scriptURL;
    this.state = state;
    this.messages = [];
    this.listeners = [];
  }

  postMessage(message) {
    this.messages.push(message);
  }

  addEventListener(type, listener) {
    if (type === "statechange") this.listeners.push(listener);
  }

  // Moves the worker to `state` and fires statechange, as the browser does.
  becomes(state) {
    this.state = state;
    for (const listener of this.listeners) listener({ target: this });
  }
}

// A fake ServiceWorkerRegistration.
export class FakeRegistration {
  constructor(scope, { active = null, waiting = null, installing = null } = {}) {
    this.scope = scope;
    this.active = active;
    this.waiting = waiting;
    this.installing = installing;
    this.unregistered = false;
    this.listeners = [];
  }

  addEventListener(type, listener) {
    if (type === "updatefound") this.listeners.push(listener);
  }

  // A new worker version starts installing.
  findUpdate(worker) {
    this.installing = worker;
    for (const listener of this.listeners) listener({ target: this });
  }

  async unregister() {
    this.unregistered = true;
    return true;
  }
}

/**
 * A fake `navigator.serviceWorker` of a page at https://app.example/.
 * `controller` is the worker that controls the page, if any;
 * `registrations` the registrations of the origin. `register` records its
 * calls and returns the registration of that script (a new one if none). For
 * a new registration, `updatefound` fires in a later task, after `register`
 * resolved with the worker already in `installing`, as in a browser (the
 * Install algorithm resolves the job promise, then queues `updatefound`).
 */
export function createServiceWorkerContainer({ controller = null, registrations = [] } = {}) {
  const listeners = [];
  const messageListeners = [];
  const container = {
    controller,
    registrations,
    registered: [],
    // The registration whose scope covers `clientURL` (the page's URL by
    // default), the longest scope first, as the browser picks it.
    async getRegistration(clientURL = `${ORIGIN}/`) {
      const url = new URL(clientURL, ORIGIN).href;
      return registrations
        .filter((registration) => !registration.unregistered && url.startsWith(registration.scope))
        .sort((a, b) => b.scope.length - a.scope.length)[0];
    },
    // A message a worker posted to this page (`client.postMessage`).
    deliver(data) {
      for (const listener of [...messageListeners]) listener({ data });
    },
    async register(url, options) {
      container.registered.push({ url, options });
      const scriptURL = new URL(url, ORIGIN).href;
      let registration = registrations.find((r) =>
        [r.active, r.waiting, r.installing].some((worker) => worker?.scriptURL === scriptURL),
      );
      if (!registration) {
        const installing = new FakeWorker(scriptURL);
        registration = new FakeRegistration(new URL(options?.scope ?? "./", new URL(url, ORIGIN)).href, { installing });
        registrations.push(registration);
        const created = registration;
        setImmediate(() => created.findUpdate(installing));
      }
      return registration;
    },
    async getRegistrations() {
      return registrations.filter((registration) => !registration.unregistered);
    },
    addEventListener(type, listener) {
      if (type === "controllerchange") listeners.push(listener);
      if (type === "message") messageListeners.push(listener);
    },
    // A new worker takes control of the page, as after clients.claim().
    changeController(worker) {
      container.controller = worker;
      for (const listener of listeners) listener({});
    },
  };
  return container;
}
