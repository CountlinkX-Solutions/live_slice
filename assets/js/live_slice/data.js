/**
 * Chunked loading of large data, imported as `live_slice/data`. Optional and
 * general-purpose: nothing here knows about maps (the tile grid helper lives
 * in `live_slice/maplibre`), and it imports nothing but the core's JSON
 * comparison.
 *
 *   import { createChunkLoader } from "live_slice/data";
 *
 *   const loader = createChunkLoader({
 *     store,
 *     key: "rows",
 *     chunksFor: (query) => ["0", "1"],             // query -> ordered chunk keys
 *     url: (chunk, version) => `/api/rows/${chunk}?v=${version}`,
 *     combine: (values, keys) => values.flat(),      // loaded chunks -> the store value
 *   });
 *   loader.setQuery({ start: 0, end: 200 });
 *
 * The app describes how a query (a viewport, a range of rows, a filter) maps
 * to chunk keys and how a chunk key maps to a URL. The loader:
 *
 * - fetches only the chunks it does not hold, so a query that overlaps the
 *   previous one fetches only what is new; a chunk already being fetched is
 *   not fetched twice;
 * - aborts the requests of chunks the query no longer needs, and ignores any
 *   reply that still arrives for them;
 * - runs at most `concurrency` requests at once, in the order `chunksFor`
 *   returned the keys (put the most wanted first);
 * - holds at most `maxChunks` chunks in memory, evicting the least recently
 *   used ones that the current query does not need. A query of more chunks
 *   than that loads only its first `maxChunks` and reports the others as
 *   `skipped` (with one `console.warn`); `chunksFor` is told that limit, so
 *   it need not list keys beyond it (see `pageChunks`);
 * - publishes to the store in batches: chunks that arrive before the
 *   scheduled publish (the next animation frame by default) make one store
 *   update. Partial results are published as chunks arrive. `combine` is
 *   called with the loaded chunks of the query only when that set changed.
 *   With `keepPrevious`, the value published last stays while the query
 *   holds none of its chunks and some are still loading (a query that shares
 *   no chunk with the previous one, a new version), instead of an empty one;
 * - with `chunksKey`, also publishes the loaded chunks of the query
 *   themselves, `{keys, values}` in query order, in the same store updates
 *   and by the same rules (`keepPrevious` included), so that code scanning
 *   every record reads the decoded chunks (typed-array columns, JSON pages)
 *   without keeping a copy of its own. The values are the loader's own, not
 *   copies: treat them as read-only. Without `key`, nothing is combined;
 * - reports a failed chunk (network error, non-2xx status, refused URL, a
 *   decode that throws) with `console.error` and in its status, without
 *   holding up the others, and fetches it again on the next `setQuery` that
 *   needs it;
 * - with a persistent `cache` (see `createChunkCache`), serves chunks from
 *   memory first, then from the cache (one read for the missing chunks of a
 *   query), then from the network, and writes what it fetched to the cache
 *   in batches. A cache that fails or answers anything but a Map is skipped.
 *
 * Values are written with `store.setState`, so they are confirmed (base)
 * state, like a server patch: pending server actions stay applied on top.
 *
 * Large values must not travel through the mirror or the store's persisted
 * record: `createChunkLoader` throws a TypeError when `key` or `chunksKey` is
 * one of the store's `persist.keys`, or when a bridge element on the page
 * (`[data-store][data-mirror]`) mirrors it. The mirror check only sees
 * bridges rendered when the loader is created; never list a loader's keys in
 * `:mirror`.
 *
 * Chunk URLs follow the same policy as `invalidate`: only http(s) URLs of the
 * page's origin are fetched (relative URLs resolve against the page), unless
 * `allowUrl` accepts another one.
 *
 * A new dataset version reaches the loader through the bridge without any new
 * event: the server patches a small store key (`LiveSlice.patch(socket,
 * :map, %{featuresVersion: 8})`) and the loader follows it with `versionKey`.
 * Until that key holds a version, the loader fetches nothing, also from its
 * cache: to load offline, persist that key (`persist.keys`), or the store has
 * no version after an offline start. A loader created with a cache and a
 * `versionKey` the store does not persist warns with `console.warn` when it
 * is created.
 *
 * ## Per-chunk versions
 *
 * A single chunk is invalidated with a version of its own: `chunkVersions`
 * (or `chunkVersionsKey`, a store key the server patches, typically one
 * entry at a time with `LiveSlice.put_entries/5`, or `setChunkVersions`)
 * maps chunk keys to versions. `url` receives the chunk's version as a third
 * argument (null without one). A chunk whose version changes is fetched
 * again, its held value showing until the new one arrives, and the others
 * stay; the persistent cache keeps each chunk under its key and its own
 * version, so it never serves the old version for the new one. A new dataset
 * version still drops every chunk.
 */
