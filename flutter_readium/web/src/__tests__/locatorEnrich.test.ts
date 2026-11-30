/**
 * Unit tests for navigators/locatorEnrich.ts → enrichWithTotalProgression and
 * enrichWithPosition.
 *
 * Formula: (firstPositionOfResource - 1 + progression * positionsInResource) / totalPositions,
 * clamped to [0, 1]. Without the resource in the list or a progression, the locator's own
 * position stands in: (position - 1 + progression) / totalPositions.
 */

import { Locator, LocatorLocations } from "@readium/shared";
import { enrichWithPosition, enrichWithTotalProgression } from "../navigators/locatorEnrich";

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

/** `n` positions in resources the test locators don't use, so the position-only formula applies. */
function otherPositions(n: number): Locator[] {
  return Array.from({ length: n }, (_, i) => makeLocator({ href: `other${i + 1}.xhtml`, position: i + 1 }));
}

// ---------------------------------------------------------------------------
// Guard cases — locator returned unchanged
// ---------------------------------------------------------------------------

describe("enrichWithTotalProgression — guard cases", () => {
  it("returns locator unchanged when there are no positions", () => {
    const loc = makeLocator({ position: 1, progression: 0 });
    const result = enrichWithTotalProgression(loc, otherPositions(0));
    expect(result).toBe(loc);
  });

  it("returns locator unchanged when position is undefined", () => {
    const loc = makeLocator({ progression: 0.5 });
    const result = enrichWithTotalProgression(loc, otherPositions(10));
    expect(result).toBe(loc);
  });

  it("returns locator unchanged when position is 0", () => {
    const loc = makeLocator({ position: 0, progression: 0.5 });
    const result = enrichWithTotalProgression(loc, otherPositions(10));
    expect(result).toBe(loc);
  });

  it("returns locator unchanged when position is negative", () => {
    const loc = makeLocator({ position: -1, progression: 0.5 });
    const result = enrichWithTotalProgression(loc, otherPositions(10));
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
    const result = enrichWithTotalProgression(loc, otherPositions(10));
    expect(result.locations.totalProgression).toBeCloseTo(0.0);
  });

  it("computes totalProgression for position=1, progression=0.5 (mid first page)", () => {
    // (1 - 1 + 0.5) / 10 = 0.05
    const loc = makeLocator({ position: 1, progression: 0.5 });
    const result = enrichWithTotalProgression(loc, otherPositions(10));
    expect(result.locations.totalProgression).toBeCloseTo(0.05);
  });

  it("computes totalProgression for position=5, progression=0 (mid publication, paginated)", () => {
    // (5 - 1 + 0) / 10 = 0.4
    const loc = makeLocator({ position: 5, progression: 0 });
    const result = enrichWithTotalProgression(loc, otherPositions(10));
    expect(result.locations.totalProgression).toBeCloseTo(0.4);
  });

  it("computes totalProgression for last position with full progression (end of publication)", () => {
    // (10 - 1 + 1.0) / 10 = 1.0
    const loc = makeLocator({ position: 10, progression: 1.0 });
    const result = enrichWithTotalProgression(loc, otherPositions(10));
    expect(result.locations.totalProgression).toBeCloseTo(1.0);
  });

  it("falls back to progression=0 when progression is undefined", () => {
    // (3 - 1 + 0) / 10 = 0.2
    const loc = makeLocator({ position: 3 }); // progression undefined
    const result = enrichWithTotalProgression(loc, otherPositions(10));
    expect(result.locations.totalProgression).toBeCloseTo(0.2);
  });

  it("clamps raw value > 1 to 1.0", () => {
    // (10 - 1 + 1.5) / 10 = 1.05 → clamped to 1.0
    const loc = makeLocator({ position: 10, progression: 1.5 });
    const result = enrichWithTotalProgression(loc, otherPositions(10));
    expect(result.locations.totalProgression).toBe(1.0);
  });

  it("clamps raw value < 0 to 0.0", () => {
    // Negative progression (out-of-range but defensively handled):
    // raw = (1 - 1 + (-0.5)) / 10 = -0.05 → clamped to 0.0
    const loc = makeLocator({ position: 1, progression: -0.5 });
    const result = enrichWithTotalProgression(loc, otherPositions(10));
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
    const result = enrichWithTotalProgression(locator, otherPositions(10));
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
    const result = enrichWithTotalProgression(loc, otherPositions(1));
    expect(result.locations.totalProgression).toBeCloseTo(0.0);
  });
});

