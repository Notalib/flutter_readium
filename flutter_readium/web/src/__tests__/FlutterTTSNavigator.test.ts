/**
 * Unit tests for FlutterTTSNavigator: the speechSynthesis stall watchdog, where
 * play() starts, the utterance language, and the locators sent to Dart.
 *
 * The stall itself is not reproducible on healthy hardware — measured start
 * latency is 1-500ms for local and Google network voices alike — so these tests
 * drive a fake speechSynthesis to pin down what happens once it does stall.
 */

import {
  HTMLResourceContentIterator,
  Link,
  Locator,
  LocatorLocations,
  TextElement,
  TextSegment,
} from "@readium/shared";
import {
  FlutterTTSNavigator,
  ProgressionHTMLResourceContentIterator,
} from "../navigators/FlutterTTSNavigator";
import { WebTTSPreferences } from "../preferences/FlutterTTSPreferences";

const STALL_WATCHDOG_MS = 8000;
const STALL_RECOVERY_DELAY_MS = 200;

/** Start locator of every content iterator `play()` created. */
const mockIteratorStarts: (Locator | undefined)[] = [];

jest.mock("@readium/shared", () => {
  const actual = jest.requireActual("@readium/shared");
  return {
    ...actual,
    // An empty publication: play() records where it starts, then ends.
    PublicationContentIterator: jest.fn().mockImplementation((_publication, start) => {
      mockIteratorStarts.push(start);
      return { hasNext: async () => false };
    }),
  };
});

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

class FakeUtterance {
  text: string;
  voice: any = null;
  lang = "";
  rate = 1;
  pitch = 1;
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((ev: { error: string }) => void) | null = null;
  onboundary: ((ev: any) => void) | null = null;
  constructor(text: string) {
    this.text = text;
  }
}

class FakeSpeechSynthesis {
  speaking = false;
  pending = false;
  paused = false;
  cancelCalls = 0;
  /** Every utterance passed to speak(), priming utterances included. */
  spoken: FakeUtterance[] = [];

  speak(u: FakeUtterance): void {
    this.spoken.push(u);
    // Mirrors the real engine: `speaking` flips synchronously inside speak(),
    // before any event is dispatched.
    if (u.text !== "") this.speaking = true;
  }
  cancel(): void {
    this.cancelCalls++;
    this.speaking = false;
    this.pending = false;
  }
  pause(): void {
    this.paused = true;
  }
  resume(): void {
    this.paused = false;
  }
  /** Loaded by default; tests of the empty list before `voiceschanged` override it. */
  voices: any[] = [{ name: "Fake", voiceURI: "fake", lang: "xx", localService: true, default: true }];
  getVoices(): any[] {
    return this.voices;
  }
  listeners = new Map<string, () => void>();
  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, listener);
  }
  removeEventListener(type: string): void {
    this.listeners.delete(type);
  }
}

let synth: FakeSpeechSynthesis;
let states: string[];
/** Every timebased state payload sent to Dart. */
let payloads: any[];
/** Every text locator sent to Dart. */
let textLocators: any[];

/** Utterances the navigator spoke, excluding the zero-length priming ones. */
function realUtterances(): FakeUtterance[] {
  return synth.spoken.filter((u) => u.text !== "");
}

function makeElement(text: string, href = "chap1.html", progression?: number): TextElement {
  return {
    text,
    locator: new Locator({ href, type: "text/html", locations: new LocatorLocations({ progression }) }),
    segments: [],
  } as unknown as TextElement;
}

function makeNavigator(
  options: {
    initialLocator?: Locator;
    lang?: string;
    positions?: Locator[];
    readingOrder?: Link[];
    toc?: Link[];
  } = {}
): FlutterTTSNavigator {
  const publication = {
    manifest: {
      toc: options.toc ? { items: options.toc } : undefined,
      readingOrder: { items: options.readingOrder ?? [] },
      subcollections: undefined,
      metadata: { languages: ["da"] },
    },
    metadata: { languages: ["da"] },
  };
  const prefs = { rate: 1, pitch: 1, voice: null, lang: options.lang ?? null } as unknown as WebTTSPreferences;
  const nav = new FlutterTTSNavigator(
    { go: jest.fn() } as any,
    publication as any,
    prefs,
    true,
    null,
    null,
    null,
    () => options.initialLocator,
    options.positions
  );
  // The constructor hard-resets the engine; don't count that as recovery.
  synth.cancelCalls = 0;
  return nav;
}

