// The page navigation of DemoWeb.Layouts.app is a sidebar on a wide screen;
// below the lg breakpoint it is a popover (#site-menu) that the Menu button of
// the header opens. The browser closes the popover on Escape and on a click
// outside it, and the next page replaces it once a live navigation has
// loaded; this closes it as soon as one of its links is followed instead.

/**
 * Closes the open menu when a link in it is clicked. The listener is
 * delegated to `root`, so the menu rendered again by each page needs no
 * wiring.
 *
 * @param {Document | Element} root
 * @param {string} [menuId] the id of the popover
 * @returns {() => void} stops listening
 */
export function closeMenuOnNavigate(root, menuId = "site-menu") {
  const onClick = (event) => {
    const menu = event.target.closest?.("a[href]")?.closest(`#${menuId}`);
    if (menu && isOpen(menu)) menu.hidePopover();
  };
  root.addEventListener("click", onClick);
  return () => root.removeEventListener("click", onClick);
}

// Shown as a popover: never true for the sidebar of a wide screen, nor in a
// browser without the popover API.
function isOpen(menu) {
  try {
    return menu.matches(":popover-open");
  } catch {
    return false;
  }
}
