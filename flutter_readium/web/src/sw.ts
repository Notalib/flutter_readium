/**
 * Service worker entry, built separately to lib/helpers/readiumZipServiceWorker.js.
 *
 * Serves `<base>/readium-zip/<id>/<href>` for picked .webpub/.audiobook/.divina/.cbz
 * archives. The page sends the zip bytes in an `unpack-zip` message (`zipStore.ts`);
 * the worker unpacks them into Cache Storage and replies before the open resolves.
 * The page deletes the cache again when the publication closes.
 *
 * The Cache API hands back the stored 200 unchanged for a Range request (checked in
 * Chrome: answering a range request with 200 is a network error), so range slicing
 * stays ours to do.
 */

import {
  UnpackZipRequest,
  UnpackZipReply,
  ZipEntries,
  ZIP_PATH_SEGMENT,
  unzipEntries,
  findEntryName,
  encodeEntryName,
  contentTypeFor,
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
  addEventListener(
    type: "message",
    listener: (evt: { data: unknown; ports: readonly MessagePort[]; waitUntil(f: Promise<unknown>): void }) => void
  ): void;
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
  const request = evt.data as Partial<UnpackZipRequest> | undefined;
  const port = evt.ports[0];
  if (request?.type !== "unpack-zip" || !port) return;
  // waitUntil keeps the worker alive through a long unpack.
  evt.waitUntil(unpack(request as UnpackZipRequest).then((reply) => port.postMessage(reply)));
});

async function unpack({ id, base, bytes, title }: UnpackZipRequest): Promise<UnpackZipReply> {
  let entries: ZipEntries;
  try {
    entries = unzipEntries(bytes, title);
  } catch (err) {
    return { ok: false, code: "FormatNotSupported", message: err instanceof Error ? err.message : String(err) };
  }
  try {
    const cache = await caches.open(zipCacheName(id));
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
  } catch (err) {
    await caches.delete(zipCacheName(id)).catch(() => false); // Never leave a half-filled archive behind.
    return { ok: false, code: "Unavailable", message: `Not enough browser storage to unpack this publication: ${err}` };
  }
  return { ok: true };
}

const PATH_RE = new RegExp(`/${ZIP_PATH_SEGMENT}/([^/]+)/(.*)`);

// A HEAD request does not match a stored GET without ignoreMethod (checked in Chrome).
const CACHE_MATCH = { ignoreSearch: true, ignoreMethod: true } as const;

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
  // has() first: open() would create an empty cache for an unknown id.
  if (!(await caches.has(zipCacheName(id)))) return notFound(`unknown publication id: ${id}`);
  const cache = await caches.open(zipCacheName(id));
  const hit = await cache.match(request, CACHE_MATCH);
  if (hit) return respond(request, hit);

  // Hrefs that don't match their entry byte-for-byte (case, %2E, a stray %):
  // resolve like a direct lookup and bounce the browser to the canonical URL.
  const base = virtualBase(id, request.url);
  const hrefBelowBase = (url: string) => decodeHref(new URL(url).pathname.slice(base.pathname.length));
  const names = (await cache.keys()).map((key) => hrefBelowBase(key.url));
  const href = hrefBelowBase(request.url);
  const entryName = findEntryName(names, href);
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
    headers.delete("Content-Length");
    return new Response(null, { status: 416, headers });
  }
  if (!parsed) return new Response(blob, { status: cached.status, headers });
  headers.set("Content-Range", `bytes ${parsed[0]}-${parsed[1]}/${blob.size}`);
  headers.delete("Content-Length");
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
