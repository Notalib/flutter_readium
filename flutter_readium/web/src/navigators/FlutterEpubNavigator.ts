import {
  BasicTextSelection,
  ContextMenuEvent,
  FrameClickEvent,
} from "@readium/navigator-html-injectables";
import { KeyboardPeripheralEventData, VisualNavigatorViewport } from "@readium/navigator";
import {
  EpubNavigator,
  EpubNavigatorListeners,
  EpubNavigatorConfiguration,
  WebPubNavigator,
} from "@readium/navigator";
import { Locator, LocatorLocations, Link, TimelineItem } from "@readium/shared";
import Peripherals from "../utils/Peripherals";
import {
  defaults,
  initializeEpubPreferencesFromString,
} from "../preferences/FlutterEpubPreferences";
import { ReadiumPublication } from "../utils/ReadiumExtensions";
import {
  injectDecorationOverrides,
  navIframeWindows,
} from "../decorations/decorationFrameUtils";
import {
  injectFlutterReadiumHelperScripts,
  scrollingElementGuardRule,
} from "../utils/iframeInjection";
import { createLogger } from "../utils/ReadiumPluginLogger";
import {
  FontFamilyDeclaration,
  fontFaceUrls,
  injectFontFacesIntoWindow,
} from "../fonts/FontFamilyDeclarations";
import { tryBuildImageTapPayload } from "../utils/ImageTapDetector";
import {
  enrichWithTotalProgression,
  enrichWithTocHref,
  flattenToc,
} from "./locatorEnrich";
import {
  scrollVisibleIframes,
  handleExternalLocator,
  buildSelectionLocator,
  findSelectionFrame,
  SelectionHooks,
} from "./navigatorUtils";

const log = createLogger("EpubNav");

export class FlutterEpubNavigator {
  /**
   * Pre-computed position list for this publication.
   * Exposed here so callers that need positions alongside the navigator can
   * receive both via a single `await FlutterEpubNavigator.create(...)` call
   * rather than fetching them again from the manifest separately.
   */
  readonly positions: Locator[];

  private constructor(positions: Locator[]) {
    this.positions = positions;
  }

