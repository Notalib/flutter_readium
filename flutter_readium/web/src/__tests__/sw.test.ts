import { zipSync, strToU8 } from "fflate";

// Installs the `self` and Cache Storage stubs; must load before "../sw".
import { listeners, cachesStore, cachePuts, cacheFaults } from "./swScopeStub";
import { UnpackZipReply, zipCacheName } from "../utils/zipVirtual";
import "../sw";

const ZIP_ID = "id-1";
const track = new Uint8Array(100).map((_, i) => 65 + (i % 26));
const zipBytes = zipSync({
  "manifest.json": strToU8('{"metadata":{"title":"Zipped"}}'),
  "images/cover.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
  "track.mp3": track,
});

/** Sends an `unpack-zip` message the way the page does and returns the worker's reply. */
async function unpackZip(
  id: string,
  bytes: Uint8Array,
  title?: string,
  base = `https://app.example/readium-zip/${id}/`
): Promise<UnpackZipReply> {
  const replies: UnpackZipReply[] = [];
  const pending: Promise<unknown>[] = [];
  listeners.get("message")!({
    data: { type: "unpack-zip", id, base, bytes, title },
    ports: [{ postMessage: (reply: UnpackZipReply) => replies.push(reply) }],
    waitUntil: (p: Promise<unknown>) => pending.push(p),
  });
  await Promise.all(pending);
  return replies[0];
}

async function fetchVirtual(
  path: string,
  init?: { method?: string; fetchDest?: string; range?: string }
): Promise<Response> {
  const url = `https://app.example${path}`;
  const headers: Record<string, string> = {};
  if (init?.fetchDest) headers["sec-fetch-dest"] = init.fetchDest;
  if (init?.range) headers["Range"] = init.range;
  // Sec-Fetch-* names are forbidden request headers, so the Request constructor
  // would drop them; the worker only reads url/method/headers, so a shim works.
  const request = init?.fetchDest
    ? ({ url, method: init.method ?? "GET", headers: new Headers(headers) } as unknown as Request)
    : new Request(url, { method: init?.method, headers });
  const respondWith: Promise<Response>[] = [];
  listeners.get("fetch")!({
    request,
    respondWith: (r: Promise<Response>) => respondWith.push(r),
  });
  if (respondWith.length === 0) return new Response("not-handled", { status: 599 });
  return respondWith[0];
}

/** Follows the SW's 302 bounce for hrefs that don't match an entry byte-for-byte. */
async function fetchFollowingRedirect(path: string): Promise<Response> {
  const first = await fetchVirtual(path);
  if (first.status !== 302) return first;
  return fetchVirtual(new URL(first.headers.get("location")!).pathname);
}

beforeEach(async () => {
  cachesStore.clear();
  cachePuts.length = 0;
  cacheFaults.failPuts = false;
  expect(await unpackZip(ZIP_ID, zipBytes, "Zipped")).toEqual({ ok: true });
});

