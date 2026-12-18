import {
  AudioNavigator,
  AudioNavigatorConfiguration,
  AudioNavigatorListeners,
} from "@readium/navigator";
import { getTime, Locator, LocatorLocations } from "@readium/shared";
import { findAudioTocLink, flattenToc, withTocLink } from "./locatorEnrich";
import { createLogger } from "../utils/ReadiumPluginLogger";
import { ReadiumPublication, findLinkByHref } from "../utils/ReadiumExtensions";
import { audioPreferencesFromJson } from "../preferences/FlutterAudioPreferences";
import { ReadiumBridge } from "../bridge/ReadiumBridge";
import {
  AudioStreamErrorAction,
  AudioStreamRecoveryController,
  classifyAudioStreamError,
  getCurrentAudioRecoveryPolicy,
  MEDIA_ERR_ABORTED,
  MEDIA_ERR_DECODE,
  MediaErrorLike,
} from "./AudioStreamErrorPolicy";
import { probeAudioStreamHttpStatus } from "./AudioStreamHttpProbe";
import { ReadiumWebError, ReadiumWebErrorCode } from "../errors/ReadiumWebError";

const log = createLogger("AudioNav");

/** Poll interval while waiting for playback position to advance during recovery. */
const RECOVERY_VERIFY_POLL_MS = 250;
/** Minimum position advance (seconds) counted as "playback actually resumed". */
const RECOVERY_VERIFY_MIN_ADVANCE_S = 0.1;

class AudioResourceLoadingWatchdog {
  private href: string | undefined;
  private startOffset: number | undefined;
  deadline: number | undefined;
  private reported = false;

  arm(href: string, offset: number, now: number, timeout: number): void {
    this.href = href;
    this.startOffset = offset;
    this.deadline = now + timeout;
    this.reported = false;
  }

  observe(
    playbackRequested: boolean,
    href: string,
    offset: number,
    now: number,
    timeout: number
  ): boolean {
    if (!playbackRequested) {
      this.reset(href);
      return false;
    }

    if (this.href !== href) {
      this.arm(href, offset, now, timeout);
      return false;
    }

    if (this.startOffset !== undefined && offset > this.startOffset + 0.1) {
      this.reset(href);
      return false;
    }

    if (this.reported || this.deadline === undefined || now < this.deadline) return false;
    this.deadline = undefined;
    this.reported = true;
    return true;
  }

