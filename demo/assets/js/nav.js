// The header's navigation scrolls sideways on a narrow screen
// (DemoWeb.Layouts.app), so the link of the current page can start out of
// view. This scrolls the nav, not the page, just enough to show it.
const MARGIN = 16;

export function revealCurrentLink(nav) {
  const link = nav?.querySelector('[aria-current="page"]');
  if (!link) return;

  const view = nav.getBoundingClientRect();
  const box = link.getBoundingClientRect();
  if (box.right > view.right) nav.scrollLeft += box.right - view.right + MARGIN;
  else if (box.left < view.left) nav.scrollLeft -= view.left - box.left + MARGIN;
}
