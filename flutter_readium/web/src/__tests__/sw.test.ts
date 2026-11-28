import { zipSync, strToU8 } from "fflate";

// Installs the `self`, IndexedDB and Cache Storage stubs; must load before "./sw".
import { listeners, idbData, cachesStore, cachePuts } from "./swScopeStub";
import "../sw";

const ZIP_ID = "id-1";
const zipBytes = zipSync({
  "manifest.json": strToU8('{"metadata":{"title":"Zipped"}}'),
  "images/cover.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
});

async function fetchVirtual(
  path: string,
  init?: { method?: string; fetchDest?: string }
): Promise<Response> {
  const url = `https://app.example${path}`;
  // Sec-Fetch-* names are forbidden request headers, so the Request constructor
  // would drop them; the worker only reads url/method/headers, so a shim works.
  const request = init?.fetchDest
    ? ({ url, method: init.method ?? "GET", headers: new Headers({ "sec-fetch-dest": init.fetchDest }) } as unknown as Request)
    : new Request(url, { method: init?.method });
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

beforeEach(() => {
  idbData.clear();
  cachesStore.clear();
  cachePuts.length = 0;
  idbData.set(ZIP_ID, { bytes: zipBytes, title: "Zipped", ts: Date.now() });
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
    idbData.set("raw-zip", { bytes: rawZip, ts: Date.now() });
    const response = await fetchFollowingRedirect("/readium-zip/raw-zip/bad%zz.xhtml");
    expect(response.status).toBe(200);
  });

  it("answers HEAD with headers and no body", async () => {
    const response = await fetchVirtual(`/readium-zip/${ZIP_ID}/manifest.json`, { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    expect(await response.text()).toBe("");
  });

  it("404s unknown publications and entries", async () => {
    expect((await fetchVirtual("/readium-zip/other/manifest.json")).status).toBe(404);
    expect((await fetchVirtual(`/readium-zip/${ZIP_ID}/missing.xhtml`)).status).toBe(404);
  });

  it("rejects EPUB bytes with a clear 415 instead of a fake image gallery", async () => {
    const epub = zipSync({
      mimetype: strToU8("application/epub+zip"),
      "META-INF/container.xml": strToU8("<container/>"),
      "OEBPS/cover.png": new Uint8Array([1]),
    });
    idbData.set("epub", { bytes: epub, ts: Date.now() });
    const response = await fetchVirtual("/readium-zip/epub/manifest.json");
    expect(response.status).toBe(415);
    expect(await response.text()).toContain("EPUB");
  });

  it("synthesizes a DiViNa manifest for an image-only CBZ, natural-sorted", async () => {
    const cbz = zipSync({
      "page-10.png": new Uint8Array([1]),
      "page-2.png": new Uint8Array([2]),
      "page-1.png": new Uint8Array([3]),
      "cover.jpg": new Uint8Array([4]),
    });
    idbData.set("cbz", { bytes: cbz, title: "My Comic", ts: Date.now() });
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
    idbData.set("hash-cbz", { bytes: cbz, title: "t", ts: Date.now() });
    const manifest = await (await fetchVirtual("/readium-zip/hash-cbz/manifest.json")).json();
    expect(manifest.readingOrder.map((l: { href: string }) => l.href)).toEqual([
      "page%231.png",
      "page%232.png",
    ]);
    expect(Array.from(new Uint8Array(await (await fetchVirtual("/readium-zip/hash-cbz/page%231.png")).arrayBuffer()))).toEqual([1]);
    expect(Array.from(new Uint8Array(await (await fetchVirtual("/readium-zip/hash-cbz/page%232.png")).arrayBuffer()))).toEqual([2]);
  });

  it("unpacks a fresh archive once for concurrent requests", async () => {
    // A manifest plus its resource arriving together must share one decompress,
    // not each unpack the whole archive: two entries, so two puts total.
    const [manifest, image] = await Promise.all([
      fetchVirtual(`/readium-zip/${ZIP_ID}/manifest.json`),
      fetchVirtual(`/readium-zip/${ZIP_ID}/images/cover.png`),
    ]);
    expect(manifest.status).toBe(200);
    expect(image.status).toBe(200);
    expect(cachePuts).toHaveLength(2);
  });

  it("refuses to serve an archive entry as a top-level document", async () => {
    const response = await fetchVirtual(`/readium-zip/${ZIP_ID}/manifest.json`, { fetchDest: "document" });
    expect(response.status).toBe(403);
    // The navigator's iframes still work.
    expect((await fetchVirtual(`/readium-zip/${ZIP_ID}/images/cover.png`, { fetchDest: "iframe" })).status).toBe(200);
  });

  it("leaves unrelated requests to the network", async () => {
    const response = await fetchVirtual("/some/other/path");
    expect(response.status).toBe(599); // our "not-handled" sentinel
  });

  it("drops the cache and bytes on revoke-zip, then 404s", async () => {
    // First fetch unpacks and caches the zip.
    expect((await fetchVirtual(`/readium-zip/${ZIP_ID}/manifest.json`)).status).toBe(200);
    expect(cachesStore.has(`readium-zip/${ZIP_ID}`)).toBe(true);
    listeners.get("message")!({ data: { type: "revoke-zip", id: ZIP_ID } });
    await new Promise((resolve) => setTimeout(resolve, 20)); // let the IDB delete settle
    expect(cachesStore.has(`readium-zip/${ZIP_ID}`)).toBe(false);
    expect((await fetchVirtual(`/readium-zip/${ZIP_ID}/manifest.json`)).status).toBe(404);
  });
});
