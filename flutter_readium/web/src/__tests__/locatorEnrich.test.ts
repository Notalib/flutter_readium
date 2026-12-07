/**
 * Unit tests for navigators/locatorEnrich.ts → enrichWithTotalProgression and withTocHref.
 *
 * Formula: (position - 1 + progression) / totalPositions, clamped to [0, 1].
 * Falls back gracefully when position or progression are absent.
 */

import { Link, Locator, LocatorLocations } from "@readium/shared";
import { enrichWithTotalProgression, findAudioTocLink, withTocHref } from "../navigators/locatorEnrich";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeLocator(opts: {
  href?: string;
  position?: number;
  progression?: number;
}): Locator {
  return new Locator({
    href: opts.href ?? "chap1.xhtml",
    type: "text/html",
    locations: new LocatorLocations({
      position: opts.position,
      progression: opts.progression,
    }),
  });
}

// ---------------------------------------------------------------------------
// Guard cases — locator returned unchanged
// ---------------------------------------------------------------------------

describe("enrichWithTotalProgression — guard cases", () => {
  it("returns locator unchanged when totalPositions is 0", () => {
    const loc = makeLocator({ position: 1, progression: 0 });
    const result = enrichWithTotalProgression(loc, 0);
    expect(result).toBe(loc);
  });

  it("returns locator unchanged when totalPositions is negative", () => {
    const loc = makeLocator({ position: 1, progression: 0 });
    const result = enrichWithTotalProgression(loc, -5);
    expect(result).toBe(loc);
  });

  it("returns locator unchanged when position is undefined", () => {
    const loc = makeLocator({ progression: 0.5 });
    const result = enrichWithTotalProgression(loc, 10);
    expect(result).toBe(loc);
  });

  it("returns locator unchanged when position is 0", () => {
    const loc = makeLocator({ position: 0, progression: 0.5 });
    const result = enrichWithTotalProgression(loc, 10);
    expect(result).toBe(loc);
  });

  it("returns locator unchanged when position is negative", () => {
    const loc = makeLocator({ position: -1, progression: 0.5 });
    const result = enrichWithTotalProgression(loc, 10);
    expect(result).toBe(loc);
  });
});

// ---------------------------------------------------------------------------
// Normal computation
// ---------------------------------------------------------------------------

describe("enrichWithTotalProgression — normal computation", () => {
  it("computes totalProgression for position=1, progression=0 (start of publication)", () => {
    // (1 - 1 + 0) / 10 = 0
    const loc = makeLocator({ position: 1, progression: 0 });
    const result = enrichWithTotalProgression(loc, 10);
    expect(result.locations.totalProgression).toBeCloseTo(0.0);
  });

  it("computes totalProgression for position=1, progression=0.5 (mid first page)", () => {
    // (1 - 1 + 0.5) / 10 = 0.05
    const loc = makeLocator({ position: 1, progression: 0.5 });
    const result = enrichWithTotalProgression(loc, 10);
    expect(result.locations.totalProgression).toBeCloseTo(0.05);
  });

  it("computes totalProgression for position=5, progression=0 (mid publication, paginated)", () => {
    // (5 - 1 + 0) / 10 = 0.4
    const loc = makeLocator({ position: 5, progression: 0 });
    const result = enrichWithTotalProgression(loc, 10);
    expect(result.locations.totalProgression).toBeCloseTo(0.4);
  });

  it("computes totalProgression for last position with full progression (end of publication)", () => {
    // (10 - 1 + 1.0) / 10 = 1.0
    const loc = makeLocator({ position: 10, progression: 1.0 });
    const result = enrichWithTotalProgression(loc, 10);
    expect(result.locations.totalProgression).toBeCloseTo(1.0);
  });

  it("falls back to progression=0 when progression is undefined", () => {
    // (3 - 1 + 0) / 10 = 0.2
    const loc = makeLocator({ position: 3 }); // progression undefined
    const result = enrichWithTotalProgression(loc, 10);
    expect(result.locations.totalProgression).toBeCloseTo(0.2);
  });

  it("clamps raw value > 1 to 1.0", () => {
    // (10 - 1 + 1.5) / 10 = 1.05 → clamped to 1.0
    const loc = makeLocator({ position: 10, progression: 1.5 });
    const result = enrichWithTotalProgression(loc, 10);
    expect(result.locations.totalProgression).toBe(1.0);
  });

  it("clamps raw value < 0 to 0.0", () => {
    // Negative progression (out-of-range but defensively handled):
    // raw = (1 - 1 + (-0.5)) / 10 = -0.05 → clamped to 0.0
    const loc = makeLocator({ position: 1, progression: -0.5 });
    const result = enrichWithTotalProgression(loc, 10);
    expect(result.locations.totalProgression).toBe(0.0);
  });

  it("preserves all other location fields on the returned locator", () => {
    const locator = new Locator({
      href: "chap5.xhtml",
      type: "text/html",
      title: "Chapter 5",
      locations: new LocatorLocations({
        position: 5,
        progression: 0.25,
        fragments: ["sec2"],
        otherLocations: new Map([["tocHref", "chap5.xhtml"]]),
      }),
    });
    const result = enrichWithTotalProgression(locator, 10);
    expect(result.href).toBe("chap5.xhtml");
    expect(result.title).toBe("Chapter 5");
    expect(result.locations.position).toBe(5);
    expect(result.locations.progression).toBe(0.25);
    expect(result.locations.fragments).toContain("sec2");
    expect(result.locations.otherLocations?.get("tocHref")).toBe("chap5.xhtml");
  });

  it("single-position publication returns 0 for first position", () => {
    // (1 - 1 + 0) / 1 = 0
    const loc = makeLocator({ position: 1, progression: 0 });
    const result = enrichWithTotalProgression(loc, 1);
    expect(result.locations.totalProgression).toBeCloseTo(0.0);
  });
});

