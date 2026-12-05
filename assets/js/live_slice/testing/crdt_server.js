// A JavaScript reference peer for the collaborative key protocol, standing in
// for `LiveSlice.CRDT` on the server: one Y.Doc per document name, shared by
// the clients attached to it. Each client is one FakeLiveView (one LiveView
// process): its `live_slice:crdt` pushes are answered, and the updates of the
// other clients reach it as `live_slice:crdt` server events.
//
// Like a LiveView's crdt_document/2, a client attached with `document`
// names the one document each key may sync, from the keys its page mirrored
// (`live_slice:mirror` pushes, applied in order with the other pushes): a
// push for another one is refused with "wrong_document" ("no_document" when
// it names none), and a refused sync1 is answered with a `resync` event once
// the client's mirrored keys make `document` name it, as the LiveView's
// after-render check does. An update for a client whose document changed is
// replaced by a "refused" event, which also waits for the name.
//
// Generations follow LiveSlice.CRDT.Document: nil until a delete, which
// makes a newer one; a client holding content of another generation is
// answered `reset` (and not subscribed), unless the document's generation is
// nil (never deleted, or no record): then every copy merges. A client's
// generation is never taken.
//
// Base64 goes through Node's Buffer, an implementation independent of the
// library's, as Elixir's Base is.
const EVENT = "live_slice:crdt";

export const toBase64 = (bytes) => Buffer.from(bytes).toString("base64");
export const fromBase64 = (text) => new Uint8Array(Buffer.from(text, "base64"));

