import "./style.css";

import { AudioNavigator, EpubNavigator, WebPubNavigator } from "@readium/navigator";
import { getTime, Layout, Link, Locator, LocatorLocations, Publication } from "@readium/shared";

// Bridge
import { ReadiumBridge } from "./bridge/ReadiumBridge";
// Publication
import { PublicationManager } from "./publication/PublicationManager";
// Decorations
import { DecorationController } from "./decorations/DecorationController";
// Selection actions
import { SelectionToolbar, SelectionActionConfig } from "./selection/SelectionToolbar";
// Model
import { ReadiumReaderStatus } from "./model/ReadiumReaderStatus";
// Utils
import { createLogger, LogLevel, setLogLevel } from "./utils/ReadiumPluginLogger";
import { ReadiumPublication, findLinkByHref } from "./utils/ReadiumExtensions";
// Navigators
import { FlutterEpubNavigator } from "./navigators/FlutterEpubNavigator";
import { FlutterWebPubNavigator } from "./navigators/FlutterWebPubNavigator";
import { buildSelectionLocator, buildTextSelectionPayload, SelectionHooks } from "./navigators/navigatorUtils";
import { FlutterDivinaNavigator } from "./navigators/FlutterDivinaNavigator";
import {
  FlutterAudioNavigator,
  isPlayingOrResuming,
  makePlainAudioLocatorEnricher,
  pauseForUser,
  seekAudioAndResume,
  setAudioEmissionsEnabled,
  setResuming,
} from "./navigators/FlutterAudioNavigator";
import { AudioRecoveryPolicy, setCurrentAudioRecoveryPolicy } from "./navigators/AudioStreamErrorPolicy";
import { FlutterTTSNavigator } from "./navigators/FlutterTTSNavigator";
import { withFirstVisibleElement } from "./navigators/firstVisibleLocator";
import { initializeMediaOverlayNavigator, initializeGuidedNavigationNavigator } from "./navigators/FlutterMediaOverlayNavigator";
// Preferences
import { setEpubPreferencesFromString, pluginPrefsFromJson } from "./preferences/FlutterEpubPreferences";
import { ttsPreferencesFromJson } from "./preferences/FlutterTTSPreferences";
import { applyAudioPreferences } from "./preferences/FlutterAudioPreferences";
// Sync narration
import {
  ComicRegion,
  SyncNarrationItem,
  detectSyncNarration,
  findCueStepTarget,
  findItemByAudioTime,
  normalizeHref,
  textLocatorForItem,
  textLocatorToAudioLocator,
} from "./mediaoverlay/syncNarration";
import { detectGuidedNavigation } from "./mediaoverlay/guidedNavigation";
import { UncuedTocTargets } from "./mediaoverlay/uncuedTocTargets";
// Decoration overrides (for comic/visual sync)
import { navIframeWindows } from "./decorations/decorationFrameUtils";
// Iframe injection utilities
import { injectMOBreakCSSIntoWindow, setHelperAssetUrls, setMarginDecorationSpaceInWindow } from "./utils/iframeInjection";
import { FontFamilyDeclaration, injectFontFacesIntoWindow, parseFontFamilyDeclarations } from "./fonts/FontFamilyDeclarations";
// Zipped publications served through the service worker
import { registerZip, releaseZip, zipIdFromVirtualUrl } from "./utils/zipStore";
// Errors
import { ReadiumWebError, ReadiumWebErrorCode, ResourceReadErrorReason } from "./errors/ReadiumWebError";

const log = createLogger("Reader");

/** Globals the comic helper bundle (`NotaComicBook`) defines in a comic chapter frame. */
type ComicWindow = Window & {
  comicBookPage?: {
    onNarrationCue?: () => void;
    exitNarrationMode?: () => void;
    clearManualOverride?: () => void;
  };
  gotoComicFrame?: (id: string, duration: number) => void;
  isNotaComicBook?: () => boolean;
};

/** Same test as the helper's `isNotaComicBook()` (`figureQuerySelector` in its `types.ts`). */
const COMIC_FIGURE_SELECTOR = "body > figure:has(img:first-child + div.area)";

/**
 * Whether a chapter frame holds a Nota comic page. The helper bundle loads after the frame
 * does, and the first cue often arrives before it, so this falls back to the frame's DOM.
 */
function isComicFrame(wnd: Window): boolean {
  try {
    const cw = wnd as ComicWindow;
    if (cw.isNotaComicBook) return cw.isNotaComicBook();
    return wnd.document?.querySelector(COMIC_FIGURE_SELECTOR) != null;
  } catch {
    return false;
  }
}

/**
 * The subset of the upstream `VisualNavigator` surface that ReadiumReader drives.
 * Structurally satisfied by the EPUB, WebPub and DiViNa navigators alike, so the
 * reader can treat whichever is active uniformly for navigation. EPUB-only
 * concerns (preferences, decorations) stay on the concrete `_nav` field instead.
 */
interface VisualNavigatorLike {
  readonly publication: Publication;
  readonly currentLocator: Locator;
  goRight(animated: boolean, cb: (ok: boolean) => void): void;
  goLeft(animated: boolean, cb: (ok: boolean) => void): void;
  goForward(animated: boolean, cb: (ok: boolean) => void): void;
  goBackward(animated: boolean, cb: (ok: boolean) => void): void;
  go(locator: Locator, animated: boolean, cb: (ok: boolean) => void): void;
  goLink(link: Link, animated: boolean, cb: (ok: boolean) => void): void;
  destroy(): Promise<void>;
}

/**
 * Locator for the publication's own `link` that keeps the caller's position inside the
 * resource. `nav.goLink(link)` would drop the fragments, progression and text.
 */
function locatorForLink(link: Link, locator: Locator): Locator {
  return new Locator({
    href: link.href,
    type: link.type ?? locator.type,
    title: locator.title,
    locations: locator.locations,
    text: locator.text,
  });
}

class _ReadiumReader {
  public constructor() {
    log.info("ReadiumReader instance created");
  }

  /**
   * Sets the log verbosity for the web bundle.
   * Maps to the Dart LogLevel enum indices: 0=none, 1=error, 2=warn, 3=info, 4=debug.
   */
  public setLogLevel(level: number): void {
    const mapped: LogLevel = level >= 0 && level <= 4 ? level : LogLevel.info;
    setLogLevel(mapped);
    log.info("Log level set to", LogLevel[mapped]);
  }

  /**
   * Configures the automatic audio-stream error recovery loop (retry attempts,
   * backoff, stall detection). Existing audio navigators keep the policy
   * captured at construction time.
   */
  public setAudioRecoveryPolicy(policyJson: string): void {
    const policy = AudioRecoveryPolicy.fromJson(JSON.parse(policyJson));
    setCurrentAudioRecoveryPolicy(policy);
    log.info("Audio recovery policy set", policy);
  }

  /** Sets the helper bundle URLs, as resolved by Flutter's asset manager. */
  public setHelperAssetUrls(jsUrl: string, cssUrl: string): void {
    setHelperAssetUrls(jsUrl, cssUrl);
  }

  private _publication: ReadiumPublication | undefined;
  /** The URL `loadAsCurrentPublication` loaded `_publication` from, so a re-open can reuse it. */
  private _publicationURL: string | undefined;
  /** Bumped by every open and close, so a fetch that finishes late cannot install its book. */
  private _openGeneration = 0;
  /**
   * Bumped by every teardown of the visual navigator. A navigator whose create finishes
   * after a later open or close rendered into a container that has since been cleared.
   */
  private _viewGeneration = 0;
  private _nav: EpubNavigator | WebPubNavigator | undefined;
  /**
   * Render-only navigator for the DiViNa / CBZ profile (image comics). Kept
   * separate from `_nav` because it is not an EPUB/WebPub navigator and does not
   * support preferences or decorations. Navigation routes through `_visualNav`.
   */
  private _comicNav: FlutterDivinaNavigator | undefined;
  private _audioNav: AudioNavigator | undefined;
  /**
   * The publication `_audioNav` was built for. Publication identity alone cannot prove
   * this: `loadAsCurrentPublication` can install another book in `_publication` before
   * the reader view mounts, so `openPublication` would otherwise keep a navigator that
   * belongs to the previous book.
   */
  private _audioNavPublication: ReadiumPublication | undefined;
  /** Last audiobook locator selected while audio is stopped/destructed. */
  private _stoppedAudioLocator: Locator | undefined;
  /** Last audio preferences JSON used to create an audio navigator. */
  private _activeAudioPreferencesJson = "{}";
  private _ttsEngine: FlutterTTSNavigator | undefined;
  /** Position list for EPUB publications (used by goToProgression). */
  private _positions: Locator[] = [];
  /** True when the current EPUB publication has embedded Sync Narration JSON. */
  private _hasSyncNarration = false;
  private _hasGuidedNavigation = false;
  /** Parsed sync-narration items for the current MediaOverlay publication. Empty for plain audiobooks. */
  private _syncItems: SyncNarrationItem[] = [];
  private _uncuedTocTargets: UncuedTocTargets | undefined;
  /**
   * Unified runtime narration-sync flag. When true (default), audio-driven
   * visual sync is active: MediaOverlay cues scroll the EPUB navigator, and TTS
   * utterances do the same. When false (manual mode), sync cues are deferred and
   * the view stays where the user left it.
   *
   * This is the single source of truth for both the MO and TTS sync paths,
   * replacing the old separate `_disableSynchronization` boolean. It is:
   *   - Seeded from `EPUBPreferences.disableSynchronization` transitions
   *     (only when the preference value actually changes).
   *   - Flipped to false when the user explicitly navigates during active
   *     narration (goRight / goLeft / goForward / goBackward / goTo).
   *   - Flipped by explicit `setNarrationSyncEnabled()` calls from Dart.
   *
   * The DiViNa/comic auto-pan flag is separate; `setNarrationSyncEnabled` also
   * forwards to `_comicNav.setAutoPan()` so the comic path remains the authority
   * for panel-level state.
   */
  private _narrationSyncEnabled = true;
  /** Mirrors `EPUBPreferences.preventMOColumnBreaks`. Defaults to `true`. */
  private _preventMOColumnBreaks = true;
  /** Mirrors `EPUBPreferences.makeSpaceForMarginDecoration`; always off for fixed layout. */
  private _makeSpaceForMarginDecoration = false;
  /** Last visual sync locator deferred while synchronization was disabled. */
  private _lastDeferredSyncLocator: Locator | null = null;
  /** Segment duration paired with `_lastDeferredSyncLocator` when available. */
  private _lastDeferredSyncDurationMs: number | undefined;

