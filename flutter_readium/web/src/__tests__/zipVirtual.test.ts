import { zipSync, strToU8, strFromU8 } from "fflate";

import {
  unzipEntries,
  stripCommonRoot,
  normalizeHref,
  findEntryName,
  encodeEntryName,
  contentTypeFor,
  parseRange,
  newZipId,
  zipCreatedAt,
} from "../utils/zipVirtual";

describe("unzipEntries", () => {
  it("unpacks entries and drops directory entries", () => {
    const bytes = zipSync({
      "manifest.json": strToU8("{}"),
      "assets/": new Uint8Array(0),
      "assets/cover.jpg": strToU8("img"),
    });
    const entries = unzipEntries(bytes);
    expect([...entries.keys()].sort()).toEqual(["assets/cover.jpg", "manifest.json"]);
    expect(entries.get("manifest.json")).toEqual(strToU8("{}"));
  });

  it("strips a single wrapping folder so manifest.json sits at the root", () => {
    const bytes = zipSync({
      "book/manifest.json": strToU8("{}"),
      "book/cover.jpg": strToU8("img"),
    });
    const entries = unzipEntries(bytes);
    expect([...entries.keys()].sort()).toEqual(["cover.jpg", "manifest.json"]);
  });

  it("drops macOS packaging cruft so it neither blocks the root strip nor becomes a page", () => {
    const withRoot = zipSync({
      "book/manifest.json": strToU8("{}"),
      "book/page.jpg": strToU8("img"),
      "__MACOSX/book/._page.jpg": strToU8("resource fork"),
      "__MACOSX/._book": new Uint8Array(0),
      ".DS_Store": strToU8("ds"),
    });
    expect([...unzipEntries(withRoot).keys()].sort()).toEqual(["manifest.json", "page.jpg"]);

    const plainCbz = zipSync({
      "page-1.jpg": strToU8("img"),
      "._page-1.jpg": strToU8("resource fork"),
    });
    const readingOrder = (JSON.parse(strFromU8(unzipEntries(plainCbz).get("manifest.json")!)).readingOrder as {
      href: string;
    }[]).map((link) => link.href);
    expect(readingOrder).toEqual(["page-1.jpg"]);
  });

  it("keeps layout when entries live at the root", () => {
    const bytes = zipSync({
      "manifest.json": strToU8("{}"),
      "a/b.xhtml": strToU8("x"),
    });
    expect([...unzipEntries(bytes).keys()].sort()).toEqual(["a/b.xhtml", "manifest.json"]);
  });

  it("throws for non-zip bytes", () => {
    expect(() => unzipEntries(strToU8("not a zip"))).toThrow(/Not a valid zip/);
  });

  it("throws for EPUB bytes instead of synthesizing an image gallery", () => {
    const bytes = zipSync({
      mimetype: strToU8("application/epub+zip"),
      "META-INF/container.xml": strToU8("<container/>"),
      "OEBPS/cover.png": strToU8("img"),
    });
    expect(() => unzipEntries(bytes)).toThrow(/EPUB/);
  });

  it("keeps a manifest-bearing archive valid inside an EPUB-style container", () => {
    const bytes = zipSync({
      mimetype: strToU8("application/epub+zip"),
      "manifest.json": strToU8("{}"),
    });
    expect([...unzipEntries(bytes).keys()].sort()).toEqual(["manifest.json", "mimetype"]);
  });
});

describe("unzipEntries path safety", () => {
  it("strips leading slashes so entries stay under the virtual root", () => {
    const bytes = zipSync({ "manifest.json": strToU8("{}"), "/abs.png": strToU8("img"), "//twice.png": strToU8("img") });
    expect([...unzipEntries(bytes).keys()].sort()).toEqual(["abs.png", "manifest.json", "twice.png"]);
  });

  it("skips entries with a `..` segment", () => {
    const bytes = zipSync({
      "manifest.json": strToU8("{}"),
      "a/../../evil.png": strToU8("img"),
      "../up.png": strToU8("img"),
      "ok..name.png": strToU8("img"),
    });
    expect([...unzipEntries(bytes).keys()].sort()).toEqual(["manifest.json", "ok..name.png"]);
  });

  it("drops a folder entry stored without a trailing slash", () => {
    const bytes = zipSync({
      "manifest.json": strToU8("{}"),
      images: new Uint8Array(0),
      "images/cover.jpg": strToU8("img"),
      empty: new Uint8Array(0),
    });
    // A genuinely empty file with no children stays.
    expect([...unzipEntries(bytes).keys()].sort()).toEqual(["empty", "images/cover.jpg", "manifest.json"]);
  });

  it("throws when there is neither a manifest nor images to build one from", () => {
    expect(() => unzipEntries(zipSync({ "readme.txt": strToU8("hi") }))).toThrow(
      "Zip archive has no manifest.json and no images to build one from"
    );
  });
});

