/**
 * Service worker entry, built separately to lib/helpers/readiumZipServiceWorker.js.
 *
 * Serves `<base>/readium-zip/<id>/<href>` from zip bytes the page stored in
 * IndexedDB (`zipStore.ts`), so picked .webpub/.audiobook/.divina/.cbz archives
 * load through the same URL-based machinery as served directories.
 *
 * Unpacked entries live in Cache Storage (disk-backed, survives worker eviction);
 * IndexedDB stays the source of truth, so an evicted cache just re-unpacks on the
 * next fetch. The Cache API hands back the stored 200 unchanged for a Range
 * request (checked in Chrome: answering a range request with 200 is a network
 * error), so range slicing stays ours to do.
 */

import {
  ZipEntries,
  ZIP_PATH_SEGMENT,
  unzipEntries,
  findEntryName,
  encodeEntryName,
  contentTypeFor,
  getZipRecord,
  deleteZipBytes,
  parseRange,
  zipCacheName,
} from "./utils/zipVirtual";

// Minimal worker-scope typing: the project's tsconfig lib is DOM-only, and
// pulling in lib.webworker would clash with it over `self`.
interface ZipServiceWorkerScope {
  skipWaiting(): Promise<void> | null;
  clients: { claim(): Promise<void> };
  addEventListener(
    type: "install" | "activate",
    listener: (evt: { waitUntil(f: Promise<void> | null): void }) => void
  ): void;
  addEventListener(type: "message", listener: (evt: { data: unknown }) => void): void;
  addEventListener(
    type: "fetch",
    listener: (evt: { request: Request; respondWith(r: Promise<Response>): void }) => void
  ): void;
}

const scope = self as unknown as ZipServiceWorkerScope;

scope.addEventListener("install", (evt) => {
  evt.waitUntil(scope.skipWaiting());
});

scope.addEventListener("activate", (evt) => {
  evt.waitUntil(scope.clients.claim());
});

scope.addEventListener("message", (evt) => {
  const { type, id } = (evt.data ?? {}) as { type?: string; id?: string };
  if (type === "revoke-zip" && id) {
    void caches.delete(zipCacheName(id));
    // The page already deletes from IndexedDB; do it too for page-less revokes.
    deleteZipBytes(id).catch(() => {});
  }
});

const PATH_RE = new RegExp(`/${ZIP_PATH_SEGMENT}/([^/]+)/(.*)`);

// A HEAD request does not match a stored GET without ignoreMethod (checked in Chrome).
const CACHE_MATCH = { ignoreSearch: true, ignoreMethod: true } as const;

/** Unpacked archives to keep on disk; older ones re-unpack from IndexedDB if reopened. */
const ZIP_CACHE_MAX = 3;

scope.addEventListener("fetch", (evt) => {
  const request = evt.request;
  if (request.method !== "GET" && request.method !== "HEAD") return;
  const url = new URL(request.url);
  if (url.origin !== location.origin) return;
  const match = url.pathname.match(PATH_RE);
  if (!match) return;
  // NOTE: archive content is served on the app's origin, so HTML/SVG entries
  // can run scripts there like any served web publication. Only open archives
  // from sources the user trusts. The navigator loads documents in iframes
  // (sec-fetch-dest iframe/frame), so refusing top-level navigations keeps
  // the reader working while blocking "open this entry as a page" escalation.
  if (request.headers.get("sec-fetch-dest") === "document") {
    evt.respondWith(Promise.resolve(forbiddenNavigation()));
    return;
  }
  evt.respondWith(serve(match[1], request));
});

async function serve(id: string, request: Request): Promise<Response> {
  const base = virtualBase(id, request.url);
  const cache = await caches.open(zipCacheName(id));
  const hit = await cache.match(request, CACHE_MATCH);
  if (hit) return respond(request, hit);

  // Concurrent first requests (a manifest plus its resources) share one unpack.
  let inflight = populating.get(id);
  if (!inflight) {
    inflight = populate(id, cache, base);
    populating.set(id, inflight);
    void inflight.catch(() => {}).then(() => populating.delete(id));
  }
  let entries: ZipEntries;
  try {
    const filled = await inflight;
    if (!filled) {
      await caches.delete(zipCacheName(id)); // serve() opened this cache to look in it; nothing to keep.
      return notFound(`unknown publication id: ${id}`);
    }
    entries = filled;
  } catch (err) {
    await caches.delete(zipCacheName(id)); // A bad archive must not occupy a cache slot.
    return new Response(String(err), { status: 415 });
  }
  await sweepZipCaches(id).catch(() => {});
  const refilled = await cache.match(request, CACHE_MATCH);
  if (refilled) return respond(request, refilled);
  // Hrefs that don't match their entry byte-for-byte (case, %2E, a stray %):
  // resolve like a direct lookup and bounce the browser to the canonical URL.
  const href = decodeHref(new URL(request.url).pathname.slice(base.pathname.length));
  const entryName = findEntryName(entries, href);
  if (entryName) return Response.redirect(new URL(encodeEntryName(entryName), base).href, 302);
  return notFound(`no zip entry for: ${href}`);
}