  // Deduplication key for Media Overlay decoration: "<href><fragment>".
  // Avoids redundant applyDecorations calls when the poll fires during the same cue.
  private _lastMediaOverlayLocatorKey: string | null = null;
  /** Tail of the queued Media Overlay cue steps. */
  private _cueStepChain: Promise<void> = Promise.resolve();
  /** The audio navigator `_cueStepChain` belongs to; a new navigator starts a fresh chain. */
  private _cueStepChainNav: AudioNavigator | null = null;

  // Set to true once we've confirmed that any iframe in the current publication
  // is a comic-book page. Used to skip nav.go() for all subsequent cues.
  private _isComicBook = false;

  // Collaborators
  private readonly _bridge = new ReadiumBridge();
  private readonly _pubManager = new PublicationManager();
  private readonly _decorations = new DecorationController(this._bridge);
  private readonly _selectionToolbar = new SelectionToolbar((actionEvent) =>
    this._bridge.emitSelectionAction(actionEvent)
  );

  /** Wires navigator text selections to the Dart event and the selection-actions toolbar. */
  private readonly _selectionHooks: SelectionHooks = {
    onTextSelected: (selection, locator, frame) => {
      this._bridge.emitTextSelected(buildTextSelectionPayload(locator, selection.text));
      const nav = this._nav;
      if (!frame || !nav) return;
      this._selectionToolbar.show({
        frame,
        rect: selection,
        resolve: () => {
          // The selection can change (e.g. touch handles) without another pointerup.
          const text = frame.window.getSelection()?.toString();
          if (!text) return undefined;
          return {
            text,
            locator: buildSelectionLocator(nav.currentLocator, { ...selection, text }, frame.window),
          };
        },
      });
    },
    onViewChanged: () => this._selectionToolbar.hide(),
  };

  /** The active visual navigator (EPUB, WebPub or DiViNa), for navigation calls. */
  private get _visualNav(): VisualNavigatorLike | undefined {
    return this._nav ?? this._comicNav;
  }

  public get isNavigatorReady(): boolean {
    return !!this._visualNav;
  }

  /**
   * Fetches a publication's manifest JSON. Leaves the current publication alone, and reports
   * failures only to the caller: they do not concern the open publication's error stream.
   */
  public async getPublication(publicationURL: string) {
    log.info("getPublication", publicationURL);
    const { publication, manifestJson } = await this._pubManager.fetch(publicationURL);
    log.info("Publication fetched:", publication.metadata.identifier ?? "unidentified");
    return manifestJson;
  }

  /**
   * Makes the publication at `publicationURL` the current one and returns its manifest JSON.
   * If it is already current it is returned without a reload, as on native: close it first to reload.
   */
  public async loadAsCurrentPublication(publicationURL: string) {
    log.info("loadAsCurrentPublication", publicationURL);
    // Bumped before the reuse check too: the latest open wins over one still fetching.
    const generation = ++this._openGeneration;
    if (this._publication && this._publicationURL === publicationURL) {
      return JSON.stringify(this._publication.manifest.serialize());
    }
    try {
      const { publication, manifestJson } = await this._pubManager.fetch(publicationURL);
      if (generation !== this._openGeneration) {
        log.info("loadAsCurrentPublication: a close or later open ran during the fetch; not installing", publicationURL);
        return manifestJson;
      }
      // The caller of a superseded open releases its own archive; only a replaced current one is released here.
      const previousId = this._publicationURL ? zipIdFromVirtualUrl(this._publicationURL) : undefined;
      if (previousId && previousId !== zipIdFromVirtualUrl(publicationURL)) void releaseZip(previousId);
      this._publication = publication;
      this._publicationURL = publicationURL;
      this._detectAudioCapabilities(publication);
      log.info("Publication loaded as current:", publication.metadata.identifier ?? "unidentified");
      return manifestJson;
    } catch (error) {
      log.error("Failed to get publication:", error);
      const errorMessage = error instanceof Error ? error.message : String(error);
      this._bridge.emitError("Failed to get publication: " + errorMessage);
      throw error;
    }
  }

  /**
   * Opens a publication from the bytes of a packaged archive: .webpub,
   * .audiobook, .divina, or a plain image-only CBZ (a DiViNa manifest is
   * synthesized for it). The bytes are served through the plugin's service
   * worker at a virtual URL, so the rest of the pipeline treats it like any
   * served publication. The archive is deleted when the publication closes or
   * another one replaces it.
   */
  public async openPublicationFromBytes(bytes: Uint8Array, fileName: string): Promise<string> {
    log.info("openPublicationFromBytes", fileName);
    // Reserve a generation before the async registration so a close or newer
    // open that lands during it wins, instead of this older book installing later.
    const generation = ++this._openGeneration;
    const virtualURL = await registerZip(bytes, fileName.replace(/\.[^.]*$/, ""));
    const id = zipIdFromVirtualUrl(virtualURL);
    const superseded = () => new Error("openPublicationFromBytes was superseded by a newer open or close");
    if (generation !== this._openGeneration) {
      if (id) void releaseZip(id);
      throw superseded();
    }
    try {
      // Open by manifest URL so `_publicationURL` equals the manifest's self link and
      // a later open of that link takes the already-current path.
      const manifestURL = new URL("manifest.json", virtualURL).href;
      const manifestJson = await this.loadAsCurrentPublication(manifestURL);
      // Not installed, so the archive is released below: its manifest would point at dead URLs.
      if (this._publicationURL !== manifestURL) throw superseded();
      return manifestJson;
    } catch (err) {
      if (id) void releaseZip(id);
      throw err;
    }
  }

  /**
   * Flags whether the publication carries synchronised audio. Both checks read the
   * manifest only, so this runs as soon as the publication is loaded: audioEnable
   * needs the flags, and audio needs no `#container` — only the visual navigators do.
   */
  private _detectAudioCapabilities(publication: ReadiumPublication): void {
    this._hasSyncNarration = detectSyncNarration(publication);
    if (this._hasSyncNarration) log.info("Sync Narration detected");
    this._hasGuidedNavigation = detectGuidedNavigation(publication);
    if (this._hasGuidedNavigation) log.info("Guided Navigation detected");
  }

  public goRight() {
    log.debug("goRight");
    this._enterManualModeIfNarrating("goRight");
    this._visualNav?.goRight(true, () => {});
  }

  public goLeft() {
    log.debug("goLeft");
    this._enterManualModeIfNarrating("goLeft");
    this._visualNav?.goLeft(true, () => {});
  }

  /**
   * Progression-aware navigation. `goForward` / `goBackward` are RTL-aware on
   * the upstream navigator (unlike `goRight` / `goLeft`, which are purely
   * visual). The Dart-side `goForward`/`goBackward` API maps to these.
   */
  public goForward() {
    log.debug("goForward");
    this._enterManualModeIfNarrating("goForward");
    this._visualNav?.goForward(true, () => {});
  }

  public goBackward() {
    log.debug("goBackward");
    this._enterManualModeIfNarrating("goBackward");
    this._visualNav?.goBackward(true, () => {});
  }

