import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { closeMenuOnNavigate } from "../js/nav.js";
import { createDom } from "./support/hooks.js";

// jsdom has no popover API: the menu gets a stand-in that records hidePopover
// calls and answers :popover-open from `open`.
function page({ open }) {
  const window = createDom(`
    <header>
      <div id="site-menu" popover>
        <nav><a href="/tasks">Tasks</a> <a href="/notes"><span>Notes</span></a></nav>
        <button type="button" data-phx-theme="dark">Dark</button>
      </div>
    </header>
    <main><a href="/overview">Overview</a></main>
  `);
  const document = window.document;
  const menu = document.getElementById("site-menu");
  const state = { open, hidden: 0 };
  const matches = menu.matches.bind(menu);
  menu.matches = (selector) => (selector === ":popover-open" ? state.open : matches(selector));
  menu.hidePopover = () => {
    state.hidden += 1;
    state.open = false;
  };
  const click = (selector) => document.querySelector(selector).dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  return { document, state, click };
}

describe("closeMenuOnNavigate", () => {
  test("closes the open menu when one of its links is followed", () => {
    const { document, state, click } = page({ open: true });
    closeMenuOnNavigate(document);

    click('#site-menu a[href="/tasks"]');

    assert.equal(state.hidden, 1);
    assert.equal(state.open, false);
  });

  test("also for a click on an element inside a link", () => {
    const { document, state, click } = page({ open: true });
    closeMenuOnNavigate(document);

    click('#site-menu a[href="/notes"] span');

    assert.equal(state.hidden, 1);
  });

  test("keeps the menu open for a click in it that is not on a link", () => {
    const { document, state, click } = page({ open: true });
    closeMenuOnNavigate(document);

    click("#site-menu [data-phx-theme]");

    assert.equal(state.hidden, 0);
    assert.equal(state.open, true);
  });

  test("leaves a closed menu alone, as the sidebar of a wide screen is", () => {
    const { document, state, click } = page({ open: false });
    closeMenuOnNavigate(document);

    click('#site-menu a[href="/tasks"]');

    assert.equal(state.hidden, 0);
  });

  test("ignores links outside the menu", () => {
    const { document, state, click } = page({ open: true });
    closeMenuOnNavigate(document);

    click('main a[href="/overview"]');

    assert.equal(state.hidden, 0);
  });

  test("returns a function that stops listening", () => {
    const { document, state, click } = page({ open: true });
    const stop = closeMenuOnNavigate(document);

    stop();
    click('#site-menu a[href="/tasks"]');

    assert.equal(state.hidden, 0);
  });
});