/** Absolute prefix an archive's entries live under, keeping the app's deployment path:
 * a page served from `/reader/` gets its entries at `/reader/readium-zip/<id>/`. */
function virtualBase(id: string, requestUrl: string): URL {
  const url = new URL(requestUrl);
  const marker = `/${ZIP_PATH_SEGMENT}/${id}/`;
  return new URL(url.origin + url.pathname.slice(0, url.pathname.indexOf(marker) + marker.length));
}

/** Unpacks an archive into the cache once; resolves null when its bytes are gone. */
const populating = new Map<string, Promise<ZipEntries | null>>();

function populate(id: string, cache: Cache, base: URL): Promise<ZipEntries | null> {
  return (async () => {
    const record = await getZipRecord(id);
    if (!record) return null;
    const entries = unzipEntries(record.bytes, record.title);
    await Promise.all(
      [...entries].map(([entryName, data]) =>
        cache.put(
          new URL(encodeEntryName(entryName), base),
          new Response(data as BlobPart, {
            headers: { "Content-Type": contentTypeFor(entryName), "Accept-Ranges": "bytes" },
          })
        )
      )
    );
    return entries;
  })();
}

/**
 * Zip caches are disposable copies of IndexedDB records: drop caches whose bytes
 * are gone, then keep only the newest ZIP_CACHE_MAX by record ts. Deleting one
 * costs a re-unpack on the next fetch, never data. This runs where caches are
 * created, so the cap holds even when a page reopens long-forgotten shelf URLs.
 */
async function sweepZipCaches(protectId: string): Promise<void> {
  const alive: { id: string; ts: number }[] = [];
  const cacheNames = (await caches.keys()).filter((cacheName) => cacheName.startsWith(`${ZIP_PATH_SEGMENT}/`));
  for (const cacheName of cacheNames) {
    const id = cacheName.slice(ZIP_PATH_SEGMENT.length + 1);
    const record = await getZipRecord(id);
    if (record) alive.push({ id, ts: record.ts });
    else await caches.delete(cacheName);
  }
  alive.sort((a, b) => b.ts - a.ts);
  let remaining = alive.length;
  for (const stale of [...alive].reverse()) {
    if (remaining <= ZIP_CACHE_MAX) break;
    if (stale.id === protectId || populating.has(stale.id)) continue;
    if (await caches.delete(zipCacheName(stale.id))) remaining--;
  }
}

/** HEAD gets headers without a body; Range gets a slice of the cached entry. */
async function respond(request: Request, cached: Response): Promise<Response> {
  if (request.method === "HEAD") return new Response(null, { status: cached.status, headers: cached.headers });
  const range = request.headers.get("Range");
  if (!range) return cached;
  const blob = await cached.blob(); // Disk-backed in practice; slicing does not copy it.
  const parsed = parseRange(range, blob.size);
  const headers = new Headers(cached.headers);
  if (parsed === "unsatisfiable") {
    headers.set("Content-Range", `bytes */${blob.size}`);
    return new Response(null, { status: 416, headers });
  }
  if (!parsed) return new Response(blob, { status: cached.status, headers });
  headers.set("Content-Range", `bytes ${parsed[0]}-${parsed[1]}/${blob.size}`);
  return new Response(blob.slice(parsed[0], parsed[1] + 1), { status: 206, headers });
}

function forbiddenNavigation(): Response {
  return new Response("Zipped publication entries cannot be opened as top-level documents.", { status: 403 });
}

function decodeHref(href: string): string {
  try {
    return decodeURIComponent(href);
  } catch {
    return href; // Entry names may contain a literal '%' that isn't valid encoding; serve raw then.
  }
}

function notFound(message: string): Response {
  return new Response(message, { status: 404 });
}