// ---------------------------------------------------------------------------
// withTocHref
// ---------------------------------------------------------------------------

describe("withTocHref", () => {
  function makeAudioLocator(href: string, otherLocations?: Map<string, any>): Locator {
    return new Locator({
      href,
      type: "audio/mpeg",
      locations: new LocatorLocations({
        fragments: ["t=0"],
        progression: 0.25,
        totalProgression: 0.1,
        otherLocations,
      }),
    });
  }

  it("returns the locator unchanged when tocHref is undefined", () => {
    const loc = makeAudioLocator("chap1.mp3");
    const result = withTocHref(loc, undefined);
    expect(result).toBe(loc);
  });

  it("injects tocHref into otherLocations when not already present", () => {
    const loc = makeAudioLocator("chap1.mp3");
    const result = withTocHref(loc, "chap1.xhtml#intro");
    expect(result.locations.otherLocations?.get("tocHref")).toBe("chap1.xhtml#intro");
  });

  it("preserves existing otherLocations entries alongside the new tocHref", () => {
    const existing = new Map<string, any>([["cssSelector", "#par1"]]);
    const loc = makeAudioLocator("chap1.mp3", existing);
    const result = withTocHref(loc, "chap1.xhtml");
    expect(result.locations.otherLocations?.get("cssSelector")).toBe("#par1");
    expect(result.locations.otherLocations?.get("tocHref")).toBe("chap1.xhtml");
  });

  it("preserves href, type, progression, totalProgression, and fragments", () => {
    const loc = makeAudioLocator("chap1.mp3");
    const result = withTocHref(loc, "chap1.xhtml");
    expect(result.href).toBe("chap1.mp3");
    expect(result.type).toBe("audio/mpeg");
    expect(result.locations.progression).toBe(0.25);
    expect(result.locations.totalProgression).toBe(0.1);
    expect(result.locations.fragments).toContain("t=0");
  });

  it("does not mutate the original locator's otherLocations", () => {
    const original = new Map<string, any>([["cssSelector", "#par1"]]);
    const loc = makeAudioLocator("chap1.mp3", original);
    withTocHref(loc, "chap1.xhtml");
    expect(original.has("tocHref")).toBe(false);
  });
});

describe("findAudioTocLink — resource matching", () => {
  const toc = (...hrefs: string[]) => hrefs.map((href) => new Link({ href, title: href }));

  it("keeps resources apart that differ only by query", () => {
    const items = toc("audio?track=1#t=0", "audio?track=2#t=0");
    expect(findAudioTocLink("audio?track=1", 5, items)?.href).toBe("audio?track=1#t=0");
  });

  it("matches an absolute locator href to a relative ToC href via the publication base URL", () => {
    const items = toc("track.mp3#t=0");
    const base = "https://host/pub/manifest.json";
    expect(findAudioTocLink("https://host/pub/track.mp3", 5, items, base)?.href).toBe("track.mp3#t=0");
    expect(findAudioTocLink("https://other/pub/track.mp3", 5, items, base)).toBeUndefined();
  });
});