describe("zip ids", () => {
  it("round-trips the creation time", () => {
    const before = Date.now();
    const id = newZipId();
    const createdAt = zipCreatedAt(id);
    expect(createdAt).toBeGreaterThanOrEqual(before);
    expect(createdAt).toBeLessThanOrEqual(Date.now());
  });

  it("gives distinct ids", () => {
    expect(newZipId()).not.toBe(newZipId());
  });

  it.each(["", "!!-abc", "UPPER-1", "-abc", "plainword"])("returns NaN for malformed id %j", (id) => {
    expect(zipCreatedAt(id)).toBeNaN();
  });
});

describe("normalizeHref", () => {
  it.each([
    ["./chapter 1.xhtml", "chapter 1.xhtml"],
    ["/dir/file.xhtml", "dir/file.xhtml"],
    ["chap%201.xhtml#p2", "chap 1.xhtml"],
    ["chap%201.xhtml?x=1", "chap 1.xhtml"],
    ["bad%zz.xhtml", "bad%zz.xhtml"],
  ])("normalizes %s to %s", (href, expected) => {
    expect(normalizeHref(href)).toBe(expected);
  });
});

describe("findEntryName", () => {
  const entries = ["manifest.json", "OEBPS/Chapter One.xhtml"];

  it("finds exact hrefs", () => {
    expect(findEntryName(entries, "manifest.json")).toBe("manifest.json");
  });

  it("finds percent-encoded hrefs", () => {
    expect(findEntryName(entries, "OEBPS/Chapter%20One.xhtml")).toBe("OEBPS/Chapter One.xhtml");
  });

  it("finds case-insensitively as a fallback", () => {
    expect(findEntryName(entries, "oebps/chapter one.xhtml")).toBe("OEBPS/Chapter One.xhtml");
  });

  it("returns undefined for unknown hrefs", () => {
    expect(findEntryName(entries, "missing.xhtml")).toBeUndefined();
  });
});

describe("encodeEntryName", () => {
  it("encodes each path segment so special characters stay in one file", () => {
    expect(encodeEntryName("images/page#1.png")).toBe("images/page%231.png");
    expect(encodeEntryName("chap 1.xhtml")).toBe("chap%201.xhtml");
  });
});

describe("contentTypeFor", () => {
  it.each([
    ["a/b.xhtml", "application/xhtml+xml"],
    ["cover.jpg", "image/jpeg"],
    ["track1.mp3", "audio/mpeg"],
    ["style.css", "text/css"],
    ["weird.bin", "application/octet-stream"],
  ])("maps %s to %s", (name, expected) => {
    expect(contentTypeFor(name)).toBe(expected);
  });
});

describe("stripCommonRoot", () => {
  it("does not strip when entries share no single folder", () => {
    const entries = new Map<string, Uint8Array>([
      ["a/x", strToU8("")],
      ["b/y", strToU8("")],
    ]);
    expect(stripCommonRoot(entries)).toBe(entries);
  });
});

describe("parseRange", () => {
  it.each([
    ["bytes=0-99", [0, 99]],
    ["bytes=500-", [500, 999]],
    ["bytes=-200", [800, 999]],
    ["bytes=900-2000", [900, 999]],
  ] as [string, [number, number]][])("parses %s against 1000 bytes as %s", (range, expected) => {
    expect(parseRange(range, 1000)).toEqual(expected);
  });

  it.each(["bytes=1000-", "bytes=200-100", "bytes=-0"])("416s %s", (range) => {
    expect(parseRange(range, 1000)).toBe("unsatisfiable");
  });

  // Unparsable ranges are ignored per RFC 7233 §3.1, not answered with 416.
  it.each(["bytes=0-99,200-299", "items=0-10", "bytes="])("ignores %s so the whole entry is served", (range) => {
    expect(parseRange(range, 1000)).toBeNull();
  });
});