import { jsonEqual } from "./json_equal.js";

export { createChunkCache, estimateSize } from "./chunk_cache.js";
export { columnsDecoder, decodeColumns } from "./columns.js";

const DEFAULT_MAX_CHUNKS = 64;
const DEFAULT_CONCURRENCY = 4;
// When the page has animation frames, a publish still runs after this many
// milliseconds if no frame comes (a hidden tab gets none).
const FRAME_FALLBACK = 100;

/**
 * Decodes a chunk response as JSON. The loader sends `accept:
 * application/json` with its requests.
 *
 * @param {Response} response
 */
export function jsonDecoder(response) {
  return response.json();
}
jsonDecoder.accept = "application/json";

/**
 * A `chunksFor` for rows split in pages of `pageSize`: maps a query
 * `{start, end}` (row indexes, `end` excluded) to the keys of the pages it
 * touches, `"0"` for rows 0 to pageSize - 1 and so on, in order. With
 * `total`, rows from `total` on do not exist. No query (null or undefined)
 * or an empty range needs no page. With a `limit` (the chunk loader passes
 * its `maxChunks`), only the first `limit` pages are listed, and the array's
 * `skipped` property counts the others, so a huge range costs no more than a
 * small one.
 *
 *   createChunkLoader({ chunksFor: pageChunks({ pageSize: 500 }), url: (page) => `/rows?page=${page}`, ... });
 *
 * @param {{pageSize: number, total?: number}} options
 * @returns {(query: {start: number, end: number} | null | undefined, options?: {limit?: number}) => string[]}
 */
export function pageChunks({ pageSize, total } = {}) {
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new TypeError("live_slice: pageChunks needs a pageSize, a positive integer");
  }
  if (total !== undefined && !(Number.isInteger(total) && total >= 0)) {
    throw new TypeError("live_slice: pageChunks total must be a non-negative integer");
  }

  return (query, { limit } = {}) => {
    if (query === null || query === undefined) return [];
    const { start, end } = query;
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      throw new TypeError("live_slice: a page query is {start, end} with finite numbers");
    }
    const first = Math.max(0, Math.floor(start));
    const last = Math.min(Math.ceil(end), total ?? Infinity);
    const keys = [];
    if (last <= first) return keys;
    const firstPage = Math.floor(first / pageSize);
    const pages = Math.floor((last - 1) / pageSize) - firstPage + 1;
    const listed = Number.isInteger(limit) && limit >= 0 ? Math.min(pages, limit) : pages;
    for (let i = 0; i < listed; i++) keys.push(String(firstPage + i));
    // Not enumerable: the keys still compare and serialize as a plain array.
    if (listed < pages) Object.defineProperty(keys, "skipped", { value: pages - listed });
    return keys;
  };
}

