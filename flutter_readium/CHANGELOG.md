# Changelog

All notable changes to `flutter_readium` are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

<!-- towncrier release notes start -->

## [0.11.0] - 2026-12-21

### Changed (breaking)

- **Android: `minSdkVersion` is now 25 (Android 7.1).**
  Android 7.0 offers only the P-256 curve in TLS handshakes, which hosts with hardened TLS settings now refuse, so remote publications fail to stream. Raise `minSdk` in your app's `android/app/build.gradle(.kts)` to 25.
- **Web: `audioEnable()` no longer starts playback.**
  On web it always started playing, so an app that opened a book paused (after a page reload, say) still played sound. It now only prepares audio at the start locator, as on iOS and Android. If your web app relied on `audioEnable()` to start playback, call `play()` after it.

### Added

- **Margin marker decorations.**
  `DecorationStyle.marginMarker` shows a text label or a built-in icon (bookmark, note or star) in the margin, level with the first line of a locator, on iOS, Android and web.
  By default a marker sits a small gap from the text column; `anchor: MarginAnchor.page` puts it at the page edge instead. Use it for printed page numbers or bookmarked highlights. See the [margin markers guide](https://github.com/Notalib/flutter_readium/blob/main/docs/guides/margin-markers.md).
- **Narration locators now include the current physical page on Android and iOS.**
  Audio locators from synchronized narration carry `physicalPage` in their locations: the label
  of the latest `pageList` entry at or before the narrated text, e.g. `"42"` or `"iv"`. Read it
  with `locator.locations?.physicalPage`. It is absent when the publication has no page list.
- **Room for margin markers at any font size.**
  At large font sizes a margin marker could overlap the text, because the page margin does not grow with the font.
  The opt-in `EPUBPreferences.makeSpaceForMarginDecoration` widens the side margins with the font size so markers fit, on iOS, Android and web. See the [margin markers guide](https://github.com/Notalib/flutter_readium/blob/main/docs/guides/margin-markers.md#margin-width).
- **Web: `openPublicationFromBytes` opens picked zip archives.**
  The archive is unpacked into browser storage and served by the plugin's `readiumZipServiceWorker.js`, so audio, FXL frames and resources work as with a served publication. Image-only CBZs get a manifest generated automatically. The archive is deleted when the publication closes or another one opens, so its URL cannot be reopened.
  Serve the worker in the app's base directory and add a `web/flutter_bootstrap.js` that loads Flutter without its own service worker; see the [setup](https://github.com/Notalib/flutter_readium/blob/main/docs/getting-started/installation.md#zipped-publications-optional).
- **Web: `ttsGetAvailableVoices` marks the voice read-aloud uses when the app has chosen none.**
  For each language, the voice the plugin picks by default now has `active: true`, so apps can show it in their voice picker instead of an empty field.
  Android keeps `active` for the app's chosen voice, and iOS does not set it. See [ADR 0003](https://github.com/Notalib/flutter_readium/blob/main/docs/adr/0003-tts-default-voice.md).
- **`Locator.locations.progressionEnd` reports where the visible part of the resource ends.**
  `progression` only marks the top of the viewport, so it cannot tell whether the end of a chapter is on screen. The new value (0–1, the bottom edge in scroll mode, the last visible column when paginated) reaches 1 once the resource end is visible. Emitted on iOS, Android and web.
- **iOS, Android: TTS can play audio from your own voice engine.**
  `ttsSetExternalEngine` takes a function that turns each utterance into an audio file, so apps can use on-device neural voices or a cloud TTS API instead of the platform voices.
  Readium keeps splitting, highlighting and navigation. See [Custom TTS Engine](https://github.com/Notalib/flutter_readium/blob/main/docs/guides/custom-tts-engine.md).
- **iOS: apps can keep the microphone available while a book plays.**
  Playback used an output-only audio session and deactivated it when a book closed, which cut off wake-word detection and voice commands.
  Call `setAudioSessionConfig(const AudioSessionConfig(keepMicrophoneAvailable: true))` before enabling playback. See [Microphone during playback](https://github.com/Notalib/flutter_readium/blob/main/docs/guides/microphone-during-playback.md).

### Changed

- **Web: TTS no longer emits `onTextLocatorChanged`.**
  Read-aloud sent a text locator for every spoken paragraph, on top of the visual reader's own, so with synchronization off the text locator moved while the page stayed put. As on iOS and Android, track TTS progress from `onTimebasedPlayerStateChanged`; `onTextLocatorChanged` follows the visual reader only.

### Fixed

- **iOS: tapping an image in an EPUB did not turn the page or toggle the controls when `onImageTapped` was not set.**
  The image-tap handler consumed every image tap, so a full-page image such as a cover stopped reacting to taps. Image taps now take priority over page turns only when the widget has an `onImageTapped` callback. ([#351](https://github.com/Notalib/flutter_readium/issues/351))
- **Android PDF navigation no longer hangs when the reader closes during startup.**
  Pending navigation and preference updates stop waiting when the reader closes.
  `goToLocator` returns `false` if the reader closes before the jump.
- **Android now reports rejected EPUB, PDF and comic navigation requests.**
  `goToLocator` could return `true` even when the visual navigator rejected a jump.
  It now returns `false` in that case.
- **Android, iOS: fix restoring and seeking in narrated books.**
  Books with multiple audio tracks for the same text resource could play the wrong
  track after restoring a position or seeking to a text anchor. Unambiguous anchors
  now identify the track, preserving any saved audio time.
- **Android: `goToLocator` returns `false` when synchronized narration has no audio for the target.**
  It previously always returned `true`, even when the target text anchor had no narration audio
  and playback stayed where it was. It also returns `false` when no publication is open. Other
  failed jumps can still return `true` (#370).
- **Android: an audiobook locator could lack progression and `tocHref` after a chapter skip while paused.**
  After `goToLocator` (for example `skipToNextTOC`) on a paused audiobook, the timebased state kept the requested locator as given: a ToC-built one has only `t=`, so `progression`, `totalProgression` and `tocHref` were missing until playback resumed.
  The state now gets the player's locator at the landed position, as on iOS. A seek that does not land no longer replaces the current locator.
- **Android: decorations without a `tint` were dropped.**
  `applyDecorations` threw while parsing a decoration style with no `tint`, so the decoration never rendered, although `tint` is optional in the Dart model.
  The tint is now read as optional.
- **Android: tapping an image near the page edge opened the image and turned the page at the same time.**
  The tap was reported to `onImageTapped` but still reached the page-turn and controls handling. When `onImageTapped` is set, an image tap now only calls the callback, as on iOS.
  An image inside a link now only follows the link and no longer calls `onImageTapped`.
- **DRM-protected publications that can't be unlocked now fail to open instead of crashing the reader.**
  On iOS, opening an EPUB or PDF reader for an LCP- or Adobe-protected publication crashed the app; on Android the reader opened but could not decrypt the content. `openPublication` now throws a `ReadiumException` with `ReadiumErrorCode.forbidden` on both platforms.
- **Web: EPUB `goToProgression()` now stays in the current resource.**
  It treated the value as a fraction of the whole publication, so a chapter timeline at 10% could jump to an earlier chapter. It now goes to that progression in the current resource, as on iOS and Android. Comics and fixed-layout EPUBs keep spanning the publication's pages.
- **Web: EPUB text locators now carry the chapter title.**
  `onTextLocatorChanged` locators had no `title`, because the positions list they come from has none. They now take it from the table of contents entry, as on iOS and Android, and TTS player states do the same.
- **Web: Space and arrow keys typed into the app turned the reader's page.**
  The reader listened for keys on the whole page, so keys typed into text fields, or keys the app had already handled, also turned the page. It now ignores those, and stops listening when the reader closes.
- **Web: Space or an arrow key pressed with Shift, Ctrl, Alt or Meta turned the page.**
  The reader now ignores keys pressed with a modifier, matching iOS and Android.
- **Web: TTS player states now carry the reading position.**
  During read-aloud, `onTimebasedPlayerStateChanged` locators had no `position`, `progression`, `totalProgression` or `title`, and paused, ended and failure states also lacked `tocHref`, so an app could not show the chapter or progress, or skip chapters.
  They now carry all of these, as on iOS and Android. `progression` is the spoken element's index over the resource's element count, as on Android.
- **Web: TTS skip-back at a chapter's first paragraph now goes to the previous chapter.**
  It jumped to the last paragraph of the same chapter instead, because upstream's content iterator wraps a negative index to the end of the resource.
- **Web: TTS word boundaries highlighted the text block instead of the spoken word.**
  A word boundary resolved to its whole segment, so a single-segment paragraph got no range decoration and spotlight showed nothing. The range decoration now marks each spoken word, also at fast rates and when the engine reports no word length.
- **Web: `totalProgression` no longer runs ahead within long chapters.**
  In a chapter spanning several positions, EPUB text locators reported up to almost one position too far, then jumped at each position boundary, because the chapter's progression was added to the current position.
  It is now interpolated over the chapter's positions, so it stays inside the reported `position`.
- **Web: audiobook locators after a jump now carry `title`, `tocHref`, `progression` and a `t=` time, like on iOS and Android.**
  After a jump to a locator, such as a ToC jump, a chapter skip or a restored position, the audio locator kept the caller's fields, so it could lack a title, progression and time, and `tocHref` was never set. Apps that validate bookmarks dropped them. The same applied to a jump while the audiobook was stopped.
  The title and `tocHref` now come from the ToC entry playing at the current time, or the file's ToC entry, falling back to the track title. Missing time fields are filled from playback.
- **Web: narration resumes from the right audio file when several files narrate one chapter.**
  When those files restart their clocks, a saved position could resume in whichever file first had the saved time. As on Android and iOS, the saved text anchor now picks the file when it is in exactly one, and playback resumes at the saved time.
  Bookmarks saved on Android, which keep the anchor only in `cssSelector`, now also resume at their anchor on web.
- **Web: read-aloud no longer races to the end of the book when the browser speech engine is stuck.**
  A stuck Chrome `speechSynthesis` ends every utterance instantly without starting it, and the navigator advanced on each one.
  It now re-speaks once and then reports `failure` instead of advancing.
- **iOS and Android: a locator lost its title when the matching table-of-contents entry had no title.**
  The plugin overwrote the locator's title with the entry's missing title, so the title the toolkit had set came out empty. It now keeps the existing title, including for media-overlay (sync narration) text locators.
  On iOS those overlay locators now also start from the reading-order title, as on Android, and Android overlay locators report no title as `null` instead of an empty string.
- **iOS: TTS could stay silent while its state still said `playing`, after music or other audio from another app.**
  TTS now pauses when a call, Siri or another app takes the audio, and reports `paused`.
  When the system asks it to resume, it restarts the interrupted sentence.
- **iOS: an unparsable locator passed to `go` on a PDF reader no longer crashes the app.**
  The PDF reader force-unwrapped the parsed locator. It now logs a warning and returns without navigating, as the EPUB reader already did.
- **iOS: every `ttsEnable` left the previous TTS session in memory.**
  The speech synthesizer and the lock-screen controls kept it alive. Sessions are now freed when they end.
- **iOS: lock-screen and headset buttons could misbehave during TTS.**
  Play/pause on paused TTS started over from where the session began, and after several `play()` calls one press ran several times.
  It now continues from the paused sentence, and each press runs once.
- **iOS: lock-screen and headset buttons ran several times after `audioSetPreferences`.**
  Each call added another set of remote-command handlers, so one press seeked several times or toggled play/pause back. Each press now runs once, and a closed session removes its handlers.
- **iOS: one invalid decoration dropped its whole group.**
  A decoration that failed to parse made the call fail with a `JSON mapping error`, so none of the group was shown. iOS now skips and logs that decoration and applies the rest, matching Android and web.
- **iOS: scroll mode no longer reports `currentPage`/`totalPages`.**
  A typo in the scroll-mode check made the helper compute column-based page counts while scrolling. They are now left out in scroll mode.

## [0.10.2] - 2026-11-30

### Changed

- **Web: `ttsEnable` no longer starts reading.**
  It now only prepares TTS, as on iOS and Android. Call `play(null)` after it to start, as the TTS guide already shows; apps that did so started TTS twice per press on web.
- **Web: a fatal audio error for a track that is broken in the publication now carries `details.reason`.**
  `reason` is `missing` (404/410), `empty` (416, or an empty body) or `undecodable` (a decode error on a track the server serves as audio), so an app can report the content defect, for example to Sentry.
  An empty 2xx body, previously retried until recovery gave up, now fails at once as `AudioStreamError`. A 5xx or unreachable server is still retried.

### Fixed

- **Android: applying decorations while a page loads could crash the app.**
  Calling `applyDecorations` for a new group, or clearing a group, while a page was loading could crash with a `ConcurrentModificationException`, because the page-load re-apply was still iterating the decoration groups.
  That re-apply now skips groups cleared while it was running, so it no longer brings back decorations that were just removed.
- **Android: opening a publication from a file path containing spaces no longer fails with `notFound`.**
  Plain file paths were turned into `file://` URLs without percent-encoding. They are now encoded.
- **Web: EPUB chapters open and turn pages in Safari when the publication declares XHTML chapters as `text/html`.**
  Such chapters without a DOCTYPE rendered in quirks mode, where Safari returned a null `document.scrollingElement`: pagination threw `TypeError`s, and pages and comic panels did not move. Chapters now get an HTML5 DOCTYPE before rendering, and a guard keeps `scrollingElement` non-null.
- **Web: TTS starts at the page the reader is on instead of the start of the book.**
  `ttsEnable` started at the first resource, and `play(null)` restarted from there. TTS now starts at the first paragraph visible in the reader when `play` is called, also on a chapter's last page and when `play` gets the reader's own locator, and `play(null)` resumes at the current utterance. Starting from a TTS locator mid-chapter works too; it used to restart at the top of the chapter.
  Without a chosen voice, TTS now picks an installed voice for the text's language and never a macOS novelty voice such as "Albert". The browser used to read with its default voice, whatever language it spoke.
  The first utterance after a page load no longer stalls for 8 seconds in Chrome.
  `play` after `pause` speaks again; Chrome used to queue the utterance silently.
- **Web: closing a publication stops its audio recovery and silences its late errors.**
  A retry, probe or timeout from a closed audio publication no longer emits an error after another publication opens.
  An audio publication still loading when it is closed now resolves quietly instead of failing the next open.
  Closing it no longer clears the next publication's system media controls.
  A slow error check for a track the user has already left no longer stops the track now playing.
- **Web: narrated Nota comics zoom and pan to the narrated panel again.**
  The comic overlay stayed on the full page during playback, because web never told it that narration had started. It now does so on each cue, as iOS and Android do, and returns to the full page when narration stops. A blue text highlight no longer covers the comic page when playback starts on it.
- **Web: synchronised narration keeps moving the text after switching books.**
  Opening a media-overlay book after another book could throw "Trying to use frame window when it doesn't exist", and the text stopped following the audio.
  A reader view that finished loading after a newer view replaced it could become the active reader, or close the newer book if it failed; it is now discarded.
  Frames that are already gone are skipped.
- **Web: the reader view reopens after a remount while TTS is reading.** Remounting the reader (for example on a layout change) threw "Trying to use frame window when it doesn't exist" and the plugin forgot the open publication, so every later mount failed with "openPublication must resolve before the reader view mounts". A failed open now also keeps the publication, so the next mount can retry.
- **iOS: opening a publication from a `file://` URL string no longer fails.**
  Only `http` strings were treated as URLs, so a `file://` URL was taken for a plain path and mangled. Any string with a URL scheme is now used as a URL, as on Android.

## [0.10.1] - 2026-11-23

### Fixed

- **Android: decorations without a `tint` were dropped.**
  `applyDecorations` threw while parsing a decoration style with no `tint`, so the decoration never rendered, although `tint` is optional in the Dart model.
  The tint is now read as optional.
- **Web: narrated EPUB locators lost the audio time.**
  The combined media-overlay locator kept only the text fragment and dropped the audio `t=` fragment, so bookmarks in narrated EPUBs saved position 00:00:00. It now carries both, as on iOS.

## [0.10.0] - 2026-11-18

### Added

- **Web now reports taps on decorations through `onDecorationInteraction`.**
  Taps on decorations applied with `applyDecorations` (highlight, underline and spotlight) fire the callback with the decoration id, group and locator, as on iOS and Android.
  TTS and media-overlay highlights are not tappable.
- **Web now shows custom selection actions in a floating toolbar.**
  `ReadiumReaderWidget.selectionActions` was ignored on web. A toolbar now appears next to the selected text, and tapping a button fires `onSelectionAction`.
  `allowedDefaultActions` stays unsupported on web, because the browser's own selection menu cannot be customised.
- **`ReadiumReaderWidget.allowScreenReaderNavigation` exposes e-book text to screen readers.**
  The content was always hidden from VoiceOver/TalkBack, so braille displays could not show it. Pass `true` to make it reachable; the default `false` keeps today's behaviour. It is read at view creation, so change the widget `key` to apply a new value.

### Changed

- **Audio recovery waits longer and recovers from a loading timeout by default.**
  `AudioRecoveryPolicy` now defaults to `stallTimeoutSeconds: 30` (was 20), `connectionTimeoutSeconds: 20` (was 10) and `recoverOnResourceLoadingTimeout: true` (was `false`), on iOS, Android and web.
  A chapter that has not started playing after 30 seconds now rebuilds the player instead of only reporting `loading`. Pass `recoverOnResourceLoadingTimeout: false` to `setAudioRecoveryPolicy` to keep the old behaviour.
- **Web: updated the Readium ts-toolkit to navigator 2.15.0, which changes how some decorations are drawn.**
  Underline decorations now sit just below the text line instead of inside it. A decoration moved to another resource of a spread is also removed from the old one.
- **iOS: Swift Package Manager is now the recommended install path.**
  Apps on Flutter's default Swift Package Manager setup need no `Podfile` changes, and the example app now builds this way. CocoaPods still works through the podspec, but its trunk becomes read-only in December 2026. See the [installation guide](https://github.com/Notalib/flutter_readium/blob/main/docs/getting-started/installation.md#cocoapods) for the CocoaPods lines.
- **iOS: updated swift-toolkit to 3.11.1.**
  Reflowable EPUBs now use the correct column layout on the unfolded iPhone Duo in landscape (Readium CSS 1.1.2 port). The LCP changes in this release do not apply here, because the plugin does not link ReadiumLCP.

### Fixed

- **Android: highlights and underlines could vanish after a chapter change or after resuming the app.**
  Clearing decorations on a resource change could run after they were re-applied for the new page, and wiped them until the next page load. The clear is removed, because the toolkit already scopes decorations per resource. ([#256](https://github.com/Notalib/flutter_readium/issues/256))
- **Android and iOS: `onTextLocatorChanged` could report the previous EPUB position as the latest one after a jump.**
  Each page change emits only after a JavaScript page-info lookup, and a slow lookup for the old page could finish after the new page had been reported. A `goToLocator` right after opening a book at a saved position could then end with the saved position. Results from a superseded page change are now dropped.
- **Android: a decoration that keeps its id but moves to another chapter (e.g. the TTS highlight) stayed visible in the old chapter.**
  The toolkit diffs decorations by id and only updates the new chapter, so the old chapter's highlight was never removed and showed up stale when navigating back. The plugin now clears the group first when an id changes chapter.
- **Android: closing the reader while the host activity was destroyed threw `IllegalStateException` from the navigator's `dispose()`.**
  Flutter disposes platform views inside `FragmentManager.dispatchDestroy`, so removing the navigator fragment failed with "FragmentManager is already executing transactions" or "FragmentManager has been destroyed". Dispose now skips the removal when the fragment is already detached or its manager is destroyed, and allows state loss otherwise.
- **Android: leaving the app while a publication was opening crashed with "Can not perform this action after onSaveInstanceState".**
  Navigators attach their fragment once the publication has loaded, which can be after the activity has saved its state. The attach now allows state loss and is skipped when the fragment manager is destroyed. The reader widget removes a restored navigator fragment and attaches a new one, so nothing is lost.
- **Android: panning a zoomed comic page turned the page in minified release builds.**
  The pan-lock looked up PhotoView classes by name, and R8 renamed them, so the lock silently switched itself off.
  The plugin now calls PhotoView directly, so the lock works with or without minification and needs no keep rules.
- **Reopening a book while the previous reader is still closing no longer crashes or leaves the reader unresponsive.**
  When a new `ReadiumReaderWidget` mounted before the old one was disposed, Android crashed with `Can't change container ID of fragment`, and on Android and iOS `goForward`, preferences and decorations stopped reaching the new reader. The newest reader now owns the navigator, and an older reader's dispose leaves it alone.
- **Underline decorations on web now draw an underline instead of a filled box.**
  Underline-style decorations, including the default TTS range style, covered the text with a solid box in the tint colour.
  They now use Readium's native underline style.
- **Web highlights created from a selection now land on the selected occurrence.**
  When the selected text appeared more than once in a chapter, the highlight could attach to the first match.
  The selection locator now carries the surrounding text, so the right occurrence is found.
- **Web: reader helpers and custom fonts now load in builds made with `--web-content-hash`.**
  Flutter 3.50's `flutter build web --web-content-hash` renames every asset file, so the EPUB helper scripts and `ReaderFontFamily` fonts, which were fetched by their unhashed paths, returned 404. Their URLs now come from Flutter's asset manager and work with or without the flag.
- **iOS: a network read error during audio playback no longer reloads the whole track at once.**
  The navigator was rebuilt on every retryable read error, which discarded the buffered audio and could leave playback silent in the background while the reload hung. The item is now left in place while it still plays or a stall check is watching it, and is rebuilt only if it fails or does not resume within `stallTimeoutSeconds`.
- **iOS: audiobook playback no longer stops in the background when the next track loads slowly.**
  iOS suspended the app a few seconds after a track ended if the next one had not started, which a slow network made likely. The plugin now holds a background task across the gap (about 30 seconds, set by iOS).
  A stalled player now resumes the same item once it has buffered instead of rebuilding the player, and a read error that arrives while paused no longer starts playback.
  Lock-screen info and controls are now set up when playback starts through `resume()` as well.
  The player now also waits and resumes by itself after a buffer underrun, and `resume()` after a playback failure rebuilds the player instead of doing nothing.
- **iOS: creating the reader widget while no publication was open crashed the app (`EXC_BREAKPOINT` in the platform view factory).**
  The factory now logs, emits the `error` reader status and shows an empty view. A malformed initial locator for a PDF now opens at the start instead of crashing.

## [0.9.1] - 2026-11-09

### Fixed

- **Spotlight dimmed text was invisible on dark themes.**
  The surrounding text was dimmed with a fixed black at 22% opacity, which disappears on a dark background. The dim now uses the theme text colour at 50% opacity.
- **Android: opening a publication from an `https://` URL failed with an invalid-URL error.**
  The absolute-scheme check used `Regex.matches`, which requires the whole string to match the `scheme://` prefix pattern, so every real URL failed it and got a bogus `file://` prepended. The check is now a prefix match.
- **iOS: background playback survives automatic chapter changes on slow connections.**
  With the app in the background, the brief pause inside an automatic track change made the shared Readium `AudioSession` release the `AVAudioSession`. Playback usually carried on regardless, but when the next track was slow to start iOS could suspend the app in the gap and the book stopped. Audio navigators now run through a session wrapper that keeps the session active while a pause is automatic (chapter change, stall, recovery); a pause the user asks for and closing the publication still release it.
- **iOS: a stalled stream now recovers instead of staying paused.**
  The player runs without automatic stall waiting, so a buffer underrun left it paused for good. The navigator now observes `AVPlayerItemPlaybackStalled` and, if playback has not moved on after a short grace period, runs the existing network recovery (rebuild at the current offset, `AudioStreamNetworkError` if the connection does not return).
- **Android: app assets passed to `setCssInjections`/`setJavaScriptInjections` never loaded in EPUBs.**
  The `<link>`/`<script>` tags were injected, but the navigator only served the plugin's own assets and font faces, so the WebView received a "not found" page instead. Injected app assets are now served as well. An injected asset or font face missing from the app bundle is now skipped with a warning instead of crashing the app.
- **Web: embedding the reader in a larger page disabled the page's scrolling.**
  The plugin's bundled stylesheet set `overflow: hidden` on `html` and `body` and restyled the host page's `body`, tables and fonts. It now only styles the reader's own elements. Full-page Flutter apps are unaffected, as Flutter sets these itself.
- **Web: the reader ignored the height of the element it was embedded in.**
  Its wrapper was forced to the viewport height minus 96px, so a reader in a shorter or taller column overflowed or left a gap. It now takes the size Flutter gives it. A full-screen reader is about 40px taller than before.

## [0.9.0] - 2026-11-04

### Added

- **New `onInternalLinkActivated` callback on `ReadiumReaderWidget`.**
  Fires when an EPUB follows an internal link (end-note, index entry, cross-reference), with the position before the jump in `event.from` and the link in `event.target`, so apps can offer "Return to previous position". Notify-only: the link is always followed. Android and iOS only.
- Android: `loadPublication`/`openPublication` now accept URLs with any absolute scheme. Previously any string not starting with `http` or `file` was blindly prefixed with `file://`, which corrupted Storage Access Framework `content://` URIs handed out by a file picker. Such URLs are now passed through untouched and resolved by Readium's `AssetRetriever` (which reads `content://` through its `contentResolver`). Plain local file paths keep working as before.

### Changed

- **Web: Readium ts-toolkit upgraded to navigator 2.13.2 / shared 2.8.0.**
  Decorations drawn as overlays now follow the text when the reader scrolls instead of staying where they were drawn, and decorations no longer render hidden behind the page content in some layouts.
  EPUB navigation no longer hangs after the page was hidden mid-navigation, and swiping to the next chapter of a reflowable EPUB no longer opens it at the previous chapter's progression.

### Removed

- **macOS: removed the no-op desktop stub, so pub.dev no longer lists macOS as supported.**
  The stub answered every call with "not implemented", because the Readium swift-toolkit is iOS-only.
  Host apps that also target macOS still build, and reader calls there throw `MissingPluginException` as before.
  Mac users can run the iOS build via "Designed for iPad". ([#246](https://github.com/Notalib/flutter_readium/issues/246))

### Fixed

- **EPUB (Android, iOS): tapping the reader now hides or toggles the controls consistently with the native tap zones.**
  An edge tap turns the page and hides the controls, a center tap toggles them once without turning a page, and in scroll mode a tap that content ignores toggles them. Swipe behavior is unchanged. ([#281](https://github.com/Notalib/flutter_readium/issues/281))
- **`ReadiumReaderWidget` callbacks now follow rebuilds, and `onExternalLinkActivated` fires on every platform.**
  On iOS and Android, callbacks from a rebuilt widget were ignored; the first ones kept being called.
  `onExternalLinkActivated` was never delivered to the app on any platform.
  On web, passing it now replaces the built-in confirm dialog and new tab. ([#298](https://github.com/Notalib/flutter_readium/issues/298))
- **Correct the current section in publications with nested tables of contents.**
  Playback could keep reporting a previous subsection after entering another section when its section wrapper was absent from the narration cues. Section boundaries now update the reported entry and the next/previous navigation lookup consistently on iOS, Android, and web.
- **Web: EPUBs failed to open in release builds when `fontFamilyDeclarations` was set.**
  The minified bundle resolved the font base URL from the wrong variable, so loading a chapter threw `Invalid URL`. Font faces now resolve against the host page again.
- **Web: `goToLocator` ignored the position inside a chapter.**
  Only the chapter's href reached the navigator, so fragments, progression and text were dropped and the chapter opened at its first page. The full locator is now passed on. A position-less `initialLocator` also keeps its progression and text.
- **Web: custom fonts from `fontFamilyDeclarations` never loaded in EPUBs.**
  The EPUB frame's Content Security Policy only allowed fonts from the publication's own location, so the browser blocked the app's font assets. The app's asset directory is now allowed too.

## [0.8.0] - 2026-10-27

### Changed (breaking)

- **Web: publication loading and reopening now follow the native lifecycle.**
  `loadPublication()` no longer changes the current book. Await `openPublication()` before mounting `ReadiumReaderWidget`; reopening the same URL preserves the existing publication. To reload it, call `closePublication()` first.
- **Android and iOS: streamed Web Publication positions are now chapter-based.**
  `Locator.locations.position` advances per chapter. `Locator.totalProgression` is also chapter-granular on Android but remains continuous on iOS. Local publications are unchanged.

### Fixed

- **Android and iOS: streamed Web Publications open faster.**
  Opening no longer requests every chapter's content length before showing the reader, avoiding delays in large books. Local publications are unchanged. ([#288](https://github.com/Notalib/flutter_readium/issues/288))
- **Android: playback notifications and system media controls are restored.**
  Audiobook and TTS playback could lack notification and lock-screen controls with Media3 1.11, including when resuming after switching books. Media3 is updated to 1.11.1.
- **Android: `loadPublication` with the open book's URL left the reader blank.**
  It closed the open publication. It now reads the open publication's manifest without closing it, as on iOS.
- **Text-only Guided Navigation no longer blocks TTS.**
  A manifest that linked a Guided Navigation document but listed no audio files was treated as narrated, so play tried narration and had nothing to play. Such publications are now treated as text on iOS, Android and web; on web, play reads them with TTS.
- **iOS: closed EPUB and PDF readers are now released correctly.**
  Reader views remained in memory after closing, and reopening a book after a Flutter hot restart could freeze the app.

## [0.7.0] - 2026-10-19

### Changed (breaking)

- **Android PDFs now open in paginated mode by default.**
  Previously, they opened in vertical scroll mode. To preserve that behavior, call `setDefaultPDFPreferences(PDFPreferences(layout: PDFLayout.scrollVertical))` before opening the reader.
- **Android apps now require `compileSdk` 37+, Android Gradle Plugin 9.1.1+, Gradle 9.3.1+, and Kotlin Gradle Plugin 2.3+.**
  The Readium kotlin-toolkit 3.4.0 upgrade raises these build requirements. API 37 requires AGP 9.1.1 or newer, so AGP 8 is no longer supported. Gradle 9.3.1 is the minimum for AGP 9.1.x; newer AGP versions can require a newer wrapper. Update your app's Android configuration before upgrading; see the [installation guide](https://github.com/Notalib/flutter_readium/blob/main/docs/getting-started/installation.md#compile-sdk-and-kotlin-version).

### Added

- **Android now supports page-by-page PDF navigation with `PDFLayout.paginated`.**
  Previously, this setting used horizontal scrolling without snapping to individual pages. It now snaps to one page at a time, matching iOS. ([#265](https://github.com/Notalib/flutter_readium/issues/265))
- **Set the initial PDF layout with `setDefaultPDFPreferences()` on iOS and Android.**
  PDFs can now open with your chosen layout without switching after the reader appears. Calling `setPDFPreferences()` also updates the default for subsequent PDF readers.

### Fixed

- **Android PDFs retain their layout and reading position after returning from the background.**
  Previously, recreating the reader could revert to its initial layout and position. It now uses the current preferences and reading position.
- **Android and web preserve the narration position after a seek to an unknown anchor in the current content file.**
  Unknown anchors now leave playback at its previous position. On Android, these seeks could also prevent `play(null)` from resuming; the last valid playback position is now retained.
- **Android now honors `goToLocator` calls made while the reader is opening.**
  Previously, navigation could be ignored while the reader initialized, leaving it at the initial location. Navigation now waits for the current reader to initialize.
- **Rapid repeated skips no longer interrupt web Sync Narration playback or highlighting.**
  Previously, closely spaced skips could leave playback paused or continuing without position and highlight updates. Playback and highlighting now remain in sync across repeated skips.
- **Sync Narration now navigates to table-of-contents sections that have no audio of their own on iOS, Android, and web.**
  Sections whose child paragraphs contain narration could fail to navigate or report no current chapter. Navigation now finds the narrated content within those sections, including the next narrated passage after a heading without audio.
- **Sync Narration reports the correct chapter when moving between subsections and content files on iOS, Android, and web.**
  Previously, chapter references could disappear or continue to identify the previous file. Narrated passages now retain their section's chapter reference and use the new file's chapter when crossing a file boundary.
- **Web audiobook playback can seek back to a table-of-contents entry at the start of the current audio file.**
  Previously, seeking to the track's beginning left playback at its current position. Playback now returns to the start of the track.

## [0.6.2] - 2026-10-13

### Fixed

- **Web: sync-narration audio had no stream error recovery.**
  A failing media-overlay audio track only gave `TimebasedState.failure`: no `AudioStreamAuthError`, no retries. The recovery was wired for plain audiobooks only. Media-overlay sessions now get the same classification, retries and `play()`-after-failure as audiobooks, as on iOS and Android.
- **iOS: `resume()` after `audioEnable(fromLocator:)` played a media-overlay book from 0:00.**
  The initial locator was mapped before the media overlays loaded. It is now mapped after they load.
- **Web could be reported as iOS or Android on mobile browsers.** The browser user agent can influence
  `defaultTargetPlatform`, which sent web code down native platform paths. Runtime platform flags now
  report iOS and Android only for native apps.
- **Android: Google Play rejected apps under its Photo and Video Permissions policy.**
  The plugin declared `READ_EXTERNAL_STORAGE` without using it, and Play counts it as broad media access. The permission is now removed.
  Apps that open books from shared storage on Android 12 or lower must declare it themselves.

### Added

- **`ttsGetAvailableVoices()` now adds Readium Speech metadata on every platform.** Voice enrichment
  previously ran only on Android. Known voices now get a friendly `label` everywhere; catalog gender
  fills unspecified gender, and catalog quality fills missing quality. Reported gender and quality are preserved.

## [0.6.1] - 2026-10-06

### Fixed

- **Web: TTS could stop for good after a speechSynthesis stall.**
  The stall watchdog treated `speaking: true` with no `onstart` yet as a wedge, which is
  also what a perfectly normal queued utterance looks like. After two timeouts it emitted
  `failure` and left the engine stuck, so playback only came back by reloading. The
  watchdog now waits for real silence, always resets the engine before reporting failure,
  and can no longer cancel the utterance that replaced it or speak again after `stop()`.

### Added

- **Optional scroll-mode page-turn lock** — Set
  `ReadiumReaderWidget.disablePageTurnsWhileScrolling` to prevent horizontal gestures from
  switching EPUB resources while vertically scrolling on iOS and Android. Apps enabling it
  should provide explicit page or table-of-contents navigation.

### Changed

- **`equatable` 3.x is now supported.** The `flutter_readium_platform_interface` constraint was `^2.1.0`, which blocked apps from upgrading. It is now `>=2.1.0 <4.0.0`. Model equality is unchanged: equatable 3 still compares `runtimeType`, and the models never relied on `EquatableMixin`.

## [0.6.0] - 2026-09-22

### Fixed

- **iOS: Re-sync stopped working after the first use within one narration cue.** The current
  cue is now retained until narration stops, allowing repeated manual-navigation/re-sync cycles.
- **Web: synchronised audio never started until the reader view was on screen.** `audioEnable` issued right after `openPublication` hit a publication whose audio capability had not been detected yet, and gave up silently. Audio capability is now detected as the publication loads, so `audioEnable` builds the audio navigator without a reader view — matching iOS and Android, where audio can play without showing book content. Mounting the reader view no longer stops a book that is already narrating.
- **DiViNa comics played no audio on Android and web.** Their guided-navigation cues point at the page image instead of a text document, and both parsers required a text reference, so every cue was dropped and playback aborted silently. Image-only cues are now accepted, matching iOS; on web the page image also drives page turns and panel panning.

### Changed

- **Web: `audioEnable` now requires an awaited `openPublication`.** A call that arrives before the publication is loaded used to be remembered and replayed; it now fails with `NoPublication`, matching Android's awaited error contract.

## [0.5.0] - 2026-09-17

### Added

- **Extra JS/CSS injection** — `FlutterReadium().setJavaScriptInjections(List<InjectionAsset>)`
  and `setCssInjections(List<InjectionAsset>)` inject additional assets into every EPUB HTML
  resource, alongside the built-in `flutterReadiumTools` files. iOS and Android only.

### Fixed

- **iOS: reader views created after `audioEnable` missed the media-overlay column-break CSS.**
  The active flag is now seeded from the live navigator on registration, matching Android.
- **iOS: Swift Package Manager builds resolved swift-toolkit 3.9.0 instead of 3.11.0** due to a
  stale lower bound in `Package.swift`. Both build systems now pin 3.11.0.
- **Android: EPUB navigation could report the initial position after an immediate jump**,
  because a restore raced an explicit `goToLocator`. It now waits for the first page to load.
- **Guided-navigation playback reported the wrong reading-order position on iOS and web**, off
  by one due to a double index conversion.
- **Web: `audioEnable` called before the reader view mounted was silently dropped**, so
  synchronised audio for a text publication could never start. It's now remembered and replayed
  once the publication opens.
- **Web: reopening an audiobook restored the saved position but stayed paused**, because
  `audioEnable` didn't await its restore seek. The seek is now awaited before it resolves.

## [0.4.4] - 2026-09-08

### Fixed

- **Seeking an audiobook to a position in a different track could hang the app.** Jumping via
  `goToLocator` while playback was paused never returned from Readium's iOS audio navigator, so
  the call's result never resolved. Cross-track seeks now complete normally, report their settled
  offset, and use a timeout to ensure the native call always resolves.
- **Audiobook playback could briefly stutter or replay a few seconds during healthy playback.**
  The watchdog kept monitoring after a resource had started and could rebuild the player during a
  later pause in progress. It now checks only that playback starts after play/resume or a resource
  change. Loading timeouts now only report `loading` by default; applications can opt into
  navigator recovery with `recoverOnResourceLoadingTimeout`. Explicit player errors still recover.

## [0.4.3] - 2026-09-01

### Fixed

- **`ReadiumReaderWidget` could leave its loading widget visible after the publication had
  rendered.** Native readers now send a dedicated per-widget visual-ready event instead of making
  the loading state depend on a later, asynchronously enriched page-location event.
- **Creating `ReadiumReaderWidget` could freeze the Android UI while the native reader
  initialized.** Publication positions, which Readium's EPUB and comic (DiViNa/CBZ) fragments
  read with a blocking call, are now fetched and cached on the I/O dispatcher first.
- **Android builds warned that `flutter_readium` still applied the Kotlin Gradle Plugin.**
  The Android source layout and example now support AGP's built-in Kotlin, and
  `wakelock_plus` is constrained to a compatible release.

## [0.4.2] - 2026-08-28

### Fixed

- **Jumping to a saved position in a different audiobook track landed at the wrong
  time (iOS).** The offset was scaled by the length of the track already playing
  instead of the target track. Restoring in a freshly opened book was the worst
  case: it started that track from the beginning.

## [0.4.1] - 2026-08-27

### Added

- `onExternalPlaybackCommand` stream for play/pause/seek commands received from
  system media controls such as headphones, iOS Control Center, and Android
  media-session controls.

### Fixed

- **iOS build failed on Swift 6.** Building with Xcode 26 / Swift 6.3 stopped with
  `Cannot find 'NSEC_PER_SEC' in scope`. The timeout helper used that `Darwin` macro from a file
  with no imports, which only resolved because older Swift leaked imports between files of one
  compilation unit. It now uses a plain nanosecond literal.
- **Text selection was dead on the first mount of the reader on Android.** `onTextSelected` never
  fired and custom selection actions never appeared, with nothing logged. `selectionActions` is now
  read from the creation params — as iOS already did — so it is known before the navigator fragment
  is built, instead of relying on the later `configureSelectionActions` call.

### Documentation

- Document the core library desugaring requirement in the installation guide and the README, and
  correct the error message shown when `MainActivity` does not extend `FlutterFragmentActivity`.

## [0.4.0] - 2026-08-17

### Added

- **App-supplied static EPUB fonts on iOS, Android, and Web.**
  `ReadiumReaderWidget.fontFamilyDeclarations` registers Flutter font assets with each
  platform navigator, including normal/italic styles, numeric weights, and fallback families.

### Fixed

- **URI-templated manifest links** are now expanded for guided-navigation and
  sync-narration sidecar resources on web, iOS, and Android.
- **Bundled OpenDyslexic now loads on Android.**
  Kotlin Toolkit 3.2.0 served its embedded font from a separate WebView origin without a
  CORS response header. Android now uses Kotlin Toolkit 3.3.0, which fixes asset font loading.
- **iOS custom fonts now apply to headings in unstyled publications/WebPubs.**
- **Reader could report `ready` and then never emit a text locator (iOS, Android).**
  Locator enrichment (a JavaScript page-info call plus a ToC lookup) was unbounded, so a
  stalled platform webview silently froze `onTextLocatorChanged` for good. Enrichment now
  times out after 5 seconds and the un-enriched locator is emitted instead.

## [0.3.3] - 2026-08-04

Bundle built javascript helpers, previously accidentally skipped by release pipeline.

## [0.3.1] - 2026-07-24

### Fixed

- iOS build failure on newer Flutter/Xcode toolchains (e.g. Flutter 3.44):
  `Cannot find type 'TimeInterval'` / `Cannot find 'JSONEncoder'` in
  `EPUBReaderView+Navigation.swift`, `EPUBReaderView+Preferences.swift`, and
  `EPUBReaderView+Decorations.swift`, caused by a missing `import Foundation`.

## [0.3.0] - 2026-07-13

### Added

- **Audio streaming error events + connection recovery (iOS, Android, Web)** —
  remote audiobook streaming failures, including network/auth errors and
  stalled playback, are now reported on the error stream instead of being
  silently swallowed. Transient failures retry automatically with backoff;
  terminal failures emit a typed code and `TimebasedState.failure`, after
  which `play()` retries from the last position. Configure the retry budget,
  backoff, stall timeout, and per-attempt connection timeout with
  `FlutterReadium().setAudioRecoveryPolicy(AudioRecoveryPolicy(...))`; its
  defaults preserve the prior recovery behaviour. The code vocabulary and Web
  HTTP-probe caveat are documented in
  [`docs/api-reference/error-codes.md`](../docs/api-reference/error-codes.md).

### Changed

- **Breaking**: awaited plugin failures now use the unified
  `ReadiumException(ReadiumError)` surface across native and web transports;
  `InvalidArgument` validation failures remain `PlatformException`. The
  opening-specific Dart exception API (`OpeningReadiumException`,
  `OpeningReadiumExceptionType`, `PublicationNotSetReadiumException`, and
  `OfflineReadiumException`) has been removed. Catch `ReadiumException` and
  inspect `e.code` or `e.codeEnum` instead. `PlatformException.code` for
  Readium/domain failures now matches the shared `ReadiumErrorCode` wire
  strings.
- **Breaking**: `ReadiumError.data` is replaced by the structured,
  unmodifiable `ReadiumError.details` map with typed getters. `ReadiumError`
  is now a value type rather than a Dart `Error`, and its native `stackTrace`
  is no longer available. Error codes are additionally exposed as the typed
  `ReadiumError.codeEnum` (`ReadiumErrorCode`); see
  [`docs/api-reference/error-codes.md`](../docs/api-reference/error-codes.md).

---

## [0.2.1] - 2026-07-09

### Fixed

- **Web: audio/TTS/decoration control calls no longer leak raw JS errors** —
  `goBackward`/`goForward`, playback controls, decoration application, and
  TTS/audio preference and voice setters called straight into the JS bundle
  with no error handling; a thrown JS error surfaced as an unconverted
  exception instead of `ReadiumException`.
- **`FlutterReadium.imageProvider(href)` now throws `ReadiumException` on
  failure** — a failed resource load previously surfaced as a raw
  `PlatformException` to the image's `errorBuilder`, inconsistent with every
  other plugin call.
- **Android: Fixed-layout books can now navigate** —
  Previously navigating in an FXL publication was a no-op.
- **iOS: audiobooks now reliably emit `TimebasedState.ended` at end of book** —
  the end-of-book heuristic compared playback progress against `1.0`, but AVPlayer's
  reported position at end-of-track rarely lines up with duration, so `.ended` was never emitted.
  We now derive from the navigator's own "resource finished" signal instead.
- **Android: audiobook `goToLocator` now waits for the seek to take effect** —
  previously it could return before the player had moved, so a following `play()`
  resumed from the old position (e.g. jumping to a bookmark and playing could start from the wrong place).

---

## [0.2.0] - 2026-07-02

### Added

- **EPUB image tap** — tapping an image in an EPUB now fires `onImageTapped`
  with an `ImageTapEvent` carrying the publication-relative `href`, optional
  `alt` / `caption`, on-screen `rect`, and pixel dimensions. Detection runs on
  iOS, Android, and Web. Android and Web suppress image-tap events for DiViNa publications
  and Nota comic page images so narrated comics keep their panel navigation behavior.
- **`getResourceUrl(href)`** — new API on `FlutterReadium` and the underlying
  platform interface that resolves any manifest resource to a loadable URL —
  a native-cached `file://` URL on iOS/Android, or the served resource URL on
  Web — plus a companion `FlutterReadium.imageProvider(href)` that plugs into
  Flutter's image pipeline for lazy display. Implemented on iOS, Android, and Web.
  On Web, displaying the resolved URL requires the resource's server to send
  `Access-Control-Allow-Origin` — a CanvasKit/browser constraint, not fixable
  client-side (see `docs/troubleshooting.md`). iOS/Android are unaffected.
- **Narration sync state & manual mode (iOS, Android, Web)** — a new
  `FlutterReadium.onNarrationSyncChanged` stream (`Stream<bool>`: `true` = following narration,
  `false` = manual mode) and `FlutterReadium.setNarrationSyncEnabled(bool)`. While Media Overlay or
  TTS narration is driving the reader, manually turning the page (swipe, edge-tap, or
  next/previous) now enters **manual mode**: audio keeps playing while the reader stops
  auto-following cues, and `onNarrationSyncChanged` emits `false` (e.g. to show a "Re-sync"
  control). Call `setNarrationSyncEnabled(true)` to snap the reader back to the current narration
  position. An explicit jump (`goToLocator` to a TOC entry, bookmark, or search result) instead
  re-seeks narration to the new location, keeping audio and reader together.
- **Comic panel pan/zoom during narration (iOS, Android)** — Nota EPUB+MediaOverlay comics now
  pan and zoom to the active panel as narration plays on native platforms, matching the existing
  web behaviour. A manual pinch-zoom in the EPUB webview enters the same manual mode as a page
  swipe, emitting `onNarrationSyncChanged(false)`; `setNarrationSyncEnabled(true)` re-pans to the
  current narrated panel.
- **Comic explore mode** — Nota MO comics now open directly to the comic page view (no EPUB
  chrome) and accept pinch-zoom for free exploration before narration is started. When
  narration begins, the view transitions automatically to panel-by-panel mode — no Re-sync
  action needed. Stopping narration snaps the comic back to the full-page view instantly.

### Changed

- **`TTSPreferences.pageBreakBehavior`** — controls how EPUB page-break elements (DAISY/Nordic
  EPUB3 `epub:type="pagebreak"`) are handled during TTS. Accepts a `PageBreakBehavior` enum:
  `readAsIs` (default — raw label text spoken unchanged), `prefixLabel` (label rewritten with a
  localized prefix, e.g. "Page 42" / "side 42"; supports English, Danish, Swedish, Norwegian,
  Icelandic; falls back to the raw label otherwise), `skip` (element filtered out entirely).
  Replaces the previous `skipPageBreaks` bool.
- **`EPUBPreferences.disableSynchronization` is deprecated** in favour of the runtime
  `FlutterReadium.setNarrationSyncEnabled(bool)` / `onNarrationSyncChanged`. The preference still
  works and now seeds the unified narration-sync state when a publication is opened.

### Fixed

- **Media Overlay ToC navigation to cue-less anchors** — tapping a ToC entry whose
  fragment points at a heading or element with no narration cue (e.g. `chap1.xhtml#title`)
  now seeks audio to the start of that chapter when navigating to a *different* chapter,
  and leaves playback untouched when the anchor is within the *current* chapter (no
  spurious rewind). Previously iOS and Android kept audio playing at the wrong position
  (visual/audio desync on chapter cross), and Web always rewound to the chapter start
  even for same-chapter anchors.

- **iOS media-overlay playback crashes on malformed sync-narration data** — starting playback in a
  publication with a reversed or non-finite audio time fragment (`t=start,end` where `end < start`)
  no longer traps with `Range requires lowerBound <= upperBound`, and a `narration` block with no
  valid audio/text pairs no longer crashes navigator setup. Such items now degrade gracefully.

## [0.1.1] - 2026-06-26

### Changed (breaking)

- **`EPUBPreferences.fontSize` is now a `double` ratio** (`1.0` = default, `1.5` = 150%)
  instead of a percentage `int`. Divide existing values by 100 to migrate
  (`fontSize: 130` → `fontSize: 1.3`). This fixes Android font-size having no
  visible effect ([#140](https://github.com/Notalib/flutter_readium/issues/140)) and aligns
  the API with Readium's own `EpubPreferences.fontSize`.
- **Web `stop()` now tears down the active audio/TTS navigator**, matching iOS and Android.
  Call `audioEnable()` or `ttsEnable()` again before resuming audiobook, Media Overlay,
  Guided Navigation, or TTS playback after `stop()`.

### Added

- **CBZ comic support (iOS, Android, Web)** — CBZ archives (Comic Book ZIP) now open and render.
  Pages are displayed one at a time; swipe/tap navigates between pages and `goToLocator` restores
  saved positions. On iOS/Android the existing `blackAndWhiteComicMode` preference in
  `ReaderEpubPreferences` applies the grayscale filter to CBZ pages as well.
- **DiViNa narrated-comic support (iOS, Android, Web)** — DiViNa publications (`profiles/divina`)
  that carry a Guided Navigation document open as comics with page-synced audio narration. Page
  images render (via the fixed-layout path on iOS/Android; via a plugin-side image navigator on Web,
  since ts-toolkit ships no DiViNa navigator), and `audioEnable` / `play` drive page-synced audio
  from the guided-navigation document. Panel-level zoom is not yet implemented on any platform (the
  segments' `xywh` / `imgref` regions are carried in the asset for that follow-up).
- **Web comic navigation** — DiViNa/CBZ publications page one image at a time, emit page locators
  (`onPageChanged`), and support `goToLocator` / `goToProgression`.

### Fixed

- **`EPUBPreferences.columnCount` (`one`/`two`) not applied** — the serialized value diverged
  from Readium's canonical `ColumnCount` (`auto`/`1`/`2`), so Android threw a
  `PlatformException` and iOS silently ignored the setting when starting playback. The shared
  Dart serialization now matches the native toolkits; column count is applied on all platforms.
- **iOS: possible crash (`Index out of range`) when enabling audio / starting playback** on
  media-overlay books and comics, caused by an unchecked reading-order index in
  locator resolution. Out-of-range positions now degrade gracefully instead of trapping.
- **iOS + Web: synchronization catch-up after re-enable** — when
  `EPUBPreferences.disableSynchronization` is turned back off (`true -> false`),
  the visual EPUB navigator now jumps to the last sync locator that was reached
  while synchronization was disabled, matching Android behavior.
- **iOS: Media Overlay clips that span a CSS column boundary no longer desync** — in
  paginated mode, a paragraph straddling two columns would start audio on the first
  column but continue playing through text visible only on the second column. When
  media-overlay playback is active, a `break-inside: avoid` CSS rule is now injected
  so each paragraph stays whole on one page, keeping audio and visible text in sync.
  Controlled by `EPUBPreferences.preventMOColumnBreaks` (default `true`; set to
  `false` to opt out and restore the original layout).
- **Android + Web: Media Overlay clips that span a CSS column boundary no longer desync** — same fix
  as iOS above, now applied to Android and Web via the shared `flutterReadium` helper-script bundle.
- **iOS: TTS no longer snaps back to the previous page mid-sentence** — when a spoken sentence
  crossed a paginated page boundary, the reader correctly advanced to page N+1 for the word being
  spoken but then flickered back to page N on each subsequent word. The cause was a double-assignment
  to the `@Published playingUtterance` property (raw locator, then position mutation), which defeated
  `removeDuplicates()` and fired the page-sync on every word update instead of only on utterance
  changes.
- **Web: Improved error-handling** - `ttsEnable`, `audioEnable`, and `ttsGetAvailableVoices` failures are
  now caught and `.stack` is now included in `PlatformException.message`.
- **iOS: early reader events are no longer dropped** — the `text-locator` and
  `reader-status` event channels now buffer the most-recent event on the native
  side when Dart has not yet attached a listener.  The buffer is flushed
  immediately when `onListen` fires.

---

## [0.1.0] - 2026-06-20

Brings the Web platform up to feature parity with iOS / Android (audio,
Media Overlay, TTS, Guided Navigation, decorations), plus a handful of
supporting cross-platform additions.
### Added

- **Web: Audio Navigator** — audiobook publications now play on web. `audioEnable`,
  `play`, `pause`, `resume`, `stop`, `next`, `previous`, `audioSetPreferences` are all
  wired up via the upstream `AudioNavigator` (ts-toolkit 2.4.0+). Playback state
  (offset, duration, locator) streams through `onTimebasedPlayerStateChanged`, matching
  the iOS / Android contract.
- **Web: Media Overlay (Sync Narration)** — EPUBs with embedded Sync Narration JSON
  alternates (`application/vnd.readium.narration+json`) can now play their synchronized
  narration. `audioEnable()` parses the narration, builds a synthetic audio reading
  order, and drives `AudioNavigator`; audio time is mapped back to text locators so
  `onTextLocatorChanged` emits text-href locators as narration advances (matching
  iOS / Android `reachedLocator`). Enabling audio resumes from the visual reader's
  current position, `goToLocator` and ToC / bookmark taps seek the audio to the matching
  narration item, and `audioSeekBy` is wired up via `AudioNavigator.jump()`.
- **Web: TTS (text-to-speech)** — `ttsEnable`, `ttsGetAvailableVoices`, `ttsSetVoice`,
  `ttsSetPreferences` are implemented on web using the browser's `SpeechSynthesis` API
  and `@readium/shared`'s `PublicationContentIterator` + `HTMLResourceContentIterator`
  for paragraph-level text extraction. Playback state streams through
  `onTimebasedPlayerStateChanged` and position bookmarks through `onTextLocatorChanged`.
  Voice gender / quality is enriched via the bundled `voices.json` from
  https://readium.org/speech/. `play`, `pause`, `resume`, `stop`, `next`, `previous`
  dispatch to the TTS engine when active, falling back to `AudioNavigator` otherwise.
- **Web: Guided Navigation support** — the web platform now detects EPUBs carrying
  `application/guided-navigation+json` (publication-level link or reading-order
  alternate) and plays them through the Media Overlay pipeline, mirroring iOS / Android.
  When both Guided Navigation and Sync Narration are present, Guided Navigation takes
  precedence — matching native behaviour. Playback keeps the visual reader scrolled in
  sync.
- **Web: comic / FXL publication support** — fixed-layout (Nota comic) publications
  now render on web.
- **Web: `goToProgression`** — navigates to an absolute progression (0.0–1.0) on web.
  Supports EPUB (position-list lookup), audiobook (seek to `progression × duration`),
  and Media Overlay content types.
- **Web: `audioSeekBy`** — `audioSeekBy(Duration offset)` is implemented for audiobook
  and Media Overlay playback via `AudioNavigator.jump()`.
- **Web: `onErrorEvent` stream implemented** — subscribing to
  `FlutterReadium().onErrorEvent` on web no longer returns an empty stream. A broadcast
  `StreamController<ReadiumError>` now backs the stream; `openPublication` failures in
  the JS bundle are forwarded to Dart via an `onErrorCallback` window setter. Pure
  audiobook paths register the same callback via `_AudiobookCallbacks`.
- **Web: ToC enrichment for media-overlay items** — Sync Narration and Guided
  Navigation items are enriched with `tocTitle` / `tocHref` derived from the
  publication's table of contents, matching `enrichOverlaysWithToc` on iOS / Android.
- **Web: `onTextLocatorChanged` locators now carry `tocHref`** — the EPUB navigator
  enriches each emitted locator with the current chapter's ToC href, matching the
  iOS / Android contract and unblocking chapter-skip features on the consumer side.
- **Web: TTS locators now carry `tocHref`** — `Locator.locations.tocHref` is now
  populated on every locator emitted during TTS playback (utterance-start and
  word-boundary events), so chapter-aware features work during TTS on web — matching
  the existing behaviour for visual navigation and audiobook / media-overlay playback.
- **Web: reading-order item duration propagated to media-overlay items** — the parent
  reading-order link's declared `duration` (when present) is carried on each item and
  used as the authoritative fallback for the synthetic audio Link's duration, replacing
  the cue-sum-only computation that underestimated total length when cues left gaps.
- **Web: `scrollPaddingLeft` / `scrollPaddingRight` EPUB preferences** — new fields in
  ts-toolkit 2.5.x are now passed through to the navigator.
- **Web: structured console logging** — all web TS modules now log through a tagged
  logger (`[Readium/<Module>] LEVEL: message`) with runtime level control. `setLogLevel`
  now propagates to the JS bundle so web logging verbosity is controlled from Dart
  alongside the native platforms.
- **Dart: tagged logging (`TaggedReadiumLog`)** — new `ReadiumLog.tag('Name')` factory
  creates child loggers named `flutter_readium.<Name>`, surfacing the source / area in
  log records (e.g. `[INFO] flutter_readium.WebPlugin: ...`).
- **PDF preferences: three new iOS-only fields** — `offsetFirstPage: bool?`,
  `spread: PDFSpread?` (new enum: `auto` / `never` / `always`), and
  `visibleScrollbar: bool?`. These map to the matching properties on the iOS
  `PDFNavigatorViewController.Preferences`. Android `PdfiumPreferences` does not expose
  these fields; they are silently ignored on Android and web.
- **`totalProgression` for EPUB and audio navigators (web)** — computed and surfaced for
  the progress slider on web.
- **`totalProgressDuration` on timebased playback state** — `onTimebasedPlayerStateChanged`
  now includes a publication-level elapsed duration (`ReadiumTimebasedState.totalProgressDuration`)
  computed from `currentLocator.locations.totalProgression` and publication duration when available.
- **`totalDuration` on timebased playback state** — `onTimebasedPlayerStateChanged`
  now includes the total publication duration (`ReadiumTimebasedState.totalDuration`),
  the sum of all reading-order link durations; `null` when any link is missing a duration.
- **`DecorationStyle.spotlight`** — new decoration style that dims everything outside
  the decorated range and (optionally) renders the tint inside it. Implemented across
  Dart API, iOS (`box-shadow` + body dim), Android (`box-shadow` + body dim), and web
  (`body.flutter-readium-spotlight` gates a body-wide dim; a per-group `::highlight()`
  restore rule keeps the spotlit range readable, and the caller-supplied tint colours
  the range's fill). Pass a non-transparent tint for "dim outside + tinted fill"; pass
  a transparent tint for "pure dim outside".
- **`DecorationStyle.ruler`** — new decoration style that renders a typoscope /
  reading mask: two full-viewport-width dim bands sit above and below the decorated
  range, leaving the range itself clear. Best suited to scrolled layouts. Implemented
  on the Dart API and on web (geometry-driven from the resolved range element, so it
  works in both the CSS Custom Highlight API path and the DOM-fallback path).
- **`ReaderDecorationStyle.isActive`** — new `bool` field (default `false`) that
  renders the decoration in a visually distinct "active" state to mark the
  currently-focused annotation. Maps to the upstream
  `Decoration.Style.HighlightConfig.isActive` on iOS and
  `Decoration.Style.Highlight/Underline.isActive` on Android; surfaces on web for the
  highlight / underline / spotlight paths.

### Changed

- **Web: ts-toolkit version bump** — `@readium/navigator` `^2.2.4` → `^2.5.5`,
  `@readium/navigator-html-injectables` `^2.2.1` → `^2.4.2`,
  `@readium/shared` `^2.1.1` → `^2.2.0`. Picks up FXL `positionChanged` reliability fix
  (navigator #218), vertical / RTL writing-mode support, Readium CSS v2.0.0, and
  content-protection infrastructure.
- **Web Decorator API** — `applyDecorations` and `setDecorationStyle` are now functional
  on web. `applyDecorations` replaces a group's decorations by sending a `"clear"` then
  an `"add"` per decoration via the upstream `@readium/navigator-html-injectables`
  FrameComms `"decorate"` command. The `highlight` (filled box) and `underline`
  (border-bottom) styles are both supported.
- **Web underline-style decorations** — `DecorationStyle.underline` renders as a
  border-bottom in the tint colour rather than a filled box, routed to a separate
  upstream group (`<group>__underline`) with an injected stylesheet + `MutationObserver`
  per iframe. The same distinction works in the CSS Custom Highlight API path (modern
  Chrome) via a paired sibling `<style>` whose `::highlight()` rule wins by cascade order.
- **Web: EPUB preferences mapping cleanup** — `epubPreferences.ts` now mirrors the Dart
  `EPUBPreferences` shape (one preference per Dart field), with documented conversions:
  `columnCount` enum (auto/one/two) → `number | null`, `imageFilter` enum (darken/invert)
  → `darkenFilter` / `invertFilter`, and `fontSize` divided by 100 to match the iOS
  plugin (Dart `120` → web `1.2`). Dart fields the web navigator can't honor
  (`publisherStyles`, `readingProgression`, `spread`, `typeScale`, `verticalText`,
  `language`, `blackAndWhiteComicMode`, `firstElementTopMargin`) are dropped with inline
  rationale.
- **Web: content-protection, peripheral, and context-menu listener stubs** — new
  required listener fields from ts-toolkit 2.3.0 are now present on both EPUB and WebPub
  navigator configurations.
- **Docs: removed `EpubThemeType` / `theme` preference** — the `theme` field referenced
  in `docs/api-reference/preferences.md` and `docs/guides/preferences.md` was never
  implemented; the docs now show how to achieve light / dark / sepia by setting
  `backgroundColor` and `textColor` directly.

### Fixed

These are fixes to behaviour that shipped in `0.0.1` — chiefly iOS playback / locator
positioning, the existing web EPUB visual reader, and cross-platform serialization. (Bugs
introduced and resolved while building the new web audio / TTS / Media Overlay features are
not listed separately; their net effect is the `Added` entries above.)

- **iOS: media-overlay books now resume at the saved in-chapter position** — reopening a
  sync-narration book restored the *top of the chapter* instead of where you left off (it only
  snapped to the right place once playback started). swift-toolkit's reflowable navigator positions
  via `fragments.first` and ignores `cssSelector`, where the media-overlay locator's DOM anchor was
  stored; the locator's DOM anchor is now promoted into `fragments.first` for the iOS visual
  navigator. See `docs/parity/locator-field-priority.md`.
- **iOS: TTS no longer snaps back to the previous page mid-sentence** — when a spoken sentence
  crossed a paginated page boundary, the reader correctly advanced to page N+1 for the word being
  spoken but then flickered back to page N on each subsequent word. The cause was a double-assignment
  to the `@Published playingUtterance` property (raw locator, then position mutation), which defeated
  `removeDuplicates()` and fired the page-sync on every word update instead of only on utterance
  changes.
- **iOS: early reader events are no longer dropped** — the `text-locator` and
  `reader-status` event channels now buffer the most-recent event on the native
  side when Dart has not yet attached a listener.  The buffer is flushed
  immediately when `onListen` fires.
- **Web: improved error-handling** — `ttsEnable`, `audioEnable`, and `ttsGetAvailableVoices`
  failures are now caught and `.stack` is now included in `PlatformException.message`.
- **Web: `setEPUBPreferences` no longer wipes existing preferences** — the converter now
  emits only fields the Dart caller explicitly set, leaving prior preferences untouched
  on merge. Previously every unset field was sent as `null`, which the navigator's
  `merging()` does not skip (only `undefined`), so a partial update reset everything.
- **Web: `onTextLocatorChanged` no longer floods consumers during scroll** — text-locator
  events are trailing-edge debounced at 250 ms, matching the per-page cadence of the
  iOS / Android plugins (the ts-toolkit emits ~60 events/sec in scroll mode).
- **Web: EPUB navigation (`goTo`, `goForward`, `goBackward`, ToC links) now works** —
  `ReadiumReader.goTo` searches `readingOrder` before `resources` (ToC chapter links
  point into reading order, so the previous resources-only lookup always failed), and the
  JS bridge now implements the progression-aware navigation methods `goForward` /
  `goBackward` call (previously errored with `is not a function`).
- **Web: nested ToC entries are no longer dropped** — `flattenToc` treated
  `@readium/shared`'s `Links` as a plain array, silently discarding nested children;
  it now uses the `Links` API.
- **`LocalizedString` translation-map parsing** and **`Properties.toJson` `page` key**
  serialization corrected (affects all platforms).
- **iOS: `applyDecorations` and `setEPUBPreferences` no longer hang when awaited** — the
  EPUB reader view's native handlers now return a method-channel result on success
  (matching the PDF reader view); previously they never completed, so awaiting these
  methods could hang forever.
- **Web: `WebPubNavigator` now debounces `onTextLocatorChanged` during scroll** —
  matches the existing EPUB debounce. The WebPub navigator was emitting
  position-changed events at rAF rate (~60 Hz), flooding the Dart-side text-locator
  stream with redundant updates.
- **Web: spotlight decoration now honours its tint and dims reliably on EPUB-profile
  publications** — the spotlight CSS no longer strips the caller-supplied tint (it
  used to force `background-color: transparent !important`, silently dropping any
  fill colour), and the body-wide dim selector is now specific enough to beat the
  ReadiumCSS `customColors_pref.css` user-text-colour rule that previously won the
  cascade on EPUB-profile publications.

---
## [0.0.1] - 2026-06-01

### Added

- **Core reader API** — `FlutterReadium` singleton providing `openPublication`, `closePublication`,
  `loadPublication`, `goToLocator`, `goToProgression`, `goForward`, `goBackward`.
- **EPUB reader widget** — `ReadiumReaderWidget` renders EPUB and WebPub content via a native
  platform view (iOS/macOS/Android) or a WebView (web).
- **EPUB preferences** — `EPUBPreferences` with font family, font size, scroll mode,
  line height, word spacing, letter spacing, paragraph spacing, text alignment, column count,
  publisher styles, vertical writing, custom CSS properties and first-element margin.
- **TTS (text-to-speech)** — `ttsEnable`, `ttsSetPreferences`, `ttsSetVoice`,
  `ttsGetAvailableVoices` with voice metadata loaded from the Readium speech voice-data registry.
  TTS decoration styles are configurable via `setDecorationStyle`.
- **Audio / MediaOverlay playback** — `audioEnable`, `audioSetPreferences`, `audioSeekBy`,
  `play`, `pause`, `resume`, `stop`, `next`, `previous` for pre-recorded audio publications
  and MediaOverlay synchronized narration.
- **Decorations** — `applyDecorations` lets callers add highlights, underlines, and custom
  decoration styles to the visual reader.
- **Decoration styles** — `DecorationStyle` has two modes: `highlight`
  (filled rectangle behind text — default) and `underline` (border-bottom in tint
  colour). Both are supported on iOS and Android.
- **Text selection callback** — `ReadiumReaderWidget.onTextSelected` fires a
  `TextSelectionEvent` (locator + selected text) when the user selects text in the reader.
- **Selection actions** — `ReadiumReaderWidget.selectionActions` configures native context menu
  items (up to 5 on iOS) shown on text selection. Tapping an action fires
  `ReadiumReaderWidget.onSelectionAction` with a `SelectionActionEvent`.
- **Decoration interaction** — `ReadiumReaderWidget.onDecorationInteraction` fires a
  `DecorationInteractionEvent` when the user taps an existing decoration/highlight.
  Supported on iOS and Android.
- **Allowed default actions** — `ReadiumReaderWidget.allowedDefaultActions` controls which
  system-provided selection menu items (Copy, Share, Look Up, Translate, Select All) are
  shown. Pass `null` for all defaults, or a specific `Set<DefaultSelectionAction>` to filter.
  iOS supports `copy`, `share`, `lookup`, `translate`; Android supports `copy`, `share`,
  `selectAll`. Unsupported values for a platform are silently ignored.
- **PDF reading** — `ReadiumReaderWidget` opens PDF publications on iOS (PDFKit via
  `PDFNavigatorViewController` from swift-toolkit) and Android (PDFium via
  `PdfiumNavigatorFragment` from kotlin-toolkit). PDF is not supported on Web.
- **PDF preferences** — `FlutterReadium.setPDFPreferences(PDFPreferences)` applies runtime
  display settings (`layout`, `readingProgression`, `pageSpacing`, `fit`) to the active PDF
  navigator. `PDFLayout` unifies iOS's `scroll` + `scrollAxis` and Android's `scrollAxis` into
  one cross-platform setting (`paginated`, `scrollVertical`, `scrollHorizontal`); `PDFFit`
  controls page fitting (`auto`, `page`, `width`).
- **PDF TOC enrichment** — `onTextLocatorChanged` events for PDF publications include
  `title` (chapter name) and `locations.otherLocations["tocHref"]` derived from `#page=N`
  TOC fragments, matching the existing EPUB enrichment behaviour.
- **Search** — `searchInPublication` returns a list of `TextSearchResult` matching a query string.
- **Navigation helpers** — `skipToNextTOC` / `skipToPreviousTOC` walk the publication's
  table of contents; `toPhysicalPageIndex` and `goByLink` navigate by page-list entry or link.
- **Event streams** — `onReaderStatusChanged`, `onTextLocatorChanged`,
  `onTimebasedPlayerStateChanged`, `onErrorEvent` expose real-time reader state as Dart streams.
- **Platform support** — iOS (swift-toolkit 3.7.0), macOS (same), Android (kotlin-toolkit 3.1.2),
  Web (TypeScript webpack bundle using @readium/navigator).
- **Custom HTTP headers** — `setCustomHeaders` forwards headers to the native HTTP layer.
- **Log level control** — `setLogLevel` configures the plugin's internal logging verbosity.
- **Page information** — `Locations.page` and `Locations.totalPages` extension getters expose
  the current page and total page count (parsed from locator fragments) for publications that
  include a page list.
- **Progress slider** support in the example app via a slider bound to `totalProgression`.
