import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { revealCurrentLink } from "../js/nav.js";
import { createDom } from "./support/hooks.js";

// jsdom lays nothing out: each element gets the box given here, shifted by
// the nav's scrollLeft for the links, as a browser would report them.
function navWith(boxes, current) {
  const window = createDom(`<nav><ul>${boxes.map((_, i) => `<li><a href="/${i}">${i}</a></li>`).join("")}</ul></nav>`);
  const nav = window.document.querySelector("nav");
  const links = [...nav.querySelectorAll("a")];
  if (current !== null) links[current].setAttribute("aria-current", "page");
  let scrollLeft = 0;
  Object.defineProperty(nav, "scrollLeft", { get: () => scrollLeft, set: (value) => (scrollLeft = Math.max(0, value)) });
  nav.getBoundingClientRect = () => ({ left: 0, right: 300 });
  links.forEach((link, i) => {
    link.getBoundingClientRect = () => ({ left: boxes[i][0] - nav.scrollLeft, right: boxes[i][1] - nav.scrollLeft });
  });
  return nav;
}

describe("revealCurrentLink", () => {
  test("scrolls the nav until the current link is in view, with a margin", () => {
    const nav = navWith([[0, 100], [100, 250], [250, 400], [400, 480]], 3);

    revealCurrentLink(nav);

    assert.equal(nav.scrollLeft, 480 - 300 + 16);
  });

  test("leaves the nav alone when the current link is already in view", () => {
    const nav = navWith([[0, 100], [100, 250], [250, 400]], 1);

    revealCurrentLink(nav);

    assert.equal(nav.scrollLeft, 0);
  });

  test("scrolls back to a current link left of the view", () => {
    const nav = navWith([[0, 100], [100, 250], [250, 400], [400, 480]], 0);
    nav.scrollLeft = 150;

    revealCurrentLink(nav);

    assert.equal(nav.scrollLeft, 0);
  });

  test("does nothing without a nav or a current link", () => {
    assert.doesNotThrow(() => revealCurrentLink(null));

    const nav = navWith([[0, 100], [100, 450]], null);
    revealCurrentLink(nav);
    assert.equal(nav.scrollLeft, 0);
  });
});