  public async goTo(locatorJson: string): Promise<void> {
    log.info("goTo", locatorJson);

    const locator = Locator.deserialize(JSON.parse(locatorJson));
    if (!locator) {
      log.error("goTo: failed to parse locator JSON");
      throw new ReadiumWebError("Failed to parse locator JSON", ReadiumWebErrorCode.invalidArgument);
    }

    log.info(
      "goTo: routing decision",
      `tts=${!!this._ttsEngine}`,
      `audioNav=${!!this._audioNav}`,
      `syncItems=${this._syncItems.length}`,
      `hasSyncNarration=${this._hasSyncNarration}`
    );

    // TTS-narrated EPUB: restart narration at the new text locator so the spoken
    // position follows ToC / bookmark navigation. The engine's onstart re-syncs
    // the visual navigator to the same locator once the new utterance begins.
    if (this._ttsEngine) {
      log.info("goTo: TTS — restarting narration at", locator.href, locator.locations?.fragments);
      await this._ttsEngine.play(locator);
      return;
    }

    // MediaOverlay EPUB with audio enabled: map text locator → audio locator,
    // seek audio nav, and also scroll the visual navigator to the text position.
    // Mirrors FlutterMediaOverlayNavigator.seek(toLocator:) on iOS/Android.
    if (this._audioNav && this._syncItems.length > 0) {
      // Only fall back to the resource's first cue when this ToC/bookmark tap
      // crosses into a *different* resource than the one currently playing —
      // an uncued anchor within the current chapter must not rewind audio to
      // the chapter top. See issue #139.
      const activeNav = this._audioNav;
      const curAudioLoc = activeNav.currentLocator;
      const curTime = getTime(curAudioLoc.locations) ?? this._audioNav.currentTime;
      const useSyncNarrationLookup = !!this._audioNavPublication &&
        detectSyncNarration(this._audioNavPublication) && !detectGuidedNavigation(this._audioNavPublication);
      const curItem = findItemByAudioTime(this._syncItems, curAudioLoc.href, curTime, useSyncNarrationLookup);
      const crossResource =
        !curItem || normalizeHref(curItem.textHref) !== normalizeHref(locator.href);
      const anchored = useSyncNarrationLookup ? await this._anchorUncuedTextLocator(locator) : locator;
      if (this._audioNav !== activeNav) return;
      const audioLocator = anchored ? textLocatorToAudioLocator(this._syncItems, anchored, crossResource, useSyncNarrationLookup) : undefined;
      if (audioLocator) {
        const wasPlaying = isPlayingOrResuming(this._audioNav);
        log.info(
          "goTo: MediaOverlay — seeking audio to",
          audioLocator.href,
          audioLocator.locations?.fragments,
          `(wasPlaying=${wasPlaying})`
        );
        await this._seekAudioAndResume(audioLocator, wasPlaying);
      } else {
        log.warn("goTo: MediaOverlay — no SyncNarrationItem found for", locator.href, "; falling through to visual navigation");
      }
      // Always update the visual navigator so the page scrolls to the bookmarked paragraph.
      const visualPub = this._visualNav?.publication;
      const visualLinks = [
        ...(visualPub?.readingOrder?.items ?? []),
        ...(visualPub?.resources?.items ?? []),
      ];
      const visualLink = findLinkByHref(visualLinks, locator.href);
      if (visualLink) {
        this._visualNav?.go(locatorForLink(visualLink, locator), true, (ok) => {
          if (!ok) log.warn("goTo: MediaOverlay — visual navigation failed for", locator.href);
        });
      }
      return;
    }

    // Pure audiobook (no sync narration): build an audio locator from the
    // incoming locator, preserving any t= time fragment it already carries.
    if (this._audioNav || this._publication?.conformsToAudiobook) {
      const allLinks = [
        ...(this._publication?.readingOrder?.items ?? []),
        ...(this._publication?.resources?.items ?? []),
      ];
      const link = findLinkByHref(allLinks, locator.href);
      if (!link) {
        log.error("goTo: audio link not found:", locator.href);
        throw new ReadiumWebError("Audio link not found " + locator.href, ReadiumWebErrorCode.invalidArgument, {
          href: locator.href,
        });
      }
      // Preserve t= fragment from the incoming locator when present.
      const audioLocator = new Locator({
        href: link.href,
        type: link.type ?? "audio/mpeg",
        locations: locator.locations,
      });
      if (!this._audioNav) {
        log.info("goTo: stopped audiobook — storing pending audio locator", audioLocator.href, audioLocator.locations?.fragments);
        this._stoppedAudioLocator = audioLocator;
        // Report the same fields a live navigator would, so a bookmark taken now is complete.
        const reported = this._publication
          ? makePlainAudioLocatorEnricher(this._publication)(audioLocator)
          : audioLocator;
        window.updateTimebasedPlayerState?.(
          JSON.stringify({
            state: "none",
            currentOffset: null,
            currentDuration: null,
            currentLocator: reported.serialize(),
          })
        );
        return;
      }
      const wasPlaying = isPlayingOrResuming(this._audioNav);
      await this._seekAudioAndResume(audioLocator, wasPlaying);
      return;
    }

    // EPUB / WebPub / DiViNa with no audio active: visual-only navigation.
    const pub = this._visualNav?.publication;
    const allLinks = [
      ...(pub?.readingOrder?.items ?? []),
      ...(pub?.resources?.items ?? []),
    ];
    const link = findLinkByHref(allLinks, locator.href);
    if (!link) {
      log.error("goTo: link not found:", locator.href);
      throw new ReadiumWebError("Link not found " + locator.href, ReadiumWebErrorCode.invalidArgument, {
        href: locator.href,
      });
    }
    this._visualNav?.go(locatorForLink(link, locator), true, (ok) => {
      if (!ok) {
        log.error("goTo: failed to navigate to link:", locator.href);
        throw new ReadiumWebError(
          "Failed to navigate to link " + locator.href,
          ReadiumWebErrorCode.resourceReadError,
          { reason: ResourceReadErrorReason.navigation, href: locator.href }
        );
      }
    });
  }

  public async openPublication(
    publicationURL: string,
    pubId: string,
    initialPositionJson: string | undefined,
    preferencesJson: string | undefined,
    fontFamilyDeclarationsJson: string | undefined
  ) {
    log.info("openPublication", { pubId, hasInitialPosition: !!initialPositionJson });

    let initialPosition: Locator | undefined;

    if (initialPositionJson) {
      initialPosition = Locator.deserialize(JSON.parse(initialPositionJson));
    }

    let preferencesJsonString =
      !preferencesJson || preferencesJson === "null" ? "{}" : preferencesJson;
    const fontFamilyDeclarations: FontFamilyDeclaration[] =
      parseFontFamilyDeclarations(fontFamilyDeclarationsJson);

    // Until this open has closed the previous view, a failure belongs to it.
    let isCurrentView = () => true;
    try {
      // Like the native reader views, render the publication openPublication made current.
      const publication = this._publication;
      if (!publication) {
        throw new ReadiumWebError(
          "openPublication must resolve before the reader view mounts",
          ReadiumWebErrorCode.noPublication
        );
      }

      // Close the previous navigator so its locator and media-overlay events cannot leak
      // into this session. Audio for this same publication is kept: it starts as soon as
      // the manifest is loaded, so it is usually already narrating by the time the reader
      // view mounts and gets here. The keep is keyed on the navigator's own publication,
      // not on `_publication`, which a preceding loadAsCurrentPublication may already have
      // advanced to another book.
      const keepAudio = !!this._audioNav && this._audioNavPublication === publication;
      this._close(undefined, keepAudio);
      const viewGeneration = this._viewGeneration;
      // Installs a visual navigator only if no later open or close replaced this view.
      const installView = (nav: { destroy(): Promise<void> | void }, install: () => void) => {
        if (viewGeneration !== this._viewGeneration) {
          log.info("Discarding a visual navigator from a superseded open");
          Promise.resolve(nav.destroy()).catch((err) => log.error("Error destroying navigator:", err));
          return;
        }
        install();
        this._bridge.emitReaderStatus(ReadiumReaderStatus.ready);
      };
      isCurrentView = () => viewGeneration === this._viewGeneration;

      // Emitted after the close so Dart still sees closed-then-loading, never the reverse.
      this._bridge.emitReaderStatus(ReadiumReaderStatus.loading);

      this._detectAudioCapabilities(publication);

      if (publication.conformsToAudiobook) {
        log.info("Publication conforms to Audiobook profile");
        if (keepAudio) {
          // A second create() here would leave the running navigator orphaned but audible,
          // playing under the new one. Re-opening the same audiobook is legal on the public
          // API, so keep the navigator and report ready ourselves. The navigator keeps the
          // preferences audioEnable gave it, so don't record this view's initial ones.
          log.info("Reusing the audio navigator already narrating this audiobook");
          this._bridge.emitReaderStatus(ReadiumReaderStatus.ready);
          return;
        }
        this._activeAudioPreferencesJson = preferencesJsonString;
        // AudioNavigator doesn't need a DOM container — it drives <audio> elements directly.
        await FlutterAudioNavigator.create(
          publication,
          initialPosition,
          preferencesJsonString,
          (nav) => {
            if (!this._installAudioNavigator(publication, nav)) return;
            this._bridge.emitReaderStatus(ReadiumReaderStatus.ready);
          },
          undefined,
          undefined,
          undefined,
          this._bridge
        );
      } else {
        // EPUB and WebPub navigators render into a DOM container.
        const container: HTMLElement | null =
          document.body.querySelector("#container");
        if (!container) {
          log.error("Container element #container not found in DOM");
          this._bridge.emitReaderStatus(ReadiumReaderStatus.error);
          // No navigator can be built without a render target, so this blocks
          // opening the publication just like a missing-navigator guard.
          throw new ReadiumWebError("Container element not found", ReadiumWebErrorCode.noPublication);
        }
        this._selectionToolbar.attach(container);
        if (publication.conformsToEpub) {
          log.info("Publication conforms to EPUB profile");
          this._makeSpaceForMarginDecoration = this._wantsMarginDecorationSpace(preferencesJsonString);
          await FlutterEpubNavigator.create(
            container,
            publication,
            initialPosition,
            preferencesJsonString,
            (nav) => installView(nav, () => { this._nav = nav; }),
            (positions) => { if (isCurrentView()) this._positions = positions; },
            (json) => { this._bridge.emitImageTapped(json); },
            (wnd) => {
              injectFontFacesIntoWindow(wnd, fontFamilyDeclarations);
              setMarginDecorationSpaceInWindow(wnd, this._makeSpaceForMarginDecoration);
              // Re-inject MO column-break CSS into freshly-loaded frames when MO is active.
              // Use direct DOM manipulation — window.flutterReadium is deferred by rAF
              // inside the helper script and may not exist yet at frameLoaded time.
              if (this._audioNav && this._preventMOColumnBreaks) {
                injectMOBreakCSSIntoWindow(wnd);
              }
            },
            fontFamilyDeclarations,
            this._selectionHooks
          );
        } else if (publication.conformsToDivina) {
          log.info("Publication conforms to DiViNa profile (comic)");
          // ts-toolkit has no DiViNa/image navigator; render images ourselves.
          await FlutterDivinaNavigator.create(
            container,
            publication,
            publicationURL,
            initialPosition,
            preferencesJsonString,
            (nav) => installView(nav, () => { this._comicNav = nav; }),
            (positions) => { if (isCurrentView()) this._positions = positions; }
          );
        } else {
          log.info("Publication conforms to WebPub profile");
          await FlutterWebPubNavigator.create(
            container,
            publication,
            initialPosition,
            preferencesJsonString,
            (nav) => installView(nav, () => { this._nav = nav; }),
            fontFamilyDeclarations,
            this._selectionHooks
          );
        }
      }


      // Audio may already be narrating, so snap the visual sync to the current cue.
      if (isCurrentView()) this._replayDeferredVisualSync();
    } catch (error) {
      if (!isCurrentView()) {
        // A newer open or a close owns the reader now; closing here would close that book.
        log.info("Ignoring a failure from a superseded open:", error);
        return;
      }
      log.error("Failed to open publication:", error);
      // Tear the view's session down but keep the publication current, so the next reader
      // view mount can open it again. Only closePublication forgets it.
      this._close(error, false);
      throw error;
    }
  }