/** Arms the watchdog by speaking `element`, without any engine response. */
function speakElement(nav: FlutterTTSNavigator, element: TextElement): void {
  (nav as any)._speakElement(element);
}

beforeEach(() => {
  jest.useFakeTimers();
  mockIteratorStarts.length = 0;
  synth = new FakeSpeechSynthesis();
  states = [];
  payloads = [];
  textLocators = [];
  (globalThis as any).speechSynthesis = synth;
  (globalThis as any).SpeechSynthesisUtterance = FakeUtterance;
  (globalThis as any).window = {
    updateTimebasedPlayerState: (json: string) => {
      payloads.push(JSON.parse(json));
      states.push(JSON.parse(json).state);
    },
    updateTextLocator: (json: string) => textLocators.push(JSON.parse(json)),
  };
});

afterEach(() => {
  jest.useRealTimers();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("stall watchdog", () => {
  it("stops watching once the utterance starts", () => {
    const nav = makeNavigator();
    speakElement(nav, makeElement("Hello"));
    const cancelsBefore = synth.cancelCalls;

    realUtterances()[0].onstart!();
    jest.advanceTimersByTime(STALL_WATCHDOG_MS * 3);

    expect(realUtterances()).toHaveLength(1);
    expect(synth.cancelCalls).toBe(cancelsBefore);
    expect(states).not.toContain("failure");
  });

  it("does not fire while the utterance is merely slow to start", () => {
    const nav = makeNavigator();
    speakElement(nav, makeElement("Hello"));

    jest.advanceTimersByTime(STALL_WATCHDOG_MS - 1);
    expect(realUtterances()).toHaveLength(1);

    realUtterances()[0].onstart!();
    jest.advanceTimersByTime(STALL_WATCHDOG_MS);
    expect(realUtterances()).toHaveLength(1);
  });

  it("re-speaks the same utterance once when the engine goes silent", () => {
    const nav = makeNavigator();
    const element = makeElement("Hello");
    speakElement(nav, element);
    const original = realUtterances()[0];

    jest.advanceTimersByTime(STALL_WATCHDOG_MS);
    expect(synth.cancelCalls).toBe(1);

    jest.advanceTimersByTime(STALL_RECOVERY_DELAY_MS);
    expect(realUtterances()).toEqual([original, original]);
    expect(states).not.toContain("failure");
  });

  it("recovers even when the engine reports speaking: false", () => {
    const nav = makeNavigator();
    speakElement(nav, makeElement("Hello"));
    // The engine dropped the utterance without any event — previously this was
    // a silent give-up that left playback stopped with no state emitted.
    synth.speaking = false;

    jest.advanceTimersByTime(STALL_WATCHDOG_MS + STALL_RECOVERY_DELAY_MS);

    expect(realUtterances()).toHaveLength(2);
  });

  it("keeps waiting instead of recovering while paused", () => {
    const nav = makeNavigator();
    speakElement(nav, makeElement("Hello"));
    synth.paused = true;

    jest.advanceTimersByTime(STALL_WATCHDOG_MS * 2);
    expect(realUtterances()).toHaveLength(1);
    expect(synth.cancelCalls).toBe(0);

    synth.paused = false;
    jest.advanceTimersByTime(STALL_WATCHDOG_MS + STALL_RECOVERY_DELAY_MS);
    expect(realUtterances()).toHaveLength(2);
  });

  it("reports failure and resets the engine when recovery also stalls", () => {
    const nav = makeNavigator();
    speakElement(nav, makeElement("Hello"));

    jest.advanceTimersByTime(STALL_WATCHDOG_MS + STALL_RECOVERY_DELAY_MS);
    const cancelsAfterRecovery = synth.cancelCalls;
    jest.advanceTimersByTime(STALL_WATCHDOG_MS);

    expect(states).toContain("failure");
    // The reset is what makes a later play() work: a stalled engine keeps
    // reporting speaking: true until something cancels it.
    expect(synth.cancelCalls).toBeGreaterThan(cancelsAfterRecovery);
    expect(synth.speaking).toBe(false);

    jest.advanceTimersByTime(STALL_WATCHDOG_MS * 3);
    expect(states.filter((s) => s === "failure")).toHaveLength(1);
  });

  it("does not re-speak after stop() during the recovery delay", () => {
    const nav = makeNavigator();
    speakElement(nav, makeElement("Hello"));

    jest.advanceTimersByTime(STALL_WATCHDOG_MS);
    nav.stop();
    jest.advanceTimersByTime(STALL_RECOVERY_DELAY_MS + STALL_WATCHDOG_MS);

    expect(realUtterances()).toHaveLength(1);
    expect(states).not.toContain("failure");
  });

  it("does not let a superseded utterance's watchdog touch the current one", () => {
    const nav = makeNavigator();
    speakElement(nav, makeElement("First"));
    jest.advanceTimersByTime(STALL_WATCHDOG_MS - 100);
    speakElement(nav, makeElement("Second"));

    jest.advanceTimersByTime(STALL_WATCHDOG_MS + STALL_RECOVERY_DELAY_MS);

    // Exactly one recovery happened, and it re-spoke the current utterance.
    const spoken = realUtterances();
    expect(spoken).toHaveLength(3);
    expect(spoken[2].text).toBe("Second");
    expect(synth.cancelCalls).toBe(1);
  });
});

describe("play start position", () => {
  const readerPosition = new Locator({ href: "chap3.html", type: "text/html" });

  it("starts at the initial locator when nothing has been spoken", async () => {
    const nav = makeNavigator({ initialLocator: readerPosition });

    await nav.play();

    expect(mockIteratorStarts).toEqual([readerPosition]);
  });

  it("resumes at the current utterance instead of the start of the publication", async () => {
    const nav = makeNavigator({ initialLocator: readerPosition });
    const spoken = makeElement("Hello", "chap5.html");
    (nav as any)._currentElement = spoken;

    await nav.play();

    expect(mockIteratorStarts).toEqual([spoken.locator]);
  });

  it("starts at an explicit locator", async () => {
    const nav = makeNavigator({ initialLocator: readerPosition });
    const target = new Locator({ href: "chap9.html", type: "text/html" });

    await nav.play(target);

    expect(mockIteratorStarts).toEqual([target]);
  });
});

describe("play engine state", () => {
  it("resumes a paused engine, which would otherwise queue utterances silently", async () => {
    const nav = makeNavigator();
    synth.paused = true;

    await nav.play();

    expect(synth.paused).toBe(false);
  });

  it("waits for the voice list before speaking", async () => {
    const nav = makeNavigator();
    synth.voices = [];
    let done = false;

    const playing = nav.play().then(() => (done = true));
    await jest.advanceTimersByTimeAsync(100);
    expect(done).toBe(false);

    synth.voices = [{ name: "Sara", voiceURI: "sara", lang: "da-DK", localService: true, default: false }];
    synth.listeners.get("voiceschanged")!();
    await playing;
    expect(mockIteratorStarts).toHaveLength(1);
  });

  it("does not speak when stopped while waiting for voices", async () => {
    const nav = makeNavigator();
    synth.voices = [];
    const speakNext = jest.spyOn(nav as any, "_speakNext");

    const playing = nav.play();
    nav.stop();
    await jest.advanceTimersByTimeAsync(1000);
    await playing;

    expect(speakNext).not.toHaveBeenCalled();
  });

  it("stays paused when paused while waiting for voices, and starts on resume", async () => {
    const nav = makeNavigator();
    synth.voices = [];
    const speakNext = jest.spyOn(nav as any, "_speakNext");

    const playing = nav.play();
    nav.pause();
    synth.voices = [{ name: "Sara", voiceURI: "sara", lang: "da-DK", localService: true, default: false }];
    synth.listeners.get("voiceschanged")!();
    await playing;
    expect(speakNext).not.toHaveBeenCalled();

    nav.resume();
    expect(speakNext).toHaveBeenCalledTimes(1);
  });
});

describe("play engine priming", () => {
  /** Mirrors Chrome, which reports every utterance as pending once queued. */
  function reportQueuedAsPending(): void {
    const speak = synth.speak.bind(synth);
    synth.speak = (u: FakeUtterance) => {
      speak(u);
      synth.pending = true;
    };
  }

  it("does not cancel its own priming utterance on an idle engine", async () => {
    const nav = makeNavigator();
    reportQueuedAsPending();

    await nav.play();

    expect(synth.spoken.map((u) => u.text)).toEqual([""]);
    expect(synth.cancelCalls).toBe(0);
  });

  it("stops earlier speech before priming", async () => {
    const nav = makeNavigator();
    reportQueuedAsPending();
    synth.speaking = true;
    const order: string[] = [];
    const cancel = synth.cancel.bind(synth);
    synth.cancel = () => {
      order.push("cancel");
      cancel();
    };
    const speak = synth.speak.bind(synth);
    synth.speak = (u: FakeUtterance) => {
      order.push(`speak:${u.text}`);
      speak(u);
    };

    const playing = nav.play();
    await jest.advanceTimersByTimeAsync(50);
    await playing;

    expect(order).toEqual(["cancel", "speak:"]);
  });
});

describe("utterance language", () => {
  it("uses the publication language when no voice is chosen", () => {
    const nav = makeNavigator();
    speakElement(nav, makeElement("Hej"));

    expect(realUtterances()[0].lang).toBe("da");
  });

  it("picks a suitable installed voice for the language", () => {
    synth.getVoices = () => [
      { name: "Albert", voiceURI: "Albert", lang: "da-DK", localService: true, default: false },
      { name: "Sara", voiceURI: "Sara", lang: "da-DK", localService: true, default: false },
    ];
    const nav = makeNavigator();
    speakElement(nav, makeElement("Hej"));

    expect(realUtterances()[0].voice?.name).toBe("Sara");
  });

  it("prefers the language override", () => {
    const nav = makeNavigator({ lang: "nb" });
    speakElement(nav, makeElement("Hei"));

    expect(realUtterances()[0].lang).toBe("nb");
  });
});

describe("utterance that ends without starting", () => {
  // A stuck Chrome engine ends every utterance at once: onend, no onstart, no onerror.
  it("re-speaks instead of advancing to the next element", () => {
    const nav = makeNavigator();
    const speakNext = jest.spyOn(nav as any, "_speakNext").mockResolvedValue(undefined);
    speakElement(nav, makeElement("Hello"));
    const original = realUtterances()[0];

    original.onend!();
    expect(speakNext).not.toHaveBeenCalled();
    expect(synth.cancelCalls).toBe(1);

    jest.advanceTimersByTime(STALL_RECOVERY_DELAY_MS);
    expect(realUtterances()).toEqual([original, original]);
    expect(states).not.toContain("failure");
  });

  it("ignores the original attempt ending while the re-speak is pending", () => {
    const nav = makeNavigator();
    speakElement(nav, makeElement("Hello"));
    const original = realUtterances()[0];

    jest.advanceTimersByTime(STALL_WATCHDOG_MS);
    // The recovery cancel() ends the stalled attempt.
    original.onend!();
    jest.advanceTimersByTime(STALL_RECOVERY_DELAY_MS);

    expect(realUtterances()).toHaveLength(2);
    expect(states).not.toContain("failure");
  });

  it("reports failure once when the re-spoken utterance also ends without starting", () => {
    const nav = makeNavigator();
    const speakNext = jest.spyOn(nav as any, "_speakNext").mockResolvedValue(undefined);
    speakElement(nav, makeElement("Hello"));
    const original = realUtterances()[0];

    original.onend!();
    jest.advanceTimersByTime(STALL_RECOVERY_DELAY_MS);
    original.onend!();

    expect(speakNext).not.toHaveBeenCalled();
    expect(states.filter((s) => s === "failure")).toHaveLength(1);
    expect(synth.speaking).toBe(false);

    jest.advanceTimersByTime(STALL_WATCHDOG_MS * 3);
    expect(states.filter((s) => s === "failure")).toHaveLength(1);
  });

  it("advances normally once the utterance has started", () => {
    const nav = makeNavigator();
    const speakNext = jest.spyOn(nav as any, "_speakNext").mockResolvedValue(undefined);
    speakElement(nav, makeElement("Hello"));
    const original = realUtterances()[0];

    original.onstart!();
    original.onend!();

    expect(speakNext).toHaveBeenCalledTimes(1);
    expect(synth.cancelCalls).toBe(0);
  });

  it("skips empty elements without treating them as a stuck engine", () => {
    const nav = makeNavigator();
    const speakNext = jest.spyOn(nav as any, "_speakNext").mockResolvedValue(undefined);
    speakElement(nav, makeElement("   "));

    expect(speakNext).toHaveBeenCalledTimes(1);
    expect(realUtterances()).toHaveLength(0);
    expect(synth.cancelCalls).toBe(0);
  });
});

describe("Dart-facing locators", () => {
  function position(href: string, n: number): Locator {
    return new Locator({ href, type: "text/html", locations: new LocatorLocations({ position: n }) });
  }

  it("carry position, totalProgression and tocHref while playing", () => {
    const nav = makeNavigator({
      positions: [position("chap1.html", 1), position("chap2.html", 2), position("chap2.html", 3), position("chap3.html", 4)],
      toc: [new Link({ href: "chap2.html#start" })],
    });
    speakElement(nav, makeElement("Hello", "chap2.html"));
    realUtterances()[0].onstart!();

    const playing = payloads.find((p) => p.state === "playing");
    expect(playing.currentLocator.href).toBe("chap2.html");
    expect(playing.currentLocator.locations).toMatchObject({
      position: 2,
      totalProgression: 0.25,
      tocHref: "chap2.html#start",
    });
    // As on native, text locators come from the visual navigator, not from TTS.
    expect(textLocators).toEqual([]);
  });

  it("carry the position and title that hold the element's progression", () => {
    const titled = (n: number, progression: number) =>
      new Locator({
        href: "chap2.html",
        type: "text/html",
        title: "Chapter 2",
        locations: new LocatorLocations({ position: n, progression }),
      });
    const nav = makeNavigator({
      positions: [position("chap1.html", 1), titled(2, 0), titled(3, 0.5), position("chap3.html", 4)],
    });
    speakElement(nav, makeElement("Hello", "chap2.html", 0.6));
    realUtterances()[0].onstart!();

    const playing = payloads.find((p) => p.state === "playing");
    expect(playing.currentLocator.title).toBe("Chapter 2");
    // chap2.html spans positions 2–3 of 4: (2 - 1 + 0.6 * 2) / 4.
    expect(playing.currentLocator.locations).toMatchObject({ position: 3, progression: 0.6, totalProgression: 0.55 });
  });

  it("carry the position on pause", () => {
    const nav = makeNavigator({ positions: [position("chap1.html", 1), position("chap2.html", 2)] });
    (nav as any)._currentElement = makeElement("Hello", "chap2.html");
    nav.pause();

    expect(payloads.at(-1)).toMatchObject({ state: "paused", currentLocator: { locations: { position: 2 } } });
  });

  it("count reading-order items when the reader has no positions list", () => {
    const nav = makeNavigator({
      readingOrder: [new Link({ href: "chap1.html" }), new Link({ href: "chap2.html" })],
    });
    speakElement(nav, makeElement("Hello", "chap2.html"));
    realUtterances()[0].onstart!();

    const playing = payloads.find((p) => p.state === "playing");
    expect(playing.currentLocator.locations).toMatchObject({ position: 2, totalProgression: 0.5 });
  });
});

describe("ProgressionHTMLResourceContentIterator", () => {
  it("relies on private fields that upstream still has", () => {
    // The subclass reads these by name; a rename upstream would silently drop progression.
    const upstream = new HTMLResourceContentIterator({} as any, new Locator({ href: "a.html", type: "text/html" }));
    expect(upstream).toHaveProperty("currentIndex");
    expect(upstream).toHaveProperty("parsedElementRecipes");
  });

  // Drives the parent's private state directly; this fails if upstream renames it.
  it("sets progression to the element's index over the element count", () => {
    const locator = new Locator({ href: "chap1.html", type: "text/html" });
    const iterator = new ProgressionHTMLResourceContentIterator({} as any, locator);
    const segment = new TextSegment(locator, "Hello", []);
    const internals = iterator as any;
    internals.currentIndex = 1;
    internals.parsedElementRecipes = { elements: [{}, {}, {}, {}], startIndex: 0 };
    internals.currentElement = { delta: 1, element: new TextElement(locator, {} as any, [segment], []) };

    const element = iterator.next() as TextElement;

    expect(element.locator.locations.progression).toBe(0.25);
    expect(element.segments[0].locator.locations.progression).toBe(0.25);
    expect(element.segments[0].text).toBe("Hello");
  });
});
