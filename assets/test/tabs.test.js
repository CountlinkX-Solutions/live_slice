import { test, afterEach, describe } from "node:test";
import assert from "node:assert/strict";

import { createIndexedDBStorage, createMemoryStorage } from "../js/live_slice/storage.js";
import { createFakeIndexedDB } from "./support/fake_indexed_db.js";
import { createFakeTabs } from "./support/fake_tabs.js";
import { nextTurn } from "./support/fake_live_view.js";

// Every import of store.js with its own query string is a separate module
// instance with its own store registry: one browser tab. The tabs of a test
// share one storage, as the tabs of one origin share one IndexedDB database.
let opened = [];
let tabCount = 0;
const openTab = async () => {
  const tab = await import(`../js/live_slice/store.js?tab=${++tabCount}`);
  opened.push(tab);
  return tab;
};

afterEach(async () => {
  for (const tab of opened) await tab.resetStores();
  opened = [];
});

const NO_TABS = { locks: null, BroadcastChannel: null };

const tasksOptions = (storage, tabApis = NO_TABS) => ({
  state: { tasks: [], theme: "light" },
  actions: {
    add: { apply: (state, title) => ({ tasks: [...state.tasks, title] }), server: "add_task" },
  },
  persist: { keys: ["tasks", "theme"], storage, ...tabApis },
});

const queued = async (storage) => ((await storage.get("tasks"))?.pending ?? []).map(({ args }) => args[0]);
const titles = (store) => store.getState().tasks;
const turns = async (count = 6) => {
  for (let i = 0; i < count; i++) await nextTurn();
};

const outcomeOf = (promise) => {
  const outcome = { done: false };
  promise.then(
    (value) => Object.assign(outcome, { done: true, value }),
    (reason) => Object.assign(outcome, { done: true, reason }),
  );
  return outcome;
};

describe("two tabs on one record, without coordination", () => {
  test("a write keeps the queued mutations another tab persisted", async () => {
    const storage = createMemoryStorage();
    const a = (await openTab()).createStore("tasks", tasksOptions(storage));
    const b = (await openTab()).createStore("tasks", tasksOptions(storage));
    await Promise.all([a.ready, b.ready]);

    a.actions.add("Tea");
    await a.flush();
    b.actions.add("Milk");
    await b.flush();

    assert.deepEqual(await queued(storage), ["Tea", "Milk"]);

    const reloaded = (await openTab()).createStore("tasks", tasksOptions(storage));
    await reloaded.ready;
    assert.deepEqual(
      reloaded.pending().map(({ args }) => args[0]),
      ["Tea", "Milk"],
    );
  });

  test("a write drops the mutations this tab settled and keeps the ones it does not hold", async () => {
    const storage = createMemoryStorage();
    const a = (await openTab()).createStore("tasks", tasksOptions(storage));
    const b = (await openTab()).createStore("tasks", tasksOptions(storage));
    await Promise.all([a.ready, b.ready]);
    a.actions.add("Tea");
    await a.flush();
    b.actions.add("Milk");
    await b.flush();

    b.confirm(b.pending()[0].id);
    await b.flush();

    assert.deepEqual(await queued(storage), ["Tea"]);
    assert.deepEqual((await storage.get("tasks")).state.tasks, ["Milk"]);
  });

  test("each tab writes only the persisted keys it changed", async () => {
    const storage = createMemoryStorage();
    const a = (await openTab()).createStore("tasks", tasksOptions(storage));
    const b = (await openTab()).createStore("tasks", tasksOptions(storage));
    await Promise.all([a.ready, b.ready]);

    a.setState({ theme: "dark" });
    await a.flush();
    b.setState({ tasks: ["Bread"] });
    await b.flush();

    assert.deepEqual((await storage.get("tasks")).state, { tasks: ["Bread"], theme: "dark" });
  });

  test("the attempts another tab recorded are kept", async () => {
    const storage = createMemoryStorage();
    const a = (await openTab()).createStore("tasks", tasksOptions(storage));
    a.actions.add("Tea");
    await a.ready;
    await a.flush();
    const b = (await openTab()).createStore("tasks", tasksOptions(storage));
    await b.ready;
    const [{ id }] = b.pending();

    b.recordAttempt(id);
    b.recordAttempt(id);
    await b.flush();
    a.setState({ theme: "dark" });
    await a.flush();

    assert.equal((await storage.get("tasks")).pending[0].attempts, 2);
  });

  test("claimQueue grants the queue at once, since nothing coordinates the tabs", async () => {
    const storage = createMemoryStorage();
    const a = (await openTab()).createStore("tasks", tasksOptions(storage));
    const b = (await openTab()).createStore("tasks", tasksOptions(storage));
    const granted = [];

    a.claimQueue(() => granted.push("a"));
    b.claimQueue(() => granted.push("b"));

    assert.deepEqual(granted, ["a", "b"]);
  });

  test("a store without persist is granted its queue at once", async () => {
    const tab = await openTab();
    const store = tab.createStore("plain", { state: {} });
    const granted = [];

    const release = store.claimQueue(() => granted.push("granted"));

    assert.deepEqual(granted, ["granted"]);
    assert.equal(typeof release, "function");
  });
});