  /**
   * Re-applies the most recent narration cue to a visual navigator that has just been
   * created. Cues emitted while audio ran without a reader view had nowhere to go.
   */
  private _replayDeferredVisualSync(): void {
    const locator = this._lastDeferredSyncLocator;
    if (!this._audioNav || !locator) return;
    if (!this._nav && !this._comicNav) return;
    this._lastMediaOverlayLocatorKey = null;
    this._routeNarrationCue(locator, "MediaOverlay (reader view mounted)", this._lastDeferredSyncDurationMs);
  }

  /**
   * Sends a narration cue to whichever navigator is mounted at this moment. The
   * choice cannot be made when the audio navigator is built: audio starts as soon as
   * the manifest is loaded, so a comic navigator usually appears only afterwards.
   */
  private _routeNarrationCue(
    textLocator: Locator,
    sourceLabel: string,
    durationMs: number | undefined
  ): void {
    if (this._comicNav) {
      // The comic path has no decoration layer, so it records the cue itself.
      this._lastDeferredSyncLocator = textLocator;
      this._lastDeferredSyncDurationMs = durationMs;
      this._syncDivinaToMediaOverlayLocator(textLocator);
      return;
    }
    this._syncVisualToMediaOverlayLocator(textLocator, sourceLabel, durationMs);
  }

  public setEPUBPreferences(newPreferencesString: string) {
    if (!this._nav) {
      log.error("setEPUBPreferences: navigator is not initialized");
      throw new ReadiumWebError("Navigator is not initialized", ReadiumWebErrorCode.noPublication);
    }
    log.debug("setEPUBPreferences");
    // Track the plugin-side `disableSynchronization` preference separately from
    // the visual navigator's preferences (it is not part of the EpubNavigator
    // preference surface). Route changes through _setNarrationSyncEnabled so the
    // unified flag, TTS engine, and deferred-replay logic stay consistent.
    // Only act on an actual value transition to avoid spurious re-sync flips.
    try {
      const parsed = JSON.parse(newPreferencesString) as { disableSynchronization?: boolean };
      const prefSyncEnabled = parsed.disableSynchronization !== true;
      if (prefSyncEnabled !== this._narrationSyncEnabled) {
        this._setNarrationSyncEnabled(prefSyncEnabled, "EPUBPreferences.disableSynchronization");
      }
      // Prevent MO column breaks is a custom preference, not part of upstream navigator.
      const { preventMOColumnBreaks } = pluginPrefsFromJson(parsed);
      if (preventMOColumnBreaks !== this._preventMOColumnBreaks && this._audioNav) {
        if (preventMOColumnBreaks) {
          this._injectMOBreakCSSOnIframes();
        } else {
          this._removeMOBreakCSSOnIframes();
        }
      }
      this._preventMOColumnBreaks = preventMOColumnBreaks;
      const makeSpace = this._wantsMarginDecorationSpace(newPreferencesString);
      if (makeSpace !== this._makeSpaceForMarginDecoration) {
        this._makeSpaceForMarginDecoration = makeSpace;
        for (const wnd of navIframeWindows(this._nav)) setMarginDecorationSpaceInWindow(wnd, makeSpace);
      }
    } catch (_) {
      // Ignore parse errors — setEpubPreferencesFromString will surface them.
    }
    setEpubPreferencesFromString(newPreferencesString, this._nav);
  }

  /**
   * Enable/disable the unified narration-sync flag from the Dart side.
   *
   * When `enabled`:
   *   - Clears manual mode and resumes audio→visual synchronization.
   *   - Replays any deferred sync locator (MO or TTS) so the view catches up to
   *     the current cue.
   *   - For comics (DiViNa), also re-enables auto-pan and re-frames the current panel.
   *   - Emits `window.updateNarrationSync(true)`.
   *
   * When `disabled`:
   *   - Enters manual mode; subsequent MO/TTS sync cues are deferred.
   *   - Emits `window.updateNarrationSync(false)`.
   *
   * The DiViNa `setAutoPan` call is always forwarded so the comic panel state
   * remains authoritative in `FlutterDivinaNavigator`.
   */
  public setNarrationSyncEnabled(enabled: boolean): void {
    log.debug("setNarrationSyncEnabled", enabled);
    this._setNarrationSyncEnabled(enabled, "setNarrationSyncEnabled");
    // Forward to DiViNa auto-pan unconditionally so the comic navigator stays
    // the authority for panel-level state. The general _narrationSyncEnabled
    // flag governs MO/TTS page sync; the comic path manages its own manual override.
    this._comicNav?.setAutoPan(enabled);
    if (enabled) {
      const synced = this._resyncDivinaToCurrentAudioCue();
      log.debug(`setNarrationSyncEnabled: DiViNa re-sync ${synced ? "applied" : "had no active cue"}`);
    }
  }

  /**
   * Internal implementation of the narration-sync flag transition. Shared by
   * `setNarrationSyncEnabled` (explicit Dart call) and `setEPUBPreferences`
   * (preference transition) and `_enterManualModeIfNarrating` (user navigation).
   *
   * Does NOT forward to `_comicNav.setAutoPan` — the public `setNarrationSyncEnabled`
   * handles that so the comic navigator remains the authority for panel state.
   * `notify = false` skips the `updateNarrationSync(true)` emission for callers
   * whose own follow-up emits it.
   */
  private _setNarrationSyncEnabled(enabled: boolean, reason: string, notify = true): void {
    const wasEnabled = this._narrationSyncEnabled;
    this._narrationSyncEnabled = enabled;
    log.debug(`_setNarrationSyncEnabled(${enabled}) via ${reason}`);

    // Keep TTS engine in sync with the unified flag.
    this._ttsEngine?.setSyncEnabled(enabled);

    if (!wasEnabled && enabled) {
      // Transitioning into sync: replay any deferred locator.
      if (this._lastDeferredSyncLocator) {
        const deferredLocator = this._lastDeferredSyncLocator;
        const deferredDurationMs = this._lastDeferredSyncDurationMs;
        this._lastDeferredSyncLocator = null;
        this._lastDeferredSyncDurationMs = undefined;
        // Clear dedup key so replaying the same cue still performs a visual sync.
        this._lastMediaOverlayLocatorKey = null;
        this._syncVisualToMediaOverlayLocator(deferredLocator, `MediaOverlay (resume sync via ${reason})`, deferredDurationMs);
      }
      if (notify) window.updateNarrationSync?.(true);
    } else if (wasEnabled && !enabled) {
      window.updateNarrationSync?.(false);
    }
    // No emission when the value is unchanged (idempotent calls are silent).
  }

  /**
   * Enters manual mode (sync disabled) when narration is actively playing.
   * Called by the explicit navigation methods (goRight/goLeft/goForward/goBackward).
   *
   * Gesture-driven page turns inside the EPUB iframe are intentionally NOT
   * detected here — that requires cross-platform JS injection into the iframe
   * and is deferred to a later wave (matching the native limitation described in
   * the platform-interface spec).
   */
  private _enterManualModeIfNarrating(source: string): void {
    const narrationActive = !!this._audioNav || !!this._ttsEngine;
    if (!narrationActive || !this._narrationSyncEnabled) return;
    log.debug(`Manual navigation during narration (${source}): entering manual mode`);
    this._setNarrationSyncEnabled(false, source);
  }

  /**
   * Replace the entire decoration group with the provided list.
   *
   * Decorations are routed to one of two upstream subgroups based on style:
   *   - `highlight`, `underline` → `<group>` (upstream Highlight / Underline styles)
   *   - `spotlight` → `<group>__spotlight` (filled rectangle + body-dim CSS)
   *
   * Both subgroups are cleared on each call for replacement semantics. Spotlight
   * CSS is activated/deactivated automatically based on whether the spotlight subgroup
   * is non-empty after routing.
   *
   * @param group  Unique group identifier (opaque string passed from Dart).
   * @param decorationsJson  JSON-encoded array of ReaderDecoration objects:
   *   [{ id, locator: <Locator JSON>, style: { style: "highlight"|"underline"|"spotlight", tint: "#AARRGGBB" } }]
   *   Tints are in Dart's AARRGGBB format and are converted to CSS RRGGBBAA internally.
   */
  public applyDecorations(group: string, decorationsJson: string): void {
    if (!this._nav) {
      console.warn("applyDecorations: navigator not ready, skipping");
      return;
    }
    this._decorations.applyDecorations(this._nav, group, decorationsJson, { tappable: true });
  }

  /** Plugin-owned highlights (TTS, media overlay). Unlike {@link applyDecorations}, taps are not reported. */
  private _applyInternalDecorations(group: string, decorationsJson: string): void {
    if (!this._nav) return;
    this._decorations.applyDecorations(this._nav, group, decorationsJson);
  }

  /**
   * Sets the custom actions shown in the floating selection toolbar.
   * Browsers cannot extend their native context menu, so web draws its own.
   *
   * @param actionsJson  JSON array of `{ id, title }` (Dart `SelectionAction.toJson()`); `[]` clears.
   */
  public setSelectionActions(actionsJson: string): void {
    this._selectionToolbar.setActions(JSON.parse(actionsJson) as SelectionActionConfig[]);
  }

  /**
   * Set the decoration styles used to highlight TTS utterances and word-level
   * ranges. Applied immediately to an active TTS engine; stored for use when
   * the next TTS or Media Overlay session starts.
   *
   * @param utteranceStyleJson  JSON-encoded ReaderDecorationStyle or null.
   * @param rangeStyleJson      JSON-encoded ReaderDecorationStyle or null.
   */
  public setDecorationStyle(
    utteranceStyleJson: string | null,
    rangeStyleJson: string | null
  ): void {
    this._decorations.setDecorationStyle(
      utteranceStyleJson,
      rangeStyleJson,
      (utterance, range) => this._ttsEngine?.updateDecorationStyles(utterance, range)
    );
  }

