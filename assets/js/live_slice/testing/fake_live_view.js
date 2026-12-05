// Test doubles for the parts of the LiveView hook runtime the bridge uses.
//
// LiveView registers `handleEvent` callbacks on `window`, so every hook
// instance receives every `push_event`. `FakeLiveView` reproduces that by
// keeping one listener list shared by all the hooks mounted through it.

export class FakeLiveView {
  // `onPush(push)`, when set, is called with every recorded push, so a test
  // server can answer it (see crdt_server.js): a promise-form push with
  // `respond` and `fail`, a fire-and-forget one (a mirror push) with
  // `respond` calling its reply callback.
  constructor({ onPush } = {}) {
    this.listeners = [];
    this.pushed = [];
    this.onPush = onPush;
  }

  // Mounts `hook` on `el` and returns the hook instance, like LiveView does.
  //
  // Like LiveView 1.2, `pushEvent` without a reply callback returns a promise
  // of the server's reply. Tests settle it with `respond(reply)` or `fail(error)`
  // on the recorded push.
  mount(hook, el) {
    const live = this;
    const instance = {
      el,
      pushEvent(event, payload, onReply) {
        const push = { event, payload, hasReplyCallback: typeof onReply === "function" };
        live.pushed.push(push);
        if (push.hasReplyCallback) {
          push.respond = (reply) => onReply(reply);
          live.onPush?.(push);
          return undefined;
        }

        const reply = deferred();
        push.respond = reply.resolve;
        push.fail = reply.reject;
        live.onPush?.(push);
        return reply.promise;
      },
      handleEvent(event, callback) {
        const ref = { event, callback };
        live.listeners.push(ref);
        return ref;
      },
      removeHandleEvent(ref) {
        live.listeners = live.listeners.filter((listener) => listener !== ref);
      },
    };
    Object.assign(instance, hook);
    instance.mounted();
    return instance;
  }

  // Delivers a server `push_event` to every registered listener and returns
  // whatever the callbacks returned, so tests can await async handlers.
  pushEvent(event, payload) {
    return this.listeners
      .filter((listener) => listener.event === event)
      .map((listener) => listener.callback(payload));
  }

  // Mirror pushes only, as `{store, key, value}` payloads.
  mirrored() {
    return this.pushed
      .filter(({ event }) => event === "live_slice:mirror")
      .map(({ payload }) => payload);
  }

  // Server action pushes only, with their `respond` and `fail` functions.
  actions() {
    return this.pushed.filter(({ event }) => event === "live_slice:action");
  }
}

// Lets promise callbacks queued so far run.
export function nextTurn() {
  return new Promise((resolve) => setImmediate(resolve));
}

// A deferred promise, to resolve fake fetch responses in a chosen order.
export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function jsonResponse(body, { status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}
