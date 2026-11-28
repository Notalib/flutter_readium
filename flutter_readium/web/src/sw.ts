/**
 * Service worker entry, built separately to lib/helpers/readiumZipServiceWorker.js.
 *
 * Serves `<base>/readium-zip/<id>/<href>` from zip bytes the page stored in
 * IndexedDB (`zipStore.ts`), so picked .webpub/.audiobook/.divina/.cbz archives
 * load through the same URL-based machinery as served directories.
 *
 * Unpacked entries live in Cache Storage (disk-backed, survives worker
 * eviction); IndexedDB stays the source of truth, so an evicted cache just
 * re-unpacks on the next fetch. The browser's cache answers Range requests
 * with 206 itself, so this file needs no range logic.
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

scope.addEventListener("fetch", (evt) => {
  const request = evt.request;
  if (request.method !== "GET" && request.method !== "HEAD") return;
  const match = new URL(request.url).pathname.match(PATH_RE);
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
  const cache = await caches.open(zipCacheName(id));
  const hit = await cache.match(request, { ignoreSearch: true });
  if (hit) return forMethod(request, hit);

  const base = new URL(`/${ZIP_PATH_SEGMENT}/${id}/`, request.url);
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
    if (!filled) return notFound(`unknown publication id: ${id}`);
    entries = filled;
  } catch (err) {
    return new Response(String(err), { status: 415 });
  }
  const refilled = await cache.match(request, { ignoreSearch: true });
  if (refilled) return forMethod(request, refilled);
  // Hrefs that don't match their entry byte-for-byte (case, %2E, a stray %):
  // resolve like a direct lookup and bounce the browser to the canonical URL.
  const href = decodeHref(new URL(request.url).pathname.slice(base.pathname.length));
  const entryName = findEntryName(entries, href);
  if (entryName) return Response.redirect(new URL(encodeEntryName(entryName), base).href, 302);
  return notFound(`no zip entry for: ${href}`);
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
          new Response(data as BlobPart, { headers: { "Content-Type": contentTypeFor(entryName) } })
        )
      )
    );
    return entries;
  })();
}

function forbiddenNavigation(): Response {
  return new Response("Zipped publication entries cannot be opened as top-level documents.", { status: 403 });
}

function forMethod(request: Request, response: Response): Response {
  if (request.method !== "HEAD") return response;
  return new Response(null, { status: response.status, headers: response.headers });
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