  public closePublication(error?: any) {
    // Only a real close forgets the publication: the reader view's own teardown keeps it.
    this._openGeneration++;
    const zipId = this._publicationURL ? zipIdFromVirtualUrl(this._publicationURL) : undefined;
    this._publication = undefined;
    this._publicationURL = undefined;
    // The archive's bytes live only as long as its publication: its virtual URL cannot be reopened.
    if (zipId) void releaseZip(zipId);
    this._close(error, false);
  }

  /**
   * Shared teardown. `keepAudio` is set only by `openPublication` when the reader view
   * mounts for the publication that audio is already narrating — stopping it there would
   * silence a book the moment it becomes visible.
   */
  private _close(error: any | undefined, keepAudio: boolean) {
    log.info("closePublication", error ? `(error: ${error})` : "", keepAudio ? "(keeping audio)" : "");

    // The TTS engine drives the visual navigator that is being torn down here, so it goes
    // even when audio stays: a synchronised narration is an AudioNavigator, not TTS.
    // A failing TTS teardown must not abort the rest of the close, or every later open fails.
    try {
      this._ttsEngine?.destroy();
    } catch (err) {
      log.error("Error destroying TTS engine:", err);
    }
    this._ttsEngine = undefined;

    if (!keepAudio) {
      // Suppress any post-close stragglers, then stop+destroy audio. An
      // autoplay-blocked play() keeps retrying and the position poll keeps firing;
      // destroy() alone does not reliably halt a trailing event, so without the
      // emissions gate a stale textLocator/state could leak into the next opened
      // publication (and the visual Media Overlay sync would run against a
      // torn-down frame).
      setAudioEmissionsEnabled(false);
      FlutterAudioNavigator.resetRecovery();
      this._audioNav?.stop();
      this._audioNav?.destroy();
      this._audioNav = undefined;
      this._audioNavPublication = undefined;
      this._stoppedAudioLocator = undefined;

      this._hasSyncNarration = false;
      this._hasGuidedNavigation = false;
      this._syncItems = [];
      this._uncuedTocTargets = undefined;
      this._lastDeferredSyncLocator = null;
      this._lastDeferredSyncDurationMs = undefined;
      this._narrationSyncEnabled = true;
    }

    this._positions = [];
    this._lastMediaOverlayLocatorKey = null;
    this._isComicBook = false;
    this._decorations.reset();
    this._selectionToolbar.detach();

    // Detach the visual navigator reference synchronously so any late
    // media-overlay sync callback (which guards on `this._nav`) becomes a no-op
    // even while the async destroy() below is still settling.
    const nav: VisualNavigatorLike | undefined = this._nav ?? this._comicNav;
    this._viewGeneration++;
    this._nav = undefined;
    this._comicNav = undefined;

    const container = document.getElementById("container");
    if (container) {
      container.innerHTML = ""; // Clear the container
    }
    // Emit status synchronously so Dart receives it before any async navigator cleanup.
    // Do NOT delete the window callbacks here — the Dart side re-registers them before each
    // openPublication call, and deleting them asynchronously races with the new registration.
    // A keepAudio close is the first half of an open, not a close, so it stays silent.
    if (!keepAudio) {
      this._bridge.emitReaderStatus(error ? ReadiumReaderStatus.error : ReadiumReaderStatus.closed);
    }

    const navDestroy = nav?.destroy();
    if (navDestroy) {
      navDestroy
        .catch((err) => {
          log.error("Error destroying navigator:", err);
        })
        .finally(() => {
          const c = document.getElementById("container");
          if (c) c.innerHTML = "";
        });
    }
  }

  /**
   * Seeks the AudioNavigator to `audioLocator` and (optionally) resumes playback,
   * restarting upstream position polling. Thin wrapper over the shared
   * {@link seekAudioAndResume} helper that no-ops when no navigator is active.
   */
  private _seekAudioAndResume(
    audioLocator: Locator,
    resumePlaying: boolean
  ): Promise<boolean> {
    const nav = this._audioNav;
    if (!nav) return Promise.resolve(false);
    FlutterAudioNavigator.setPlaybackIntent(resumePlaying);
    return seekAudioAndResume(nav, audioLocator, resumePlaying);
  }

  /** Installs a completed navigator only if its requesting publication is still current. */
  private _installAudioNavigator(
    publication: ReadiumPublication,
    nav: AudioNavigator,
    syncItems?: SyncNarrationItem[],
    uncuedTocTargets?: UncuedTocTargets
  ): boolean {
    if (this._publication !== publication) {
      log.info("Discarding audio navigator completed for a previous publication");
      nav.stop();
      nav.destroy();
      return false;
    }
    this._audioNav = nav;
    this._audioNavPublication = publication;
    if (syncItems !== undefined) {
      this._syncItems = syncItems;
      this._uncuedTocTargets = uncuedTocTargets;
    }
    return true;
  }

  /** Points an uncued ToC target at its first cue before text→audio mapping. See ADR 0001. */
  private async _anchorUncuedTextLocator(locator: Locator): Promise<Locator | undefined> {
    return this._uncuedTocTargets ? this._uncuedTocTargets.anchor(locator) : locator;
  }

  private _mapActiveTextLocator(locator: Locator, useSyncNarrationLookup: boolean): Locator | undefined {
    const current = this._audioNav?.currentLocator;
    const item = current && findItemByAudioTime(this._syncItems, current.href,
      getTime(current.locations) ?? this._audioNav!.currentTime, useSyncNarrationLookup);
    const crossResource = !item || normalizeHref(item.textHref) !== normalizeHref(locator.href);
    return textLocatorToAudioLocator(this._syncItems, locator,
      !useSyncNarrationLookup || crossResource, useSyncNarrationLookup);
  }

  /**
   * Tears down a live audio navigator that belongs to a different publication than
   * `_publication`. loadAsCurrentPublication may have advanced the current publication while the
   * old one still narrated audio-only (no reader view, so openPublication's
   * keep/teardown never ran); reusing such a navigator would replay the old book
   * "as" the new one. Shared by audioEnable's guard and play()'s terminal-failure
   * retry so both callers keep the exact same teardown contract.
   */
  private _discardForeignAudioNavigator(caller: string): void {
    const audioNav = this._audioNav;
    if (!audioNav) return;
    log.info(caller + ": discarding navigator built for a previous publication");
    setAudioEmissionsEnabled(false);
    FlutterAudioNavigator.resetRecovery();
    audioNav.stop();
    audioNav.destroy();
    this._audioNav = undefined;
    this._audioNavPublication = undefined;
    this._stoppedAudioLocator = undefined;
    this._syncItems = [];
    this._uncuedTocTargets = undefined;
    this._lastMediaOverlayLocatorKey = null;
    this._lastDeferredSyncLocator = null;
    this._lastDeferredSyncDurationMs = undefined;
    this._narrationSyncEnabled = true;
  }

  public play(locatorJson?: string): void {
    log.debug("play", locatorJson ? "(with locator)" : "");
    if (this._ttsEngine) {
      const locator = locatorJson
        ? Locator.deserialize(JSON.parse(locatorJson)) ?? undefined
        : undefined;
      this._ttsEngine.play(locator && this._withFirstVisibleElementIfShown(locator));
      return;
    }
    if (!this._audioNav) return;
    const useSyncNarrationLookup = this._syncItems.length > 0 && !!this._audioNavPublication &&
      detectSyncNarration(this._audioNavPublication) && !detectGuidedNavigation(this._audioNavPublication);

    const requested = locatorJson ? Locator.deserialize(JSON.parse(locatorJson)) : undefined;
    const uncued = useSyncNarrationLookup ? this._uncuedTocTargets : undefined;
    if (requested && uncued?.isUncued(requested)) {
      void uncued.anchor(requested).then((anchored) => {
        if (this._uncuedTocTargets !== uncued || !anchored) return;
        const mapped = this._mapActiveTextLocator(anchored, true);
        // Retry once with an audio locator. It cannot re-enter XHTML resolution.
        if (mapped) this.play(JSON.stringify(mapped.serialize()));
      });
      return;
    }

    // Retrying after a terminal streaming failure: the failed navigator was
    // already stopped by the recovery controller and is never reusable (no
    // re-prepare API), so clear the latch and rebuild fresh at the last
    // locator — mirrors iOS/Android's play()-after-failure contract.
    if (FlutterAudioNavigator.isTerminallyFailed()) {
      // A live navigator only proves the book it narrates via its own publication:
      // loadAsCurrentPublication may already have advanced `_publication` to another book
      // while this one narrated audio-only (the same stacked state audioEnable's
      // guard discards). Rebuilding here would build the new book's audio tracks
      // from the dead session's locator and launder the mismatch through the
      // stamp below, so discard the foreign navigator instead — audioEnable
      // re-arms playback for the current publication.
      if (this._audioNavPublication !== this._publication) {
        this._discardForeignAudioNavigator("play");
        return;
      }
      log.info("play: retrying after terminal audio streaming failure");
      FlutterAudioNavigator.retryAfterFailure();
      let resumeLocator = locatorJson
        ? Locator.deserialize(JSON.parse(locatorJson)) ?? this._audioNav.currentLocator
        : this._audioNav.currentLocator;
      // MediaOverlay: a client locator is a text locator; the navigator needs audio.
      if (locatorJson && this._syncItems.length > 0) {
        resumeLocator = textLocatorToAudioLocator(this._syncItems, resumeLocator, true, useSyncNarrationLookup) ?? this._audioNav.currentLocator;
      }
      // Stamp the captured instance, not `this._publication`: create() is async and
      // a mid-flight loadAsCurrentPublication would otherwise record the new book as owning
      // this navigator.
      const retryPublication = this._audioNavPublication as ReadiumPublication;
      const recreating = FlutterAudioNavigator.recreateAfterFailure(
        resumeLocator,
        this._activeAudioPreferencesJson,
        (nav) => {
          this._audioNav = nav;
          this._audioNavPublication = retryPublication;
          FlutterAudioNavigator.setPlaybackIntent(true);
          nav.play();
        }
      );
      if (!recreating) log.warn("play: no audio session to recreate after terminal failure");
      return;
    }

    if (locatorJson) {
      let locator = Locator.deserialize(JSON.parse(locatorJson));
      if (locator) {
        // MediaOverlay: map text locator → audio locator before seeking.
        if (this._syncItems.length > 0) {
          const mapped = this._mapActiveTextLocator(locator, useSyncNarrationLookup);
          if (useSyncNarrationLookup && !mapped) return;
          locator = mapped ?? locator;
        }
        this._seekAudioAndResume(locator, true);
        return;
      }
    }
    FlutterAudioNavigator.setPlaybackIntent(true);
    setResuming(this._audioNav, true);
    this._audioNav.play();
  }

