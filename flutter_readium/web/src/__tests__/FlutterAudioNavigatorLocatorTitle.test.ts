/**
 * Plain audiobook locators carry the current chapter's `title` and `tocHref`, like iOS.
 *
 * ts-toolkit's `go()` keeps the caller's locator, which has no title for a restored
 * position, and later position updates copy that locator forward. The fake navigator
 * below reproduces that, and announces chapters from `publication.timeline` as upstream does.
 */

import { Locator, LocatorLocations, Manifest } from "@readium/shared";
import { ReadiumPublication } from "../utils/ReadiumExtensions";

type Listeners = Record<string, (...args: unknown[]) => void>;

class FakeAudioNavigator {
  static last: FakeAudioNavigator;
  currentTime = 0;
  duration = 600;
  isPlaying = false;
  currentLocator: Locator;

  constructor(
    readonly publication: ReadiumPublication,
    readonly listeners: Listeners,
    initial: Locator | undefined
  ) {
    FakeAudioNavigator.last = this;
    const first = publication.readingOrder.items[0];
    this.currentLocator =
      initial ??
      new Locator({
        href: first.href,
        type: "audio/mpeg",
        title: first.title,
        locations: new LocatorLocations({ position: 1, fragments: ["t=0"] }),
      });
    queueMicrotask(() => this.listeners.trackLoaded(undefined));
  }

  /** Mirrors upstream `go()`: the caller's locator becomes the current one, title included. */
  go(locator: Locator): void {
    this.currentLocator = locator;
    this.listeners.timelineItemChanged(this.publication.timeline.locate(locator));
    this.listeners.positionChanged(locator);
  }

  stop(): void {}
  destroy(): void {}
}

jest.mock("@readium/navigator", () => ({
  AudioNavigator: function (...args: ConstructorParameters<typeof FakeAudioNavigator>) {
    return new FakeAudioNavigator(...args);
  },
}));

import { FlutterAudioNavigator, setAudioEmissionsEnabled } from "../navigators/FlutterAudioNavigator";

function publication(toc: object[], trackTitles: (string | undefined)[] = []): ReadiumPublication {
  const manifest = Manifest.deserialize({
    metadata: { title: "Audiobook", conformsTo: "https://readium.org/webpub-manifest/profiles/audiobook" },
    links: [{ rel: "self", href: "https://example.test/pub/manifest.json" }],
    readingOrder: [
      { href: "track1.mp3", type: "audio/mpeg", duration: 600, title: trackTitles[0] },
      { href: "track2.mp3", type: "audio/mpeg", duration: 600, title: trackTitles[1] },
    ],
    toc,
  })!;
  return new ReadiumPublication({ manifest } as never);
}

function untitledLocator(href: string, time: number): Locator {
  return new Locator({
    href,
    type: "audio/mpeg",
    locations: new LocatorLocations({ position: 1, progression: time / 600, fragments: [`t=${time}`] }),
  });
}

const states = jest.fn();
const texts = jest.fn();

function lastEmittedLocator(): Record<string, any> {
  return JSON.parse(states.mock.calls.at(-1)![0]).currentLocator;
}

async function open(pub: ReadiumPublication): Promise<FakeAudioNavigator> {
  await FlutterAudioNavigator.create(pub, undefined, "{}", () => {});
  return FakeAudioNavigator.last;
}

beforeAll(() => {
  (globalThis as { window?: unknown }).window = {
    updateTimebasedPlayerState: states,
    updateTextLocator: texts,
  };
});

beforeEach(() => {
  states.mockReset();
  texts.mockReset();
  setAudioEmissionsEnabled(true);
});

const TIMED_TOC = [
  { href: "track1.mp3#t=0", title: "Chapter 1" },
  { href: "track1.mp3#t=300", title: "Chapter 2" },
  { href: "track2.mp3#t=0", title: "Chapter 3" },
];

describe("plain audiobook locator title", () => {
  it("titles a locator reached by go() with the current ToC entry", async () => {
    const nav = await open(publication(TIMED_TOC));

    nav.go(untitledLocator("track1.mp3", 310));

    const locator = lastEmittedLocator();
    expect(locator.title).toBe("Chapter 2");
    expect(locator.locations.tocHref).toBe("track1.mp3#t=300");
    expect(JSON.parse(texts.mock.calls.at(-1)![0]).title).toBe("Chapter 2");
  });

  it("follows the chapter when playback moves into the next ToC entry", async () => {
    const nav = await open(publication(TIMED_TOC));

    nav.go(untitledLocator("track1.mp3", 10));
    expect(lastEmittedLocator().title).toBe("Chapter 1");

    nav.go(untitledLocator("track2.mp3", 0));
    expect(lastEmittedLocator().title).toBe("Chapter 3");
  });

  it("matches ToC entries by path, so `./track1.mp3` finds track1.mp3", async () => {
    const nav = await open(publication([{ href: "./track1.mp3#t=300", title: "Chapter 2" }]));

    nav.go(untitledLocator("track1.mp3", 310));

    expect(lastEmittedLocator().title).toBe("Chapter 2");
  });

  it("uses a per-file ToC entry without a `t=` start", async () => {
    const nav = await open(publication([{ href: "track2.mp3", title: "Chapter 2" }], [undefined, "Track two"]));

    nav.go(untitledLocator("track2.mp3", 5));

    const locator = lastEmittedLocator();
    expect(locator.title).toBe("Chapter 2");
    expect(locator.locations.tocHref).toBe("track2.mp3");
  });

  it("falls back to the reading-order title when the ToC has no entry for the file", async () => {
    const nav = await open(publication([{ href: "track1.mp3", title: "Chapter 1" }], [undefined, "Track two"]));

    nav.go(untitledLocator("track2.mp3", 5));

    const locator = lastEmittedLocator();
    expect(locator.title).toBe("Track two");
    expect(locator.locations.tocHref).toBeUndefined();
  });
});

describe("plain audiobook locator time", () => {
  // A locator built from a ToC link has no time; upstream go() seeks to 0 but keeps it as is.
  it("adds the playback time and progression when go() gets a locator without them", async () => {
    const nav = await open(publication(TIMED_TOC));

    nav.go(new Locator({ href: "track2.mp3", type: "audio/mpeg", locations: new LocatorLocations({ position: 2 }) }));

    const locations = lastEmittedLocator().locations;
    expect(locations.fragments).toEqual(["t=0"]);
    expect(locations.progression).toBe(0);
    expect(locations.position).toBe(2);
  });

  it("derives a missing progression from the locator's own time", async () => {
    const nav = await open(publication(TIMED_TOC));

    nav.go(new Locator({ href: "track1.mp3", type: "audio/mpeg", locations: new LocatorLocations({ fragments: ["t=150"] }) }));

    const locations = lastEmittedLocator().locations;
    expect(locations.fragments).toEqual(["t=150"]);
    expect(locations.progression).toBe(0.25);
  });
});
