import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createStore, resetStores } from "../js/live_slice/store.js";
import { createLiveSliceHook, registerChannel } from "../js/live_slice/bridge.js";
import { createMemoryStorage } from "../js/live_slice/storage.js";
import { FakeLiveView, createDom, nextTurn, setOnline } from "./support/fake_live_view.js";

beforeEach(() => resetStores());

// A bridge element as `LiveSlice.bridge/1` renders it for a LiveView that
// declares collaborative keys: `data-channels` lists the keys by kind.
function bridgeElement(document, { store = "notes", channels, id = `${store}-store` } = {}) {
  const el = document.createElement("div");
  el.id = id;
  el.setAttribute("phx-hook", "LiveSlice");
  el.setAttribute("data-store", store);
  if (channels !== undefined) {
    el.setAttribute("data-channels", typeof channels === "string" ? channels : JSON.stringify(channels));
  }
  document.body.appendChild(el);
  return el;
}

function mountBridge({ window = createDom(), live = new FakeLiveView(), offline = false, ...options } = {}) {
  const el = bridgeElement(window.document, options);
  const hook = createLiveSliceHook();
  const instance = offline
    ? Object.assign({ el, offline: true, pushEvent() {}, handleEvent() {}, removeHandleEvent() {} }, hook)
    : null;
  if (instance) {
    instance.mounted();
    return { hook: instance, live, window };
  }
  return { hook: live.mount(hook, el), live, window };
}

// A channel that records what the bridge did with it.
function recordingChannel({ kind = "crdt", key = "notes", event = "live_slice:crdt" } = {}) {
  const calls = [];
  const channel = {
    kind,
    key,
    event,
    link: null,
    connect(link) {
      channel.link = link;
      calls.push("connect");
    },
    disconnect() {
      channel.link = null;
      calls.push("disconnect");
    },
    receive(payload) {
      calls.push(["receive", payload]);
    },
  };
  return { channel, calls };
}