  public pause(): void {
    log.debug("pause");
    if (this._ttsEngine) { this._ttsEngine.pause(); return; }
    FlutterAudioNavigator.setPlaybackIntent(false);
    if (this._audioNav) pauseForUser(this._audioNav);
  }

  public resume(): void {
    log.debug("resume");
    if (this._ttsEngine) { this._ttsEngine.resume(); return; }
    FlutterAudioNavigator.setPlaybackIntent(true);
    if (!this._audioNav) return;
    setResuming(this._audioNav, true);
    this._audioNav.play();
  }

  public stop(): void {
    log.debug("stop");
    if (this._ttsEngine) {
      const ttsEngine = this._ttsEngine;
      this._ttsEngine = undefined;
      ttsEngine.stop();
      ttsEngine.destroy();
      return;
    }
    const audioNav = this._audioNav;
    if (!audioNav) return;

    // Keep the plugin-level stop contract aligned with native: stop tears down
    // the active timebased navigator. Clients must call audioEnable() again.
    setAudioEmissionsEnabled(false);
    FlutterAudioNavigator.resetRecovery();
    this._stoppedAudioLocator = audioNav.currentLocator;
    log.info(
      "stop: destroying audio navigator",
      this._hasSyncNarration || this._hasGuidedNavigation
        ? "(Media Overlay / Guided Navigation)"
        : "(plain audiobook)"
    );
    this._audioNav = undefined;
    this._audioNavPublication = undefined;
    audioNav.stop();
    audioNav.destroy();
    window.updateTimebasedPlayerState?.(
      JSON.stringify({
        state: "none",
        currentOffset: null,
        currentDuration: null,
        currentLocator: null,
      })
    );

    // Clear Media Overlay / Guided Navigation state when narration stops.
    if (this._hasSyncNarration || this._hasGuidedNavigation) {
      this._syncItems = [];
      this._uncuedTocTargets = undefined;
      this._lastMediaOverlayLocatorKey = null;
      if (this._nav) {
        this._applyInternalDecorations("media_overlay_utterance", "[]");
        this._removeMOBreakCSSOnIframes();
        // Return comic pages from the narrated panel to the full page, as native does on stop.
        for (const wnd of navIframeWindows(this._nav)) {
          (wnd as ComicWindow).comicBookPage?.exitNarrationMode?.();
        }
      }
    }
  }

  /** Body padding on a fixed-layout page would shift it, so the preference only applies to reflowable EPUBs. */
  private _wantsMarginDecorationSpace(preferencesJson: string): boolean {
    const publication = this._publication;
    if (!publication || EpubNavigator.determineLayout(publication) === Layout.fixed) return false;
    try {
      return pluginPrefsFromJson(JSON.parse(preferencesJson)).makeSpaceForMarginDecoration;
    } catch (_) {
      return false;
    }
  }

  /** Inject MO column-break CSS into all loaded EPUB iframes directly via the DOM. */
  private _injectMOBreakCSSOnIframes(): void {
    if (!this._nav) return;
    for (const wnd of navIframeWindows(this._nav)) {
      injectMOBreakCSSIntoWindow(wnd);
    }
  }

  /** Remove MO column-break CSS from all loaded EPUB iframes directly via the DOM. */
  private _removeMOBreakCSSOnIframes(): void {
    if (!this._nav) return;
    for (const wnd of navIframeWindows(this._nav)) {
      wnd.document.getElementById("flutter-readium-mo-breaks")?.remove();
    }
  }

  public next(): void {
    log.debug("next");
    if (this._ttsEngine) { this._ttsEngine.next(); return; }
    if (this._audioNav && this._syncItems.length > 0) { this._queueCueStep(1); return; }
    this._audioNav?.goForward(false, () => {});
  }

  public previous(): void {
    log.debug("previous");
    if (this._ttsEngine) { this._ttsEngine.previous(); return; }
    if (this._audioNav && this._syncItems.length > 0) { this._queueCueStep(-1); return; }
    this._audioNav?.goBackward(false, () => {});
  }

  /**
   * Runs cue steps one at a time so a quick second tap sees the position the first one landed on.
   * Each step is bound to the navigator that was active at the tap. A stalled step of a closed
   * publication then neither blocks nor moves the next one.
   */
  private _queueCueStep(direction: 1 | -1): void {
    const nav = this._audioNav;
    if (!nav) return;
    if (this._cueStepChainNav !== nav) {
      this._cueStepChainNav = nav;
      this._cueStepChain = Promise.resolve();
    }
    this._cueStepChain = this._cueStepChain
      .then(() => this._stepCue(nav, direction))
      .catch((err) => log.warn("cue step failed", err));
  }

  /**
   * Media Overlay `next`/`previous`: moves one cue, keeping the play state. The view
   * moves to the cue even while paused, and a step out of manual mode re-enables sync.
   */
  private async _stepCue(nav: AudioNavigator, direction: 1 | -1): Promise<void> {
    if (this._audioNav !== nav || this._syncItems.length === 0) return;
    const useSyncNarrationLookup = !!this._audioNavPublication &&
      detectSyncNarration(this._audioNavPublication) && !detectGuidedNavigation(this._audioNavPublication);
    const current = nav.currentLocator;
    // `currentLocator` lags the clock by up to one position poll, and pausing stops the poll
    // without refreshing it. Its href is current: upstream go() sets it with the track.
    const time = nav.currentTime;
    const target = findCueStepTarget(this._syncItems, current.href, time, direction, useSyncNarrationLookup);
    if (!target || target.audioStart === null) return;

    const audioLocator = new Locator({
      href: target.audioHref,
      type: "audio/mpeg",
      locations: new LocatorLocations({ fragments: [`t=${target.audioStart}`] }),
    });
    // Sampled before the seek: its position callback can turn the comic page, which clears the
    // override and emits updateNarrationSync(true) on its own.
    const readerManual = !this._narrationSyncEnabled;
    const comicManual = this._comicNav?.manuallyOverridden ?? false;
    const seeked = await this._seekAudioAndResume(audioLocator, isPlayingOrResuming(nav));
    if (!seeked || this._audioNav !== nav) return;

    // The view is moved here rather than via the audio navigator's emission, which is not
    // guaranteed while paused. That later emission of the same cue is deduplicated.
    const textLocator = textLocatorForItem(target);
    const durationMs = target.audioEnd !== null ? (target.audioEnd - target.audioStart) * 1000 : undefined;
    const comic = this._comicNav;
    if (readerManual || comicManual) {
      // Make any deferred replay (and the dedup key) point at the target, not the old cue.
      this._lastDeferredSyncLocator = textLocator;
      this._lastDeferredSyncDurationMs = durationMs;
      this._lastMediaOverlayLocatorKey = null;
    }
    // A comic override emits its own updateNarrationSync(true) when it clears below.
    if (readerManual) this._setNarrationSyncEnabled(true, "cue step", !comicManual);
    this._clearEpubComicZoom();
    this._routeNarrationCue(textLocator, "cue step", durationMs);
    if (comic && (readerManual || comicManual)) {
      // The route above recorded the target region, so clearing the override pans there,
      // not to the old panel. The explicit pan covers auto-pan that was switched off.
      comic.setAutoPan(true);
      comic.panToRegion((textLocator.locations?.otherLocations?.get("comicRegion") ?? null) as ComicRegion | null);
    }
  }

  /**
   * Removes a pinch zoom from EPUB comic pages, as native does on re-sync. The helper's own
   * manual-mode signal never reaches the reader on web, so this cannot be gated on manual mode.
   */
  private _clearEpubComicZoom(): void {
    if (!this._nav || !this._isComicBook) return;
    for (const wnd of navIframeWindows(this._nav)) {
      try {
        (wnd as ComicWindow).comicBookPage?.clearManualOverride?.();
      } catch {
        // A detached frame has no page to clear.
      }
    }
  }

  /** Relative seek by seconds. Applies to AudioNavigator (audiobook / Media Overlay). */
  public seekBy(seconds: number): void {
    log.debug("seekBy", seconds);
    this._audioNav?.jump(seconds);
  }

  /**
   * Navigate to a progression (0.0–1.0) within the current resource, as on iOS and Android.
   * - AudioNavigator (audiobook / Media Overlay): seeks to progression × duration.
   * - Reflowable EPUB / WebPub: goes to the progression in the resource the reader shows.
   * - Fixed-layout EPUB / comic: a resource is a single page, so the progression spans the publication's pages.
   */
  public goToProgression(progression: number): boolean {
    log.debug("goToProgression", progression);
    if (progression < 0 || progression > 1) {
      log.warn("goToProgression: progression out of range [0, 1]:", progression);
      return false;
    }

    if (this._audioNav) {
      const duration = this._audioNav.duration;
      if (duration <= 0) {
        log.warn("goToProgression: audio duration not available");
        return false;
      }
      this._audioNav.seek(progression * duration);
      return true;
    }

    const isFixedLayout = this._nav && "layout" in this._nav && this._nav.layout === Layout.fixed;
    // Undefined until the navigator has loaded its first resource.
    const current: Locator | undefined = this._nav?.currentLocator;
    if (this._nav && current && !isFixedLayout) {
      // A fresh locator: upstream go() follows a fragment or cssSelector before the progression.
      // In the resource already shown it also scrolls only for a progression above 0.
      const locator = new Locator({
        href: current.href,
        type: current.type,
        locations: new LocatorLocations({ progression: Math.max(progression, Number.MIN_VALUE) }),
      });
      this._nav.go(locator, true, (ok) => {
        if (!ok) {
          log.warn("goToProgression: navigation failed for", locator.href, progression);
        }
      });
      return true;
    }

    const pageNav = isFixedLayout ? this._nav : this._comicNav;
    if (pageNav && this._positions.length > 0) {
      const index = Math.min(
        Math.floor(progression * this._positions.length),
        this._positions.length - 1
      );
      const locator = this._positions[index];
      pageNav.go(locator, true, (ok) => {
        if (!ok) {
          log.warn("goToProgression: navigation failed for position", index);
        }
      });
      return true;
    }

    log.warn("goToProgression: no active navigator");
    return false;
  }

