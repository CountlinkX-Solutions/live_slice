import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { createIndexedDBStorage, createMemoryStorage } from "../js/live_slice/storage.js";
import { createFakeIndexedDB } from "./support/fake_indexed_db.js";

const record = { version: 1, state: { tasks: [{ id: "a", title: "Tea" }] } };

describe("createMemoryStorage", () => {
  test("returns undefined for a name it holds nothing for", async () => {
    assert.equal(await createMemoryStorage().get("tasks"), undefined);
  });

  test("stores, returns and removes records by store name, as copies", async () => {
    const storage = createMemoryStorage();

    await storage.set("tasks", record);
    const read = await storage.get("tasks");
    read.state.tasks.push("changed");

    assert.deepEqual(await storage.get("tasks"), record);
    assert.notEqual(read, record);

    await storage.remove("tasks");
    assert.equal(await storage.get("tasks"), undefined);
  });

  test("rejects a record that cannot be structured-cloned, like IndexedDB", async () => {
    const storage = createMemoryStorage();

    await assert.rejects(storage.set("tasks", { version: 1, state: { callback: () => {} } }));
    assert.equal(await storage.get("tasks"), undefined);
  });
});

describe("createIndexedDBStorage", () => {
  test("keeps records in one object store of one database, keyed by store name", async () => {
    const indexedDB = createFakeIndexedDB();
    const storage = createIndexedDBStorage({ indexedDB });

    await storage.set("tasks", record);
    await storage.set("cart", { version: 2, state: {} });

    assert.deepEqual(await storage.get("tasks"), record);
    assert.deepEqual([...indexedDB.databases.keys()], ["live_slice"]);
    const stores = indexedDB.databases.get("live_slice").stores;
    assert.deepEqual([...stores.keys()], ["stores"]);
    assert.deepEqual([...stores.get("stores").keys()], ["tasks", "cart"]);
  });

  test("opens the database once and reuses the connection", async () => {
    const indexedDB = createFakeIndexedDB();
    const storage = createIndexedDBStorage({ indexedDB });

    await Promise.all([storage.get("tasks"), storage.set("tasks", record), storage.get("tasks")]);

    assert.equal(indexedDB.opens.length, 1);
  });

  test("returns undefined for a missing record and removes records", async () => {
    const storage = createIndexedDBStorage({ indexedDB: createFakeIndexedDB() });

    assert.equal(await storage.get("tasks"), undefined);
    await storage.set("tasks", record);
    await storage.remove("tasks");
    assert.equal(await storage.get("tasks"), undefined);
  });

  test("records survive a new adapter on the same database, as after a reload", async () => {
    const indexedDB = createFakeIndexedDB();
    await createIndexedDBStorage({ indexedDB }).set("tasks", record);

    assert.deepEqual(await createIndexedDBStorage({ indexedDB }).get("tasks"), record);
  });

  test("accepts a database name", async () => {
    const indexedDB = createFakeIndexedDB();

    await createIndexedDBStorage({ indexedDB, database: "my_app" }).set("tasks", record);

    assert.deepEqual([...indexedDB.databases.keys()], ["my_app"]);
  });

  test("rejects when the database cannot be opened, and tries again on the next call", async () => {
    const indexedDB = createFakeIndexedDB();
    indexedDB.failOpen = new Error("InvalidStateError: private mode");
    const storage = createIndexedDBStorage({ indexedDB });

    await assert.rejects(storage.get("tasks"), /private mode/);

    indexedDB.failOpen = null;
    assert.equal(await storage.get("tasks"), undefined);
  });

  test("rejects when a write fails, for example over quota", async () => {
    const indexedDB = createFakeIndexedDB();
    const storage = createIndexedDBStorage({ indexedDB });
    indexedDB.failWrites = new Error("QuotaExceededError");

    await assert.rejects(storage.set("tasks", record), /QuotaExceededError/);
  });

  test("rejects a record that cannot be structured-cloned", async () => {
    const storage = createIndexedDBStorage({ indexedDB: createFakeIndexedDB() });

    await assert.rejects(storage.set("tasks", { version: 1, state: { callback: () => {} } }));
  });

  test("reopens the database after another tab's version change closed the connection", async () => {
    const indexedDB = createFakeIndexedDB();
    const storage = createIndexedDBStorage({ indexedDB });
    await storage.set("tasks", record);

    indexedDB.versionChange();
    await storage.set("cart", { version: 1, state: {} });

    assert.deepEqual(await storage.get("tasks"), record);
    assert.equal(indexedDB.opens.length, 2);
  });

  test("reopens the database after the browser closed the connection", async () => {
    const indexedDB = createFakeIndexedDB();
    const storage = createIndexedDBStorage({ indexedDB });
    await storage.set("tasks", record);

    indexedDB.forceClose();

    assert.deepEqual(await storage.get("tasks"), record);
  });

  test("retries once on a new connection a call that found the connection closed", async () => {
    const indexedDB = createFakeIndexedDB();
    const storage = createIndexedDBStorage({ indexedDB });
    await storage.set("tasks", record);

    // Closed without any event, so the adapter only learns it from the failing call.
    for (const db of indexedDB.connections) db.closed = true;
    await storage.update("tasks", (stored) => ({ ...stored, version: 2 }));

    assert.equal((await storage.get("tasks")).version, 2);
    assert.equal(indexedDB.opens.length, 2);
  });

  test("an open reported as blocked waits for the other tab instead of failing", async () => {
    const indexedDB = createFakeIndexedDB();
    indexedDB.blockOpens = true;
    const storage = createIndexedDBStorage({ indexedDB });

    const write = storage.set("tasks", record);
    await new Promise((resolve) => setTimeout(resolve, 5));
    indexedDB.unblock();
    await write;

    assert.deepEqual(await storage.get("tasks"), record);
  });

  test("an open still blocked after blockedTimeout fails, and the next call tries again", async () => {
    const indexedDB = createFakeIndexedDB();
    indexedDB.blockOpens = true;
    const storage = createIndexedDBStorage({ indexedDB, blockedTimeout: 10 });

    await assert.rejects(storage.get("tasks"), /blocked/);

    indexedDB.unblock();
    assert.equal(await storage.get("tasks"), undefined);
  });

  test("a real error is not retried", async () => {
    const indexedDB = createFakeIndexedDB();
    const storage = createIndexedDBStorage({ indexedDB });
    await storage.set("tasks", record);
    indexedDB.failWrites = new DOMException("over quota", "QuotaExceededError");

    await assert.rejects(storage.set("tasks", record), /over quota/);
    assert.equal(indexedDB.opens.length, 1);
  });

  test("rejects every call when IndexedDB is not available, instead of throwing on creation", async () => {
    const storage = createIndexedDBStorage({ indexedDB: null });

    await assert.rejects(storage.get("tasks"), /IndexedDB is not available/);
  });
});
