/**
 * FlutterTTSNavigator — web TTS implementation using the browser's SpeechSynthesis API.
 *
 * Responsibilities:
 *  - Walk EPUB/WebPub text via PublicationContentIterator + HTMLResourceContentIterator.
 *  - Speak each TextElement via SpeechSynthesisUtterance.
 *  - Emit state payloads to window.updateTimebasedPlayerState (same contract as AudioNavigator).
 *  - Navigate the visual navigator to the current paragraph on each utterance start.
 *  - Apply utterance-level and word-level decorations via the onApplyDecorations callback
 *    when decoration styles are provided (set via setDecorationStyle on the Dart side).
 *
 * Known limitations:
 *  - onboundary sub-utterance granularity is not available in all browsers (Firefox, some
 *    mobile).  When absent, the engine falls back to utterance (paragraph) level silently.
 *    Chrome's remote "Google *" voices never fire onboundary either, so word-level
 *    highlighting degrades to paragraph level on those voices.
 */

import { EpubNavigator, WebPubNavigator } from "@readium/navigator";
import {
  ContentElement,
  getCssSelector,
  HTMLResourceContentIterator,
  Link,
  Locator,
  Manifest,
  PublicationContentIterator,
  TextElement,
  TextSegment,
} from "@readium/shared";
import { ReadiumPublication } from "../utils/ReadiumExtensions";
import { createLogger } from "../utils/ReadiumPluginLogger";
import {
  WebTTSPreferences,
  serializeVoices,
  ttsPreferencesFromJson,
} from "../preferences/FlutterTTSPreferences";
import { pickDefaultVoice, voicesLoaded } from "./defaultVoice";
import { withQueryableCssSelector } from "./firstVisibleLocator";
import {
  enrichWithPosition,
  enrichWithToc,
  enrichWithTotalProgression,
  flattenToc,
  readingOrderPositions,
} from "./locatorEnrich";
import { segmentLocatorForCharIndex, wordLocatorForCharIndex } from "./ttsBoundary";
import { ReadiumWebError, ReadiumWebErrorCode } from "../errors/ReadiumWebError";

const log = createLogger("TTS");

// How long to wait for any event from an utterance (`onstart`/`onerror`) after
// calling `speak()` before treating the engine as stalled. Measured start
// latency is 1-500ms on healthy setups, for local and Google network voices
// alike, so this is a silence threshold rather than a timing budget — a value
// close to normal latency turns slow starts into spurious cancel/re-speak.
const STALL_WATCHDOG_MS = 8000;
/** Delay between the recovery `cancel()` and re-speaking the same utterance. */
const STALL_RECOVERY_DELAY_MS = 200;

type AnyNavigator = EpubNavigator | WebPubNavigator;

/**
 * Collapses any run of whitespace to a single space and trims.
 * The upstream HTMLResourceContentIterator preserves source-XHTML whitespace
 * (indentation, line breaks) verbatim in LocatorText, which clutters logs and
 * persisted bookmarks without adding information.
 */
