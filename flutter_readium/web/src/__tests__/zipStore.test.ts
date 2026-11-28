import { strToU8 } from "fflate";

// Installs the IndexedDB and Cache Storage stubs; must load before the modules under test.
import { idbData, cachesStore } from "./swScopeStub";
import { zipCacheName } from "../utils/zipVirtual";
import { sweepZipCaches, zipIdFromVirtualUrl } from "../utils/zipStore";

function seedRecord(id: string, ts: number): void {
  idbData.set(id, { bytes: strToU8("zip"), ts });
}

beforeEach(() => {
  idbData.clear();
  cachesStore.clear();
});

describe("sweepZipCaches", () => {
  it("deletes caches whose IndexedDB record is gone", async () => {
    seedRecord("live", Date.now());
    await caches.open(zipCacheName("live"));
    await caches.open(zipCacheName("orphan"));
    await sweepZipCaches();
    expect(cachesStore.has(zipCacheName("live"))).toBe(true);
    expect(cachesStore.has(zipCacheName("orphan"))).toBe(false);
  });

  it("keeps only the newest three caches", async () => {
    const now = Date.now();
    for (const [id, ageMs] of [["a", 4000], ["b", 3000], ["c", 2000], ["d", 1000]] as [string, number][]) {
      seedRecord(id, now - ageMs);
      await caches.open(zipCacheName(id));
    }
    await sweepZipCaches();
    expect(cachesStore.has(zipCacheName("d"))).toBe(true);
    expect(cachesStore.has(zipCacheName("c"))).toBe(true);
    expect(cachesStore.has(zipCacheName("b"))).toBe(true);
    expect(cachesStore.has(zipCacheName("a"))).toBe(false);
  });

  it("ignores caches that are not zip archives", async () => {
    await caches.open("some-app-cache");
    await sweepZipCaches();
    expect(cachesStore.has("some-app-cache")).toBe(true);
  });
});

describe("zipIdFromVirtualUrl", () => {
  it("extracts the id from a virtual URL", () => {
    expect(zipIdFromVirtualUrl("https://app/base/readium-zip/abc-123/manifest.json")).toBe("abc-123");
  });

  it("returns undefined for served URLs", () => {
    expect(zipIdFromVirtualUrl("https://app/books/dir/manifest.json")).toBeUndefined();
  });
});