/**
 * Creates a chunk loader, as described above.
 *
 * @param {{
 *   store: {name: string, getState: Function, setState: Function, subscribe: Function},
 *   key?: string,
 *   chunksKey?: string,
 *   chunksFor: (query: any, options: {limit: number}) => string[],
 *   url: (chunk: string, version: string | number | null, chunkVersion: string | number | null) => string,
 *   decode?: (response: Response, chunk: string) => any,
 *   combine?: (values: any[], keys: string[]) => any,
 *   statusKey?: string,
 *   maxChunks?: number,
 *   concurrency?: number,
 *   version?: string | number | null,
 *   versionKey?: string,
 *   chunkVersions?: Object<string, string | number | null>,
 *   chunkVersionsKey?: string,
 *   cache?: {read: Function, write: Function, prune?: Function},
 *   name?: string,
 *   fetch?: typeof globalThis.fetch,
 *   allowUrl?: (url: URL) => boolean,
 *   baseUrl?: string,
 *   schedule?: (publish: () => void) => (() => void) | void,
 *   keepPrevious?: boolean,
 * }} options
 *   `chunksFor(query, {limit})` returns the chunk keys (non-empty strings) the query needs, most
 *   wanted first; duplicates are dropped. `limit` is `maxChunks`: a `chunksFor` may list only the
 *   first `limit` keys and count the others in a `skipped` property of the array (a non-negative
 *   integer), which `status().skipped` includes. `url(chunk, version)` returns the URL of a chunk.
 *   `decode(response, chunk)` turns a successful response into the chunk value (may return a
 *   promise; `jsonDecoder` by default); a decoder's `accept` property, when set, is sent as the
 *   `accept` header. `combine(values, keys)` turns the loaded chunks of the query, in query order,
 *   into the value stored under `key`; by default an object of chunk key to value.
 *   `chunksKey` receives the loaded chunks of the query as `{keys, values}`: their keys and their
 *   decoded values, in query order. The values are the very objects the loader holds, whether
 *   they came from the network or the cache (no typed array is copied), so treat them as
 *   read-only; the object and its two arrays are frozen. It is published in the same store
 *   updates as `key`, only when that set changed, and follows `keepPrevious` as `key` does;
 *   until the first chunk loads the key keeps the store's own value. A loader needs `key`,
 *   `chunksKey` or both; without `key`, nothing is combined and `combine` is refused.
 *   `statusKey` receives `status()` in the same store updates. `maxChunks` (64) bounds the chunks
 *   held in memory and `concurrency` (4) the requests in flight. `version` (a string, a number or
 *   null) is passed to `url` and tags cached chunks. With `versionKey` instead, the version is the
 *   value of that store key and follows its changes (a server patch, typically); nothing is
 *   loaded while it holds null or undefined. `key`, `chunksKey`, `statusKey` and `versionKey`
 *   must be different keys. `chunkVersions` or `chunkVersionsKey` give chunks versions of their
 *   own (see "Per-chunk versions"). `cache` is a persistent chunk cache (`createChunkCache()`), and `name`
 *   the loader's scope in it (`JSON.stringify([storeName, key])` by default, `chunksKey` without
 *   `key`): give each loader sharing a cache its own name. `fetch` defaults to the global fetch at
 *   call time; `allowUrl` is asked about URLs outside the page's origin; `baseUrl` replaces the
 *   page's URL (`document.baseURI`) to resolve relative URLs against and to take the allowed
 *   origin from. `schedule(publish)` runs `publish` later and may return a function that cancels
 *   it; by default the next animation frame (or a timer where there is none). `keepPrevious`
 *   (false) keeps the value published last (and the chunks, under `chunksKey`), instead of
 *   publishing an empty one, while the query holds none of its chunks and some are still
 *   loading: after a query that shares no chunk with the previous one, or a new version. Once
 *   one chunk of it has loaded, or none is still loading, the query's own value is published.
 *   The status follows the new query all the same.
 * @returns {{setQuery: (query: any) => void, setVersion: (version: string | number | null) => void,
 *   setChunkVersions: (versions: object | null) => void, status: () => object, destroy: () => void}}
 */
