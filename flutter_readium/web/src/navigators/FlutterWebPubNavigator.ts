import {
  BasicTextSelection,
  ContextMenuEvent,
  FrameClickEvent,
} from "@readium/navigator-html-injectables";
import { KeyboardPeripheralEventData, VisualNavigatorViewport } from "@readium/navigator";
import {
  WebPubNavigator,
  WebPubNavigatorConfiguration,
  WebPubNavigatorListeners,
} from "@readium/navigator";
import { Locator, TimelineItem } from "@readium/shared";
import Peripherals from "../utils/Peripherals";
import {
  defaults,
  initializeWebPubPreferencesFromString,
} from "../preferences/FlutterWebPubPreferences";
import { ReadiumPublication } from "../utils/ReadiumExtensions";
import { injectDecorationOverrides, navIframeWindows } from "../decorations/decorationFrameUtils";
import { createLogger } from "../utils/ReadiumPluginLogger";
import { FontFamilyDeclaration, injectFontFacesIntoWindow } from "../fonts/FontFamilyDeclarations";
import { enrichWithTotalProgression } from "./locatorEnrich";
import {
  scrollVisibleIframes,
  handleExternalLocator,
  buildSelectionLocator,
  findSelectionFrame,
  SelectionHooks,
} from "./navigatorUtils";

const log = createLogger("WebPubNav");

export class FlutterWebPubNavigator {
  // This class is a static factory only. The constructed navigator is delivered
  // via the `setNav` callback so that ReadiumReader can hold it as the raw
  // upstream type (WebPubNavigator) without wrapping.

  static async create(
    container: HTMLElement,
    publication: ReadiumPublication,
    initialPosition: Locator | undefined,
    preferencesJsonString: string,
    setNav: (nav: WebPubNavigator) => void,
    fontFamilyDeclarations: FontFamilyDeclaration[] = [],
    selectionHooks?: SelectionHooks
  ): Promise<void> {
    log.info("Initializing WebPubNavigator");
    const preferences = initializeWebPubPreferencesFromString(preferencesJsonString);

    log.debug("WebPub preferences", preferences);

    // The WebPub navigator derives `position` from the resource index in the
    // reading order. Mirror that for `totalProgression`.
    const totalPositions = publication.readingOrder.items.length;

    // Trailing-edge debounce — mirrors the same pattern in FlutterEpubNavigator.
    // WebPubNavigator is scroll-only, so positionChanged fires at rAF rate
    // (~60 Hz) during scrolling and would otherwise flood onTextLocatorChanged.
    const TEXT_LOCATOR_DEBOUNCE_MS = 200;
    let textLocatorTimer: ReturnType<typeof setTimeout> | undefined;
    const emitTextLocatorDebounced = (locator: Locator) => {
      if (textLocatorTimer !== undefined) clearTimeout(textLocatorTimer);
      textLocatorTimer = setTimeout(() => {
        textLocatorTimer = undefined;
        window.updateTextLocator?.(JSON.stringify(locator.serialize()));
      }, TEXT_LOCATOR_DEBOUNCE_MS);
    };

    const configuration: WebPubNavigatorConfiguration = {
      preferences,
      defaults,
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

    const listeners: WebPubNavigatorListeners = {
      scroll: function (_amount: number): void { },
      frameLoaded: function (_wnd: Window): void {
        for (const frameWindow of navIframeWindows(nav)) {
          p.observe(frameWindow);
          injectDecorationOverrides(frameWindow);
          injectFontFacesIntoWindow(frameWindow, fontFamilyDeclarations);
        }
        p.observe(window);
      },
      positionChanged: (_locator: Locator): void => {
        selectionHooks?.onViewChanged();
        emitTextLocatorDebounced(enrichWithTotalProgression(_locator, totalPositions));
      },
      tap: function (_e: FrameClickEvent): boolean {
        log.debug("tap event");
        return false;
      },
      click: function (_e: FrameClickEvent): boolean {
        log.debug("click event");
        return false;
      },
      zoom: function (_scale: number): void { },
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

    const nav = new WebPubNavigator(
      container,
      publication,
      listeners,
      initialPosition,
      configuration
    );

    try {
      await nav.load();
      log.info("WebPubNavigator loaded");
    } catch (error) {
      log.error("Failed to load WebPubNavigator:", error);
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
  }
}