  // ---------------------------------------------------------------------------
  // TTS API
  // ---------------------------------------------------------------------------

  /**
   * Initialises (or re-initialises) the TTS engine without starting it, like
   * iOS and Android: callers start reading with `play()`. A `play()` without a
   * locator starts at `fromLocatorJson`, or at the first element visible in
   * the reader when `play()` runs. Requires an EPUB or WebPub visual navigator to already be
   * active.
   */
  public async ttsEnable(prefsJson: string, fromLocatorJson?: string): Promise<void> {
    log.info("ttsEnable");
    if (!this._nav || !this._publication) {
      log.warn("ttsEnable: no visual navigator active");
      return;
    }
    // Destroy any previous TTS session.
    this._ttsEngine?.destroy();
    const prefs = ttsPreferencesFromJson(JSON.parse(prefsJson));
    const fromLocator = fromLocatorJson
      ? Locator.deserialize(JSON.parse(fromLocatorJson)) ?? undefined
      : undefined;
    const nav = this._nav;
    this._ttsEngine = new FlutterTTSNavigator(
      this._nav,
      this._publication,
      prefs,
      this._narrationSyncEnabled,
      this._decorations.utteranceStyle,
      this._decorations.rangeStyle,
      (group, decorationsJson) => this._applyInternalDecorations(group, decorationsJson),
      () => {
        if (fromLocator) return fromLocator;
        // Undefined until the navigator has loaded its first resource.
        const readerLocator: Locator | undefined = nav.currentLocator;
        return readerLocator ? withFirstVisibleElement(readerLocator, navIframeWindows(nav)) : undefined;
      },
      this._positions
    );
  }

  /**
   * Adds the first visible element to `locator` when it is the position the
   * reader shows. Apps pass the reader's own locator to `play()` to mean "from
   * here", and its progression alone makes TTS start at the top of the chapter.
   */
  private _withFirstVisibleElementIfShown(locator: Locator): Locator {
    const shown: Locator | undefined = this._nav?.currentLocator;
    if (!this._nav || !shown || shown.href !== locator.href) return locator;
    if (shown.locations.progression !== locator.locations.progression) return locator;
    return withFirstVisibleElement(locator, navIframeWindows(this._nav));
  }

  /** Returns a JSON string containing available browser TTS voices. */
  public async ttsGetAvailableVoices(): Promise<string> {
    return FlutterTTSNavigator.getAvailableVoices();
  }

  /**
   * Sets the active TTS voice.
   * @param identifier  Voice URI (from ttsGetAvailableVoices).
   * @param lang        Optional BCP-47 language code for per-language mapping.
   */
  public ttsSetVoice(identifier: string, lang?: string): void {
    this._ttsEngine?.setVoice(identifier, lang);
  }

  /** Applies updated TTS preferences (rate, pitch, voice). */
  public ttsSetPreferences(prefsJson: string): void {
    if (!this._ttsEngine) return;
    const prefs = ttsPreferencesFromJson(JSON.parse(prefsJson));
    this._ttsEngine.applyPreferences(prefs);
  }

  // ---------------------------------------------------------------------------
  // Audio / Media Overlay API
  // ---------------------------------------------------------------------------

  /** Whether the open publication is a comic, checking the loaded frames until one is found. */
  private _detectComicBook(nav: EpubNavigator | WebPubNavigator, sourceLabel: string): boolean {
    if (this._isComicBook) return true;
    if (!navIframeWindows(nav).some(isComicFrame)) return false;
    log.info(`${sourceLabel}: comic-book publication detected; skipping nav.go() for all cues`);
    this._isComicBook = true;
    // An earlier cue may have taken the text path and highlighted the whole figure,
    // above the comic overlay. Comics use no highlight.
    this._applyInternalDecorations("media_overlay_utterance", "[]");
    return true;
  }

  /**
   * Calls `window.gotoComicFrame(fragmentId, durationMs)` on the given iframe
   * window, retrying via requestAnimationFrame until `window.comicBookPage` is
   * available (it is initialised asynchronously inside a setTimeout + rAF in the
   * helper bundle). The helper is fetched when the frame loads, which can take seconds on a
   * first, slow load, hence about 3 s of frames.
   */
  private _callGotoComicFrame(
    wnd: Window,
    fragmentId: string,
    durationMs: number,
    retriesLeft = 180
  ): void {
    const cw = wnd as ComicWindow;
    if (cw.comicBookPage) {
      log.debug(
        `[comic] gotoComicFrame("${fragmentId}", ${durationMs}ms)`
      );
      // The helper shows the full page, not the panel, until narration is active.
      // Native signals each cue the same way.
      cw.comicBookPage.onNarrationCue?.();
      cw.gotoComicFrame?.(fragmentId, durationMs);
      return;
    }
    if (retriesLeft <= 0) {
      log.warn(
        `[comic] comicBookPage never became available; giving up for fragment "${fragmentId}"`
      );
      return;
    }
    log.debug(
      `[comic] comicBookPage not ready yet, retrying (${retriesLeft} left)…`
    );
    wnd.requestAnimationFrame(() =>
      this._callGotoComicFrame(wnd, fragmentId, durationMs, retriesLeft - 1)
    );
  }

  /**
   * Synchronises the DiViNa image navigator to the active Guided Navigation cue:
   * turns to the cue's page (only when it changes) and pans/zooms to the cue's
   * panel region (`xywh`, every cue). The pan is gated inside the navigator
   * (auto-pan toggle + manual-override). A cue with no region re-frames the
   * whole page.
   */
  private _syncDivinaToMediaOverlayLocator(textLocator: Locator): void {
    const nav = this._comicNav;
    if (!nav) return;
    // Turn the page only when the href changes (cues on one page share it).
    if (textLocator.href !== this._lastMediaOverlayLocatorKey) {
      this._lastMediaOverlayLocatorKey = textLocator.href;
      log.debug(`GuidedNavigation(DiViNa): sync to page "${textLocator.href}"`);
      nav.go(textLocator, false, (ok) => {
        if (!ok) {
          log.warn(`GuidedNavigation(DiViNa): failed to navigate to "${textLocator.href}"`);
        }
      });
    }
    // Pan to the panel on every cue (region rides on the locator's otherLocations).
    const region = (textLocator.locations?.otherLocations?.get("comicRegion") ??
      null) as ComicRegion | null;
    nav.panToRegion(region);
  }

  /**
   * Re-sync the DiViNa view to the currently active audio cue (page + panel).
    * Used by the explicit re-sync action; normal playback should rely on fresh
    * AudioNavigator cue emissions so listener/polling failures remain visible.
   */
  private _resyncDivinaToCurrentAudioCue(): boolean {
    if (!this._comicNav || !this._audioNav || this._syncItems.length === 0) return false;
    const audioLocator = this._audioNav.currentLocator;
    const resolvedTime = getTime(audioLocator.locations) ?? this._audioNav.currentTime;
    const item = findItemByAudioTime(this._syncItems, audioLocator.href, resolvedTime);
    if (!item) return false;
    // Force page sync even when the cue key equals the last emitted one.
    this._lastMediaOverlayLocatorKey = null;
    this._syncDivinaToMediaOverlayLocator(textLocatorForItem(item));
    return true;
  }