export function createChunkLoader(options = {}) {
  const config = loaderOptions(options);
  const { store, key, chunksKey, statusKey, chunksFor, url, decode, combine, maxChunks, concurrency } = config;
  const { allowUrl, cache, name: scope, keepPrevious } = config;
  const fetchImpl = config.fetch ?? ((...args) => globalThis.fetch(...args));
  const schedule = config.schedule ?? nextFrame;
  const label = `${store.name}.${key ?? chunksKey}`;

  // Chunk values held in memory, least recently used first.
  const memory = new Map();
  // Per chunk being loaded: `{state: "lookup" | "waiting" | "fetching", controller?}`.
  // A request replaced or deleted here is superseded: its result is ignored.
  const requests = new Map();
  // Per chunk of the query whose last attempt failed: the error message.
  const errors = new Map();
  // The current query's chunk keys, at most `maxChunks` of them.
  let wanted = [];
  let wantedSet = new Set();
  let skipped = 0;
  let warnedSkipped = false;
  const { versionKey, chunkVersionsKey } = config;
  let version = config.version;
  // Per chunk, its own version (see "Per-chunk versions"), and the chunks
  // held in memory whose version changed: shown until the new one arrives.
  let chunkVersions = config.chunkVersions;
  const stale = new Set();
  const chunkVersionOf = (chunk) => (Object.hasOwn(chunkVersions, chunk) ? (chunkVersions[chunk] ?? null) : null);
  // A chunk's entry in the persistent cache: its key, with its own version
  // when it has one. The version's type is part of it: 1 and "1" are
  // different versions, as they are for the loader and the dataset version.
  const cacheKeyOf = (chunk) => {
    const own = chunkVersionOf(chunk);
    return own === null ? chunk : `${chunk}\u0000${typeof own === "number" ? "n" : "s"}${String(own)}`;
  };
  // With versionKey, nothing is loaded until the key holds a version.
  const waiting = () => versionKey !== undefined && version === null;
  // Network requests in flight, against `concurrency`.
  let active = 0;
  let fromCache = 0;
  let fromNetwork = 0;
  let destroyed = false;
  let scheduled = false;
  let cancelScheduled;
  // What was last published, so an unchanged set is not combined or
  // published again. Tracked apart, since a combine that throws publishes
  // nothing under `key` but does not hold up `chunksKey`.
  let publishedKeys = [];
  let publishedValues = [];
  let publishedChunks = { keys: [], values: [] };
  let publishedStatus;
  // Chunks fetched since the last cache write, all of the current version.
  let toWrite = [];
  let writeTimer;

  const hold = (chunk, value) => {
    memory.delete(chunk);
    memory.set(chunk, value);
    evict();
  };

  const touch = (chunk) => {
    const value = memory.get(chunk);
    memory.delete(chunk);
    memory.set(chunk, value);
  };

  // The query never has more than `maxChunks` chunks, so there is always one
  // outside it to evict.
  const evict = () => {
    for (const chunk of memory.keys()) {
      if (memory.size <= maxChunks) return;
      if (wantedSet.has(chunk)) continue;
      memory.delete(chunk);
      stale.delete(chunk);
    }
  };

  const release = (request) => {
    if (!request.counted) return;
    request.counted = false;
    active--;
  };

  const supersede = (request) => {
    request.controller?.abort();
    release(request);
  };

  const fail = (chunk, error) => {
    const message = error instanceof Error ? error.message : String(error);
    errors.set(chunk, message);
    console.error(`live_slice: could not load chunk "${chunk}" of "${label}"`, error);
  };

  // Starts the waiting requests of the query, in query order, while slots are free.
  const pump = () => {
    if (destroyed) return;
    for (const chunk of wanted) {
      if (active >= concurrency) return;
      const request = requests.get(chunk);
      if (request?.state === "waiting") start(chunk, request);
    }
  };

  const start = async (chunk, request) => {
    request.state = "fetching";
    let target;
    request.cacheKey = cacheKeyOf(chunk);
    try {
      target = resolveUrl(url(chunk, version, chunkVersionOf(chunk)), config);
    } catch (error) {
      requests.delete(chunk);
      fail(chunk, error);
      return;
    }

    request.controller = new AbortController();
    request.counted = true;
    active++;
    const init = { signal: request.controller.signal };
    if (typeof decode.accept === "string") init.headers = { accept: decode.accept };

    try {
      const response = await fetchImpl(target, init);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const value = await decode(response, chunk);
      if (requests.get(chunk) !== request) return;
      requests.delete(chunk);
      fromNetwork++;
      stale.delete(chunk);
      hold(chunk, value);
      if (cache) queueWrite(request.cacheKey, value);
    } catch (error) {
      if (requests.get(chunk) !== request) return;
      requests.delete(chunk);
      fail(chunk, error);
    } finally {
      release(request);
      pump();
      schedulePublish();
    }
  };

  // Requests every chunk of the query that is neither held nor being loaded:
  // from the cache first when there is one, then from the network.
  const load = () => {
    if (waiting()) return;
    const missing = [];
    for (const chunk of wanted) {
      if (memory.has(chunk) && !stale.has(chunk)) {
        touch(chunk);
      } else if (!requests.has(chunk)) {
        errors.delete(chunk);
        missing.push(chunk);
      }
    }
    if (cache && missing.length > 0) lookup(missing);
    else for (const chunk of missing) requests.set(chunk, { state: "waiting" });
    pump();
  };

  // One cache read for `chunks`; what it misses waits for the network.
  const lookup = (chunks) => {
    const pending = chunks.map((chunk) => {
      const request = { state: "lookup", cacheKey: cacheKeyOf(chunk) };
      requests.set(chunk, request);
      return [chunk, request];
    });
    const readVersion = version;
    const cacheKeys = pending.map(([, request]) => request.cacheKey);
    Promise.resolve()
      .then(() => cache.read(scope, cacheKeys, readVersion))
      .then(
        (hits) => (hits instanceof Map ? hits : new Map()),
        () => new Map(),
      )
      .then((hits) => {
        if (destroyed) return;
        for (const [chunk, request] of pending) {
          if (requests.get(chunk) !== request) continue;
          if (hits.has(request.cacheKey)) {
            requests.delete(chunk);
            fromCache++;
            stale.delete(chunk);
            hold(chunk, hits.get(request.cacheKey));
          } else {
            request.state = "waiting";
          }
        }
        pump();
        schedulePublish();
      });
  };

  // Fetched chunks go to the cache in batches, on a timer of their own so the
  // cost of cloning them stays out of the publish.
  const queueWrite = (chunk, value) => {
    toWrite.push({ key: chunk, value });
    writeTimer ??= setTimeout(writeCache, 0);
  };

  const writeCache = () => {
    clearTimeout(writeTimer);
    writeTimer = undefined;
    if (toWrite.length === 0) return;
    const batch = toWrite;
    toWrite = [];
    const writeVersion = version;
    Promise.resolve()
      .then(() => cache.write(scope, batch, writeVersion))
      .catch(() => {});
  };

  const prune = () => {
    if (typeof cache?.prune !== "function") return;
    const pruneVersion = version;
    Promise.resolve()
      .then(() => cache.prune(scope, pruneVersion))
      .catch(() => {});
  };

  const status = () => {
    let loaded = 0;
    const failed = [];
    for (const chunk of wanted) {
      if (memory.has(chunk)) loaded++;
      else if (errors.has(chunk)) failed.push({ chunk, message: errors.get(chunk) });
    }
    return {
      total: wanted.length,
      loaded,
      loading: wanted.length - loaded - failed.length,
      errors: failed,
      skipped,
      held: memory.size,
      fromCache,
      fromNetwork,
    };
  };

  const publish = () => {
    if (!scheduled || destroyed) return;
    scheduled = false;
    cancelScheduled = undefined;

    const keys = [];
    const values = [];
    for (const chunk of wanted) {
      if (!memory.has(chunk)) continue;
      keys.push(chunk);
      values.push(memory.get(chunk));
    }
    // With keepPrevious, the value and the chunks published last stay while
    // the query holds none of its chunks and some are still loading.
    const keep = keepPrevious && keys.length === 0 && wanted.some((chunk) => !errors.has(chunk));

    const next = {};
    if (!keep && key !== undefined && !sameChunks(keys, values, publishedKeys, publishedValues)) {
      try {
        next[key] = combine(values, keys);
        publishedKeys = keys;
        publishedValues = values;
      } catch (error) {
        console.error(`live_slice: combine threw for "${label}"; the value was not published`, error);
      }
    }
    if (!keep && chunksKey !== undefined && !sameChunks(keys, values, publishedChunks.keys, publishedChunks.values)) {
      // The chunk values themselves, never copies; only the two small arrays
      // are copied, so that `combine` may still do what it likes with its own.
      publishedChunks = Object.freeze({ keys: Object.freeze([...keys]), values: Object.freeze([...values]) });
      next[chunksKey] = publishedChunks;
    }
    if (statusKey !== undefined) {
      const current = status();
      if (!jsonEqual(current, publishedStatus)) {
        next[statusKey] = current;
        publishedStatus = current;
      }
    }
    if (Object.keys(next).length > 0) store.setState(next);
  };

  const schedulePublish = () => {
    if (scheduled || destroyed) return;
    scheduled = true;
    const cancel = schedule(publish);
    cancelScheduled = typeof cancel === "function" ? cancel : undefined;
  };

  // Entries of other versions left by earlier pages are of no use anymore.
  if (version !== null) prune();

  const setVersion = (next) => {
    checkVersion(next);
    if (destroyed || Object.is(next, version)) return;
    version = next;
    for (const request of requests.values()) supersede(request);
    requests.clear();
    memory.clear();
    stale.clear();
    errors.clear();
    toWrite = [];
    if (version !== null) prune();
    load();
    schedulePublish();
  };

  // New chunk versions: each chunk whose version changed is fetched again
  // (from the cache under its new version first), the value held so far
  // showing until then.
  const setChunkVersions = (next) => {
    const versions = checkChunkVersions(next);
    if (destroyed) return;
    const previous = chunkVersions;
    chunkVersions = versions;
    const changed = new Set(
      [...Object.keys(previous), ...Object.keys(versions)].filter(
        (chunk) => !Object.is(previous[chunk] ?? null, versions[chunk] ?? null),
      ),
    );
    if (changed.size === 0) return;
    for (const chunk of changed) {
      const request = requests.get(chunk);
      if (request) {
        requests.delete(chunk);
        supersede(request);
      }
      errors.delete(chunk);
      if (memory.has(chunk)) stale.add(chunk);
    }
    load();
    schedulePublish();
  };

  const unfollowChunks =
    chunkVersionsKey === undefined
      ? () => {}
      : store.subscribe(
          (state) => state[chunkVersionsKey],
          (next) => {
            try {
              setChunkVersions(next ?? null);
            } catch (error) {
              console.error(`live_slice: "${store.name}.${chunkVersionsKey}" does not hold chunk versions; ignored`, error);
            }
          },
        );

  const unfollow =
    versionKey === undefined
      ? () => {}
      : store.subscribe(
          (state) => state[versionKey],
          (next) => {
            try {
              setVersion(next ?? null);
            } catch (error) {
              console.error(`live_slice: "${store.name}.${versionKey}" does not hold a version; ignored`, error);
            }
          },
        );

  return {
    /**
     * Loads what `query` needs (see `chunksFor`) and publishes it. Throws a
     * TypeError, changing nothing, when `chunksFor` does not return an array
     * of non-empty strings.
     */
    setQuery(query) {
      if (destroyed) return;
      const listed = chunksFor(query, { limit: maxChunks });
      const keys = chunkKeys(listed, label);
      const needed = keys.length + unlistedCount(listed, label);
      if (needed > maxChunks && !warnedSkipped) {
        warnedSkipped = true;
        console.warn(
          `live_slice: a query of "${label}" needs ${needed} chunks, more than maxChunks ` +
            `(${maxChunks}); only the first ${maxChunks} are loaded`,
        );
      }
      wanted = keys.slice(0, maxChunks);
      wantedSet = new Set(wanted);
      skipped = needed - wanted.length;

      for (const [chunk, request] of requests) {
        if (wantedSet.has(chunk)) continue;
        requests.delete(chunk);
        supersede(request);
      }
      for (const chunk of errors.keys()) if (!wantedSet.has(chunk)) errors.delete(chunk);

      load();
      schedulePublish();
    },

    /**
     * Switches to another dataset version: drops the held chunks, aborts the
     * requests in flight and loads the current query again. The same
     * version changes nothing.
     */
    setVersion,

    /**
     * Sets the version of each chunk (an object of chunk key to version, or
     * null for none; see "Per-chunk versions"): the chunks whose version
     * changed are fetched again, the others stay. Throws a TypeError for
     * anything else.
     */
    setChunkVersions,

    /**
     * `{total, loaded, loading, errors, skipped, held, fromCache, fromNetwork}`:
     * how many chunks the current query needs, holds and still loads, its
     * failed chunks as `{chunk, message}`, the chunks beyond `maxChunks` it
     * does not load, the chunks held in memory, and how many chunks came from
     * the persistent cache and from the network since the loader was created.
     */
    status,

    /**
     * Aborts every request and stops publishing; chunks fetched but not yet
     * written to the cache are written. The store keeps its state. Idempotent.
     */
    destroy() {
      if (destroyed) return;
      if (cache) writeCache();
      destroyed = true;
      unfollow();
      unfollowChunks();
      for (const request of requests.values()) supersede(request);
      requests.clear();
      memory.clear();
      cancelScheduled?.();
      scheduled = false;
    },
  };
}