describe("two tabs on one record, coordinated", () => {
  const setup = async () => {
    const storage = createMemoryStorage();
    const tabs = createFakeTabs();
    const a = (await openTab()).createStore("tasks", tasksOptions(storage, tabs));
    const b = (await openTab()).createStore("tasks", tasksOptions(storage, tabs));
    await Promise.all([a.ready, b.ready]);
    return { storage, tabs, a, b };
  };

  test("one tab at a time holds the queue of a store; the next one gets it once released", async () => {
    const { a, b } = await setup();
    const granted = [];

    const releaseA = a.claimQueue(() => granted.push("a"));
    b.claimQueue(() => granted.push("b"));
    await turns();
    assert.deepEqual(granted, ["a"]);

    releaseA();
    await turns();
    assert.deepEqual(granted, ["a", "b"]);
  });

  test("a claim released while it waits is never granted", async () => {
    const { a, b } = await setup();
    const granted = [];
    const releaseA = a.claimQueue(() => granted.push("a"));
    await turns();

    const releaseB = b.claimQueue(() => granted.push("b"));
    releaseB();
    releaseA();
    await turns();

    assert.deepEqual(granted, ["a"]);
  });

  test("the tab holding the queue adopts the mutations another tab persists, and announces them", async () => {
    const { a, b } = await setup();
    b.claimQueue(() => {});
    await turns();
    const announced = [];
    b.onPending(({ action, args }) => announced.push([action, args]));

    a.actions.add("Tea");
    await a.flush();
    await turns();

    assert.deepEqual(announced, [["add", ["Tea"]]]);
    assert.deepEqual(titles(b), ["Tea"]);
    assert.deepEqual(
      b.pending().map(({ id }) => id),
      a.pending().map(({ id }) => id),
    );
  });

  test("a tab that does not hold the queue does not adopt other tabs' mutations", async () => {
    const { a, b } = await setup();

    a.actions.add("Tea");
    await a.flush();
    await turns();

    assert.deepEqual(b.pending(), []);
  });

  test("a tab that gets the queue first adopts what other tabs persisted meanwhile", async () => {
    const { a, b } = await setup();
    a.actions.add("Tea");
    await a.flush();
    let pendingWhenGranted;

    b.claimQueue(() => (pendingWhenGranted = b.pending().map(({ args }) => args[0])));
    await turns();

    assert.deepEqual(pendingWhenGranted, ["Tea"]);
  });

  test("a confirmation in the holding tab settles the call in the tab that made it", async () => {
    const { storage, a, b } = await setup();
    b.claimQueue(() => {});
    await turns();
    const settled = [];
    a.onSettled(({ args, status }) => settled.push([args[0], status]));
    const outcome = outcomeOf(a.actions.add("Tea"));
    await a.flush();
    await turns();

    b.confirm(b.pending()[0].id, { tasks: ["Tea", "Server"] });
    await turns();

    assert.deepEqual(outcome, { done: true, value: undefined });
    assert.deepEqual(settled, [["Tea", "confirmed"]]);
    assert.deepEqual(titles(a), ["Tea", "Server"]);
    assert.deepEqual(a.pending(), []);

    await a.flush();
    await b.flush();
    assert.deepEqual(await queued(storage), []);
  });

  test("a rejection in the holding tab rolls the call back in the tab that made it", async () => {
    const { a, b } = await setup();
    b.claimQueue(() => {});
    await turns();
    const rejected = [];
    a.onRejected(({ args, reason }) => rejected.push([args[0], reason]));
    const outcome = outcomeOf(a.actions.add("Tea"));
    await a.flush();
    await turns();

    b.reject(b.pending()[0].id, "duplicate");
    await turns();

    assert.deepEqual(outcome, { done: true, reason: "duplicate" });
    assert.deepEqual(rejected, [["Tea", "duplicate"]]);
    assert.deepEqual(titles(a), []);
  });

  test("a settled mutation is not written back by a tab that still had it", async () => {
    const { storage, a, b } = await setup();
    b.claimQueue(() => {});
    await turns();
    a.actions.add("Tea");
    await a.flush();
    await turns();

    b.confirm(b.pending()[0].id);
    await turns();
    a.setState({ theme: "dark" });
    await a.flush();

    assert.deepEqual(await queued(storage), []);
  });

  test("a tab that cannot clone a rejection reason still announces the rejection", async () => {
    const { a, b } = await setup();
    b.claimQueue(() => {});
    await turns();
    const outcome = outcomeOf(a.actions.add("Tea"));
    await a.flush();
    await turns();

    b.reject(b.pending()[0].id, { describe: () => "not clonable" });
    await turns();

    assert.equal(outcome.done, true);
    assert.equal(typeof outcome.reason, "string");
  });
});

