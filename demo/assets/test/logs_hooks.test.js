import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { getStore, resetStores } from "live_slice";
import { ROW_HEIGHT, createLogListHook } from "../js/logs_hooks.js";
import { createDom, mountHook } from "./support/hooks.js";

beforeEach(() => resetStores());

const TOTAL = 1000;
const PAGE_SIZE = 50;

// Serves /api/logs?page=n like DemoWeb.LogController, recording the pages
// asked for. After hold(), replies wait until release().
function logServer() {
  const pages = [];
  const held = [];
  let holding = false;
  let failing = false;
  const reply = (page) => {
    const entries = Array.from({ length: PAGE_SIZE }, (_, i) => {
      const id = page * PAGE_SIZE + i + 1;
      return { id, at: `t${id}`, level: "info", service: "api", message: `entry ${id}` };
    });
    return { ok: true, status: 200, json: async () => entries };
  };
  const fetch = (url, init) => {
    const page = Number(new URL(url).searchParams.get("page"));
    pages.push({ page, accept: init.headers?.accept });
    // Offline, with no copy kept by the service worker: a network error.
    if (failing) return Promise.reject(new TypeError("Failed to fetch"));
    if (!holding) return Promise.resolve(reply(page));
    return new Promise((resolve) => held.push(() => resolve(reply(page))));
  };
  const hold = () => (holding = true);
  const release = () => {
    holding = false;
    for (const send of held.splice(0)) send();
  };
  const fail = () => (failing = true);
  return { fetch, pages, hold, release, fail };
}

const nextTurn = () => new Promise((resolve) => setTimeout(resolve, 0));

async function mountList({ height = 280, offline = false } = {}) {
  const window = createDom(`
    <p id="log-status"></p>
    <div id="log-list" data-total="${TOTAL}" data-page-size="${PAGE_SIZE}" data-url="/api/logs"></div>`);
  const el = window.document.getElementById("log-list");
  let scrollTop = 0;
  Object.defineProperty(el, "clientHeight", { get: () => height });
  Object.defineProperty(el, "scrollTop", { get: () => scrollTop, set: (value) => (scrollTop = value) });
  const server = logServer();
  if (offline) server.fail();
  const hook = mountHook(
    createLogListHook({ fetch: server.fetch, baseUrl: "http://localhost/", schedule: (publish) => queueMicrotask(publish) }),
    el,
  );
  await nextTurn();

  const scrollTo = async (top) => {
    el.scrollTop = top;
    el.dispatchEvent(new window.Event("scroll"));
    await nextTurn();
  };
  const rows = () => [...el.querySelectorAll("[data-row]")];
  const status = () => window.document.getElementById("log-status").textContent;
  return { el, hook, server, scrollTo, rows, status };
}

describe("LogListHook", () => {
  test("makes the list as tall as every row, and renders only the rows in view", async () => {
    const { el, rows, server } = await mountList();

    assert.equal(el.firstElementChild.style.height, `${TOTAL * ROW_HEIGHT}px`);
    assert.deepEqual(server.pages, [{ page: 0, accept: "application/json" }]);
    const rendered = rows().map((row) => Number(row.dataset.row));
    assert.ok(rendered.length < 40, `rendered ${rendered.length} rows`);
    assert.equal(rendered[0], 0);
    assert.match(rows()[0].textContent, /entry 1\b/);
    assert.equal(rows()[3].style.top, `${3 * ROW_HEIGHT}px`);
  });

  test("scrolling fetches only the pages the new window touches", async () => {
    const { scrollTo, rows, server, status } = await mountList();

    await scrollTo(60 * ROW_HEIGHT);

    assert.deepEqual(
      server.pages.map((p) => p.page),
      [0, 1],
    );
    assert.ok(rows().some((row) => /entry 61\b/.test(row.textContent)));
    assert.ok(rows().every((row) => Number(row.dataset.row) >= 40));
    assert.match(status(), /Rows 61/);
    assert.match(status(), /of 1000/);

    await scrollTo(0);
    assert.deepEqual(
      server.pages.map((p) => p.page),
      [0, 1],
      "page 0 is still held",
    );
  });

  test("shows a placeholder for rows whose page has not arrived yet", async () => {
    const { scrollTo, rows, server } = await mountList();
    server.hold();

    await scrollTo(500 * ROW_HEIGHT);
    assert.ok(rows().length > 0);
    assert.ok(rows().every((row) => /Loading/.test(row.textContent)));

    server.release();
    await nextTurn();
    assert.ok(rows().some((row) => /entry 501\b/.test(row.textContent)));
  });

  test("rows of a page that could not be loaded say so, and the status counts it", async () => {
    const { rows, status } = await mountList({ offline: true });

    assert.ok(rows().length > 0);
    assert.ok(rows().every((row) => /could not be loaded/.test(row.textContent)));
    assert.match(status(), /1 failed/);
  });

  test("scrolling within the same pages asks for nothing again, not even a page that failed", async () => {
    const { scrollTo, rows, server } = await mountList({ offline: true });
    assert.deepEqual(
      server.pages.map((p) => p.page),
      [0],
    );

    // Rows 1 to 20, then 2 to 21...: every window touches page 0 only.
    for (let row = 1; row <= 5; row++) await scrollTo(row * ROW_HEIGHT);

    assert.deepEqual(
      server.pages.map((p) => p.page),
      [0],
    );
    assert.ok(rows().every((row) => /could not be loaded/.test(row.textContent)));
    assert.equal(Number(rows()[0].dataset.row), 0);

    // A window that touches other pages asks for them, and for the failed one again.
    await scrollTo(45 * ROW_HEIGHT);
    assert.deepEqual(
      server.pages.map((p) => p.page).sort(),
      [0, 0, 1],
    );
  });

  test("destroyed stops loading and removes its store", async () => {
    const { hook, scrollTo, server } = await mountList();
    const before = server.pages.length;

    hook.destroyed();
    await scrollTo(800 * ROW_HEIGHT);

    assert.equal(server.pages.length, before);
    assert.equal(getStore("logs"), undefined);
  });
});