describe("enrichWithTotalProgression — resources spanning several positions", () => {
  // chap2.xhtml spans positions 2–5 of 10.
  const positions = [
    makeLocator({ href: "chap1.xhtml", position: 1 }),
    ...[2, 3, 4, 5].map((n) => makeLocator({ href: "chap2.xhtml", position: n })),
    ...[6, 7, 8, 9, 10].map((n) => makeLocator({ href: `chap${n - 3}.xhtml`, position: n })),
  ];

  it("interpolates over the resource's span", () => {
    // (2 - 1 + 0.75 * 4) / 10 = 0.4, inside position 5 (0.4–0.5).
    const loc = makeLocator({ href: "chap2.xhtml#frag", position: 5, progression: 0.75 });
    expect(enrichWithTotalProgression(loc, positions).locations.totalProgression).toBeCloseTo(0.4);
  });

  it("uses the position alone when progression is unset", () => {
    // Paginated locators may carry only a position: (4 - 1) / 10.
    const loc = makeLocator({ href: "chap2.xhtml", position: 4 });
    expect(enrichWithTotalProgression(loc, positions).locations.totalProgression).toBeCloseTo(0.3);
  });
});

describe("enrichWithPosition", () => {
  const positions = [
    makeLocator({ href: "chap1.xhtml", position: 1, progression: 0 }),
    makeLocator({ href: "chap2.xhtml", position: 2, progression: 0 }),
    makeLocator({ href: "chap2.xhtml", position: 3, progression: 0.5 }),
  ];

  it("uses the first position of the locator's resource", () => {
    const loc = new Locator({
      href: "chap2.xhtml",
      type: "text/html",
      locations: new LocatorLocations({ otherLocations: new Map([["cssSelector", "#p1"]]) }),
    });
    const result = enrichWithPosition(loc, positions);
    expect(result.locations.position).toBe(2);
    expect(result.locations.progression).toBeUndefined();
    expect(result.locations.otherLocations?.get("cssSelector")).toBe("#p1");
  });

  it("ignores the href fragment", () => {
    const result = enrichWithPosition(makeLocator({ href: "chap2.xhtml#p1" }), positions);
    expect(result.locations.position).toBe(2);
  });

  it("keeps an existing position", () => {
    const loc = makeLocator({ href: "chap2.xhtml", position: 3 });
    expect(enrichWithPosition(loc, positions)).toBe(loc);
  });

  it("uses the last position that starts at or before the locator's progression", () => {
    expect(enrichWithPosition(makeLocator({ href: "chap2.xhtml", progression: 0.49 }), positions).locations.position).toBe(2);
    expect(enrichWithPosition(makeLocator({ href: "chap2.xhtml", progression: 0.5 }), positions).locations.position).toBe(3);
    expect(enrichWithPosition(makeLocator({ href: "chap2.xhtml", progression: 0.9 }), positions).locations.position).toBe(3);
  });

  it("takes the position's title when the locator has none", () => {
    const titled = [new Locator({ href: "chap1.xhtml", type: "text/html", title: "Chapter 1", locations: new LocatorLocations({ position: 1 }) })];
    expect(enrichWithPosition(makeLocator({ href: "chap1.xhtml" }), titled).title).toBe("Chapter 1");
    const own = new Locator({ href: "chap1.xhtml", type: "text/html", title: "Own", locations: new LocatorLocations({}) });
    expect(enrichWithPosition(own, titled).title).toBe("Own");
  });

  it("returns the locator unchanged when its resource has no position", () => {
    const loc = makeLocator({ href: "missing.xhtml" });
    expect(enrichWithPosition(loc, positions)).toBe(loc);
  });
});
