# Changelog

All notable changes to `flutter_readium_platform_interface` are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

<!-- towncrier release notes start -->

## [0.11.0] - 2026-12-21

### Added

- **Margin marker decorations.**
  `DecorationStyle.marginMarker` shows a text label or a built-in icon (bookmark, note or star) in the margin, level with the first line of a locator, on iOS, Android and web.
  By default a marker sits a small gap from the text column; `anchor: MarginAnchor.page` puts it at the page edge instead. Use it for printed page numbers or bookmarked highlights. See the [margin markers guide](https://github.com/Notalib/flutter_readium/blob/main/docs/guides/margin-markers.md).
- **Room for margin markers at any font size.**
  At large font sizes a margin marker could overlap the text, because the page margin does not grow with the font.
  The opt-in `EPUBPreferences.makeSpaceForMarginDecoration` widens the side margins with the font size so markers fit, on iOS, Android and web. See the [margin markers guide](https://github.com/Notalib/flutter_readium/blob/main/docs/guides/margin-markers.md#margin-width).
- **`Locations.progressionEnd` getter.**
  Reads the viewport's trailing-edge progression (0–1) that `flutter_readium` adds to emitted locators; `null` when the platform did not report it.
- **`openPublicationFromBytes(bytes, fileName)`** opens a packaged archive (.webpub, .audiobook, .divina, .cbz) from a byte buffer, e.g. a file picked with `file_picker`. Web-only: native platforms already open these archives from a URL, so write the bytes to a file and use `openPublication` there.
- **`setAudioSessionConfig` and `AudioSessionConfig`.**
  `keepMicrophoneAvailable` stops playback from cutting off the app's own recording. It takes effect on iOS; Android and web ignore it.
- **iOS, Android: TTS can play audio from your own voice engine.**
  `ttsSetExternalEngine` takes a function that turns each utterance into an audio file, so apps can use on-device neural voices or a cloud TTS API instead of the platform voices.
  Readium keeps splitting, highlighting and navigation. See [Custom TTS Engine](https://github.com/Notalib/flutter_readium/blob/main/docs/guides/custom-tts-engine.md).

### Fixed

- **`Locations.physicalPage` now reads the page sent by the native readers.**
  Android and iOS send the physical page as a `physicalPage` location, but the getter only read
  a `physicalPage=` fragment, so it returned null. The fragment is still used as fallback.
  `copyWithPhysicalPageNumber` now writes the `physicalPage` location and removes the fragment.
- **`ReaderDecorationStyle.fromJson` no longer throws for a tinted style.**
  It read `tint` as an integer, but `toJson` sends a CSS colour string, so round-tripping any tinted style failed. It now parses the CSS string.

## [0.10.2] - 2026-11-30

### Added

- **`ReadiumError.reason` exposes `details.reason`.**
  It carries the finer cause within a code, such as `missing`, `empty` or `undecodable` for a broken audio track on web.

## [0.10.1] - 2026-11-23

No significant changes.

## [0.10.0] - 2026-11-18

### Changed

- **`AudioRecoveryPolicy` defaults changed.**
  `stallTimeoutSeconds` is now 30 (was 20), `connectionTimeoutSeconds` 20 (was 10) and `recoverOnResourceLoadingTimeout` `true` (was `false`). A missing or invalid `recoverOnResourceLoadingTimeout` in `fromJson` now parses as `true`.

### Fixed

- **`Locator.toTextLocator()` threw `type 'List<dynamic>' is not a subtype of type 'List<String>'` for locators without a CSS id selector.**
  This crashed the reader's orientation-change workaround on audio and media-overlay locators. The empty fragment list is now typed.

## [0.9.1] - 2026-11-09

No significant changes.

## [0.9.0] - 2026-11-04

### Added

- **New `InternalLinkEvent` model.**
  Carries the position before an internal-link jump (`from`) and the followed link (`target`). Delivered by `ReadiumReaderWidget.onInternalLinkActivated` in `flutter_readium`.

## [0.8.0] - 2026-10-27

### Fixed

- **`isAudioBook` no longer reports text-only Guided Navigation as audio.**
  Publications from Readium's publication server were flagged as audiobooks because the server links a text-only Guided Navigation document to every publication. `containsGuidedNavigation` now also requires audio files in the manifest.

## [0.7.0] - 2026-10-19

### Added

- **`FlutterReadiumPlatform` now exposes `setDefaultPDFPreferences()` and `defaultPDFPreferences`.**

  Platform implementations can use these preferences when creating a PDF reader. Calling `setPDFPreferences()` also updates the stored defaults.

## [0.6.2] - 2026-10-13

### Fixed

- **Web could be reported as iOS or Android on mobile browsers.** The browser user agent can influence
  `defaultTargetPlatform`, which sent web code down native platform paths. Runtime platform flags now
  report iOS and Android only for native apps.

### Added

- **Available TTS voices now include Readium Speech metadata across platforms.** Voice enrichment
  previously ran only on Android. Recognized voices now get a friendly `label` everywhere; catalog gender
  fills unspecified gender, and catalog quality fills missing quality. Reported gender and quality are preserved.

## [0.6.1] - 2026-10-06

### Changed

- **`equatable` 3.x is now supported.** The `flutter_readium_platform_interface` constraint was `^2.1.0`, which blocked apps from upgrading. It is now `>=2.1.0 <4.0.0`. Model equality is unchanged: equatable 3 still compares `runtimeType`, and the models never relied on `EquatableMixin`.

## [0.6.0] - 2026-09-22

## [0.5.0] - 2026-09-17

## [0.4.4] - 2026-09-08

### Added

- `AudioRecoveryPolicy.recoverOnResourceLoadingTimeout` lets applications opt into rebuilding the
  audio navigator after a suspected resource-loading timeout. It defaults to `false`.

## [0.4.3] - 2026-09-01

## [0.4.2] - 2026-08-28

### Added

- `Publication.resolveLocator(Locator)` — resolves a stored locator whose href has
  left the reading order after a publication was re-issued with different resource
  granularity. Prefers the segmentation-independent `totalProgression` mapped onto
  `Link.duration`, falls back to a bounds-safe `position` lookup, and returns `null`
  rather than guessing. Drops the stale `cssSelector`/`fragments` and updates `type`.

## [0.4.1] - 2026-08-27

### Added

- `ReadiumExternalPlaybackCommand` and `onExternalPlaybackCommand` in the shared
  platform interface for distinguishing system media-control commands from
  ordinary playback state changes.

### Fixed

- **Malformed native events no longer surface as uncaught async errors.**
  `onTextLocatorChanged` and `onTimebasedPlayerStateChanged` threw when a native
  event was `nil` or failed to parse. Later events still arrived, but each bad
  one raised an unhandled error, and a subscriber using `cancelOnError: true`
  lost its subscription. Such events are now logged and dropped.
- `Locator.fromJsonString`, `TextSearchResult.fromJsonString`, and the new
  `ReadiumTimebasedState.fromJsonString` no longer throw a `TypeError` on
  well-formed but wrong-shaped JSON (a top-level array, say).

## [0.4.0] - 2026-08-17

### Added

- `ReaderFontFamily`, `ReaderFontFace`, and `ReaderFontStyle` models for declaring
  app-supplied static reader fonts on `ReadiumReaderWidget`.

## [0.3.3] - 2026-08-04

Bundle built javascript helpers, previously accidentally skipped by release pipeline.

## [0.3.1] - 2026-07-24

No changes — version bumped to stay in lockstep with `flutter_readium`.

## [0.3.0] - 2026-07-13

### Added

- `ReadiumErrorCode` — typed, cross-platform error-code enum, exposed as
  `ReadiumError.codeEnum`, with `isFatal`, `isInformational`, and `category`
  getters. `ReadiumError` also adds typed `href`, `attempt`, `maxAttempts`,
  and `httpStatus` getters. Vocabulary documented in
  [`docs/api-reference/error-codes.md`](../docs/api-reference/error-codes.md).
- `AudioRecoveryPolicy` — configures the automatic audio-stream recovery loop
  (retry attempts, backoff, stall timeout, and connection timeout); apply via
  `FlutterReadium().setAudioRecoveryPolicy(policy)`. Defaults reproduce prior
  recovery behaviour. Fields and semantics:
  [`docs/api-reference/error-codes.md#audiorecoverypolicy`](../docs/api-reference/error-codes.md#audiorecoverypolicy).

### Changed

- **Breaking**: awaited platform failures now surface a single `ReadiumException`
  shape that wraps `ReadiumError`. The opening-specific Dart exception API
  (`OpeningReadiumException`, `OpeningReadiumExceptionType`,
  `PublicationNotSetReadiumException`, and `OfflineReadiumException`) has been
  removed; catch `ReadiumException` and handle failures via `e.code` /
  `e.codeEnum`.
- **Breaking**: `ReadiumError` is now a value type rather than a Dart `Error`;
  native `stackTrace` is removed. Its freeform `data` payload is replaced by
  an unmodifiable structured `details` map.

## [0.2.1] - 2026-07-09

### Fixed

- `Properties.toJson()` emitted the `orientation`, `layout`, `overflow` and `spread`
  presentation hints as raw enum instances instead of their string names, so
  `jsonEncode`-ing a serialized `Publication` threw for fixed-layout (FXL) resources
  (e.g. `Converting object to an encodable object failed: Instance of 'EpubLayout'`).
  They now serialize as strings and round-trip through `fromJson`.

## [0.2.0] - 2026-07-02

### Added

- `ImageTapEvent` — model for an EPUB image tap, carrying the publication-relative
  `href`, optional `caption` / `alt`, an on-screen `rect` (`dart:ui` `Rect`), and
  natural `pixelWidth` / `pixelHeight`, with hand-written `toJson` / `fromJson`.
- `getResourceUrl(String href)` — resolves any publication resource (e.g. an image
  link from `ImageTapEvent.href`) to a loadable URL over the method channel: a
  native-cached `file://` URL on iOS/Android, or the served resource URL on Web.
  Throws `PlatformException` when the resource is missing or unreadable. On Web,
  loading the resolved URL as an image requires the server to send
  `Access-Control-Allow-Origin` — a CanvasKit/browser constraint, not fixable
  client-side.
- `Publication.conformsToReadiumDivina` — convenience getter mirroring the existing
  `conformsToReadiumPDF/Ebook/Audiobook` helpers; returns `true` for CBZ comics and other
  image-based publications whose `metadata.conformsTo` includes the DiViNa profile URI.
- `TTSPreferences.pageBreakBehavior` (`PageBreakBehavior?`) — controls how EPUB page-break
  elements are handled during TTS playback. Values: `readAsIs` (default — raw label spoken as-is),
  `prefixLabel` (label rewritten with a localized prefix, e.g. "Page 42"), `skip` (element
  filtered out entirely).

### Changed

- `Publication.containsGuidedNavigation` — and therefore `isAudioBook` — now also returns
  `true` for DiViNa comics that carry a guided-navigation document, not only EPUBs. Guided
  navigation is profile-agnostic; this lets DiViNa narrated comics drive the audio /
  media-overlay path the same way narrated EPUBs do.
- `EPUBPreferences.fontSize` is now clamped to Readium's supported ratio range
  `[0.1, 5.0]` on serialization, logging a warning when an out-of-range value is passed.

## [0.1.1] - 2026-06-26

### Fixed

- `EpubColumnCount` now serializes to Readium's canonical values (`auto`/`1`/`2`) instead of
  `auto`/`one`/`two`, fixing column count not being applied natively. `fromJson` still accepts
  the legacy `one`/`two` strings.

## [0.1.0] - 2026-06-20

### Added

- `ReadiumTimebasedState.totalProgressDuration` — nullable `Duration` for the
  publication-level playback offset derived from
  `currentLocator.locations.totalProgression * publicationDuration`.
- `ReadiumTimebasedState.totalDuration` — nullable `Duration` for the total
  publication duration (sum of all reading-order link durations); `null` when any
  reading-order link is missing a duration.
- `PDFSpread` — enum (`auto` / `never` / `always`) for synthetic dual-page spread on
  PDF publications. iOS only; Android `PdfiumPreferences` does not expose spread.
- `PDFPreferences` — three new iOS-only fields: `offsetFirstPage: bool?`,
  `spread: PDFSpread?`, and `visibleScrollbar: bool?`, with matching `toJson` /
  `fromJson` / `copyWith` / `props` wiring. Ignored on Android and web.
- `MediaType.readiumNarration` — `application/vnd.readium.narration+json`, the
  per-item Sync Narration media-overlay format used by the Readium ts-toolkit (web).
- `TaggedReadiumLog` — `ReadiumLog.tag('Name')` factory creating child loggers named
  `flutter_readium.<Name>`, surfacing the source / area in log records.
- `EPUBPreferences.preventMOColumnBreaks` (`bool`, default `true`) — when `true`,
  prevents paragraph elements from splitting across CSS columns during media-overlay
  playback, keeping audio and visible text in sync on paginated iOS layouts. Set to
  `false` to opt out and preserve the EPUB's original column layout. Has no effect
  outside of media-overlay mode.

### Changed

- `FlutterReadiumPlatform.currentReaderWidget` and `defaultPreferences` are now
  read-only getters for consumers, with `@protected` setters — the active reader widget
  registers itself rather than being assigned directly. Use `setDefaultPreferences` to
  update default preferences.

## [0.0.1] - 2026-06-01

### Added

- `PDFPreferences` — model for PDF reader display preferences (`layout: PDFLayout?`,
  `readingProgression: PDFReadingProgression?`, `pageSpacing: double?`, `fit: PDFFit?`) with
  `toJson` / `fromJson` and `copyWith`.
- `PDFLayout` — enum (`paginated` / `scrollVertical` / `scrollHorizontal`) used by
  `PDFPreferences`. Unifies iOS's `scroll` + `scrollAxis` and Android's `scrollAxis` into a
  single cross-platform setting.
- `PDFReadingProgression` — enum (`ltr` / `rtl`) used by `PDFPreferences`.
- `PDFFit` — enum (`auto` / `page` / `width`) controlling how PDF pages are fitted in the
  viewport.
- `setPDFPreferences(PDFPreferences)` — new method on the platform interface and
  `MethodChannelFlutterReadium`; routes through the existing `setPreferences` method-channel
  call, dispatched by format on the native side.
- `FlutterReadiumPlatform` — abstract platform interface class that all platform implementations
  must extend.
- `MethodChannelFlutterReadium` — default `MethodChannel` / `EventChannel` implementation of the
  platform interface, used by the native plugins.
- **Model classes** (all JSON-serialisable via hand-written `toJson` / `fromJson`):
  - `Publication` — top-level publication container with metadata, reading order, resources,
    table of contents, and page list.
  - `Metadata` — publication metadata including title, authors, language, subject, and
    `numberOfPages`.
  - `Locator` — position identifier within a resource, containing `href`, `type`, `title`,
    `text`, `locations` (progression, position, CSS selector, fragments), and `timestamp`.
  - `Link` — hyperlink to a resource within or outside the publication.
  - `LocalizedString` — internationalised string map keyed by BCP 47 language tags.
  - `EPUBPreferences` — reader display preferences (font, scroll mode, CSS overrides).
  - `AudioPreferences` — audio playback preferences (speed, pitch).
  - `TTSPreferences` — TTS preferences (voice, speed, pitch, language).
  - `ReaderDecoration` — decoration applied to a range within the visual reader.
  - `ReaderDecorationStyle` — style (colour, opacity, border) for a decoration.
  - `ReaderTTSVoice` — TTS voice descriptor with identifier, language, and quality metadata.
  - `ReadiumReaderStatus` — enum of reader lifecycle states (idle, loading, ready, error).
  - `ReadiumTimebasedState` — timebased navigator playback state including current `Locator`,
    `duration`, `currentTime`, `currentBuffered`, and play/pause status.
  - `ReadiumError` — structured error type propagated from native to Dart.
  - `TextSearchResult` — single search hit containing the matching `Locator` and surrounding text.
- **Reader enums**:
  - `DefaultSelectionAction` — system-provided selection menu items (`copy`, `share`, `lookup`,
    `translate`, `selectAll`) that callers can allow or filter out via
    `ReadiumReaderWidget.allowedDefaultActions`.
  - `DecorationStyle` — built-in decoration styles (`highlight`, `underline`) used when
    constructing a `ReaderDecorationStyle`.
  - `LogLevel` — log verbosity (`none`, `error`, `warn`, `info`, `debug`) passed to
    `setLogLevel`.
- **Page information** — `Locations.page` / `Locations.totalPages` extension getters expose the
  current page and total page count parsed from locator fragments.
- `ReadiumReaderWidgetInterface` — abstract interface that platform-specific reader widget
  implementations extend; consumed by `FlutterReadiumPlatform.currentReaderWidget`.
- `ReadiumException` — Dart exception wrapping a `ReadiumError`.
- `ReaderTTSVoiceUtils` — utility to load and query the bundled Readium voice-data JSON.