describe("a resubmission another tab announces late", () => {
  test("a replacement this tab already adopted takes over the call's promise instead of rejecting it", async () => {
    const storage = createMemoryStorage();
    const fake = createFakeTabs();
    // Tab A's channel holds the messages it receives until released.
    const held = [];
    let holding = false;
    class HeldChannel extends fake.BroadcastChannel {
      set onmessage(listener) {
        this.listener = listener;
      }
      get onmessage() {
        return this.listener && ((event) => (holding ? held.push({ channel: this, event }) : this.listener(event)));
      }
    }
    const options = (BroadcastChannel) => ({
      state: { notes: {}, versions: { a: 1 } },
      actions: {
        edit: {
          apply: (state, id, text) => ({ notes: { ...state.notes, [id]: text } }),
          server: "edit",
          base: (state, id) => state.versions[id] ?? null,
          onConflict: ({ args }) => ({ args }),
        },
      },
      persist: { keys: ["notes", "versions"], storage, locks: fake.locks, BroadcastChannel },
    });
    const a = (await openTab()).createStore("notes", options(HeldChannel));
    const b = (await openTab()).createStore("notes", options(fake.BroadcastChannel));
    await Promise.all([a.ready, b.ready]);
    const releaseB = b.claimQueue(() => {});
    await turns();

    const call = a.actions.edit("a", "mine");
    const outcome = outcomeOf(call);
    await a.flush();
    await turns(10);
    b.recordAttempt(call.id);
    holding = true;
    assert.equal(b.conflict(call.id, { versions: { a: 2 } }, "stale"), true);
    const [replacement] = b.pending();
    await b.flush();
    releaseB();
    // A gets the queue and adopts the replacement from the record before it hears of the resubmission.
    a.claimQueue(() => {});
    await turns(10);
    assert.deepEqual(a.pending().map(({ id }) => id).sort(), [call.id, replacement.id].sort());

    holding = false;
    for (const { channel, event } of held.splice(0)) channel.listener?.(event);
    await turns(10);

    // The call follows its replacement, held once, and settles with it.
    assert.deepEqual(a.pending().map(({ id }) => id), [replacement.id]);
    assert.deepEqual(outcome, { done: false });
    assert.equal(a.confirm(replacement.id, { versions: { a: 3 } }), true);
    await turns();
    assert.equal(outcome.done, true);
    assert.equal(outcome.reason, undefined);
  });
});

