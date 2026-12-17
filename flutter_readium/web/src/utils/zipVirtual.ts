/**
 * Virtual-origin plumbing for zipped publications, shared by the page bundle
 * (`zipStore.ts`) and the service worker (`sw.ts`).
 *
 * A picked zip is unpacked by the service worker into Cache Storage under an
 * opaque id and served as `<base>/readium-zip/<id>/…`, so the unmodified Readium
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

/** Archive id: creation time first (so orphans can be aged out), then a random part. */
export function newZipId(): string {
  return `${Date.now().toString(36)}-${crypto.randomUUID()}`;
}

/** Epoch ms an id was created at, or NaN when it is not one of ours. */
export function zipCreatedAt(id: string): number {
  const match = id.match(/^([0-9a-z]+)-/);
  return match ? parseInt(match[1], 36) : NaN;
}

/** Page → worker: unpack `bytes` into the archive's cache. `base` is the absolute virtual
 * base URL, ending in `/readium-zip/<id>/`. */
export type UnpackZipRequest = { type: "unpack-zip"; id: string; base: string; bytes: Uint8Array; title?: string };

/** Worker → page, over the request's MessagePort. */
export type UnpackZipReply = { ok: true } | { ok: false; code: string; message: string };

export type ZipEntries = Map<string, Uint8Array>;

/** Unpacks a zip into entry-name → bytes, dropping directories and any single wrapping folder.
 * Archives without a `manifest.json` (a plain image-only CBZ) get a DiViNa manifest
 * synthesized from their image entries, titled from `title` when given. */
export function unzipEntries(bytes: Uint8Array, title?: string): ZipEntries {
  let raw: Record<string, Uint8Array>;
  try {
    raw = unzipSync(bytes, {
      filter: (file) => !file.name.endsWith("/") && !isArchiveCruft(file.name) && !file.name.split("/").includes(".."),
    });
  } catch (err) {
    throw new Error(`Not a valid zip archive: ${err instanceof Error ? err.message : err}`);
  }
  // A leading "/" would resolve outside the archive's virtual root under `new URL(name, base)`.
  const entries = new Map<string, Uint8Array>();
  for (const [rawName, data] of Object.entries(raw)) {
    const entryName = rawName.replace(/^\/+/, "");
    if (entryName) entries.set(entryName, data);
  }
  dropSlashlessFolders(entries);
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
    if (!stripped.has("manifest.json")) {
      throw new Error("Zip archive has no manifest.json and no images to build one from");
    }
  }
  return stripped;
}

/** Some tools store a folder as an empty entry without the trailing slash; it would collide with the folder path. */
function dropSlashlessFolders(entries: ZipEntries): void {
  for (const [entryName, data] of [...entries]) {
    if (data.length > 0) continue;
    const prefix = `${entryName}/`;
    if ([...entries.keys()].some((other) => other.startsWith(prefix))) entries.delete(entryName);
  }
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
export function findEntryName(names: Iterable<string>, href: string): string | undefined {
  const known = new Set(names);
  if (known.has(href)) return href;
  const normalized = normalizeHref(href);
  if (known.has(normalized)) return normalized;
  const lower = normalized.toLowerCase();
  for (const entryName of known) {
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