describe("service worker fetch handling", () => {
  it("serves a zip entry with its media type", async () => {
    const response = await fetchVirtual(`/readium-zip/${ZIP_ID}/manifest.json`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    expect(await response.json()).toEqual({ metadata: { title: "Zipped" } });
  });

  it("bounces over-encoded hrefs to the canonical entry URL", async () => {
    const response = await fetchFollowingRedirect(`/readium-zip/${ZIP_ID}/images/cover%2Epng`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
  });

  it("bounces case-mismatched hrefs to the canonical entry URL", async () => {
    const response = await fetchFollowingRedirect(`/readium-zip/${ZIP_ID}/IMAGES/COVER.PNG`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
  });

  it("serves a raw href whose percent sequence is malformed", async () => {
    const rawZip = zipSync({ "bad%zz.xhtml": strToU8("<html/>"), "manifest.json": strToU8('{"metadata":{"title":"t"}}') });
    await unpackZip("raw-zip", rawZip);
    const response = await fetchFollowingRedirect("/readium-zip/raw-zip/bad%zz.xhtml");
    expect(response.status).toBe(200);
  });

  it("answers HEAD with headers and no body", async () => {
    const response = await fetchVirtual(`/readium-zip/${ZIP_ID}/manifest.json`, { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    expect(await response.text()).toBe("");
  });

  it("404s unknown entries", async () => {
    expect((await fetchVirtual(`/readium-zip/${ZIP_ID}/missing.xhtml`)).status).toBe(404);
  });

  it("404s an unknown publication without creating a cache for it", async () => {
    const before = [...cachesStore.keys()];
    expect((await fetchVirtual("/readium-zip/other/manifest.json")).status).toBe(404);
    expect([...cachesStore.keys()]).toEqual(before);
  });

  it("rejects EPUB bytes instead of building a fake image gallery, leaving no cache", async () => {
    const epub = zipSync({
      mimetype: strToU8("application/epub+zip"),
      "META-INF/container.xml": strToU8("<container/>"),
      "OEBPS/cover.png": new Uint8Array([1]),
    });
    const reply = await unpackZip("epub", epub);
    expect(reply).toMatchObject({ ok: false, code: "FormatNotSupported" });
    expect((reply as { message: string }).message).toContain("EPUB");
    expect(cachesStore.has(zipCacheName("epub"))).toBe(false);
  });

  it("rejects bytes that are not a zip, leaving no cache", async () => {
    expect(await unpackZip("junk", strToU8("not a zip"))).toMatchObject({ ok: false, code: "FormatNotSupported" });
    expect(cachesStore.has(zipCacheName("junk"))).toBe(false);
  });

  it("rejects an archive with neither a manifest nor images, leaving no cache", async () => {
    const reply = await unpackZip("text", zipSync({ "readme.txt": strToU8("hi") }));
    expect(reply).toMatchObject({ ok: false, code: "FormatNotSupported" });
    expect(cachesStore.has(zipCacheName("text"))).toBe(false);
  });

  it("replies Unavailable and leaves no cache when storage rejects the entries", async () => {
    cacheFaults.failPuts = true;
    const reply = await unpackZip("full", zipBytes);
    expect(reply).toMatchObject({ ok: false, code: "Unavailable" });
    expect((reply as { message: string }).message).toContain("Could not store the unpacked publication");
    expect(cachesStore.has(zipCacheName("full"))).toBe(false);
  });

  it("synthesizes a DiViNa manifest for an image-only CBZ, natural-sorted", async () => {
    const cbz = zipSync({
      "page-10.png": new Uint8Array([1]),
      "page-2.png": new Uint8Array([2]),
      "page-1.png": new Uint8Array([3]),
      "cover.jpg": new Uint8Array([4]),
    });
    await unpackZip("cbz", cbz, "My Comic");
    const manifest = await (await fetchVirtual("/readium-zip/cbz/manifest.json")).json();
    expect(manifest.metadata.title).toBe("My Comic");
    expect(manifest.metadata.conformsTo[0]).toContain("divina");
    expect(manifest.readingOrder.map((l: { href: string }) => l.href)).toEqual([
      "cover.jpg",
      "page-1.png",
      "page-2.png",
      "page-10.png",
    ]);
    expect(manifest.readingOrder[1].type).toBe("image/png");
    // The synthesized manifest must not shadow real entries.
    expect((await fetchVirtual("/readium-zip/cbz/page-2.png")).status).toBe(200);
  });

  it("URL-encodes synthesized hrefs so special characters stay distinct", async () => {
    const cbz = zipSync({
      "page#1.png": new Uint8Array([1]),
      "page#2.png": new Uint8Array([2]),
    });
    await unpackZip("hash-cbz", cbz, "t");
    const manifest = await (await fetchVirtual("/readium-zip/hash-cbz/manifest.json")).json();
    expect(manifest.readingOrder.map((l: { href: string }) => l.href)).toEqual([
      "page%231.png",
      "page%232.png",
    ]);
    expect(Array.from(new Uint8Array(await (await fetchVirtual("/readium-zip/hash-cbz/page%231.png")).arrayBuffer()))).toEqual([1]);
    expect(Array.from(new Uint8Array(await (await fetchVirtual("/readium-zip/hash-cbz/page%232.png")).arrayBuffer()))).toEqual([2]);
  });

  it("refuses to serve an archive entry as a top-level document", async () => {
    const response = await fetchVirtual(`/readium-zip/${ZIP_ID}/manifest.json`, { fetchDest: "document" });
    expect(response.status).toBe(403);
    // The navigator's iframes still work.
    expect((await fetchVirtual(`/readium-zip/${ZIP_ID}/images/cover.png`, { fetchDest: "iframe" })).status).toBe(200);
  });

  it("slices a Range request out of the cached entry", async () => {
    const response = await fetchVirtual(`/readium-zip/${ZIP_ID}/track.mp3`, { range: "bytes=0-3" });
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe("bytes 0-3/100");
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
    expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual([65, 66, 67, 68]);
  });

  it("answers suffix and open-ended ranges", async () => {
    const suffix = await fetchVirtual(`/readium-zip/${ZIP_ID}/track.mp3`, { range: "bytes=-10" });
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("Content-Range")).toBe("bytes 90-99/100");
    const openEnded = await fetchVirtual(`/readium-zip/${ZIP_ID}/track.mp3`, { range: "bytes=90-" });
    expect(openEnded.headers.get("Content-Range")).toBe("bytes 90-99/100");
  });

  it("416s an unsatisfiable range", async () => {
    const response = await fetchVirtual(`/readium-zip/${ZIP_ID}/track.mp3`, { range: "bytes=500-" });
    expect(response.status).toBe(416);
    expect(response.headers.get("Content-Range")).toBe("bytes */100");
  });

  it("serves the whole entry for a range set it cannot slice", async () => {
    const response = await fetchVirtual(`/readium-zip/${ZIP_ID}/track.mp3`, { range: "bytes=0-3,10-13" });
    expect(response.status).toBe(200);
    expect((await response.arrayBuffer()).byteLength).toBe(100);
  });

  it("keeps the app's deployment path when caching and serving entries", async () => {
    await unpackZip("deep", zipBytes, "t", "https://app.example/reader/readium-zip/deep/");
    const response = await fetchVirtual("/reader/readium-zip/deep/images/cover.png");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
  });

  it("leaves unrelated requests to the network", async () => {
    const response = await fetchVirtual("/some/other/path");
    expect(response.status).toBe(599); // our "not-handled" sentinel
  });

  it("omits Content-Length on 206 and 416 answers", async () => {
    // A stored length would contradict the sliced body.
    const stored = cachesStore.get(zipCacheName(ZIP_ID))!;
    const key = `GET https://app.example/readium-zip/${ZIP_ID}/track.mp3`;
    stored.set(key, new Response(track, { headers: { "Content-Type": "audio/mpeg", "Content-Length": "100" } }));
    const partial = await fetchVirtual(`/readium-zip/${ZIP_ID}/track.mp3`, { range: "bytes=0-3" });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("Content-Length")).toBeNull();
    const unsatisfiable = await fetchVirtual(`/readium-zip/${ZIP_ID}/track.mp3`, { range: "bytes=500-" });
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get("Content-Length")).toBeNull();
  });

  it("serves leading-slash entries under the virtual root and stores nothing outside it", async () => {
    const hostile = zipSync({
      "manifest.json": strToU8('{"metadata":{"title":"t"}}'),
      "/abs.png": new Uint8Array([1]),
      "a/../../evil.png": new Uint8Array([2]),
    });
    expect(await unpackZip("evil", hostile)).toEqual({ ok: true });
    expect((await fetchVirtual("/readium-zip/evil/abs.png")).status).toBe(200);
    expect(cachePuts.filter((url) => url.includes("/readium-zip/evil/"))).toHaveLength(2);
    const outside = cachePuts.filter((url) => !url.startsWith("https://app.example/readium-zip/"));
    expect(outside).toEqual([]);
    expect([...cachesStore.keys()].filter((name) => name.includes("evil"))).toEqual([zipCacheName("evil")]);
    expect((await fetchVirtual("/readium-zip/evil/evil.png")).status).toBe(404);
  });
});
