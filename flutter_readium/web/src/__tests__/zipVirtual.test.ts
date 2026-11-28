import { zipSync, strToU8 } from "fflate";

import {
  unzipEntries,
  stripCommonRoot,
  normalizeHref,
  findEntry,
  contentTypeFor,
  parseRange,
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

describe("findEntry", () => {
  const entries = new Map<string, Uint8Array>([
    ["manifest.json", strToU8("{}")],
    ["OEBPS/Chapter One.xhtml", strToU8("x")],
  ]);

  it("finds exact hrefs", () => {
    expect(findEntry(entries, "manifest.json")).toBeDefined();
  });

  it("finds percent-encoded hrefs", () => {
    expect(findEntry(entries, "OEBPS/Chapter%20One.xhtml")).toBeDefined();
  });

  it("finds case-insensitively as a fallback", () => {
    expect(findEntry(entries, "oebps/chapter one.xhtml")).toBeDefined();
  });

  it("returns undefined for unknown hrefs", () => {
    expect(findEntry(entries, "missing.xhtml")).toBeUndefined();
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
    ["bytes=0-99", 1000, [0, 99] as [number, number]],
    ["bytes=500-", 1000, [500, 999] as [number, number]],
    ["bytes=-200", 1000, [800, 999] as [number, number]],
    ["bytes=900-2000", 1000, [900, 999] as [number, number]],
    ["bytes=1000-", 1000, null],
    ["bytes=200-100", 1000, null],
    ["bytes=-0", 1000, null],
    ["items=0-10", 1000, null],
  ])("parses %s against size %i as %s", (range, size, expected) => {
    expect(parseRange(range, size)).toEqual(expected);
  });
});
