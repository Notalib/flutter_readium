/**
 * Service worker entry, built separately to lib/helpers/readiumZipServiceWorker.js.
 *
 * Serves `<base>/readium-zip/<id>/<href>` from zip bytes the page stored in
 * IndexedDB (`zipStore.ts`), so picked .webpub/.audiobook/.divina/.cbz archives
 * load through the same URL-based machinery as served directories.
 */

import {
  ZipEntries,
  ZIP_PATH_SEGMENT,
  unzipEntries,
  findEntry,
  contentTypeFor,
  parseRange,
  getZipRecord,
  deleteZipBytes,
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

/** Unpacked zips, keyed by id; rebuilt from IndexedDB after worker eviction.
 * LRU-capped: a book that falls out still reopens, it just unpacks again. */
const unpacked = new Map<string, ZipEntries>();
const UNPACKED_MAX = 3;

function rememberUnpacked(id: string, entries: ZipEntries): void {
  unpacked.delete(id);
  unpacked.set(id, entries);
  while (unpacked.size > UNPACKED_MAX) {
    unpacked.delete(unpacked.keys().next().value as string);
  }
}

scope.addEventListener("install", (evt) => {
  evt.waitUntil(scope.skipWaiting());
});

scope.addEventListener("activate", (evt) => {
  evt.waitUntil(scope.clients.claim());
});

scope.addEventListener("message", (evt) => {
  const { type, id } = (evt.data ?? {}) as { type?: string; id?: string };
  if (type === "revoke-zip" && id) {
    unpacked.delete(id);
    // The page already deletes from IndexedDB; do it too for page-less revokes.
    deleteZipBytes(id).catch(() => {});
  }
});

const PATH_RE = new RegExp(`/${ZIP_PATH_SEGMENT}/([^/]+)/(.*)`);

scope.addEventListener("fetch", (evt) => {
  const request = evt.request;
  if (request.method !== "GET") return;
  const match = new URL(request.url).pathname.match(PATH_RE);
  if (!match) return;
  // Entry names may contain a literal '%' that isn't valid encoding; serve raw then.
  let href: string;
  try {
    href = decodeURIComponent(match[2]);
  } catch {
    href = match[2];
  }
  // NOTE: archive content is served on the app's origin, so HTML/SVG entries
  // can run scripts there like any served web publication. Only open archives
  // from sources the user trusts.
  evt.respondWith(serve(match[1], href, request));
});

async function serve(id: string, href: string, request: Request): Promise<Response> {
  let entries = unpacked.get(id);
  if (entries) {
    // Touch: keep recently-served archives cached ahead of stale ones.
    rememberUnpacked(id, entries);
  } else {
    const record = await getZipRecord(id);
    if (!record) return notFound(`unknown publication id: ${id}`);
    try {
      entries = unzipEntries(record.bytes, record.title);
    } catch (err) {
      return new Response(String(err), { status: 415 });
    }
    rememberUnpacked(id, entries);
  }
  const data = findEntry(entries, href);
  if (!data) return notFound(`no zip entry for: ${href}`);

  const headers: Record<string, string> = {
    "Content-Type": contentTypeFor(href),
    "Accept-Ranges": "bytes",
  };
  const range = request.headers.get("Range");
  if (range) {
    const sliced = parseRange(range, data.byteLength);
    if (sliced) {
      headers["Content-Range"] = `bytes ${sliced[0]}-${sliced[1]}/${data.byteLength}`;
      headers["Content-Length"] = String(sliced[1] - sliced[0] + 1);
      return new Response(data.slice(sliced[0], sliced[1] + 1), { status: 206, headers });
    }
    return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${data.byteLength}` } });
  }
  headers["Content-Length"] = String(data.byteLength);
  return new Response(data as BlobPart, { headers });
}

function notFound(message: string): Response {
  return new Response(message, { status: 404 });
}