const generationNumber = (generation) => (generation == null ? -1 : Number.parseInt(generation, 10) || 0);
const newGeneration = (previous) => {
  const number = Math.max(generationNumber(previous) + 1, Date.now());
  const random = Array.from({ length: 12 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
  return `${number}-${random}`;
};

// `maxUpdateBytes` bounds an update and `maxDocumentBytes` a sync2 (what the
// server lacked after a sync1), as `LiveSlice.CRDT` does; both are unbounded
// by default.
export function createReferenceServer(Y, { maxUpdateBytes = Infinity, maxDocumentBytes = Infinity } = {}) {
  const docs = new Map();
  // Generations by document name, set by delete, and the metadata of each delete.
  const generations = new Map();
  const metas = new Map();
  const clients = new Set();

  // What the client's `document` names for its mirrored keys: a name, null
  // for none, or undefined when it accepts every name.
  const named = (client) => client.document?.(client.mirrored);
  const refusalFor = (client, name) => {
    const current = named(client);
    if (current === undefined || current === name) return null;
    return current === null ? "no_document" : "wrong_document";
  };

  const pushEvent = (client, payload) => queueMicrotask(() => client.connected && client.live.pushEvent(EVENT, payload));

  const broadcast = (name, doc, update, origin) => {
    if (docs.get(name) !== doc) return;
    for (const client of clients) {
      const subscription = client.subscriptions.get(name);
      if (client === origin || !client.connected || !subscription) continue;
      const base = { store: subscription.store, key: subscription.key, doc: name };
      const refusal = refusalFor(client, name);
      if (refusal) {
        client.subscriptions.delete(name);
        client.awaiting.set(subscription.key, { store: subscription.store, doc: name });
        pushEvent(client, { ...base, step: "refused", reason: refusal });
        continue;
      }
      pushEvent(client, { ...base, step: "update", update: toBase64(update) });
    }
  };

  // The after-render check: a document refused earlier that the client's
  // `document` names now is announced with `resync`.
  const recheck = (client) => {
    for (const [key, { store, doc }] of client.awaiting) {
      if (named(client) !== doc) continue;
      client.awaiting.delete(key);
      pushEvent(client, { store, key, doc, step: "resync" });
    }
  };

  const docFor = (name) => {
    if (!docs.has(name)) {
      const doc = new Y.Doc();
      doc.on("update", (update, origin) => broadcast(name, doc, update, origin));
      docs.set(name, doc);
    }
    return docs.get(name);
  };

  const generationOf = (name) => generations.get(name) ?? null;

  // Whether a client of `generation` holding `sv` syncs, or must reset.
  const syncs = (name, sv, generation) => {
    const current = generationOf(name);
    return generation === current || current === null || (sv.length === 1 && sv[0] === 0);
  };

  const handle = (client, push) => {
    const { store, key, doc: name, step } = push.payload;
    client.received.push(push.payload);
    client.beforeHandle?.(push.payload);
    if (!client.connected) return push.fail(new Error("disconnected"));

    const refusal = client.refuse[0];
    if (refusal !== undefined && (typeof refusal === "string" || refusal.step === undefined || refusal.step === step)) {
      client.refuse.shift();
      const { step: _only, ...fields } = typeof refusal === "string" ? { reason: refusal } : refusal;
      return push.respond({ ok: false, ...fields });
    }

    // Background delivery: a document the client may deliver without showing it.
    if (step === "deliver1" || step === "deliver2") return deliver(client, push, name, key, step);

    const notNamed = refusalFor(client, name);
    if (notNamed) {
      if (step === "sync1") client.awaiting.set(key, { store, doc: name });
      return push.respond({ ok: false, reason: notNamed });
    }

    const doc = docFor(name);
    if (step === "sync1") {
      client.awaiting.delete(key);
      const sv = fromBase64(push.payload.sv);
      const generation = generationOf(name);
      if (!syncs(name, sv, push.payload.generation ?? null)) {
        return push.respond({ ok: false, reason: "reset", generation, meta: metas.get(name) ?? null });
      }
      client.subscriptions.set(name, { store, key, sync2: true, generation });
      const update = Y.encodeStateAsUpdate(doc, sv);
      push.respond({
        ok: true,
        update: toBase64(update),
        sv: toBase64(Y.encodeStateVector(doc)),
        writable: client.writable,
        generation,
      });
    } else if (step === "update" || step === "sync2") {
      const subscription = client.subscriptions.get(name);
      if (!subscription || (step === "sync2" && !subscription.sync2)) {
        return push.respond({ ok: false, reason: "not_synced" });
      }
      if (!client.writable) return push.respond({ ok: false, reason: "forbidden" });
      if (step === "sync2") subscription.sync2 = false;
      const update = fromBase64(push.payload.update);
      if (update.length > (step === "sync2" ? maxDocumentBytes : maxUpdateBytes)) {
        return push.respond({ ok: false, reason: "too_large" });
      }
      Y.applyUpdate(doc, update, client);
      push.respond({ ok: true });
    } else {
      push.respond({ ok: false, reason: "invalid_payload" });
    }
  };

  // As LiveSlice.CRDT.LiveView: deliver1 checks the generation like a sync1
  // and answers the server's state vector, without subscribing; deliver2,
  // once per deliver1 and only while the generation holds, applies the update.
  const deliver = (client, push, name, key, step) => {
    const delivery = client.deliveries.get(key);
    client.deliveries.delete(key);
    if (!client.deliverable(name)) return push.respond({ ok: false, reason: "not_deliverable" });
    if (!client.writable) return push.respond({ ok: false, reason: "forbidden" });
    const doc = docFor(name);
    if (step === "deliver1") {
      const generation = generationOf(name);
      if (!syncs(name, fromBase64(push.payload.sv), push.payload.generation ?? null)) {
        return push.respond({ ok: false, reason: "reset", generation, meta: metas.get(name) ?? null });
      }
      client.deliveries.set(key, { doc: name, generation });
      return push.respond({ ok: true, sv: toBase64(Y.encodeStateVector(doc)), generation });
    }
    if (delivery?.doc !== name) return push.respond({ ok: false, reason: "not_synced" });
    if (delivery.generation !== generationOf(name)) return push.respond({ ok: false, reason: "reset" });
    Y.applyUpdate(doc, fromBase64(push.payload.update), client);
    return push.respond({ ok: true });
  };

  return {
    docs,
    docFor,
    /** The generation the server holds for `name` (null until a delete). */
    generation: generationOf,
    /**
     * Attaches a LiveView: `writable` false makes it a read-only viewer, and
     * refusals pushed to `client.refuse` refuse the next pushes in turn: a
     * reason, or the fields of the reply, `{reason, retry_after}`, with an
     * optional `step` that refuses only a push of that step.
     * `client.beforeHandle(payload)`, when set, runs before each push is
     * handled. `document(mirrored)`, when given, names the document the
     * client may sync from its mirrored keys (see the top of the file);
     * `client.mirrored` holds them, and `client.recheck()` runs the
     * after-render check when a test changed what `document` reads.
     * `deliverable(name)` says which documents the client may deliver in the
     * background (accept_crdt_delivery/3); none by default.
     */
    attach(live, { writable = true, document, deliverable = () => false } = {}) {
      const client = {
        live,
        writable,
        document,
        deliverable,
        deliveries: new Map(),
        connected: true,
        subscriptions: new Map(),
        awaiting: new Map(),
        mirrored: {},
        received: [],
        refuse: [],
        recheck: () => recheck(client),
      };
      clients.add(client);
      live.onPush = (push) => {
        if (push.event === EVENT) queueMicrotask(() => handle(client, push));
        else if (push.event === "live_slice:mirror") {
          queueMicrotask(() => {
            if (!client.connected) return;
            client.mirrored = { ...client.mirrored, [push.payload.key]: push.payload.value };
            recheck(client);
          });
        }
      };
      return client;
    },
    // The LiveView process is gone: a reconnect brings a new one.
    disconnect(client) {
      client.connected = false;
      client.subscriptions.clear();
      client.awaiting.clear();
      client.mirrored = {};
    },
    reconnect(client) {
      client.connected = true;
    },
    /**
     * Deletes a document as LiveSlice.CRDT.delete/3 does: a new, empty
     * document under a newer generation, and a "reset" event to every
     * connected client syncing it, with `meta` (null by default), which is
     * kept for clients that sync later. Returns the new generation.
     */
    delete(name, meta = null) {
      const generation = newGeneration(generationOf(name));
      docs.delete(name);
      docFor(name);
      generations.set(name, generation);
      metas.set(name, meta);
      for (const client of clients) {
        const subscription = client.subscriptions.get(name);
        if (!subscription || !client.connected) continue;
        client.subscriptions.delete(name);
        const payload = { store: subscription.store, key: subscription.key, doc: name, step: "reset", generation, meta };
        queueMicrotask(() => client.connected && client.live.pushEvent(EVENT, payload));
      }
      return generation;
    },
    // The server lost every record of `name` (the in-memory persistence after a restart).
    forget(name) {
      docs.delete(name);
      generations.delete(name);
      metas.delete(name);
    },
  };
}