  reset(href?: string): void {
    this.href = href;
    this.startOffset = undefined;
    this.deadline = undefined;
    this.reported = false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class TimeoutError extends Error {}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/**
 * Builds a function that computes publication-wide `totalProgression` for an
 * audio locator using accumulated track durations from `readingOrder`.
 *
 * Requires every `readingOrder.items[].duration` to be present and > 0. If any
 * is missing, logs a single warning and returns a no-op that yields `undefined`
 * — consumers should then leave `totalProgression` off the emitted locator.
 *
 * The upstream `@readium/navigator` AudioNavigator never populates
 * `totalProgression` after construction (it sets `0` once and then drops the
 * field on every subsequent `copyWithLocations`), so we have to compute it
 * ourselves before emitting locators back to Dart.
 */
export function makeAudioTotalProgressionFn(
  publication: ReadiumPublication
): (locator: Locator) => number | undefined {
  const items = publication.readingOrder.items;
  const missing = items.some(
    (i) => i.duration === undefined || i.duration <= 0
  );
  if (missing) {
    log.warn(
      "Cannot compute audio totalProgression: one or more readingOrder items missing duration",
    );
    return () => undefined;
  }
  const cumulative: number[] = [];
  let total = 0;
  for (const item of items) {
    cumulative.push(total);
    total += item.duration!;
  }
  return (locator: Locator) => {
    if (total <= 0) return undefined;
    const bareHref = locator.href.split("#")[0];
    const idx = items.findIndex((i) => i.href === bareHref);
    if (idx < 0) return undefined;
    const time = getTime(locator.locations) ?? 0;
    const value = (cumulative[idx] + time) / total;
    return Math.min(1, Math.max(0, value));
  };
}

/**
 * Returns a copy of `locator` with `totalProgression` set. No-op when the
 * computed value is `undefined` (e.g. durations missing from manifest).
 */
function withTotalProgression(
  locator: Locator,
  totalProgression: number | undefined
): Locator {
  if (totalProgression === undefined) return locator;
  return new Locator({
    href: locator.href,
    type: locator.type,
    title: locator.title,
    text: locator.text,
    locations: new LocatorLocations({
      fragments: locator.locations?.fragments,
      progression: locator.locations?.progression,
      position: locator.locations?.position,
      totalProgression,
      otherLocations: locator.locations?.otherLocations,
    }),
  });
}

/**
 * Fills a missing `t=` fragment and `progression` from playback, as iOS and Android always
 * emit both. Upstream `go()` keeps the caller's locations, and a locator built from a ToC
 * link has neither; while paused, no position poll replaces it. Without `nav` (audiobook
 * stopped), a missing time is the track start, where playback from that locator begins.
 */
function withPlaybackTime(
  locator: Locator,
  publication: ReadiumPublication,
  nav: AudioNavigator | undefined
): Locator {
  const ownTime = getTime(locator.locations);
  if (ownTime !== undefined && locator.locations?.progression !== undefined) return locator;
  const time = ownTime ?? nav?.currentTime ?? 0;
  const duration =
    nav && nav.duration > 0
      ? nav.duration
      : findLinkByHref(publication.readingOrder.items, locator.href)?.duration;
  const progression =
    locator.locations?.progression ??
    (duration ? Math.min(1, Math.max(0, time / duration)) : undefined);
  return new Locator({
    ...locator,
    locations: new LocatorLocations({
      ...locator.locations,
      fragments:
        ownTime === undefined
          ? [...(locator.locations?.fragments ?? []), `t=${time}`]
          : locator.locations?.fragments,
      progression,
    }),
  });
}

/**
 * Builds the fill-in every plain-audiobook locator gets before it reaches Dart: playback
 * time and progression, `totalProgression`, and the chapter `title` and `tocHref` from the
 * ToC entry playing at that time (else the track title), like iOS. Upstream `go()` keeps
 * the caller's locator, so none of these fields can be assumed present.
 */
export function makePlainAudioLocatorEnricher(
  publication: ReadiumPublication
): (locator: Locator, nav?: AudioNavigator) => Locator {
  const computeTotalProgression = makeAudioTotalProgressionFn(publication);
  const flatToc = flattenToc(publication.toc?.items ?? []);
  return (locator, nav) => {
    const timed = withPlaybackTime(locator, publication, nav);
    const withProgression = withTotalProgression(timed, computeTotalProgression(timed));
    const tocLink = findAudioTocLink(locator.href, getTime(timed.locations), flatToc, publication.baseURL);
    const title = findLinkByHref(publication.readingOrder.items, locator.href)?.title ?? locator.title;
    return withTocLink(new Locator({ ...withProgression, title }), tocLink);
  };
}

export function buildStatePayload(
  state: string,
  nav: AudioNavigator,
  locator?: Locator,
  totalProgressDuration?: number,
  totalDuration?: number
): string {
  const currentLocator = locator ?? nav.currentLocator;
  return JSON.stringify({
    state,
    currentOffset: Math.round(nav.currentTime * 1000),
    currentDuration: nav.duration > 0 ? Math.round(nav.duration * 1000) : null,
    totalProgressDuration: totalProgressDuration ?? null,
    totalDuration: totalDuration ?? null,
    // Use serialize() so otherLocations Map entries are inlined into locations.
    // Plain JSON.stringify drops Map entries silently.
    currentLocator: currentLocator?.serialize(),
  });
}

function makePublicationTotalDurationMs(
  publication: ReadiumPublication
): number | undefined {
  const items = publication.readingOrder.items;
  if (items.length === 0) return undefined;
  const missing = items.some((i) => i.duration === undefined || i.duration <= 0);
  if (missing) return undefined;
  const totalSeconds = items.reduce((sum, item) => sum + item.duration!, 0);
  if (totalSeconds <= 0) return undefined;
  return Math.round(totalSeconds * 1000);
}

function makeTotalProgressDurationMs(
  locator: Locator,
  publicationTotalDurationMs: number | undefined
): number | undefined {
  if (publicationTotalDurationMs === undefined) return undefined;
  const totalProgression = locator.locations?.totalProgression;
  if (totalProgression === undefined) return undefined;
  const clamped = Math.min(1, Math.max(0, totalProgression));
  return Math.round(clamped * publicationTotalDurationMs);
}


/**
 * Optional locator mapper for custom audio sessions (e.g. Media Overlay).
 *
 * When provided, every state-emitting listener passes the raw AudioNavigator
 * locator through this mapper before emitting.  The mapper returns:
 *   stateLocator — used as currentLocator in the timebased state payload.
 *   textLocator  — if present, also emitted to window.updateTextLocator.
 *
 * When absent, the raw locator is used directly (standard audiobook behaviour)
 * and updateTextLocator is only emitted on positionChanged events.
 */
export type AudioLocatorMapper = (
  nav: AudioNavigator,
  audioLocator: Locator
) => {
  stateLocator: Locator;
  /**
   * High-fidelity text locator for internal sync callbacks
   * (e.g. comic panel auto-pan on Guided Navigation cues).
   */
  textLocator?: Locator;
  /**
   * Coarse text locator for the public bridge event (`updateTextLocator`).
   * Falls back to `textLocator` when omitted.
   */
  publicTextLocator?: Locator;
};

/**
 * Narrow structural view of the parts of `AudioNavigator` that
 * {@link seekAudioAndResume} drives. Declaring exactly the members used (rather
 * than depending on the full `AudioNavigator`) keeps the helper decoupled and
 * trivially fakeable in unit tests. The real `AudioNavigator` satisfies this
 * interface structurally, so callers pass it directly.
 */
export interface SeekableAudioNavigator {
  readonly isPlaying: boolean;
  readonly currentLocator: Locator;
  readonly currentTime: number;
  play(): void;
  pause(): void;
  seek(time: number): void;
  go(locator: Locator, animated: boolean, cb: (ok: boolean) => void): Promise<void>;
}

/**
 * Tolerance (seconds) for treating a requested seek target as "already there".
 * The upstream same-position hang (see {@link seekAudioAndResume}) only triggers
 * on an exact match, but `mediaElement.currentTime` can drift by a few
 * milliseconds from the value we requested, so a small window avoids issuing a
 * redundant — and hang-prone — seek while never skipping a real reposition.
 */
const SAME_POSITION_EPSILON_S = 0.1;

/**
 * True when `nav` is already positioned at `audioLocator` (same track href and a
 * current time within {@link SAME_POSITION_EPSILON_S}). Used to avoid a
 * redundant seek that would hang upstream `go()`.
 */
function isAlreadyAtPosition(
  nav: SeekableAudioNavigator,
  audioLocator: Locator
): boolean {
  const targetHref = audioLocator.href.split("#")[0];
  const currentHref = nav.currentLocator.href.split("#")[0];
  if (targetHref !== currentHref) return false;
  const targetTime = getTime(audioLocator.locations);
  if (targetTime === undefined) return false;
  return Math.abs(targetTime - nav.currentTime) <= SAME_POSITION_EPSILON_S;
}

// Upstream sets isPlaying only once mediaElement.play() resolves. A seek in that gap must still
// pause and resume, or go() swallows the late "play" event and position polling stays off.
const resuming = new WeakSet<SeekableAudioNavigator>();

const pausing = new WeakSet<SeekableAudioNavigator>();

/** True while playing, and after a play() request that has not taken effect yet. */
export function isPlayingOrResuming(nav: SeekableAudioNavigator): boolean {
  if (resuming.has(nav)) {
    if (nav.isPlaying) resuming.delete(nav);
    return true;
  }
  return !pausing.has(nav) && nav.isPlaying;
}

/**
 * Pauses for the user. A play() that was already resolving still sets isPlaying after the pause,
 * on a paused element. Its resolution task is already queued, so one task later we pause again.
 */
export function pauseForUser(nav: SeekableAudioNavigator): void {
  resuming.delete(nav);
  pausing.add(nav);
  nav.pause();
  setTimeout(() => {
    pausing.delete(nav);
    if (!resuming.has(nav) && nav.isPlaying) nav.pause();
  }, 0);
}

/** Records a play() request (true), or a pause, stop or end that cancels it (false). */
export function setResuming(nav: SeekableAudioNavigator, requested: boolean): void {
  if (requested) resuming.add(nav);
  else resuming.delete(nav);
}

function pauseIfPlaying(nav: SeekableAudioNavigator): void {
  if (!isPlayingOrResuming(nav)) return;
  nav.pause();
  resuming.delete(nav);
}

/**
 * Starts playback for a play() or resume() request. Upstream's engine sets its playing flag when
 * an element play() resolves, even after a pause or a track change in between, so the element can
 * stay paused while the flag says playing. Upstream play() then returns early, so reset the flag
 * with a pause first. pauseForUser's re-check can miss it: while a track loads, `isPlaying`
 * reports the load's pending play instead of the engine flag.
 */
export function resumePlayback(nav: SeekableAudioNavigator): void {
  if (nav.isPlaying) nav.pause();
  resuming.add(nav);
  nav.play();
}

/**
 * Seeks `nav` to `audioLocator` and (optionally) resumes playback afterwards,
 * restarting upstream position polling.
 *
 * Works around an upstream `AudioNavigator` quirk: `go()` stops position polling
 * for the duration of the seek and, when it finishes, resumes playback via a
 * bare `play()`. The underlying audio engine's `play()` no-ops when the element
 * is already playing, so the DOM "play" event never re-fires and position
 * polling is never restarted. The result is a frozen `currentLocator` and Media
 * Overlay highlights that only advance on the next pause/seek (those fire
 * `positionChanged` directly).
 *
 * To force a clean restart we pause the engine first (when it is playing) so the
 * post-seek `play()` is a genuine paused→playing transition, which re-fires the
 * DOM "play" event and restarts polling.
 *
 * Additionally guards a second upstream hazard: `AudioNavigator.seek()` issues
 * `mediaElement.currentTime = currentTime` when the requested time equals the
 * current one, which fires no "seeked" event. `go()`'s `waitForLoadedAndSeeked`
 * then never resolves, leaving `_isNavigating` stuck `true` forever — every
 * subsequent DOM "play" is swallowed by its `if (_isNavigating) return` guard
 * and polling never restarts. This is exactly the fresh-init Media Overlay case:
 * the navigator is constructed already seeked to the start cue, then `play()`
 * seeks to that same cue. When we detect the target is already the current
 * position we skip `go()` entirely and just restart playback.
 *
 * @param nav           Active audio navigator.
 * @param audioLocator  Audio-domain locator to seek to (href + `t=` fragment).
 * @param resumePlaying When true, playback resumes once the seek completes.
 */
export function seekAudioAndResume(
  nav: SeekableAudioNavigator,
  audioLocator: Locator,
  resumePlaying: boolean
): Promise<void> {
  // Already at the target: a real seek would set currentTime to its current
  // value, fire no "seeked", and hang upstream go(). Restart playback directly
  // so the DOM "play" event re-fires and position polling resumes.
  if (isAlreadyAtPosition(nav, audioLocator)) {
    log.debug("seekAudioAndResume: already at target", audioLocator.href, audioLocator.locations?.fragments?.[0] ?? "");
    if (resumePlaying) {
      resumePlayback(nav); // pauses first, which forces a paused→playing transition
    } else {
      pauseIfPlaying(nav); // as the seek below does, so the target never decides the play state
    }
    return Promise.resolve();
  }

  // Pausing here (when playing) guarantees the post-seek play() restarts the
  // upstream position poll; go() alone would leave it stopped.
  log.debug("seekAudioAndResume: seeking", audioLocator.href, audioLocator.locations?.fragments?.[0] ?? "", resumePlaying ? "and resuming" : "without resume");
  pauseIfPlaying(nav);
  // Upstream go() never seeks to t=0, as it expects a newly loaded track to start there.
  // Within the playing track the position would then not move.
  const restartTrack =
    getTime(audioLocator.locations) === 0 &&
    audioLocator.href.split("#")[0] === nav.currentLocator.href.split("#")[0];
  return nav.go(audioLocator, false, (ok) => {
    if (!ok) {
      log.warn("seekAudioAndResume: audio seek failed for", audioLocator.href);
      return;
    }
    if (restartTrack) nav.seek(0);
    log.debug("seekAudioAndResume: seek completed", audioLocator.href);
    if (resumePlaying) resumePlayback(nav);
  });
}

// When a publication is closed, the upstream AudioNavigator can still fire a
// trailing event (e.g. a settling `onSeeked` → `positionChanged`) after stop()
// and destroy(). Those would emit a stale textLocator / timebased state to Dart
// and run the visual Media Overlay sync against a torn-down frame ("Trying to use
// frame window when it doesn't exist"). `_emitState` is the single chokepoint for
// all such emissions, so gating it here suppresses any post-close stragglers.
// Re-enabled whenever a fresh AudioNavigator is created (see FlutterAudioNavigator.create).
let _emissionsEnabled = true;

/**
 * Navigators a recovery rebuild has replaced. Each rebuild runs its own `create()`, whose
 * listeners keep a binding to their own navigator after a later rebuild replaces it.
 */
const retiredNavigators = new WeakSet<AudioNavigator>();

/** Enable/disable audio navigator emissions (text/state/visual sync). */
export function setAudioEmissionsEnabled(enabled: boolean): void {
  log.debug(`Audio emissions ${enabled ? "enabled" : "disabled"}`);
  _emissionsEnabled = enabled;
}

function _emitState(
  state: string,
  nav: AudioNavigator,
  rawLocator: Locator | undefined,
  mapper: AudioLocatorMapper | undefined,
  alsoText: boolean,
  computeTotalProgression: (locator: Locator) => number | undefined,
  publicationTotalDurationMs: number | undefined,
  onTextLocatorChanged: ((locator: Locator, durationMs: number | undefined) => void) | undefined,
  enrichPlainLocator: (locator: Locator, nav: AudioNavigator) => Locator
): void {
  if (!_emissionsEnabled) {
    log.debug(
      "emitState suppressed because audio emissions are disabled",
      state,
      rawLocator?.href ?? nav.currentLocator.href
    );
    return;
  }
  const locator = rawLocator ?? nav.currentLocator;
  if (mapper) {
    const { stateLocator, textLocator, publicTextLocator } = mapper(nav, locator);
    // Compute publication-wide totalProgression from the AUDIO locator, not the
    // mapped state locator. The mapper rewrites the locator to the text href
    // (so the player highlights the right element), but computeTotalProgression
    // keys on the audio reading order — passing the text-href stateLocator would
    // never match and yield `undefined`, leaving totalProgression null on the
    // emitted currentLocator. The raw `locator` still carries the audio href + time.
    const enrichedStateLocator = withTotalProgression(
      stateLocator,
      computeTotalProgression(locator)
    );
    const totalProgressDuration = makeTotalProgressDurationMs(
      enrichedStateLocator,
      publicationTotalDurationMs
    );
    window.updateTimebasedPlayerState?.(
      buildStatePayload(state, nav, enrichedStateLocator, totalProgressDuration, publicationTotalDurationMs)
    );
    const emittedPublicLocator = publicTextLocator ?? textLocator;
    if (emittedPublicLocator) {
      // Use serialize() so otherLocations Map entries (e.g. cssSelector) reach Dart.
      window.updateTextLocator?.(JSON.stringify(emittedPublicLocator.serialize()));
    }
    if (textLocator) {
      onTextLocatorChanged?.(textLocator, undefined);
    }
  } else {
    const enriched = enrichPlainLocator(locator, nav);
    const totalProgressDuration = makeTotalProgressDurationMs(
      enriched,
      publicationTotalDurationMs
    );
    window.updateTimebasedPlayerState?.(
      buildStatePayload(state, nav, enriched, totalProgressDuration, publicationTotalDurationMs)
    );
    if (alsoText) {
      window.updateTextLocator?.(JSON.stringify(enriched.serialize()));
    }
  }
}

/**
 * Resolves the absolute URL ts-toolkit's `AudioNavigator` assigned to
 * `mediaElement.src` for `href`, for use as the HTTP probe target. Reuses the
 * same `findLinkByHref` + `Link.toURL(baseURL)` pattern as
 * `ReadiumReader.getResourceUrl` — the only other place this plugin resolves
 * a publication-relative href to an absolute resource URL.
 *
 * Returns `undefined` when no matching link exists or it has no resolvable
 * URL (e.g. malformed manifest) — callers should skip the probe in that case.
 */
function resolveAudioResourceUrl(
  publication: ReadiumPublication,
  href: string
): string | undefined {
  const link = findLinkByHref(publication.allLinks, href);
  return link?.toURL(publication.baseURL) ?? undefined;
}

/**
 * Classifies an audio error, running the HTTP diagnostic probe (see
 * `AudioStreamHttpProbe.ts`) first.
 *
 * The probe is skipped for `MEDIA_ERR_ABORTED` (already `ignore`, and firing a
 * CORS fetch during teardown/seek would be pure overhead). For `MEDIA_ERR_DECODE`
 * it tells a broken track (served as audio) from an error page the browser tried
 * to decode. For every code the probe result — when conclusive — supersedes the
 * MediaError-only classification; an inconclusive probe
 * (timeout/thrown-while-online/opaque) falls back to it unchanged.
 */
async function classifyWithProbe(
  mediaError: unknown,
  href: string,
  publication: ReadiumPublication
): Promise<AudioStreamErrorAction> {
  const fallback = classifyAudioStreamError(mediaError);
  const code = (mediaError as MediaErrorLike | null | undefined)?.code;

  let action: AudioStreamErrorAction = fallback;
  if (code !== MEDIA_ERR_ABORTED) {
    const url = resolveAudioResourceUrl(publication, href);
    if (url) {
      const probed = await probeAudioStreamHttpStatus(url, { decodeError: code === MEDIA_ERR_DECODE });
      if (probed) action = probed;
    }
  }
  return action;
}

/**
 * Rebuilds the `AudioNavigator` at `href` (the ts-toolkit engine has no
 * in-place re-prepare API, so — mirroring iOS/Android — recovery tears down
 * and reconstructs it) and verifies playback position actually advances
 * within `connectionTimeoutMs`. Being in a "ready"/"playing" state alone is
 * not a reliable recovery signal (mirrors Android's `playbackAdvanced`).
 * `connectionTimeoutMs` bounds both phases of the attempt: the rebuild itself
 * (via `withTimeout` below) and, separately, this post-rebuild verification.
 *
 * On success, `onNavReplaced` updates the enclosing `create()` closure's
 * `nav` binding so subsequent listener callbacks (positionChanged, etc.)
 * operate on the freshly-built navigator.
 *
 * @param getLastLocator Reads the *current* locator (with its time fragment)
 *   from the still-live (about to be torn down) navigator at rebuild time —
 *   NOT the original `initialPosition` the session started at, which would
 *   resume at the wrong timestamp after playback has progressed.
 * @param teardownCurrent Stops/destroys the still-live navigator being
 *   replaced. Called after `getLastLocator()` reads it, before the
 *   replacement is built — otherwise both elements can play concurrently.
 * @param recoveryController The session's existing controller, threaded into
 *   the rebuilt navigator's `create()` so its listeners share this loop's
 *   suppression/latch state instead of getting a fresh, orphaned instance.
 */
async function rebuildAndVerifyPlayback(
  href: string,
  publication: ReadiumPublication,
  getLastLocator: () => Locator | undefined,
  teardownCurrent: () => void,
  preferencesJsonString: string,
  setNav: (nav: AudioNavigator) => void,
  locatorMapper: AudioLocatorMapper | undefined,
  onTextLocatorChanged: ((locator: Locator, durationMs: number | undefined) => void) | undefined,
  pollIntervalOverrideMs: number | undefined,
  bridge: ReadiumBridge,
  recoveryController: AudioStreamRecoveryController,
  onNavReplaced: (nav: AudioNavigator) => void,
  connectionTimeoutMs: number,
  isDisposed: () => boolean
): Promise<boolean> {
  if (isDisposed()) return false;
  const lastPosition = getLastLocator();
  teardownCurrent();
  const resumeLocator = new Locator({
    href,
    type: findLinkByHref(publication.readingOrder.items, href)?.type ?? "audio/mpeg",
    locations: lastPosition?.locations,
  });

  let rebuilt: AudioNavigator | undefined;
  let attemptCancelled = false;
  try {
    await withTimeout(
      FlutterAudioNavigator.create(
        publication,
        resumeLocator,
        preferencesJsonString,
        (n) => {
          if (attemptCancelled || isDisposed()) {
            n.stop();
            n.destroy();
            return;
          }
          rebuilt = n;
          onNavReplaced(n);
          setNav(n);
        },
        locatorMapper,
        onTextLocatorChanged,
        pollIntervalOverrideMs,
        bridge,
        false,
        recoveryController
      ),
      connectionTimeoutMs,
      `Timed out rebuilding audio playback after ${connectionTimeoutMs / 1000}s`
    );
  } catch (e) {
    attemptCancelled = true;
    log.error("rebuildAndVerifyPlayback: rebuild failed", e);
    return false;
  }
  if (!rebuilt || isDisposed()) return false;

  FlutterAudioNavigator.setPlaybackIntent(true);
  rebuilt.play();

  const startOffset = rebuilt.currentTime;
  const deadline = Date.now() + connectionTimeoutMs;
  while (Date.now() < deadline && !isDisposed()) {
    if (rebuilt.currentTime > startOffset + RECOVERY_VERIFY_MIN_ADVANCE_S) {
      return true;
    }
    await sleep(RECOVERY_VERIFY_POLL_MS);
  }
  return false;
}

export class FlutterAudioNavigator {
  // This class is a static factory only. The constructed navigator is delivered
  // via the `setNav` callback so that ReadiumReader can hold it as the raw
  // upstream type (AudioNavigator) without wrapping.

  /**
   * Recovery controller for the current audiobook or Media Overlay session, if any.
   * Scoped module-level (mirroring `_emissionsEnabled`) rather than per-`create()`
   * closure so `retryAfterFailure` can reach it after a rebuild has replaced
   * the in-flight `create()` call's local state.
   */
  private static _recovery: AudioStreamRecoveryController | undefined;
  /** Recreates the current session's navigator, keeping its Media Overlay mapper if any. */
  private static _recreateSession:
    | ((
        initialPosition: Locator,
        preferencesJsonString: string,
        setNav: (nav: AudioNavigator) => void
      ) => Promise<boolean>)
    | undefined;
  private static _playbackIntentHandler: ((requested: boolean) => void) | undefined;
  /** Incremented on close/stop so stale async callbacks can self-suppress. */
  private static _sessionGeneration = 0;
  /** Cancels each `create()` whose navigator is not installed yet. See `resetRecovery`. */
  private static _pendingCreations = new Set<() => void>();

  /**
   * Clears the terminal-failure latch and rebuilds playback at the last known
   * locator. Mirrors iOS/Android's `play()`-after-failure contract. No-ops if
   * there is no active recovery controller or it isn't currently latched.
   */
  static retryAfterFailure(): void {
    this._recovery?.clearFailure();
  }

  /**
   * Builds a fresh navigator for the current session at `initialPosition`, after a
   * terminal failure. Media Overlay sessions keep their text mapping. Returns false
   * when no session with recovery is active.
   */
  static recreateAfterFailure(
    initialPosition: Locator,
    preferencesJsonString: string,
    setNav: (nav: AudioNavigator) => void
  ): boolean {
    const recreate = this._recreateSession;
    if (!recreate) return false;
    void recreate(initialPosition, preferencesJsonString, setNav);
    return true;
  }

  /** True while the current session is latched in terminal failure. */
  static isTerminallyFailed(): boolean {
    return this._recovery?.isTerminallyFailed() ?? false;
  }

  /** Records client playback intent independently from browser player state. */
  static setPlaybackIntent(requested: boolean): void {
    this._playbackIntentHandler?.(requested);
  }

  /** Clears any recovery state. Call when a session ends (stop/closePublication)
   *  so a stale latch/controller can't leak into the next audiobook session. */
  static resetRecovery(): void {
    this._sessionGeneration += 1;
    // No one else owns a navigator that is not installed yet. Destroy it now, before the next
    // session builds its own: `destroy()` clears the page-wide `navigator.mediaSession`.
    for (const cancel of [...this._pendingCreations]) cancel();
    this._recovery?.dispose();
    this._recovery = undefined;
    this._recreateSession = undefined;
    this._playbackIntentHandler = undefined;
  }

  // See Readium's guide on ts-toolkit AudioNavigator configuration:
  // https://github.com/readium/ts-toolkit/blob/develop/navigator/docs/audio/ConfiguringAudioNavigator.md
  /**
   * Resolves true once a navigator is installed through `setNav`, and false when the session
   * was closed first, so the caller must not continue setting up playback.
   */
  static async create(
    publication: ReadiumPublication,
    initialPosition: Locator | undefined,
    preferencesJsonString: string,
    setNav: (nav: AudioNavigator) => void,
    locatorMapper?: AudioLocatorMapper,
    onTextLocatorChanged?: (locator: Locator, durationMs: number | undefined) => void,
    /** Override the poll interval (ms) regardless of preferences. Used by media
     *  overlay sessions where cue synchronisation requires much finer granularity
     *  than the Dart-side `updateIntervalSecs` preference (which controls the
     *  progress bar, not cue timing). */
    pollIntervalOverrideMs?: number,
    /** Bridge used to emit streaming-failure error events. Pass it from
     *  `ReadiumReader` to enable retry/failure recovery for that session. */
    bridge?: ReadiumBridge,
    /** Internal: recovery rebuild timeouts are failed attempts, not initial-open errors. */
    emitCreateTimeoutError = true,
    /** Internal: when rebuilding during recovery, reuse the session's existing
     *  controller instead of constructing a new one — a fresh controller would
     *  silently replace `_recovery` and reset its attempt budget/latch. */
    recoveryController?: AudioStreamRecoveryController
  ): Promise<boolean> {
    const tracks = publication.readingOrder.items.length;
    log.info(
      `Initializing AudioNavigator with ${tracks} track(s)`,
      initialPosition
        ? `from ${initialPosition.href} ${initialPosition.locations?.fragments?.[0] ?? ""}`
        : "(no initial position — starting at first track)",
      locatorMapper ? "[Media Overlay mapper attached]" : "",
      pollIntervalOverrideMs != null ? `[pollInterval override: ${pollIntervalOverrideMs}ms]` : ""
    );

    // A fresh session: re-enable emissions (closePublication disables them to
    // suppress post-close stragglers from a previous navigator).
    const sessionGeneration = FlutterAudioNavigator._sessionGeneration;
    _emissionsEnabled = true;
    const isDisposed = () =>
      FlutterAudioNavigator._sessionGeneration !== sessionGeneration || !_emissionsEnabled;

    const basePrefs = audioPreferencesFromJson(preferencesJsonString);
    if (pollIntervalOverrideMs != null) {
      basePrefs.pollInterval = pollIntervalOverrideMs;
    }
    const configuration: AudioNavigatorConfiguration = {
      preferences: basePrefs,
      defaults: {
        volume: 1.0,
        playbackRate: 1.0,
        preservePitch: true,
        skipBackwardInterval: 10,
        skipForwardInterval: 30,
        pollInterval: 200, // Same 0.2 s default as iOS and Android.
        autoPlay: true, // Auto-advance to next track by default.
        enableMediaSession: true, // Whether to integrate with the browser's Media Session API
      },
    };

    const computeTotalProgression = makeAudioTotalProgressionFn(publication);
    const publicationTotalDurationMs = makePublicationTotalDurationMs(publication);

    // Plain audiobooks only: Media Overlay items already carry their ToC entry
    // (`SyncNarrationItem.tocHref`, enriched by `enrichItemsWithToc`).
    const enrichPlainLocator = makePlainAudioLocatorEnricher(publication);

    // Assigned after listener construction. Some timeout/error paths can run
    // before assignment, so cleanup guards every direct use.
    let nav: AudioNavigator | undefined;
    let createCancelled = false;
    // Settles `ready` below. A recovery rebuild during the first load installs its own
    // navigator, which never fires this session's `trackLoaded`.
    let settleReady: (installed: boolean) => void = () => {};
    // Destroys the navigator built here at most once. A second `destroy()` after the next
    // session started would clear that session's media controls.
    let uninstalledNavDestroyed = false;
    const destroyUninstalledNav = () => {
      if (uninstalledNavDestroyed) return;
      uninstalledNavDestroyed = true;
      try {
        nav?.stop();
        nav?.destroy();
      } catch (destroyError) {
        log.warn("AudioNavigator cleanup before install failed", destroyError);
      }
    };
    const cancelCreation = () => {
      createCancelled = true;
      resetResourceLoadingWatchdog();
      destroyUninstalledNav();
      settleReady(false);
    };
    let lastPositionLogKey = "";

    const recoveryPolicy = getCurrentAudioRecoveryPolicy();
    // Browser `stalled` is only an early UI signal; this timer watches the first
    // playback advance after each resource-loading boundary.
    let resourceLoadingWatchdogTimer: ReturnType<typeof setTimeout> | undefined;
    let playbackRequested = false;
    const resourceLoadingWatchdog = new AudioResourceLoadingWatchdog();

    function clearResourceLoadingWatchdogTimer(): void {
      if (resourceLoadingWatchdogTimer !== undefined) {
        clearTimeout(resourceLoadingWatchdogTimer);
        resourceLoadingWatchdogTimer = undefined;
      }
    }

    function resetResourceLoadingWatchdog(): void {
      clearResourceLoadingWatchdogTimer();
      resourceLoadingWatchdog.reset(nav?.currentLocator.href);
    }

    function armResourceLoadingWatchdog(): void {
      if (!nav || !recovery || recovery.isSuppressed() || !playbackRequested || isDisposed()) {
        resetResourceLoadingWatchdog();
        return;
      }
      clearResourceLoadingWatchdogTimer();
      resourceLoadingWatchdog.arm(
        nav.currentLocator.href,
        nav.currentTime,
        performance.now(),
        recoveryPolicy.stallTimeoutSeconds * 1000
      );
      scheduleResourceLoadingWatchdog();
    }

    function updateResourceLoadingWatchdog(): void {
      if (!nav || !recovery || recovery.isSuppressed() || !playbackRequested || isDisposed()) {
        resetResourceLoadingWatchdog();
        return;
      }

      const locator = nav.currentLocator;
      const now = performance.now();
      const timedOut = resourceLoadingWatchdog.observe(
        true,
        locator.href,
        nav.currentTime,
        now,
        recoveryPolicy.stallTimeoutSeconds * 1000
      );

      if (timedOut) {
        clearResourceLoadingWatchdogTimer();
        log.warn(`Resource loading did not advance playback within ${recoveryPolicy.stallTimeoutSeconds}s`);
        if (recoveryPolicy.recoverOnResourceLoadingTimeout) {
          recovery.handle(
            `Resource loading did not advance playback within ${recoveryPolicy.stallTimeoutSeconds}s`,
            AudioStreamErrorAction.retry(),
            locator.href
          );
        } else {
          emit("loading", locator, false);
        }
        return;
      }

      if (resourceLoadingWatchdog.deadline === undefined) {
        clearResourceLoadingWatchdogTimer();
      } else {
        scheduleResourceLoadingWatchdog();
      }
    }

    function scheduleResourceLoadingWatchdog(): void {
      if (resourceLoadingWatchdogTimer !== undefined || resourceLoadingWatchdog.deadline === undefined) return;
      resourceLoadingWatchdogTimer = setTimeout(() => {
        resourceLoadingWatchdogTimer = undefined;
        updateResourceLoadingWatchdog();
      }, Math.max(0, resourceLoadingWatchdog.deadline - performance.now()));
    }

    // `recoveryController`, when passed (the inner call from
    // `rebuildAndVerifyPlayback`), is reused rather than replaced — a fresh
    // controller would silently orphan `_recovery`'s attempt budget/latch.
    let recovery: AudioStreamRecoveryController | undefined;
    if (bridge) {
      recovery = recoveryController ?? new AudioStreamRecoveryController(
        {
          emitError: (message, code, data) => bridge.emitError(message, code, data),
          // Pinned states carry the same enriched locator as every other emission.
          setPinnedState: (state) => emit(state, undefined, false),
          stopPlayback: () => {
            if (isDisposed()) return;
            playbackRequested = false;
            resetResourceLoadingWatchdog();
            nav?.stop();
          },
          delay: sleep,
          rebuildAndVerify: (href) =>
            rebuildAndVerifyPlayback(
              href,
              publication,
              () => nav?.currentLocator,
              () => {
                if (nav) retiredNavigators.add(nav);
                nav?.stop();
                nav?.destroy();
              },
              preferencesJsonString,
              setNav,
              locatorMapper,
              onTextLocatorChanged,
              pollIntervalOverrideMs,
              bridge,
              recovery!,
              (n) => { nav = n; settleReady(true); },
              recoveryPolicy.connectionTimeoutSeconds * 1000,
              isDisposed
            ),
        },
        getCurrentAudioRecoveryPolicy()
      );
      FlutterAudioNavigator._recovery = recovery;
      FlutterAudioNavigator._recreateSession = (position, prefsJson, onNav) =>
        FlutterAudioNavigator.create(
          publication,
          position,
          prefsJson,
          onNav,
          locatorMapper,
          onTextLocatorChanged,
          pollIntervalOverrideMs,
          bridge
        );
      FlutterAudioNavigator._playbackIntentHandler = (requested) => {
        playbackRequested = requested;
        if (requested) armResourceLoadingWatchdog();
        else resetResourceLoadingWatchdog();
      };
    }

    // Local emit shorthand — captures the 5 context args so each listener
    // only names the state, locator, and alsoText flag it actually varies.
    const emit = (
      state: string,
      locator: Locator | undefined,
      alsoText: boolean
    ) => {
      // Emissions are re-enabled per session, so a closed session must check its own generation.
      if (!nav || isDisposed()) return;
      _emitState(
        state,
        nav,
        locator,
        locatorMapper,
        alsoText,
        computeTotalProgression,
        publicationTotalDurationMs,
        onTextLocatorChanged,
        enrichPlainLocator
      );
    };

    // Promise that resolves once the first track is loaded and the navigator is
    // ready for playback. Callers awaiting create() will block until this point,
    // preventing race conditions where Dart calls play() before the navigator is set.
    const ready = new Promise<boolean>((resolve) => {
      settleReady = (installed) => {
        FlutterAudioNavigator._pendingCreations.delete(cancelCreation);
        resolve(installed);
      };
      let resolved = false;

      const listeners: AudioNavigatorListeners = {
        trackLoaded: (_media) => {
          if (createCancelled || isDisposed()) {
            destroyUninstalledNav();
            settleReady(false);
            return;
          }
          if (!nav) return;
          if (!resolved) {
            resolved = true;
            log.info("AudioNavigator ready (first track loaded)");
            setNav(nav);
            settleReady(true);
          }
        },
        positionChanged: (locator) => {
          if (!nav) return;
          const time = getTime(locator.locations) ?? nav.currentTime;
          const key = `${locator.href}#${Math.floor(time)}`;
          if (key !== lastPositionLogKey) {
            lastPositionLogKey = key;
            log.debug("positionChanged", locator.href, `t=${time.toFixed(2)}`, nav.isPlaying ? "playing" : "paused");
          }
          emit(nav.isPlaying ? "playing" : "paused", locator, /* alsoText */ true);

          updateResourceLoadingWatchdog();
        },
        timelineItemChanged: () => {},
        play: (locator) => {
          log.info("play event", locator?.href, locator?.locations?.fragments?.[0] ?? "");
          playbackRequested = true;
          armResourceLoadingWatchdog();
          emit("playing", locator, false);
        },
        pause: (locator) => {
          log.info("pause event", locator?.href, locator?.locations?.fragments?.[0] ?? "");
          playbackRequested = false;
          resetResourceLoadingWatchdog();
          emit("paused", locator, false);
        },
        trackEnded: (locator) => {
          if (!nav) return;
          // Only emit "ended" when the publication is truly finished (last track).
          // Intermediate track-ends are followed by auto-advance; emitting "ended"
          // would cause Dart-side to close the player prematurely.
          if (!nav.canGoForward) {
            log.info("Publication ended (last track)");
            playbackRequested = false;
            setResuming(nav, false);
            resetResourceLoadingWatchdog();
            emit("ended", locator, false);
          } else {
            log.debug("Track ended, auto-advancing to next track");
            armResourceLoadingWatchdog();
          }
        },
        stalled: (isStalled) => {
          if (!nav) return;
          // Suppress the underlying navigator's own loading/playing/paused churn
          // while a recovery attempt is in flight — only the pinned "loading"
          // state (emitted by the recovery controller) should reach the bridge.
          if (recovery?.isSuppressed()) return;
          log.debug(isStalled ? "Playback stalled (buffering)" : "Stall resolved");
          emit(isStalled ? "loading" : nav.isPlaying ? "playing" : "paused", undefined, false);
        },
        error: (mediaError, locator) => {
          // A destroyed navigator's element can still report its aborted load.
          if (!nav || isDisposed()) return;
          log.error("AudioNavigator error:", mediaError, "locator:", locator?.href);
          resetResourceLoadingWatchdog();
          if (!recovery) {
            // No bridge, so no recovery wired: fall back to a bare "failure" state.
            emit("failure", locator, false);
            return;
          }
          const activeRecovery = recovery;
          const failedNav = nav;
          const failedResource = nav.currentLocator.href;
          const href = (locator ?? nav.currentLocator).href;
          const message = `AudioNavigator error (code=${(mediaError as { code?: number })?.code ?? "unknown"})`;
          void classifyWithProbe(mediaError, href, publication).then((action) => {
            // The probe can take seconds. A verdict on a track the user has since left, or on a
            // replaced navigator, must not stop what plays now.
            if (
              isDisposed() ||
              retiredNavigators.has(failedNav) ||
              failedNav.currentLocator.href !== failedResource
            ) {
              log.info("Discarding probe result for a resource that is no longer playing", href);
              return;
            }
            activeRecovery.handle(message, action, href);
          });
        },
        metadataLoaded: (_metadata) => {},
        seeking: (_isSeeking) => {},
        seekable: (_seekable) => {},
        contentProtection: (_type, _data) => {},
        peripheral: (_data) => {},
        contextMenu: (_data) => {},
        remotePlaybackStateChanged: (_state) => {},
      };

      nav = new AudioNavigator(publication, listeners, initialPosition, configuration);
    });
    FlutterAudioNavigator._pendingCreations.add(cancelCreation);

    try {
      return await withTimeout(
        ready,
        recoveryPolicy.connectionTimeoutSeconds * 1000,
        `Timed out preparing audio playback after ${recoveryPolicy.connectionTimeoutSeconds}s`
      );
    } catch (error) {
      const timedOut = error instanceof TimeoutError;
      // Not installed, because `ready` settles as soon as any navigator is.
      cancelCreation();
      if (isDisposed()) {
        // The caller already closed this session. Rejecting now would surface a stale error
        // in, or make openPublication's error path close, whatever publication is open now.
        log.info("AudioNavigator create ended after its session closed", timedOut ? "(timed out)" : "");
        return false;
      }
      if (timedOut && emitCreateTimeoutError && !locatorMapper) {
        log.warn("AudioNavigator initial create timed out", initialPosition?.href ?? "(initial track)");
      }
      // Give the timeout a typed code so Dart stops matching on the message
      // (was previously string-matched via `_convertToNativeCode`).
      if (timedOut) {
        throw new ReadiumWebError((error as Error).message, ReadiumWebErrorCode.audioStreamNetworkError);
      }
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// Test-only exports
//
// The double-underscore prefix marks these as internal — not part of the
// module's public API, only exposed for unit tests in __tests__/.
// ---------------------------------------------------------------------------

export const __testing__ = {
  AudioResourceLoadingWatchdog,
  makeAudioTotalProgressionFn,
};