function loaderOptions(options) {
  const invalid = (problem) => new TypeError(`live_slice: createChunkLoader ${problem}`);
  const {
    store,
    key,
    chunksKey,
    statusKey,
    chunksFor,
    url,
    decode = jsonDecoder,
    combine = keyedChunks,
    maxChunks = DEFAULT_MAX_CHUNKS,
    concurrency = DEFAULT_CONCURRENCY,
    version,
    versionKey,
    chunkVersions,
    chunkVersionsKey,
    cache,
    // Not "<store>.<key>": store "a.b" with key "c" and store "a" with key
    // "b.c" would share it.
    name = JSON.stringify([store?.name ?? null, key ?? chunksKey ?? null]),
    fetch,
    allowUrl,
    baseUrl,
    schedule,
    keepPrevious = false,
  } = options ?? {};
  const combineGiven = options?.combine !== undefined;

  if (!["getState", "setState", "subscribe"].every((name) => typeof store?.[name] === "function")) {
    throw invalid("needs a store (getState, setState, subscribe)");
  }
  if (chunksKey !== undefined && (typeof chunksKey !== "string" || chunksKey === "" || chunksKey === key)) {
    throw invalid("chunksKey must be a non-empty string other than key");
  }
  if (chunksKey === undefined && (typeof key !== "string" || key === "")) {
    throw invalid("needs a key, a non-empty string (or a chunksKey)");
  }
  if (key !== undefined && (typeof key !== "string" || key === "")) throw invalid("key must be a non-empty string");
  if (key === undefined && combineGiven) {
    throw invalid("takes combine only with a key, which receives its value");
  }
  if (statusKey !== undefined && (typeof statusKey !== "string" || statusKey === "" || statusKey === key)) {
    throw invalid("statusKey must be a non-empty string other than key");
  }
  if (statusKey !== undefined && statusKey === chunksKey) {
    throw invalid("statusKey and chunksKey must be different keys");
  }
  if (typeof chunksFor !== "function") throw invalid("needs chunksFor, a function of the query");
  if (typeof url !== "function") throw invalid("needs url, a function of the chunk key and version");
  if (typeof decode !== "function") throw invalid("decode must be a function");
  if (typeof combine !== "function") throw invalid("combine must be a function");
  if (!Number.isInteger(maxChunks) || maxChunks < 1) throw invalid("maxChunks must be a positive integer");
  if (!Number.isInteger(concurrency) || concurrency < 1) throw invalid("concurrency must be a positive integer");
  for (const [name, value] of [
    ["fetch", fetch],
    ["allowUrl", allowUrl],
    ["schedule", schedule],
  ]) {
    if (value !== undefined && typeof value !== "function") throw invalid(`${name} must be a function`);
  }
  if (baseUrl !== undefined && typeof baseUrl !== "string") throw invalid("baseUrl must be a string");
  if (typeof keepPrevious !== "boolean") throw invalid("keepPrevious must be a boolean");
  if (cache !== undefined && !(typeof cache?.read === "function" && typeof cache.write === "function")) {
    throw invalid("cache must have read and write functions (see createChunkCache)");
  }
  if (typeof name !== "string" || name === "") throw invalid("name must be a non-empty string");
  if (versionKey !== undefined) {
    if (typeof versionKey !== "string" || versionKey === "" || versionKey === key) {
      throw invalid("versionKey must be a non-empty string other than key");
    }
    if (versionKey === statusKey) throw invalid("versionKey and statusKey must be different keys");
    if (versionKey === chunksKey) throw invalid("versionKey and chunksKey must be different keys");
    if (version !== undefined) throw invalid("takes version or versionKey, not both");
  }
  // Offline, the version comes from the store's persisted record or not at
  // all: a loader that waits for it would serve nothing from its cache.
  if (cache !== undefined && versionKey !== undefined && !store.persistedKeys?.includes?.(versionKey)) {
    console.warn(
      `live_slice: the chunk loader of "${store.name}.${key ?? chunksKey}" has a cache but its versionKey ` +
        `"${store.name}.${versionKey}" is not persisted: after an offline start the key holds no version, and ` +
        "the loader loads nothing, not even from the cache. Add it to the store's persist.keys.",
    );
  }
  let initialVersion = version ?? null;
  if (versionKey === undefined) {
    checkVersion(initialVersion);
  } else {
    initialVersion = store.getState()[versionKey] ?? null;
    if (!isVersion(initialVersion)) {
      console.error(`live_slice: "${store.name}.${versionKey}" does not hold a version; waiting for one`);
      initialVersion = null;
    }
  }
  let initialChunkVersions = {};
  if (chunkVersionsKey !== undefined) {
    if (typeof chunkVersionsKey !== "string" || chunkVersionsKey === "") {
      throw invalid("chunkVersionsKey must be a non-empty string");
    }
    if ([key, chunksKey, statusKey, versionKey].includes(chunkVersionsKey)) {
      throw invalid("chunkVersionsKey must be another key than key, chunksKey, statusKey and versionKey");
    }
    if (chunkVersions !== undefined) throw invalid("takes chunkVersions or chunkVersionsKey, not both");
    try {
      initialChunkVersions = checkChunkVersions(store.getState()[chunkVersionsKey]);
    } catch {
      console.error(`live_slice: "${store.name}.${chunkVersionsKey}" does not hold chunk versions; ignored`);
    }
  } else {
    initialChunkVersions = checkChunkVersions(chunkVersions);
  }
  for (const large of [key, chunksKey]) if (large !== undefined) guardLargeKey(store, large);

  return {
    store,
    key,
    chunksKey,
    statusKey,
    chunksFor,
    url,
    decode,
    combine,
    maxChunks,
    concurrency,
    version: initialVersion,
    versionKey,
    chunkVersions: initialChunkVersions,
    chunkVersionsKey,
    cache,
    name,
    fetch,
    allowUrl,
    baseUrl,
    schedule,
    keepPrevious,
  };
}

