// The paged log list of /logs: a plain LiveView hook on a scroll container
// under phx-update="ignore" (see DemoWeb.LogsLive). The list is as tall as
// every row, but only the rows in view (plus a margin) are in the page. A
// chunk loader of live_slice/data with `pageChunks` fetches the pages of
// GET /api/logs?page=n that those rows touch, as JSON, into the `logs` store;
// pages already held are not fetched again, and pages that scrolled far away
// are dropped beyond the loader's bound. Nothing goes through the LiveView
// channel, so the hook also runs from the offline mount: offline, the service
// worker answers with the pages it kept (see js/sw.js), and the rows of the
// others say they could not be loaded.
import { ensureStore, removeStore } from "live_slice";
import { createChunkLoader, pageChunks } from "live_slice/data";

export const ROW_HEIGHT = 28;
// Rows rendered above and below the visible ones.
const OVERSCAN = 10;
const LEVEL_CLASSES = { error: "text-error", warning: "text-warning", debug: "text-base-content/65" };

/**
 * @param {object} [loaderOptions] more options of createChunkLoader (`fetch`, `schedule`, ...)
 */
export function createLogListHook(loaderOptions = {}) {
  return {
    mounted() {
      this.logList = mountLogList(this.el, loaderOptions);
    },
    destroyed() {
      this.logList?.destroy();
    },
  };
}

export const LogListHook = createLogListHook();

function mountLogList(el, loaderOptions) {
  const document = el.ownerDocument;
  const window = document.defaultView;
  const total = Number(el.dataset.total);
  const pageSize = Number(el.dataset.pageSize);
  const url = el.dataset.url;
  const statusEl = document.getElementById("log-status");

  const store = ensureStore("logs", { state: { pages: {}, status: null } });
  const pagesOf = pageChunks({ pageSize, total });
  const loader = createChunkLoader({
    store,
    key: "pages",
    statusKey: "status",
    chunksFor: pagesOf,
    url: (page) => `${url}?page=${page}`,
    // The log does not change: one version, so URLs and pages never go stale.
    version: 1,
    maxChunks: 20,
    ...loaderOptions,
  });

  const spacer = document.createElement("div");
  spacer.style.position = "relative";
  spacer.style.height = `${total * ROW_HEIGHT}px`;
  el.replaceChildren(spacer);

  const pad = (id) => String(id).padStart(String(total).length);
  let range = { start: 0, end: 0 };
  // The pages of the last query, as one string.
  let queried = null;

  const visibleRange = () => {
    const top = el.scrollTop;
    const height = el.clientHeight || 600;
    return {
      start: Math.max(0, Math.floor(top / ROW_HEIGHT) - OVERSCAN),
      end: Math.min(total, Math.ceil((top + height) / ROW_HEIGHT) + OVERSCAN),
    };
  };

  const renderRows = () => {
    const { pages, status } = store.getState();
    // Pages that failed, for example offline when the service worker kept no
    // copy of them.
    const failed = new Set((status?.errors ?? []).map(({ chunk }) => String(chunk)));
    const rows = [];
    for (let index = range.start; index < range.end; index++) {
      const entry = pages?.[String(Math.floor(index / pageSize))]?.[index % pageSize];
      const row = document.createElement("div");
      row.dataset.row = String(index);
      row.className = `absolute inset-x-0 overflow-hidden px-4 leading-7 text-ellipsis whitespace-pre ${LEVEL_CLASSES[entry?.level] ?? ""}`;
      row.style.top = `${index * ROW_HEIGHT}px`;
      row.style.height = `${ROW_HEIGHT}px`;
      const page = String(Math.floor(index / pageSize));
      // Padded into columns; the row keeps its spaces (white-space: pre).
      row.textContent = entry
        ? `${pad(entry.id)}  ${entry.at}  ${entry.level.padEnd(7)}  ${entry.service.padEnd(9)}  ${entry.message}`
        : `${pad(index + 1)}  ${failed.has(page) ? "could not be loaded" : "Loading…"}`;
      rows.push(row);
    }
    spacer.replaceChildren(...rows);
  };

  const renderStatus = () => {
    if (!statusEl) return;
    const status = store.getState().status;
    // The rows in view, without the margin.
    const first = Math.min(total, Math.floor(el.scrollTop / ROW_HEIGHT) + 1);
    const last = Math.min(total, Math.ceil((el.scrollTop + (el.clientHeight || 600)) / ROW_HEIGHT));
    const rows = total > 0 ? `Rows ${first} to ${last} of ${total}` : "No rows";
    const failed = status?.errors.length ? `, ${status.errors.length} failed` : "";
    const pages = status
      ? `pages ${status.loaded} of ${status.total} loaded, ${status.fromNetwork} fetched${failed}`
      : "";
    statusEl.textContent = [rows, pages].filter(Boolean).join(" · ");
  };

  const update = () => {
    range = visibleRange();
    // A new query only when the window touches other pages: the loader asks
    // again for a failed page on every query that needs it, which would be
    // every scroll frame.
    const pages = pagesOf(range).join(",");
    if (pages !== queried) {
      queried = pages;
      loader.setQuery(range);
    }
    renderRows();
    renderStatus();
  };

  // One update per animation frame while scrolling, where there are frames.
  let frame = null;
  const onScroll = () => {
    if (typeof window?.requestAnimationFrame !== "function") return update();
    if (frame !== null) return;
    frame = window.requestAnimationFrame(() => {
      frame = null;
      update();
    });
  };
  el.addEventListener("scroll", onScroll, { passive: true });

  const unsubscribers = [
    store.subscribe((state) => state.pages, renderRows),
    store.subscribe((state) => state.status, () => {
      renderStatus();
      renderRows();
    }),
  ];
  update();

  return {
    destroy() {
      el.removeEventListener("scroll", onScroll);
      if (frame !== null) window.cancelAnimationFrame(frame);
      for (const unsubscribe of unsubscribers) unsubscribe();
      loader.destroy();
      removeStore("logs");
    },
  };
}