  static async create(
    container: HTMLElement,
    publication: ReadiumPublication,
    initialPosition: Locator | undefined,
    preferencesJsonString: string,
    setNav: (nav: EpubNavigator | WebPubNavigator) => void,
    setPositions?: (positions: Locator[]) => void,
    emitImageTapped?: (json: string) => void,
    onFrameLoaded?: (wnd: Window) => void,
    fontFamilyDeclarations: FontFamilyDeclaration[] = [],
    selectionHooks?: SelectionHooks,
  ): Promise<FlutterEpubNavigator> {
    log.info("Initializing EpubNavigator");
    let positions = await publication.positionsFromManifest();

    if (positions.length === 0) {
      log.warn("No positions from manifest, falling back to readingOrder");
      positions = publication.manifest.readingOrder.items.map(
        (link: Link, index: number) => {
          return new Locator({
            href: link.href,
            type: link.type ?? "text/html",
            title: link.title,
            locations: new LocatorLocations({
              position: index + 1,
            }),
          });
        }
      );
    }

    const preferences = initializeEpubPreferencesFromString(preferencesJsonString);

    // 200 ms trailing-edge debounce keeps bookmarks responsive without spamming consumers.
    const TEXT_LOCATOR_DEBOUNCE_MS = 200;
    let textLocatorTimer: ReturnType<typeof setTimeout> | undefined;
    const emitTextLocatorDebounced = (locator: Locator) => {
      if (textLocatorTimer !== undefined) clearTimeout(textLocatorTimer);
      textLocatorTimer = setTimeout(() => {
        textLocatorTimer = undefined;
        window.updateTextLocator?.(JSON.stringify(locator.serialize()));
      }, TEXT_LOCATOR_DEBOUNCE_MS);
    };

    const totalPositions = positions.length;
    const flatTocItems = flattenToc(publication.manifest.toc?.items ?? []);
    log.debug(`TOC flattened: ${flatTocItems.length} entries, positions: ${positions.length}`);

    const configuration: EpubNavigatorConfiguration = {
      preferences,
      defaults,
      // The frame CSP only allows the publication's origin, so each injected @font-face URL must be allowed explicitly.
      injectables: {
        rules: [scrollingElementGuardRule()],
        allowedDomains: fontFamilyDeclarations.length ? fontFaceUrls(fontFamilyDeclarations, document.baseURI) : [],
      },
    };

    const p = new Peripherals({
      moveTo: (direction) => {
        if (direction === "right") {
          nav.goRight(true, () => {});
        } else if (direction === "left") {
          nav.goLeft(true, () => {});
        } else if (direction === "up" || direction === "down") {
          scrollVisibleIframes(direction);
        }
      },
      goProgression: (backward) => {
        if (backward) {
          nav.goBackward(true, () => {});
        } else {
          nav.goForward(true, () => {});
        }
      },
    });

    const handleImageTapEvent = function (e: FrameClickEvent): boolean {
      if (emitImageTapped) {
        const payload = tryBuildImageTapPayload(e, nav, publication);
        if (payload !== null) {
          emitImageTapped(payload);
          return true;
        }
      }
      return false;
    };

    const listeners: EpubNavigatorListeners = {
      scroll: function (_amount: number): void { },
      frameLoaded: function (_wnd: Window): void {
        for (const frameWindow of navIframeWindows(nav)) {
          log.debug("Injecting helpers into frame:", frameWindow.location.href);
          p.observe(frameWindow);
          injectDecorationOverrides(frameWindow);
          const tocFragmentIds = flatTocItems
            .map((l) => {
              const hash = l.href.indexOf("#");
              return hash !== -1 ? l.href.slice(hash + 1) : "";
            })
            .filter((id) => id.length > 0);
          injectFlutterReadiumHelperScripts(frameWindow, tocFragmentIds);
          injectFontFacesIntoWindow(frameWindow, fontFamilyDeclarations);
          onFrameLoaded?.(frameWindow);
        }
        p.observe(window);
      },
      positionChanged: (_locator: Locator): void => {
        selectionHooks?.onViewChanged();
        emitTextLocatorDebounced(
          enrichWithTocHref(
            enrichWithTotalProgression(_locator, totalPositions),
            flatTocItems
          )
        );
      },
      tap: handleImageTapEvent,
      click: handleImageTapEvent,
      zoom: function (_scale: number): void { },
      miscPointer: function (_amount: number): void { },
      customEvent: function (_key: string, _data: unknown): void { },
      handleLocator: function (locator: Locator): boolean {
        handleExternalLocator(locator.href);
        return false;
      },
      contentProtection: function (_type: string, _data: any): void { },
      peripheral: function (_data: KeyboardPeripheralEventData): void { },
      contextMenu: function (_data: ContextMenuEvent): void { },
      textSelected: function (selection: BasicTextSelection): void {
        const frame = findSelectionFrame(nav, selection.targetFrameSrc);
        const locator = buildSelectionLocator(nav.currentLocator, selection, frame?.window);
        selectionHooks?.onTextSelected(selection, locator, frame);
      },
      viewportChanged: function (_viewport: VisualNavigatorViewport): void { },
      timelineItemChanged: function (item: TimelineItem | undefined): void {
        log.debug("timelineItemChanged", item);
      }
    };

    // Resolve position-less initial locator (e.g. from sync-narration).
    let resolvedInitialPosition = initialPosition;
    if (initialPosition && initialPosition.locations?.position == null) {
      const chapPos = positions.find((pos) => pos.href === initialPosition.href);
      if (chapPos) {
        resolvedInitialPosition = new Locator({
          href: initialPosition.href,
          type: initialPosition.type,
          title: initialPosition.title ?? chapPos.title,
          text: initialPosition.text,
          locations: new LocatorLocations({
            position: chapPos.locations?.position,
            fragments: initialPosition.locations?.fragments,
            progression: initialPosition.locations?.progression,
            totalProgression: initialPosition.locations?.totalProgression,
            otherLocations: initialPosition.locations?.otherLocations,
          }),
        });
        log.debug(
          `Resolved position-less initial locator: ${initialPosition.href} → position ${chapPos.locations?.position}`
        );
      } else {
        log.warn(`Couldn't resolve position for initial locator: ${initialPosition.href}, falling back to href-only lookup (may be inaccurate)`);
      }
    }

    const nav = new EpubNavigator(
      container,
      publication,
      listeners,
      positions,
      resolvedInitialPosition,
      configuration
    );

    try {
      await nav.load();
      log.info("EpubNavigator loaded");
    } catch (error) {
      log.error("Failed to load EpubNavigator:", error);
      p.destroy();
      throw error;
    }

    // Observe before setNav: a superseded open destroys the navigator inside setNav.
    p.observe(window);
    // Peripherals listens on the top window, which outlives the navigator.
    const destroyNav = nav.destroy.bind(nav);
    nav.destroy = async () => {
      p.destroy();
      await destroyNav();
    };
    setNav(nav);
    setPositions?.(positions);

    return new FlutterEpubNavigator(positions);
  }
}