  /**
   * Synchronises the visual EPUB navigator to the active Media Overlay / Guided
   * Navigation cue.
   */
  private _syncVisualToMediaOverlayLocator(
    textLocator: Locator,
    sourceLabel: string,
    durationMs: number | undefined
  ): void {
    // Track the most recent cue before every early return. A Re-sync
    // (setNarrationSyncEnabled(true)) can then snap to the CURRENT cue even when triggered
    // mid-cue, and cues narrated before the reader view mounted are replayed once it does.
    this._lastDeferredSyncLocator = textLocator;
    this._lastDeferredSyncDurationMs = durationMs;

    const nav = this._nav;
    if (!nav) return;
    // Skip redundant work when the same cue is still active.
    const key =
      textLocator.href + (textLocator.locations?.fragments?.[0] ?? "");
    if (key === this._lastMediaOverlayLocatorKey) return;
    this._lastMediaOverlayLocatorKey = key;

    const fragmentId = textLocator.locations?.fragments?.[0] ?? "";
    log.debug(
      `${sourceLabel}: sync locator href="${textLocator.href}" fragment="${fragmentId}" durationMs=${durationMs ?? "undefined"}`
    );

    // --- Comic-book path ---
    if (this._detectComicBook(nav, sourceLabel)) {
      const iframes = navIframeWindows(nav);

      const targetWnd = iframes.find((w) => {
        try {
          return (
            w.location?.href?.includes(textLocator.href) ||
            w.document?.URL?.includes(textLocator.href)
          );
        } catch {
          return false;
        }
      });

      const frameDuration = durationMs ?? 3000;

      const doGotoFrame = (wnd: Window) =>
        this._callGotoComicFrame(wnd, fragmentId, frameDuration);

      if (!targetWnd) {
        log.debug(
          `${sourceLabel}: [comic] cross-resource nav to "${textLocator.href}", calling nav.go() then gotoComicFrame`
        );
        nav.go(textLocator, false, (ok) => {
          if (!ok) {
            log.warn(
              `${sourceLabel}: [comic] nav.go() failed for ${textLocator.href}`
            );
            return;
          }
          const newIframes = navIframeWindows(nav);
          const newWnd =
            newIframes.find((w) => {
              try {
                return (
                  w.location?.href?.includes(textLocator.href) ||
                  w.document?.URL?.includes(textLocator.href)
                );
              } catch {
                return false;
              }
            }) ?? newIframes[0];
          if (newWnd) doGotoFrame(newWnd);
          else
            log.warn(
              `${sourceLabel}: [comic] no iframe found after nav.go() for "${textLocator.href}"`
            );
        });
      } else {
        log.debug(
          `${sourceLabel}: [comic] same-resource frame, calling gotoComicFrame directly`
        );
        doGotoFrame(targetWnd);
      }
      return;
    }

    // --- Normal (non-comic) path ---
    const applyUtteranceDecoration = () => {
      // nav.go() may have just loaded the first comic chapter, or a later cue found one.
      if (!this._nav) return;
      if (this._detectComicBook(this._nav, sourceLabel)) {
        // If this is still the current cue, rerun it through the comic path to move to its panel.
        if (key === this._lastMediaOverlayLocatorKey) {
          this._lastMediaOverlayLocatorKey = null;
          this._syncVisualToMediaOverlayLocator(textLocator, sourceLabel, durationMs);
        }
        return;
      }
      if (!this._decorations.utteranceStyle) return;
      try {
        const decoration = [
          {
            id: textLocator.href,
            locator: textLocator.serialize(),
            style: this._decorations.utteranceStyle,
          },
        ];
        this._applyInternalDecorations(
          "media_overlay_utterance",
          JSON.stringify(decoration)
        );
      } catch (e) {
        log.warn(`${sourceLabel}: failed to apply decoration:`, e);
      }
    };

    if (!this._narrationSyncEnabled) {
      applyUtteranceDecoration();
      return;
    }

    nav.go(textLocator, false, (ok) => {
      if (!ok) {
        log.warn(
          `${sourceLabel}: visual navigation failed for ${textLocator.href}`
        );
      }
      applyUtteranceDecoration();
    });
  }

  /**
   * Resolves a publication resource identified by its publication-relative
   * href (e.g. `images/cover.png`) to its absolute served URL.
   */
  public async getResourceUrl(href: string): Promise<string> {
    const pub = this._publication;
    if (!pub) {
      throw new ReadiumWebError("getResourceUrl: no publication is open", ReadiumWebErrorCode.noPublication);
    }
    const link = findLinkByHref(pub.allLinks, href);
    if (!link) {
      // A syntactically valid href with no matching manifest entry is a runtime
      // not-found condition, not caller misuse - mirrors iOS/Android, which both
      // classify the equivalent case as ResourceReadError(reason: "notFound").
      throw new ReadiumWebError(
        `getResourceUrl: no resource found for href: ${href}`,
        ReadiumWebErrorCode.resourceReadError,
        { reason: ResourceReadErrorReason.notFound, href }
      );
    }
    const url = link.toURL(pub.baseURL);
    if (!url) {
      throw new ReadiumWebError(
        `getResourceUrl: could not resolve URL for href: ${href}`,
        ReadiumWebErrorCode.resourceReadError,
        { reason: ResourceReadErrorReason.urlResolution, href }
      );
    }
    return url;
  }

  /**
   * Prepares audio playback at the start locator without playing, as on iOS and Android.
   * Callers start playback with play().
   *  - Pure audiobook: AudioNavigator already initialized in openPublication — seek only.
   *  - Media Overlay EPUB: lazy-initialize MediaOverlayNavigator, then seek.
   */
  public async audioEnable(prefsJson: string, fromLocatorJson?: string): Promise<void> {
    log.info("audioEnable");
    if (!this._publication) {
      // loadAsCurrentPublication stores the publication and detects its audio capabilities, so an
      // awaited openPublication always leaves something to enable here. Reaching this
      // means the caller did not await it — the same mistake fails on iOS and Android.
      const message = "audioEnable: call it only after openPublication has resolved";
      log.error(message);
      throw new ReadiumWebError(message, ReadiumWebErrorCode.noPublication);
    }
    const preferencesJsonString =
      !prefsJson || prefsJson === "null" ? "{}" : prefsJson;
    this._activeAudioPreferencesJson = preferencesJsonString;
    const resolvedFromLocator: Locator | undefined = fromLocatorJson
      ? Locator.deserialize(JSON.parse(fromLocatorJson)) ?? undefined
      : this._visualNav?.currentLocator;

    // A running navigator only proves the book it narrates via its own publication:
    // loadAsCurrentPublication may already have advanced `_publication` to another book while
    // this one narrates audio-only, and openPublication's keep/teardown (keyed the
    // same way) never ran because no reader view mounted. Reusing such a navigator
    // would replay the old book "as" the new one.
    if (this._audioNav && this._audioNavPublication !== this._publication) {
      this._discardForeignAudioNavigator("audioEnable");
    }

    if (this._audioNav) {
      if (resolvedFromLocator) {
        let locator = resolvedFromLocator;
        if (this._syncItems.length > 0) {
          const useSyncNarrationLookup = this._hasSyncNarration && !this._hasGuidedNavigation;
          if (useSyncNarrationLookup) {
            const anchored = await this._anchorUncuedTextLocator(locator);
            if (!anchored) return;
            locator = anchored;
          }
          const mapped = this._mapActiveTextLocator(locator, useSyncNarrationLookup);
          if (useSyncNarrationLookup && !mapped) return;
          locator = mapped ?? locator;
        }
        // Must await: callers chain play() on this promise, and a play() that
        // lands while upstream go() still has _isNavigating true is swallowed
        // by its DOM "play" guard, so position polling never restarts.
        await this._seekAudioAndResume(locator, false);
        return;
      }
      await this._seekAudioAndResume(this._audioNav.currentLocator, false);
      return;
    }

    if (this._hasGuidedNavigation && this._publication) {
      const publication = this._publication;
      const fromLocator = resolvedFromLocator;
      this._lastMediaOverlayLocatorKey = null;
      await initializeGuidedNavigationNavigator(
        publication,
        fromLocator,
        preferencesJsonString,
        (nav, items) => {
          this._installAudioNavigator(publication, nav, items);
        },
        (textLocator, durationMs) => {
          if (this._publication === publication) {
            this._routeNarrationCue(textLocator, "GuidedNavigation", durationMs);
          }
        },
        this._bridge
      );
      if (this._audioNavPublication !== publication) return;
      const nav = this._audioNav as AudioNavigator | undefined;
      if (nav) {
        const mappedStart = fromLocator
          ? textLocatorToAudioLocator(this._syncItems, fromLocator, true, false)
          : undefined;
        await this._seekAudioAndResume(mappedStart ?? nav.currentLocator, false);
        if (!this._comicNav && this._preventMOColumnBreaks) this._injectMOBreakCSSOnIframes();
      }
      return;
    }

    if (this._hasSyncNarration && this._publication) {
      const publication = this._publication;
      const fromLocator = resolvedFromLocator;
      this._lastMediaOverlayLocatorKey = null;
      await initializeMediaOverlayNavigator(
        publication,
        fromLocator,
        prefsJson,
        (nav, items, uncuedTocTargets) => {
          this._installAudioNavigator(publication, nav, items, uncuedTocTargets);
        },
        (textLocator, durationMs) => {
          if (this._publication === publication) {
            this._routeNarrationCue(textLocator, "MediaOverlay", durationMs);
          }
        },
        this._bridge
      );
      if (this._audioNavPublication !== publication) return;
      const nav = this._audioNav as AudioNavigator | undefined;
      if (nav) {
        const targets = this._uncuedTocTargets;
        const anchored = fromLocator ? await this._anchorUncuedTextLocator(fromLocator) : undefined;
        if (this._uncuedTocTargets !== targets || this._audioNavPublication !== publication) return;
        if (fromLocator && !anchored) return;
        const mappedStart = anchored
          ? textLocatorToAudioLocator(this._syncItems, anchored, true, true)
          : undefined;
        await this._seekAudioAndResume(mappedStart ?? nav.currentLocator, false);
        if (this._preventMOColumnBreaks) this._injectMOBreakCSSOnIframes();
      }
      return;
    }

    if (this._publication?.conformsToAudiobook) {
      const publication = this._publication;
      const fromLocator = resolvedFromLocator ?? this._stoppedAudioLocator;
      log.info("audioEnable: recreating plain audiobook navigator");
      await FlutterAudioNavigator.create(
        publication,
        fromLocator,
        preferencesJsonString,
        (nav) => {
          this._installAudioNavigator(publication, nav);
        },
        undefined,
        undefined,
        undefined,
        this._bridge
      );
      if (this._audioNavPublication !== publication) return;
      const nav = this._audioNav as AudioNavigator | undefined;
      if (nav) {
        this._stoppedAudioLocator = undefined;
        await this._seekAudioAndResume(fromLocator ?? nav.currentLocator, false);
      }
      return;
    }

    log.warn("audioEnable: no audiobook or Media Overlay content detected");
  }

  public setAudioPreferences(preferencesJson: string): void {
    log.debug("setAudioPreferences");
    if (!this._audioNav) return;
    const preferencesJsonString =
      !preferencesJson || preferencesJson === "null" ? "{}" : preferencesJson;
    this._activeAudioPreferencesJson = preferencesJsonString;
    applyAudioPreferences(this._audioNav, preferencesJsonString);
  }
}

declare global {
  namespace globalThis {
    var ReadiumReader: typeof _ReadiumReader;
  }
}

globalThis.ReadiumReader = _ReadiumReader;

// Test-only export. Lets unit tests construct the reader and assert teardown
// behaviour (e.g. closePublication stops/destroys navigators) without going
// through the global the webview bootstrap relies on.
export const __testing__ = { ReadiumReader: _ReadiumReader };