function isVersion(version) {
  return version === null || typeof version === "string" || (typeof version === "number" && Number.isFinite(version));
}

function checkVersion(version) {
  if (!isVersion(version)) {
    throw new TypeError("live_slice: a chunk loader version must be a string, a finite number or null");
  }
}

// Chunk versions: an object of chunk key to version, or null or undefined for none.
function checkChunkVersions(versions) {
  if (versions === null || versions === undefined) return {};
  const valid =
    typeof versions === "object" && !Array.isArray(versions) && Object.values(versions).every(isVersion);
  if (!valid) {
    throw new TypeError("live_slice: chunk versions are an object of chunk key to a string, a finite number or null");
  }
  return { ...versions };
}

// Large values must stay out of the persisted record and of the mirror.
function guardLargeKey(store, key) {
  const where = `"${store.name}.${key}"`;
  if (Array.isArray(store.persistedKeys) && store.persistedKeys.includes(key)) {
    throw new TypeError(
      `live_slice: createChunkLoader refuses ${where}, which the store persists (persist.keys): ` +
        "large values do not belong in the store's record. Keep chunks across reloads with createChunkCache.",
    );
  }

  const document = globalThis.document;
  if (typeof document?.querySelectorAll !== "function") return;
  for (const el of document.querySelectorAll("[data-store][data-mirror]")) {
    if (el.getAttribute("data-store") !== store.name) continue;
    let mirror;
    try {
      mirror = JSON.parse(el.getAttribute("data-mirror"));
    } catch {
      continue;
    }
    if (typeof mirror === "object" && mirror !== null && Object.hasOwn(mirror, key)) {
      throw new TypeError(
        `live_slice: createChunkLoader refuses ${where}, which #${el.id} mirrors to the server: ` +
          "large values must not travel over the LiveView channel. Remove the key from :mirror.",
      );
    }
  }
}

