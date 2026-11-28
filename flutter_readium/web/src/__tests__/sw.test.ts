import { zipSync, strToU8 } from "fflate";

// Installs the `self` and IndexedDB stubs; must load before "./sw".
import { listeners, idbData } from "./swScopeStub";
import "../sw";

const ZIP_ID = "id-1";
const zipBytes = zipSync({
  "manifest.json": strToU8('{"metadata":{"title":"Zipped"}}'),
  "images/cover.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
});

async function fetchVirtual(path: string, headers: Record<string, string> = {}): Promise<Response> {
  const respondWith: Promise<Response>[] = [];
  listeners.get("fetch")!({
    request: new Request(`https://app.example${path}`, { headers }),
    respondWith: (r: Promise<Response>) => respondWith.push(r),
  });
  if (respondWith.length === 0) return new Response("not-handled", { status: 599 });
  return respondWith[0];
}

beforeEach(() => {
  idbData.set(ZIP_ID, { bytes: zipBytes, title: "Zipped", ts: Date.now() });
});

describe("service worker fetch handling", () => {
  it("serves a zip entry with its media type", async () => {
    const response = await fetchVirtual(`/readium-zip/${ZIP_ID}/manifest.json`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    expect(await response.json()).toEqual({ metadata: { title: "Zipped" } });
  });

  it("percent-decodes hrefs", async () => {
    const response = await fetchVirtual(`/readium-zip/${ZIP_ID}/images/cover%2Epng`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
  });

  it("serves byte ranges with 206", async () => {
    const response = await fetchVirtual(`/readium-zip/${ZIP_ID}/images/cover.png`, { Range: "bytes=1-2" });
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe("bytes 1-2/4");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([0x50, 0x4e]));
  });

  it("answers an unsatisfiable range with 416", async () => {
    const response = await fetchVirtual(`/readium-zip/${ZIP_ID}/images/cover.png`, { Range: "bytes=9-" });
    expect(response.status).toBe(416);
  });

  it("404s unknown publications and entries", async () => {
    expect((await fetchVirtual("/readium-zip/other/manifest.json")).status).toBe(404);
    expect((await fetchVirtual(`/readium-zip/${ZIP_ID}/missing.xhtml`)).status).toBe(404);
  });

  it("serves a raw href whose percent sequence is malformed", async () => {
    const rawZip = zipSync({ "bad%zz.xhtml": strToU8("<html/>"), "manifest.json": strToU8('{"metadata":{"title":"t"}}') });
    idbData.set("raw-zip", { bytes: rawZip, ts: Date.now() });
    const response = await fetchVirtual("/readium-zip/raw-zip/bad%zz.xhtml");
    expect(response.status).toBe(200);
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
    idbData.set("hash-cbz", { bytes: cbz, ts: Date.now() });
    const manifest = await (await fetchVirtual("/readium-zip/hash-cbz/manifest.json")).json();
    expect(manifest.readingOrder.map((l: { href: string }) => l.href)).toEqual([
      "page%231.png",
      "page%232.png",
    ]);
    expect(Array.from(new Uint8Array(await (await fetchVirtual("/readium-zip/hash-cbz/page%231.png")).arrayBuffer()))).toEqual([1]);
    expect(Array.from(new Uint8Array(await (await fetchVirtual("/readium-zip/hash-cbz/page%232.png")).arrayBuffer()))).toEqual([2]);
  });

  it("leaves unrelated requests to the network", async () => {
    const response = await fetchVirtual("/some/other/path");
    expect(response.status).toBe(599); // our "not-handled" sentinel
  });

  it("drops the unpacked copy on revoke-zip, then 404s from evicted IndexedDB", async () => {
    // First fetch unpacks and caches the zip in the worker.
    expect((await fetchVirtual(`/readium-zip/${ZIP_ID}/manifest.json`)).status).toBe(200);
    listeners.get("message")!({ data: { type: "revoke-zip", id: ZIP_ID } });
    await new Promise((resolve) => setTimeout(resolve, 20)); // let the IDB delete settle
    expect((await fetchVirtual(`/readium-zip/${ZIP_ID}/manifest.json`)).status).toBe(404);
  });
});