describe("registerChannel", () => {
  test("validates the channel", () => {
    const store = createStore("notes");
    const { channel } = recordingChannel();
    assert.throws(() => registerChannel(undefined, channel), TypeError);
    assert.throws(() => registerChannel(store, { ...channel, kind: "" }), TypeError);
    assert.throws(() => registerChannel(store, { ...channel, key: 3 }), TypeError);
    assert.throws(() => registerChannel(store, { ...channel, event: "" }), TypeError);
    assert.throws(() => registerChannel(store, { ...channel, receive: null }), TypeError);
  });

  test("a bridge whose data-channels lists the key connects the channel and pushes through it", async () => {
    const store = createStore("notes");
    const { channel, calls } = recordingChannel();
    registerChannel(store, channel);
    const { live } = mountBridge({ channels: { crdt: ["notes"] } });

    assert.deepEqual(calls, ["connect"]);
    const reply = channel.link.push({ step: "sync1", store: "spoofed", key: "spoofed" });
    assert.deepEqual(live.pushed.at(-1).payload, { step: "sync1", store: "notes", key: "notes" });
    assert.equal(live.pushed.at(-1).event, "live_slice:crdt");

    live.pushed.at(-1).respond({ ok: true });
    assert.deepEqual(await reply, { ok: true });
  });

  test("a channel registered after the bridge mounted is connected at once", () => {
    const store = createStore("notes");
    mountBridge({ channels: { crdt: ["notes"] } });
    const { channel, calls } = recordingChannel();
    registerChannel(store, channel);
    assert.deepEqual(calls, ["connect"]);
  });

  test("a bridge without the key in data-channels, or with another kind, never connects it", () => {
    const store = createStore("notes");
    const { channel, calls } = recordingChannel();
    registerChannel(store, channel);
    mountBridge({ id: "a" });
    mountBridge({ id: "b", channels: { crdt: ["other"] } });
    mountBridge({ id: "c", channels: { other: ["notes"] } });
    assert.deepEqual(calls, []);
  });

  test("an invalid data-channels is reported and connects nothing", (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const store = createStore("notes");
    const { channel, calls } = recordingChannel();
    registerChannel(store, channel);
    mountBridge({ channels: "{not json" });
    assert.deepEqual(calls, []);
    assert.equal(errors.mock.callCount(), 1);
  });

  test("delivers the channel's server events addressed to its store and key only", () => {
    const store = createStore("notes");
    const { channel, calls } = recordingChannel();
    registerChannel(store, channel);
    const { live } = mountBridge({ channels: { crdt: ["notes"] } });

    live.pushEvent("live_slice:crdt", { store: "notes", key: "notes", step: "update" });
    live.pushEvent("live_slice:crdt", { store: "other", key: "notes", step: "update" });
    live.pushEvent("live_slice:crdt", { store: "notes", key: "other", step: "update" });
    assert.deepEqual(calls, ["connect", ["receive", { store: "notes", key: "notes", step: "update" }]]);
  });

  test("disconnects on disconnected() and connects a new link on reconnected()", async () => {
    const store = createStore("notes");
    const { channel, calls } = recordingChannel();
    registerChannel(store, channel);
    const { hook } = mountBridge({ channels: { crdt: ["notes"] } });
    const first = channel.link;

    hook.disconnected();
    assert.deepEqual(calls, ["connect", "disconnect"]);
    await assert.rejects(first.push({ step: "update" }), /not connected/);

    hook.reconnected();
    assert.deepEqual(calls, ["connect", "disconnect", "connect"]);
    assert.notEqual(channel.link, first);
  });

  test("follows the browser's offline and online events", () => {
    const store = createStore("notes");
    const { channel, calls } = recordingChannel();
    registerChannel(store, channel);
    const { window } = mountBridge({ channels: { crdt: ["notes"] } });

    setOnline(window, false);
    assert.deepEqual(calls, ["connect", "disconnect"]);
    setOnline(window, true);
    assert.deepEqual(calls, ["connect", "disconnect", "connect"]);
  });

  test("an offline mount instance never connects", () => {
    const store = createStore("notes");
    const { channel, calls } = recordingChannel();
    registerChannel(store, channel);
    mountBridge({ channels: { crdt: ["notes"] }, offline: true });
    assert.deepEqual(calls, []);
  });

  test("waits for a persisted store to be hydrated", async () => {
    const store = createStore("notes", {
      state: { title: "" },
      persist: { keys: ["title"], storage: createMemoryStorage(), locks: null, BroadcastChannel: null },
    });
    const { channel, calls } = recordingChannel();
    registerChannel(store, channel);
    mountBridge({ channels: { crdt: ["notes"] } });
    assert.deepEqual(calls, []);

    await store.ready;
    await nextTurn();
    assert.deepEqual(calls, ["connect"]);
  });

  test("unregistering and destroying the bridge disconnect the channel", () => {
    const store = createStore("notes");
    const first = recordingChannel();
    const second = recordingChannel({ key: "drafts" });
    const unregister = registerChannel(store, first.channel);
    registerChannel(store, second.channel);
    const { hook } = mountBridge({ channels: { crdt: ["notes", "drafts"] } });

    unregister();
    assert.deepEqual(first.calls, ["connect", "disconnect"]);
    hook.destroyed();
    assert.deepEqual(second.calls, ["connect", "disconnect"]);
  });

  test("one bridge per store key sends: a second one waits until the first is destroyed", (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const store = createStore("notes");
    const { channel, calls } = recordingChannel();
    registerChannel(store, channel);
    const window = createDom();
    const first = mountBridge({ window, id: "first", channels: { crdt: ["notes"] } });
    const second = mountBridge({ window, id: "second", channels: { crdt: ["notes"] } });

    assert.deepEqual(calls, ["connect"]);
    assert.equal(errors.mock.callCount(), 1);
    assert.match(String(errors.mock.calls[0].arguments[0]), /#second.*#first/);

    first.hook.destroyed();
    assert.deepEqual(calls, ["connect", "disconnect", "connect"]);
    channel.link.push({ step: "sync1" });
    assert.equal(second.live.pushed.at(-1).payload.step, "sync1");
  });
});
