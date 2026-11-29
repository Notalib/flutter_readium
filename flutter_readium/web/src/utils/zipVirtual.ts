/**
 * Virtual-origin plumbing for zipped publications, shared by the page bundle
 * (`zipStore.ts`) and the service worker (`sw.ts`).
 *
 * A picked zip is stored in IndexedDB under an opaque id; the service worker
 * then serves it as `<base>/readium-zip/<id>/…` so the unmodified Readium
 * HttpFetcher, blob-frame `<base href>` and CSP all work as for a served
 * directory.
 */

import { unzipSync, strToU8 } from "fflate";

/** URL path segment under which zipped publications are served. */
export const ZIP_PATH_SEGMENT = "readium-zip";

/** Entry name as a URL path: encode each segment so `page#1.png` stays one file. */
export function encodeEntryName(entryName: string): string {
  return entryName.split("/").map(encodeURIComponent).join("/");
}

/** Cache Storage name under which the service worker serves one archive's entries. */
export function zipCacheName(id: string): string {
  return `${ZIP_PATH_SEGMENT}/${id}`;
}

/** File name the service worker is served under, next to readiumReader.js. */
export const SW_FILE_NAME = "readiumZipServiceWorker.js";

export type ZipEntries = Map<string, Uint8Array>;

/** Unpacks a zip into entry-name → bytes, dropping directories and any single wrapping folder.
 * Archives without a `manifest.json` (a plain image-only CBZ) get a DiViNa manifest
 * synthesized from their image entries, titled from `title` when given. */
export function unzipEntries(bytes: Uint8Array, title?: string): ZipEntries {
  let raw: Record<string, Uint8Array>;
  try {
    raw = unzipSync(bytes, { filter: (file) => !file.name.endsWith("/") && !isArchiveCruft(file.name) });
  } catch (err) {
    throw new Error(`Not a valid zip archive: ${err instanceof Error ? err.message : err}`);
  }
  const entries = new Map(Object.entries(raw));
  if (entries.size === 0) throw new Error("Zip archive is empty");
  const stripped = stripCommonRoot(entries);
  if (![...stripped.keys()].some((n) => normalizeHref(n).toLowerCase() === "manifest.json")) {
    // EPUBs are zips too; synthesizing a comic manifest from their images would
    // silently open a gallery of icons instead of the book. Archives that do
    // carry a manifest stay valid even inside an EPUB-style container.
    if ([...stripped.keys()].some((n) => n === "mimetype" || n.startsWith("META-INF/"))) {
      throw new Error("Opening EPUBs from bytes is not supported yet; open them from a URL instead");
    }
    synthesizeImageManifest(stripped, title);
  }
  return stripped;
}

/** macOS packaging cruft: AppleDouble resources, folder metadata. Left in, `._page.jpg`
 * becomes an unreadable page and `__MACOSX/` stops the wrapping folder from being stripped. */
function isArchiveCruft(entryName: string): boolean {
  const base = entryName.split("/").pop() ?? "";
  return entryName.startsWith("__MACOSX/") || base === ".DS_Store" || base.startsWith("._");
}

const IMAGE_EXTENSIONS = new Set(["jpg", "jpeg", "png", "gif", "svg", "webp", "avif"]);

function isImageEntry(entryName: string): boolean {
  const ext = entryName.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_EXTENSIONS.has(ext);
}

/** Builds a minimal DiViNa readingOrder from image entries, natural-sorted (page-2 before page-10). */
function synthesizeImageManifest(entries: ZipEntries, title?: string): void {
  const images = [...entries.keys()].filter(isImageEntry).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (images.length === 0) return;
  const manifest = {
    "@context": "https://readium.org/webpub-manifest/context.jsonld",
    metadata: {
      title: title || "Untitled",
      conformsTo: ["https://readium.org/webpub-manifest/profiles/divina"],
    },
    links: [{ rel: "self", href: "manifest.json", type: "application/webpub+json" }],
    // Entry names go through the URL layer, so encode each path segment:
    // `page#1.png` must not truncate to `page`. The SW decodes before lookup.
    readingOrder: images.map((entryName) => ({
      href: encodeEntryName(entryName),
      type: contentTypeFor(entryName),
    })),
  };
  entries.set("manifest.json", strToU8(JSON.stringify(manifest)));
}

/**
 * Zipped folders are often nested under one wrapping directory; strip it so
 * `manifest.json` sits at the virtual root.
 */
export function stripCommonRoot(entries: ZipEntries): ZipEntries {
  const names = [...entries.keys()];
  const firstSlash = names.map((n) => n.indexOf("/"));
  if (firstSlash.some((i) => i <= 0)) return entries;
  const root = names[0].slice(0, firstSlash[0] + 1);
  if (!names.every((n) => n.startsWith(root))) return entries;
  const stripped = new Map<string, Uint8Array>();
  for (const [entryName, data] of entries) stripped.set(entryName.slice(root.length), data);
  return stripped;
}