function normalizeWhitespace(s: string | undefined | null): string | undefined {
  if (!s) return undefined;
  const trimmed = s.replace(/\s+/g, " ").trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Returns a JSON-cloned locator with LocatorText fields whitespace-normalized. */
function normalizeLocatorJson(locator: Locator): any {
  // Use serialize() so otherLocations Map entries survive the JSON round-trip.
  const clone = JSON.parse(JSON.stringify(locator.serialize()));
  if (clone?.text) {
    clone.text = {
      before: normalizeWhitespace(clone.text.before),
      highlight: normalizeWhitespace(clone.text.highlight),
      after: normalizeWhitespace(clone.text.after),
    };
  }
  return clone;
}

/** JSON payload shape matching ReadiumTimebasedState. */
function buildTTSStatePayload(
  state: string,
  locator: Locator | null
): string {
  return JSON.stringify({
    state,
    currentOffset: null,
    currentDuration: null,
    currentLocator: locator ? normalizeLocatorJson(locator) : null,
  });
}

function emitState(state: string, locator: Locator | null) {
  window.updateTimebasedPlayerState?.(buildTTSStatePayload(state, locator));
}

// ---------------------------------------------------------------------------
// Page-break helpers
// ---------------------------------------------------------------------------

const PAGE_LABEL_FORMATS: Record<string, string> = {
  en: "Page {label}",
  da: "side {label}",
  no: "side {label}",
  sv: "sida {label}",
  is: "{label}. síða",
};

function pageBreakIdsFromManifest(manifest: Manifest): Set<string> {
  const pageList = manifest.subcollections?.get("pageList");
  if (!pageList || pageList.length === 0) return new Set();
  const ids = new Set<string>();
  for (const link of pageList[0].links.items) {
    try {
      const hash = new URL(link.href, "http://localhost").hash;
      if (hash.startsWith("#") && hash.length > 1) ids.add(hash.slice(1));
    } catch {
      // ignore malformed href.
    }
  }
  return ids;
}

function makePageLabelFormatter(
  manifest: Manifest
): ((label: string) => string) | null {
  const lang = manifest.metadata.languages?.[0];
  if (!lang) return null;
  const base = lang.split("-")[0].toLowerCase();
  const format = PAGE_LABEL_FORMATS[base];
  if (!format) return null;
  return (label) => format.replace("{label}", label);
}

function isPageBreak(element: TextElement, ids: Set<string>): boolean {
  if (ids.size === 0) return false;
  const selector = getCssSelector(element.locator.locations);
  return !!selector && selector.startsWith("#") && ids.has(selector.slice(1));
}

/**
 * False for no style, and for a non-spotlight style whose Dart `#AARRGGBB`
 * tint is fully transparent. A transparent spotlight still dims the page.
 */
function isVisibleStyle(style: object | null): boolean {
  if (!style) return false;
  const { style: kind, tint } = style as { style?: string; tint?: string };
  return kind === "spotlight" || !/^#00[0-9a-f]{6}$/i.test(tint ?? "");
}

function rewriteAsPageLabel(
  element: TextElement,
  formatter: ((label: string) => string) | null
): TextElement {
  const rawLabel = element.text?.trim() ?? "";
  if (!rawLabel) return element;
  const label = formatter ? formatter(rawLabel) : rawLabel;
  const newSegments = element.segments.map((seg, i) =>
    new TextSegment(seg.locator, i === 0 ? label : "", seg._attributes)
  );
  return new TextElement(element.locator, element.role, newSegments, element._attributes);
}

/**
 * Sets each text element's `progression` to its index over the resource's element count, as
 * kotlin-toolkit's HtmlResourceContentIterator does. Reads the parent's private index and list.
 */
export class ProgressionHTMLResourceContentIterator extends HTMLResourceContentIterator {
  // Upstream reads `elements.at(index)`, which wraps index -1 to the resource's last element.
  // Stop at the first one instead, so the publication iterator moves to the previous resource.
  async hasPrevious(): Promise<boolean> {
    const internals = this._internals();
    if (internals.currentElement?.delta !== -1) {
      const recipes = await internals.elements();
      if ((internals.currentIndex ?? recipes.startIndex) - 1 < 0) return false;
    }
    return super.hasPrevious();
  }

  next(): ContentElement {
    return this._withProgression(super.next());
  }

  previous(): ContentElement {
    return this._withProgression(super.previous());
  }

  private _internals() {
    return this as unknown as {
      currentIndex: number | null;
      currentElement: { delta: number } | null;
      parsedElementRecipes: { elements: unknown[] } | null;
      elements(): Promise<{ elements: unknown[]; startIndex: number }>;
    };
  }

  private _withProgression(element: ContentElement): ContentElement {
    const internals = this._internals();
    const index = internals.currentIndex;
    const count = internals.parsedElementRecipes?.elements.length ?? 0;
    if (!(element instanceof TextElement) || index == null || count === 0) return element;
    const progression = index / count;
    // Segments get the element's value so word-boundary states don't jump back.
    const segments = element.segments.map(
      (seg) => new TextSegment(seg.locator.copyWithLocations({ progression }), seg.text, seg._attributes)
    );
    return new TextElement(
      element.locator.copyWithLocations({ progression }),
      element.role,
      segments,
      element._attributes
    );
  }
}

export class FlutterTTSNavigator {
  private readonly _nav: AnyNavigator;
  private readonly _publication: ReadiumPublication;
  private _prefs: WebTTSPreferences;
  /**
   * When true (default), each utterance scrolls the visual navigator to the
   * spoken paragraph. Mirrors `EPUBPreferences.disableSynchronization` on native
   * — see kotlin-toolkit's gate at ReadiumReader.kt:1420 for the equivalent
   * behavior on Android.
   */
  private _syncEnabled: boolean;

  private _iterator: PublicationContentIterator | null = null;
  private _currentElement: TextElement | null = null;
  private _destroyed = false;

  /**
   * Bumped for every utterance. Timers and event handlers capture the value
   * current when they were created and go quiet once it changes, so a stale
   * watchdog can never cancel the utterance that replaced it.
   */
  private _generation = 0;
  private _watchdog: ReturnType<typeof setTimeout> | null = null;
  private _recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  /** pause() was called and neither resume(), play() nor stop() came since. */
  private _paused = false;
  /** play() was paused before its first utterance; resume() speaks it. */
  private _startDeferred = false;

  /** voice selected via setVoice() — overrides prefs.voice */
  private _selectedVoice: SpeechSynthesisVoice | null = null;
  /** per-language voice map: lang -> voiceURI */
  private _langVoiceMap: Map<string, string> = new Map();

  /**
   * Flattened TOC built once per session. Used to enrich every Dart-facing
   * locator emission with `tocHref` so chapter-aware features (next/previous
   * chapter, current-chapter display) work during TTS playback — matching the
   * behavior already present for visual navigation and audiobook playback.
   */
  private readonly _flatToc: Link[];
  /** Publication positions, for `position` and `totalProgression` on Dart-facing locators. */
  private readonly _positions: Locator[];

  /** Decoration style for the active utterance span (null = no utterance decoration). */
  private _utteranceStyle: object | null;
  /** Decoration style for the active word/boundary span (null = no range decoration). */
  private _rangeStyle: object | null;
  /** Last utterance locator deferred while sync is disabled. */
  private _lastDeferredSyncLocator: Locator | null = null;
  /**
   * Callback invoked to apply a decoration group. Receives the group name and a
   * JSON-encoded array of ReaderDecoration objects (same shape as the Dart
   * applyDecorations contract). Passing an empty array clears the group.
   */
  private _onApplyDecorations: ((group: string, decorationsJson: string) => void) | null;

  /** Page-break element ids, for `_prefs.pageBreakBehavior`. Not MO sync-related. */
  private readonly _pageBreakIds: Set<string>;
  /** Localized "Page {label}" formatter for `pageBreakBehavior: "prefixLabel"`. */
  private readonly _pageLabel: ((label: string) => string) | null;

  /**
   * Where `play()` without a locator starts before anything has been spoken.
   * Called at that `play()`, so it can return the reader's position then.
   */
  private readonly _initialLocator: (() => Locator | undefined) | undefined;

  constructor(
    nav: AnyNavigator,
    publication: ReadiumPublication,
    prefs: WebTTSPreferences,
    syncEnabled: boolean = true,
    utteranceStyle: object | null = null,
    rangeStyle: object | null = null,
    onApplyDecorations: ((group: string, decorationsJson: string) => void) | null = null,
    initialLocator?: () => Locator | undefined,
    positions: Locator[] = []
  ) {
    this._initialLocator = initialLocator;
    this._nav = nav;
    this._publication = publication;
    this._prefs = prefs;
    this._syncEnabled = syncEnabled;
    this._utteranceStyle = utteranceStyle;
    this._rangeStyle = rangeStyle;
    this._onApplyDecorations = onApplyDecorations;
    this._flatToc = flattenToc(publication.manifest.toc?.items ?? []);
    // The WebPub navigator has no positions list; its locators count reading-order items.
    this._positions =
      positions.length > 0
        ? positions
        : readingOrderPositions(publication.manifest.readingOrder?.items ?? [], "text/html");
    this._pageBreakIds = pageBreakIdsFromManifest(publication.manifest);
    this._pageLabel = makePageLabelFormatter(publication.manifest);
    // Hard-reset Chrome's speechSynthesis on construction. Leftover state from
    // a previous publication (or a wedge that survived a page navigation) can
    // prevent the very first speak() of the new session from dispatching
    // onstart. Calling cancel() on an idle engine is a no-op.
    try {
      speechSynthesis.cancel();
    } catch {
      /* ignore — unsupported environment */
    }
  }

  /**
   * Toggles visual-navigator synchronization on the fly. Called when the Flutter
   * side updates `EPUBPreferences.disableSynchronization` during an active TTS
   * session — see ReadiumReader.setEPUBPreferences.
   */
  setSyncEnabled(enabled: boolean): void {
    const wasEnabled = this._syncEnabled;
    this._syncEnabled = enabled;
    if (!wasEnabled && enabled && this._lastDeferredSyncLocator) {
      const deferredLocator = this._lastDeferredSyncLocator;
      this._lastDeferredSyncLocator = null;
      try {
        this._nav.go(deferredLocator, false, () => {});
      } catch (navError) {
        log.warn("TTS deferred sync replay failed:", navError);
      }
    }
  }

  /**
   * Updates the decoration styles for utterance and range highlighting.
   * If there is an active utterance, its decoration is re-applied immediately
   * so the style change takes effect without waiting for the next cue.
   */
  updateDecorationStyles(utteranceStyle: object | null, rangeStyle: object | null): void {
    this._utteranceStyle = utteranceStyle;
    this._rangeStyle = rangeStyle;
    if (this._currentElement) {
      this._applyDecoration("tts_utterance", this._currentElement.locator, this._utteranceStyle);
    }
    // A switched-off style must also remove what is already shown. A new range
    // style takes effect at the next word.
    if (!utteranceStyle) this._onApplyDecorations?.("tts_utterance", "[]");
    if (!rangeStyle) this._onApplyDecorations?.("tts_range", "[]");
  }

  // ---------------------------------------------------------------------------
  // Public API — mirrors the Dart TTS API contract
  // ---------------------------------------------------------------------------

  /**
   * Starts reading at `fromLocator`. Without one it resumes at the current
   * utterance, or the initial locator if nothing has been spoken yet, like
   * iOS. It never falls back to the start of the publication.
   */
  async play(fromLocator?: Locator): Promise<void> {
    if (this._destroyed) return;
    this._invalidateCurrentUtterance();
    this._lastDeferredSyncLocator = null;
    this._paused = false;
    this._startDeferred = false;
    const startLocator = fromLocator ?? this._currentElement?.locator ?? this._initialLocator?.();
    log.info("play", fromLocator ? "(from locator)" : startLocator ? "(resume)" : "", {
      speaking: speechSynthesis.speaking,
      pending: speechSynthesis.pending,
      paused: speechSynthesis.paused,
      voices: speechSynthesis.getVoices().length,
    });
    this._clearDecorations();
    // Stop earlier speech before priming, never after: Chrome reports the
    // prime as pending, and cancelling it on a cold engine stalls the next
    // speak() until the watchdog recovers it.
    const wasActive = speechSynthesis.speaking || speechSynthesis.pending;
    if (wasActive) {
      speechSynthesis.cancel();
    }
    // A paused engine stays paused through cancel(), so new utterances would
    // queue silently. Chrome reports `paused: false` even then, so resume
    // unconditionally; it does nothing on an engine that is not paused. It is
    // repeated once the engine has settled, below: in Chrome, either call alone
    // still leaves the next utterance silent.
    speechSynthesis.resume();
    // Prime the engine synchronously inside the user-gesture frame.
    // Chromium silently swallows the first async speak() if the gesture has
    // already expired by the time we call it (after awaiting hasNext()).
    // A zero-length utterance consumes the gesture and wakes the engine.
    log.debug("Priming speechSynthesis engine");
    speechSynthesis.speak(new SpeechSynthesisUtterance(""));
    this._iterator = new PublicationContentIterator(
      this._publication,
      startLocator,
      [
        (resource, locator) =>
          new ProgressionHTMLResourceContentIterator(resource, withQueryableCssSelector(locator)),
      ]
    );
    // Give Chromium's TTS state machine a tick to settle after cancel().
    // Without this, a subsequent speak() can flip `speaking: true` and never
    // dispatch utterance.onstart — the classic wedge that strikes when play()
    // is invoked twice in quick succession (e.g. ttsEnable followed by an
    // immediate play(locator) from the Dart side).
    const generation = this._generation;
    if (wasActive) {
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    // The default voice is picked from this list, and Chrome fills it only
    // after `voiceschanged`. A chosen voice needs no list, which spares
    // browsers without voices the wait's timeout.
    if (!(this._selectedVoice ?? this._prefs.voice)) await voicesLoaded();
    // A later play() or stop() owns the engine now.
    if (this._destroyed || generation !== this._generation) return;
    if (this._paused) {
      this._startDeferred = true;
      return;
    }
    speechSynthesis.resume();
    log.debug("Initialized - Speaking first element");
    await this._speakNext();
  }

  pause(): void {
    if (this._destroyed) return;
    log.debug("pause");
    this._paused = true;
    speechSynthesis.pause();
    this._emitState("paused", this._currentElement?.locator ?? null);
  }

  resume(): void {
    if (this._destroyed) return;
    log.debug("resume");
    this._paused = false;
    speechSynthesis.resume();
    this._emitState("playing", this._currentElement?.locator ?? null);
    if (this._startDeferred) {
      this._startDeferred = false;
      void this._speakNext();
    }
  }

  stop(): void {
    if (this._destroyed) return;
    log.info("stop");
    this._invalidateCurrentUtterance();
    this._paused = false;
    this._startDeferred = false;
    this._lastDeferredSyncLocator = null;
    speechSynthesis.cancel();
    this._iterator = null;
    this._currentElement = null;
    this._clearDecorations();
    this._emitState("none", null);
  }

  async next(): Promise<void> {
    if (this._destroyed || !this._iterator) return;
    this._invalidateCurrentUtterance();
    speechSynthesis.cancel();
    await this._speakNext();
  }

  async previous(): Promise<void> {
    if (this._destroyed || !this._iterator) return;
    this._invalidateCurrentUtterance();
    speechSynthesis.cancel();
    await this._speakPrevious();
  }

  applyPreferences(prefs: WebTTSPreferences): void {
    this._prefs = prefs;
    // Changes take effect on the next utterance — current utterance continues unchanged.
  }

  setVoice(voiceURI: string, lang?: string): void {
    const voices = speechSynthesis.getVoices();
    const matched = voices.find((v) => v.voiceURI === voiceURI) ?? null;
    if (lang) {
      // Per-language mapping: stored for lazy resolution against
      // `speechSynthesis.getVoices()` at speak time (see `_speakElement`), not
      // applied immediately. `speechSynthesis.getVoices()` can legitimately be
      // empty here if the browser hasn't fired `voiceschanged` yet, so a miss
      // now doesn't mean the voice won't resolve later — we can't honestly
      // report VoiceNotFound for this path without false positives.
      log.debug("Voice mapped:", voiceURI, `(lang: ${lang})`, matched ? "" : "(not yet resolvable)");
      this._langVoiceMap.set(lang, voiceURI);
      return;
    }
    if (!matched) {
      log.warn("Voice not found:", voiceURI);
      throw new ReadiumWebError(`Voice not found: ${voiceURI}`, ReadiumWebErrorCode.voiceNotFound, {
        voiceURI,
      });
    }
    log.debug("Voice set:", voiceURI);
    this._selectedVoice = matched;
  }

  destroy(): void {
    log.info("destroy");
    this._destroyed = true;
    this._invalidateCurrentUtterance();
    this._lastDeferredSyncLocator = null;
    speechSynthesis.cancel();
    this._iterator = null;
    this._currentElement = null;
    // Teardown must never throw: the caller is usually closing or reopening the
    // publication, and the frames these highlights live in may already be gone.
    try {
      this._clearDecorations();
    } catch (error) {
      log.debug("destroy: clearing decorations failed:", error);
    }
  }

  // ---------------------------------------------------------------------------
  // Voice list (static helper — no instance state needed)
  // ---------------------------------------------------------------------------

  static async getAvailableVoices(): Promise<string> {
    return serializeVoices();
  }

  // ---------------------------------------------------------------------------
  // Internal playback helpers
  // ---------------------------------------------------------------------------

  private async _speakNext(): Promise<void> {
    if (!this._iterator || this._destroyed) return;

    log.debug("_speakNext: awaiting hasNext");
    const hasNext = await this._iterator.hasNext();
    log.debug("_speakNext: hasNext =", hasNext);
    if (!hasNext) {
      log.info("TTS reached end of publication");
      this._emitState("ended", this._currentElement?.locator ?? null);
      return;
    }

    const element: ContentElement = this._iterator.next();
    log.debug("_speakNext: next element", {
      kind: element.constructor.name,
      isText: element instanceof TextElement,
    });
    if (!(element instanceof TextElement)) {
      // Skip non-text elements (images, audio, etc.) and advance.
      await this._speakNext();
      return;
    }

    const finalElement = this._applyPageBreakBehavior(element);
    if (!finalElement) {
      await this._speakNext();
      return;
    }
    this._currentElement = finalElement;
    this._speakElement(finalElement);
  }

  private async _speakPrevious(): Promise<void> {
    if (!this._iterator || this._destroyed) return;

    const hasPrev = await this._iterator.hasPrevious();
    if (!hasPrev) {
      // Already at start — replay current element if any.
      if (this._currentElement) {
        this._speakElement(this._currentElement);
      }
      return;
    }

    const element: ContentElement = this._iterator.previous();
    if (!(element instanceof TextElement)) {
      await this._speakPrevious();
      return;
    }

    const finalElement = this._applyPageBreakBehavior(element);
    if (!finalElement) {
      await this._speakPrevious();
      return;
    }
    this._currentElement = finalElement;
    this._speakElement(finalElement);
  }

  private _emitState(state: string, locator: Locator | null): void {
    emitState(state, locator ? this._forDart(locator) : null);
  }

  /**
   * Adds what iOS and Android TTS locators carry and upstream's content iterator leaves out:
   * the ToC chapter (`tocHref` and `title`) and `position` to track the reading position.
   */
  private _forDart(locator: Locator): Locator {
    const withPosition = enrichWithPosition(
      enrichWithToc(locator, this._flatToc),
      this._positions
    );
    return enrichWithTotalProgression(withPosition, this._positions);
  }

  /** Shared by `_speakNext`/`_speakPrevious`. Returns `null` to skip the element. */
  private _applyPageBreakBehavior(element: TextElement): TextElement | null {
    if (!isPageBreak(element, this._pageBreakIds)) return element;
    if (this._prefs.pageBreakBehavior === "skip") return null;
    if (this._prefs.pageBreakBehavior === "prefixLabel") {
      return rewriteAsPageLabel(element, this._pageLabel);
    }
    return element;
  }

  private _speakElement(element: TextElement): void {
    if (this._destroyed) return;

    const text = element.text;
    log.debug("_speakElement", {
      textLen: text?.length ?? 0,
      textPreview: text?.slice(0, 60),
    });
    if (!text || text.trim().length === 0) {
      log.debug("_speakElement: empty text, skipping");
      this._speakNext();
      return;
    }

    const utterance = new SpeechSynthesisUtterance(text);

    // Apply preferences.
    utterance.rate = this._prefs.rate;
    utterance.pitch = this._prefs.pitch;

    // Voice selection: per-language map -> selected voice -> prefs voice.
    const lang = this._resolveVoiceLang(element);
    const voice = lang
      ? (speechSynthesis.getVoices().find((v) => v.voiceURI === this._langVoiceMap.get(lang)) ?? this._selectedVoice ?? this._prefs.voice)
      : (this._selectedVoice ?? this._prefs.voice);
    if (voice) {
      utterance.voice = voice;
    } else {
      // Without a language the browser reads the text with its default voice,
      // whatever language that voice speaks.
      const utteranceLang = this._prefs.lang ?? lang;
      if (utteranceLang) {
        utterance.lang = utteranceLang;
        const fallback = pickDefaultVoice(speechSynthesis.getVoices(), utteranceLang);
        if (fallback) utterance.voice = fallback;
      }
    }
    log.debug("_speakElement: utterance config", {
      voice: utterance.voice?.name ?? "(default)",
      lang: utterance.lang || "(none)",
      rate: utterance.rate,
      pitch: utterance.pitch,
      elementLang: lang ?? "(none)",
    });

    // Stall detector — the engine occasionally accepts `speak()` and then
    // dispatches nothing at all: no `onstart`, no `onerror`. Silence past the
    // watchdog means stuck, not slow. Note that `speaking` is not part of the
    // test: it flips to `true` synchronously inside `speak()` and stays true
    // while an utterance is merely queued, so it says nothing about progress.
    const gen = ++this._generation;
    const isCurrent = () => !this._destroyed && this._generation === gen;
    let started = false;
    let recovered = false;
    let wordBoundarySeen = false;
    const isPageLabel =
      this._prefs.pageBreakBehavior === "prefixLabel" && isPageBreak(element, this._pageBreakIds);

    // Shared by the watchdog and the no-start onend: retry once, then fail.
    const recoverOrFail = (reason: string, extra: Record<string, unknown> = {}) => {
      // Logged in full because the trigger is rare and not reproducible on
      // healthy hardware — these fields are the only evidence we get.
      const diagnostics = {
        voice: utterance.voice?.name ?? "(default)",
        localService: utterance.voice?.localService ?? null,
        speaking: speechSynthesis.speaking,
        pending: speechSynthesis.pending,
        paused: speechSynthesis.paused,
        ...extra,
      };
      if (recovered) {
        log.warn(`${reason} persisted after recovery`, diagnostics);
        this._resetToIdle();
        this._emitState("failure", element.locator);
        return;
      }
      recovered = true;
      log.warn(`${reason} — attempting recovery`, diagnostics);
      try { speechSynthesis.cancel(); } catch { /* ignore */ }
      this._recoveryTimer = setTimeout(() => {
        this._recoveryTimer = null;
        if (started || !isCurrent()) return;
        try {
          // Prime, then re-speak. Re-using the utterance is supported —
          // its event handlers fire for each speak() cycle.
          speechSynthesis.speak(new SpeechSynthesisUtterance(""));
          speechSynthesis.speak(utterance);
          armWatchdog();
        } catch (e) {
          log.warn("speechSynthesis recovery failed:", e);
          this._resetToIdle();
          this._emitState("failure", element.locator);
        }
      }, STALL_RECOVERY_DELAY_MS);
    };

    const armWatchdog = () => {
      this._clearPendingTimers();
      this._watchdog = setTimeout(() => {
        this._watchdog = null;
        if (started || !isCurrent()) return;
        // A paused engine is legitimately silent — keep waiting for resume().
        if (speechSynthesis.paused) {
          armWatchdog();
          return;
        }
        recoverOrFail("speechSynthesis stall", { waitedMs: STALL_WATCHDOG_MS });
      }, STALL_WATCHDOG_MS);
    };

    utterance.onstart = () => {
      log.debug("utterance.onstart");
      started = true;
      this._clearPendingTimers();
      if (!isCurrent()) return;
      // Like native TTS, report progress in player states only. Text locators come from the
      // visual navigator. Decoration calls keep the raw locator: they're href/cssSelector-based.
      this._emitState("playing", element.locator);
      // Apply utterance-level decoration; always clear any stale range from the previous utterance.
      this._applyDecoration("tts_utterance", element.locator, this._utteranceStyle);
      this._onApplyDecorations?.("tts_range", "[]");
      // Scroll the visual navigator to the current paragraph, unless the user
      // has opted out via EPUBPreferences.disableSynchronization.
      if (this._syncEnabled) {
        try {
          // Cross-resource transitions use animated=true; same-resource use false.
          this._nav.go(element.locator, false, () => {});
          this._lastDeferredSyncLocator = null;
        } catch (navError) {
            log.warn("TTS navigator sync failed:", navError);
          }
      } else {
        this._lastDeferredSyncLocator = element.locator;
      }
    };

    utterance.onend = () => {
      log.debug("utterance.onend", { started });
      // A stuck engine ends every utterance at once without starting it.
      // Advancing on that would race through the rest of the publication.
      if (!started && isCurrent()) {
        // The recovery cancel() may end the original attempt; the re-speak is still pending.
        if (this._recoveryTimer !== null) return;
        recoverOrFail("utterance ended without starting");
        return;
      }
      this._clearPendingTimers();
      if (!isCurrent()) return;
      this._speakNext();
    };

    utterance.onerror = (ev) => {
      // The recovery cancel() fires onerror with "canceled" on the original
      // attempt — leave the pending re-speak alone so the retry still happens.
      if (!recovered) this._clearPendingTimers();
      if (!isCurrent()) return;
      // "interrupted" and "canceled" are expected when stop()/pause()/next() is called.
      if (ev.error === "interrupted" || ev.error === "canceled") {
        log.debug("utterance.onerror (expected):", ev.error);
        return;
      }
      log.warn("utterance.onerror", ev.error);
      this._resetToIdle();
      this._emitState("failure", element.locator);
    };

    // onboundary: emit sub-utterance locators for word/sentence granularity.
    // Not available in all browsers — fails gracefully.
    utterance.onboundary = (ev) => {
      if (!isCurrent()) return;
      if (ev.name !== "word" && ev.name !== "sentence") return;
      // A spoken page label ("Page 12") is not in the document, so its words
      // cannot be found there; it falls back to the segment like a sentence.
      const isWord = ev.name === "word" && !isPageLabel;
      // Once the engine reports words, a sentence boundary would only replace
      // the word highlight with a whole segment until the next word.
      if (!isWord && wordBoundarySeen) return;

      // Not throttled: at fast rates words arrive under 100 ms apart, and a
      // dropped word leaves the highlight on the previous one.
      const boundaryLocator = isWord
        ? wordLocatorForCharIndex(element, ev.charIndex, ev.charLength ?? 0)
        : segmentLocatorForCharIndex(element, ev.charIndex);
      if (!boundaryLocator) return;
      if (isWord) wordBoundarySeen = true;

      this._emitState("playing", boundaryLocator);
      // Skip the range decoration when the boundary spans exactly the same
      // text as the utterance, so it does not stack on the utterance
      // highlight. A one-word utterance still needs its word decorated when
      // the utterance itself is not visibly decorated.
      const sameAsUtterance = this._locatorHighlightsSameText(boundaryLocator, element.locator);
      if (!sameAsUtterance || (ev.name === "word" && !isVisibleStyle(this._utteranceStyle))) {
        this._applyDecoration("tts_range", boundaryLocator, this._rangeStyle);
      }
    };

    log.debug("_speakElement: calling speechSynthesis.speak");
    speechSynthesis.speak(utterance);
    log.debug("_speakElement: after speak()", {
      speaking: speechSynthesis.speaking,
      pending: speechSynthesis.pending,
      paused: speechSynthesis.paused,
    });
    armWatchdog();
  }

  /**
   * True when both locators highlight the same text — i.e. the boundary
   * locator spans exactly the utterance. Comparing `text.highlight` is enough:
   * if the spoken text matches, the range decoration would just stack on the
   * utterance decoration over the same span.
   */
  private _locatorHighlightsSameText(a: Locator, b: Locator): boolean {
    return normalizeWhitespace(a.text?.highlight) === normalizeWhitespace(b.text?.highlight);
  }

  private _resolveVoiceLang(element: TextElement): string | undefined {
    // `language` getter comes from AttributesHolder (TextElement's grandparent in @readium/shared).
    // Cast is needed because the package's exported types don't surface the inherited getter.
    const elementLang = (element as any).language as string | undefined;
    if (elementLang) return elementLang;
    // Fall back to the publication's primary language. EPUBs commonly declare
    // `lang` only on `<html>`, which upstream's AttributesHolder does not see,
    // so without this fallback `utterance.lang` stays unset and Chrome routes
    // the text to its default UI-language voice — which silently wedges
    // speechSynthesis on short non-English utterances after a `cancel()`.
    return this._publication.metadata.languages?.[0];
  }

  /** Clears the stall watchdog and any pending recovery re-speak. */
  private _clearPendingTimers(): void {
    if (this._watchdog !== null) {
      clearTimeout(this._watchdog);
      this._watchdog = null;
    }
    if (this._recoveryTimer !== null) {
      clearTimeout(this._recoveryTimer);
      this._recoveryTimer = null;
    }
  }

  /**
   * Retires the in-flight utterance: its timers are dropped and its handlers
   * become no-ops. Called before anything that supersedes it, so a pending
   * recovery can never re-speak after stop() or over a newer utterance.
   */
  private _invalidateCurrentUtterance(): void {
    this._generation++;
    this._clearPendingTimers();
  }

  /**
   * Returns the engine to a state a later play() can use. A stalled
   * speechSynthesis keeps reporting `speaking: true` until something cancels
   * it, so without this the session stays unusable after a reported failure.
   */
  private _resetToIdle(): void {
    this._invalidateCurrentUtterance();
    try {
      speechSynthesis.cancel();
    } catch {
      /* ignore — unsupported environment */
    }
    this._clearDecorations();
  }

  /** Clear both TTS decoration groups. No-op when no callback is registered. */
  private _clearDecorations(): void {
    if (!this._onApplyDecorations) return;
    this._onApplyDecorations("tts_utterance", "[]");
    this._onApplyDecorations("tts_range", "[]");
  }

  /**
   * Apply a single-decoration group. Skips silently when the callback, locator,
   * or style is absent. Errors are swallowed so decoration failures never abort
   * speech playback.
   */
  private _applyDecoration(group: string, locator: Locator | null, style: object | null): void {
    if (!this._onApplyDecorations || !locator || !style) return;
    try {
      const decoration = [{ id: locator.href, locator: locator.serialize(), style }];
      this._onApplyDecorations(group, JSON.stringify(decoration));
    } catch (e) {
      log.warn("TTS: failed to apply decoration:", e);
    }
  }
}