describe("storage update", () => {
  for (const [kind, create] of [
    ["memory", () => createMemoryStorage()],
    ["IndexedDB", () => createIndexedDBStorage({ indexedDB: createFakeIndexedDB() })],
  ]) {
    test(`${kind}: update hands the stored record to a function and stores what it returns`, async () => {
      const storage = create();
      await storage.set("tasks", { version: 1, state: { n: 1 } });

      await storage.update("tasks", (record) => ({ ...record, state: { n: record.state.n + 1 } }));
      await storage.update("other", (record) => ({ version: 1, state: { missing: record === undefined } }));

      assert.deepEqual(await storage.get("tasks"), { version: 1, state: { n: 2 } });
      assert.deepEqual(await storage.get("other"), { version: 1, state: { missing: true } });
    });

    test(`${kind}: update stores nothing when the function returns undefined`, async () => {
      const storage = create();
      await storage.set("tasks", { version: 1, state: { n: 1 } });

      await storage.update("tasks", () => undefined);

      assert.deepEqual(await storage.get("tasks"), { version: 1, state: { n: 1 } });
    });

    test(`${kind}: concurrent updates each see the result of the one before`, async () => {
      const storage = create();
      await storage.set("tasks", { version: 1, state: { n: 0 } });

      await Promise.all(
        Array.from({ length: 5 }, () =>
          storage.update("tasks", (record) => ({ ...record, state: { n: record.state.n + 1 } })),
        ),
      );

      assert.equal((await storage.get("tasks")).state.n, 5);
    });

    test(`${kind}: an update whose function throws rejects and stores nothing`, async () => {
      const storage = create();
      await storage.set("tasks", { version: 1, state: { n: 1 } });

      await assert.rejects(
        storage.update("tasks", () => {
          throw new Error("boom");
        }),
        /boom/,
      );
      await assert.rejects(storage.update("tasks", () => ({ version: 1, state: { f: () => {} } })));

      assert.deepEqual(await storage.get("tasks"), { version: 1, state: { n: 1 } });
    });
  }
});