/** Normalizes a manifest href (percent-encoded, `./`, query/fragment) to a zip entry name. */
export function normalizeHref(href: string): string {
  let href2 = href.split(/[?#]/)[0];
  try {
    href2 = decodeURIComponent(href2);
  } catch {
    // Leave the raw form if it contains a stray % that isn't valid encoding.
  }
  return href2.replace(/^(\.\/|\/)+/, "");
}

/** Finds the zip entry name for a manifest href: exact, then normalized, then case-insensitive.
 * Only the href loses its query/fragment (EPUB selectors); entry names keep them,
 * or `page#1.png` and `page#2.png` would collide. */
export function findEntryName(entries: ZipEntries, href: string): string | undefined {
  if (entries.has(href)) return href;
  const normalized = normalizeHref(href);
  if (entries.has(normalized)) return normalized;
  const lower = normalized.toLowerCase();
  for (const entryName of entries.keys()) {
    if (entryName.replace(/^(\.\/|\/)+/, "").toLowerCase() === lower) return entryName;
  }
  return undefined;
}

const CONTENT_TYPES: Record<string, string> = {
  css: "text/css",
  html: "text/html",
  htm: "text/html",
  xhtml: "application/xhtml+xml",
  xml: "application/xml",
  opf: "application/oebps-package+xml",
  ncx: "application/x-dtbncx+xml",
  js: "text/javascript",
  json: "application/json",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  svg: "image/svg+xml",
  webp: "image/webp",
  avif: "image/avif",
  ttf: "font/ttf",
  otf: "font/otf",
  woff: "font/woff",
  woff2: "font/woff2",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/opus",
  wav: "audio/wav",
  webm: "audio/webm",
  mp4: "video/mp4",
  webvtt: "text/vtt",
  vtt: "text/vtt",
};

/** Best-effort media type for a zip entry, from its extension. */
export function contentTypeFor(entryName: string): string {
  const ext = entryName.split(".").pop()?.toLowerCase() ?? "";
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

/** Parses a `bytes=start-end` range into inclusive bounds. `"unsatisfiable"` means
 * answer 416; `null` means ignore the header and serve the whole entry (several
 * ranges or an unknown unit, RFC 7233 §3.1). */
export function parseRange(range: string, size: number): [number, number] | "unsatisfiable" | null {
  const match = range.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return "unsatisfiable";
  let start: number;
  let end: number;
  if (rawStart === "") {
    // Suffix range: last N bytes.
    const n = Number(rawEnd);
    if (!Number.isFinite(n) || n <= 0) return "unsatisfiable";
    start = Math.max(size - n, 0);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? size - 1 : Number(rawEnd);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return "unsatisfiable";
  return [start, Math.min(end, size - 1)];
}

// --- IndexedDB store shared by the page and the service worker ---

const DB_NAME = "flutter-readium-zip";
const STORE_NAME = "zips";

/** What one archive costs us in storage; used to expire abandoned picks. */
export interface ZipRecord {
  bytes: Uint8Array;
  /** Display title for synthesized manifests (picked file name, extension stripped). */
  title?: string;
  /** Epoch ms of the store, for orphan expiry. */
  ts: number;
}

export function openZipDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest): Promise<T> {
  const db = await openZipDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, mode);
      const request = run(tx.objectStore(STORE_NAME));
      let result: T;
      request.onsuccess = () => {
        result = request.result as T;
      };
      request.onerror = () => reject(request.error);
      // Writes are only durable at tx.oncomplete; closing the db before that
      // aborts the commit, so resolve here rather than at request.onsuccess.
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export function putZipBytes(id: string, bytes: Uint8Array, title?: string): Promise<undefined> {
  const record: ZipRecord = { bytes, title, ts: Date.now() };
  return withStore("readwrite", (store) => store.put(record, id));
}

export function getZipRecord(id: string): Promise<ZipRecord | undefined> {
  return withStore("readonly", (store) => store.get(id));
}

export async function deleteZipBytes(id: string): Promise<void> {
  await withStore("readwrite", (store) => store.delete(id));
}

/**
 * Deletes archives older than `maxAgeMs`. Archives left by closed or refreshed
 * tabs would otherwise accumulate forever. An archive still open in another
 * tab survives as long as the worker holds its unpacked copy; past the age
 * limit and a worker eviction it 404s — acceptable for session-local books.
 */
export async function sweepOldZips(maxAgeMs: number): Promise<void> {
  const cutoff = Date.now() - maxAgeMs;
  const db = await openZipDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const cursorRequest = tx.objectStore(STORE_NAME).openCursor();
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) return;
        const record = cursor.value as ZipRecord | undefined;
        if (!record || typeof record.ts !== "number" || record.ts < cutoff) cursor.delete();
        cursor.continue();
      };
      cursorRequest.onerror = () => reject(cursorRequest.error);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