function chunkKeys(keys, label) {
  if (!Array.isArray(keys) || !keys.every((chunk) => typeof chunk === "string" && chunk !== "")) {
    throw new TypeError(`live_slice: chunksFor of "${label}" must return an array of non-empty strings`);
  }
  return [...new Set(keys)];
}

// How many more keys the query needs than `chunksFor` listed, which it says
// with a `skipped` property when it stops at the loader's limit.
function unlistedCount(keys, label) {
  if (keys.skipped === undefined) return 0;
  if (!Number.isInteger(keys.skipped) || keys.skipped < 0) {
    throw new TypeError(`live_slice: the skipped count chunksFor of "${label}" returned must be a non-negative integer`);
  }
  return keys.skipped;
}

// The URL to fetch, or a thrown Error when the policy refuses it: http(s)
// URLs of the page's origin, or any URL `allowUrl` accepts.
function resolveUrl(url, { allowUrl, baseUrl }) {
  const base = baseUrl ?? globalThis.document?.baseURI ?? globalThis.location?.href;
  const origin = baseUrl !== undefined ? new URL(baseUrl).origin : globalThis.location?.origin;
  let resolved;
  try {
    resolved = new URL(url, base);
  } catch {
    throw new Error(`refused the URL ${url}: it is not a valid URL`);
  }

  const http = resolved.protocol === "http:" || resolved.protocol === "https:";
  if (http && resolved.origin === origin) return resolved.href;
  if (allowUrl) {
    let allowed = false;
    try {
      allowed = allowUrl(resolved) === true;
    } catch (error) {
      console.error("live_slice: allowUrl threw; refusing the URL", error);
    }
    if (allowed) return resolved.href;
  }
  throw new Error(
    `refused the URL ${resolved.href}: only http(s) URLs of this page's origin are fetched, ` +
      "unless allowUrl accepts them",
  );
}

function sameChunks(keys, values, previousKeys, previousValues) {
  return (
    keys.length === previousKeys.length &&
    keys.every((chunk, i) => chunk === previousKeys[i] && Object.is(values[i], previousValues[i]))
  );
}

function keyedChunks(values, keys) {
  return Object.fromEntries(keys.map((chunk, i) => [chunk, values[i]]));
}

// Runs `callback` on the next animation frame, or after FRAME_FALLBACK ms if
// no frame comes first; on a timer where there are no frames.
function nextFrame(callback) {
  let done = false;
  let frame;
  let timer;
  const run = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    if (frame !== undefined) globalThis.cancelAnimationFrame?.(frame);
    callback();
  };
  if (typeof globalThis.requestAnimationFrame === "function") {
    frame = globalThis.requestAnimationFrame(run);
    timer = setTimeout(run, FRAME_FALLBACK);
  } else {
    timer = setTimeout(run, 0);
  }
  return () => {
    done = true;
    clearTimeout(timer);
    if (frame !== undefined) globalThis.cancelAnimationFrame?.(frame);
  };
}