describe("persisted keys shared live between tabs", () => {
  const coordinated = (storage, fake, extra = {}) => {
    const options = tasksOptions(storage, { locks: fake.locks, BroadcastChannel: fake.BroadcastChannel });
    return { ...options, persist: { ...options.persist, ...extra } };
  };
  const waitUntil = async (predicate) => {
    for (let i = 0; i < 50 && !predicate(); i++) await nextTurn();
    assert.ok(predicate(), "the condition did not hold in time");
  };

  test("a persisted key one tab writes reaches the others at once, and is not written back", async () => {
    const storage = createMemoryStorage();
    const fake = createFakeTabs();
    const a = (await openTab()).createStore("tasks", coordinated(storage, fake));
    const b = (await openTab()).createStore("tasks", coordinated(storage, fake));
    await Promise.all([a.ready, b.ready]);
    // Writes that change the record (an update whose function returns nothing writes nothing).
    let writes = 0;
    const update = storage.update.bind(storage);
    storage.update = (record, build) =>
      update(record, (stored) => {
        const next = build(stored);
        if (next !== undefined) writes += 1;
        return next;
      });

    a.setState({ theme: "dark" });
    await a.flush();
    await waitUntil(() => b.getState().theme === "dark");
    await b.flush();
    await turns();

    assert.equal(writes, 1, "only the tab that changed the key writes it");
    assert.equal(b.getConfirmed("theme"), "dark");
  });

  test("a stale tab does not write back an older value over a newer decision", async () => {
    const storage = createMemoryStorage();
    const fake = createFakeTabs();
    const a = (await openTab()).createStore("tasks", coordinated(storage, fake));
    const b = (await openTab()).createStore("tasks", coordinated(storage, fake));
    await Promise.all([a.ready, b.ready]);

    a.setState({ theme: "dark" });
    await a.flush();
    await waitUntil(() => b.getState().theme === "dark");
    b.setState({ tasks: ["Tea"] });
    await b.flush();

    assert.deepEqual((await storage.get("tasks")).state, { tasks: ["Tea"], theme: "dark" });
    await waitUntil(() => a.getState().tasks.length === 1);
  });

  test("concurrent writes of one key end on the same value in every tab", async () => {
    const storage = createMemoryStorage();
    const fake = createFakeTabs();
    const a = (await openTab()).createStore("tasks", coordinated(storage, fake));
    const b = (await openTab()).createStore("tasks", coordinated(storage, fake));
    await Promise.all([a.ready, b.ready]);

    a.setState({ theme: "dark" });
    b.setState({ theme: "blue" });
    await Promise.all([a.flush(), b.flush()]);
    await turns(10);

    const stored = (await storage.get("tasks")).state.theme;
    assert.equal(a.getState().theme, stored);
    assert.equal(b.getState().theme, stored);
  });

  test("a newer value announced while this tab's own write completes wins over it", async () => {
    const memory = createMemoryStorage();
    // An update that commits at once but completes later, as an IndexedDB
    // transaction's complete event comes after its commit.
    const slow = {
      ...memory,
      update: async (record, build) => {
        await memory.update(record, build);
        await new Promise((resolve) => setTimeout(resolve, 30));
      },
    };
    const fake = createFakeTabs();
    const a = (await openTab()).createStore("tasks", coordinated(slow, fake));
    const b = (await openTab()).createStore("tasks", coordinated(memory, fake));
    await Promise.all([a.ready, b.ready]);

    a.setState({ theme: "dark" });
    const aWrite = a.flush(); // commits first
    await turns(3);
    b.setState({ theme: "blue" });
    await b.flush(); // commits after a's write, announced while a's completes
    await aWrite;
    await turns(10);

    assert.equal((await memory.get("tasks")).state.theme, "blue");
    assert.equal(a.getState().theme, "blue");
    assert.equal(b.getState().theme, "blue");
  });

  test("a write by an older version of the library that drops seq and stamps does not silence the tabs", async () => {
    const storage = createMemoryStorage();
    const fake = createFakeTabs();
    const a = (await openTab()).createStore("tasks", coordinated(storage, fake));
    const b = (await openTab()).createStore("tasks", coordinated(storage, fake));
    await Promise.all([a.ready, b.ready]);
    for (const theme of ["t1", "t2", "t3"]) {
      a.setState({ theme });
      await a.flush();
    }
    await waitUntil(() => b.getState().theme === "t3");

    // An old tab rewrites the record as it knew it: no seq, no stamps.
    await storage.update("tasks", ({ version, state, pending }) => ({ version, state: { ...state, tasks: ["Old"] }, pending }));

    a.setState({ theme: "after-old" });
    await a.flush();
    await waitUntil(() => b.getState().theme === "after-old");
    assert.equal((await storage.get("tasks")).state.theme, "after-old");
  });

  test("share: false keeps the previous behaviour: other tabs learn the value on reload", async () => {
    const storage = createMemoryStorage();
    const fake = createFakeTabs();
    const a = (await openTab()).createStore("tasks", coordinated(storage, fake, { share: false }));
    const b = (await openTab()).createStore("tasks", coordinated(storage, fake, { share: false }));
    await Promise.all([a.ready, b.ready]);

    a.setState({ theme: "dark" });
    await a.flush();
    await turns(10);
    assert.equal(b.getState().theme, "light");
  });

  test("share must be a boolean or a list of persisted keys", async () => {
    const { createStore } = await openTab();
    const options = tasksOptions(createMemoryStorage());
    assert.throws(() => createStore("bad", { ...options, persist: { ...options.persist, share: "yes" } }), TypeError);
    assert.throws(() => createStore("bad", { ...options, persist: { ...options.persist, share: ["other"] } }), TypeError);
  });

  test("share: [keys] shares only those: a persisted key left out (a time of this tab's data) stays the tab's own", async () => {
    const storage = createMemoryStorage();
    const fake = createFakeTabs();
    const a = (await openTab()).createStore("tasks", coordinated(storage, fake, { share: ["tasks"] }));
    const b = (await openTab()).createStore("tasks", coordinated(storage, fake, { share: ["tasks"] }));
    await Promise.all([a.ready, b.ready]);

    a.setState({ theme: "a-only", tasks: ["Shared"] });
    await a.flush();
    await waitUntil(() => b.getState().tasks.length === 1);
    await turns(10);

    assert.equal(b.getState().theme, "light");
    // Still persisted: a reload restores the last value written.
    assert.equal((await storage.get("tasks")).state.theme, "a-only");
  });

  test("a write another tab started before it heard of the clear does not bring the record back", async () => {
    const storage = createMemoryStorage();
    const fake = createFakeTabs();
    const tabA = await openTab();
    const a = tabA.createStore("tasks", coordinated(storage, fake));
    const b = (await openTab()).createStore("tasks", coordinated(storage, fake));
    await Promise.all([a.ready, b.ready]);
    let cleared = 0;
    b.onCleared(() => cleared++);
    b.setState({ theme: "private" });
    b.actions.add("Private task");

    // A signs out; B's write runs before the announcement reaches it.
    await tabA.removeStore("tasks", { clearPersisted: true });
    await b.flush();
    await turns(10);

    const record = await storage.get("tasks");
    assert.equal(record?.state, undefined);
    assert.equal(record?.pending, undefined);
    assert.equal(cleared, 1);

    // The next session, in any tab, starts empty and persists again.
    const next = (await openTab()).createStore("tasks", coordinated(storage, fake));
    await next.ready;
    assert.equal(next.getState().theme, "light");
    assert.deepEqual(next.pending(), []);
    next.setState({ theme: "next-user" });
    await next.flush();
    assert.equal((await storage.get("tasks")).state.theme, "next-user");
  });

  test("a store created again in the same tab right after the clear restores nothing and keeps persisting", async () => {
    const storage = createMemoryStorage();
    const fake = createFakeTabs();
    const tab = await openTab();
    const first = tab.createStore("tasks", coordinated(storage, fake));
    await first.ready;
    first.setState({ theme: "dark" });
    await first.flush();

    const removing = tab.removeStore("tasks", { clearPersisted: true });
    const second = tab.createStore("tasks", coordinated(storage, fake));
    let cleared = 0;
    second.onCleared(() => cleared++);
    await removing;
    await second.ready;
    assert.equal(second.getState().theme, "light");
    second.setState({ theme: "green" });
    await second.flush();
    await turns(10);

    assert.equal(cleared, 0);
    assert.equal((await storage.get("tasks")).state.theme, "green");
  });

  test("removeStore with clearPersisted tells the other tabs, which stop writing and drop the persisted keys", async () => {
    const storage = createMemoryStorage();
    const fake = createFakeTabs();
    const tabA = await openTab();
    const a = tabA.createStore("tasks", coordinated(storage, fake));
    const b = (await openTab()).createStore("tasks", coordinated(storage, fake));
    await Promise.all([a.ready, b.ready]);
    a.setState({ theme: "dark" });
    await a.flush();
    await waitUntil(() => b.getState().theme === "dark");
    b.actions.add("Unsent");
    await b.flush();
    const cleared = [];
    b.onCleared(() => cleared.push(b.pending().length));

    await tabA.removeStore("tasks", { clearPersisted: true });
    await waitUntil(() => cleared.length === 1);

    // The persisted keys are back to the store's initial values, the pending call stays (in memory).
    assert.equal(b.getState().theme, "light");
    assert.deepEqual(cleared, [1]);
    assert.deepEqual(b.pending().map(({ args }) => args[0]), ["Unsent"]);
    // Nothing is written back afterwards.
    b.setState({ theme: "blue" });
    b.actions.add("Later");
    await b.flush();
    await turns();
    assert.equal((await storage.get("tasks"))?.state, undefined);
  });
});
