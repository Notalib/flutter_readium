import 'dart:async';
import 'dart:ui' as ui;

import 'package:collection/collection.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_readium_platform_interface/flutter_readium_platform_interface.dart';

import 'network_image_codec_switch.dart';
import 'src/audio_fader.dart';

export 'package:flutter_readium_platform_interface/flutter_readium_platform_interface.dart';

export 'reader_widget_switch.dart';

/// Converts platform/native failures into [ReadiumException] so callers never
/// see a raw [PlatformException], except `InvalidArgument` (plugin misuse),
/// which is left untouched for callers that specifically test for it.
///
/// Shared by [FlutterReadium._readiumCall] and [ReadiumResourceImageProvider]
/// so both call paths honour the same error contract.
Future<T> _convertReadiumErrors<T>(Future<T> Function() call) async {
  try {
    return await call();
  } on ReadiumException {
    rethrow;
  } on PlatformException catch (err) {
    if (err.code == 'InvalidArgument') rethrow;
    throw ReadiumException.fromPlatformException(err);
  }
}

/// Unified API for interacting with the Readium toolkits across platforms, providing methods for loading publications,
/// navigating content, controlling audio and TTS playback, and receiving updates on reader status and locator changes.
class FlutterReadium {
  /// Constructs a singleton instance of [FlutterReadium].
  factory FlutterReadium() {
    _singleton ??= FlutterReadium._();
    return _singleton!;
  }

  FlutterReadium._();

  static FlutterReadium? _singleton;

  static final _log = ReadiumLog.tag('FlutterReadium');

  static FlutterReadiumPlatform get _platform => FlutterReadiumPlatform.instance;

  Future<T> _readiumCall<T>(Future<T> Function() call) => _convertReadiumErrors(call);

  late final _fader = AudioFader(
    writeVolume: (volume) => _readiumCall(() => _platform.audioSetVolume(volume)),
    pausePlayer: () => _readiumCall(() => _platform.pause()),
    playerStates: () => _platform.onTimebasedPlayerStateChanged,
    externalCommands: () => _platform.onExternalPlaybackCommand,
  );

  /// Sets custom HTTP headers to be used for all network requests made by the reader.
  Future<void> setCustomHeaders(Map<String, String> headers) => _readiumCall(() => _platform.setCustomHeaders(headers));

  /// Sets the log level for the plugin's internal logging.
  Future<void> setLogLevel(LogLevel level) => _readiumCall(() => _platform.setLogLevel(level));

  /// Configures the automatic audio-stream error recovery loop (retry attempts,
  /// backoff, and stall detection). Applies to audio navigators created after
  /// this call; existing sessions keep their captured policy.
  Future<void> setAudioRecoveryPolicy(AudioRecoveryPolicy policy) =>
      _readiumCall(() => _platform.setAudioRecoveryPolicy(policy));

  /// Configures how audiobook and TTS playback shares audio with the rest of the app, e.g.
  /// [AudioSessionConfig.keepMicrophoneAvailable] for an app that listens during playback.
  /// Applies the next time [audioEnable] or [ttsEnable] is called.
  Future<void> setAudioSessionConfig(AudioSessionConfig config) =>
      _readiumCall(() => _platform.setAudioSessionConfig(config));

  /// Sets the default EPUB preferences that will be applied to all opened publications, unless overridden by publication-specific preferences.
  void setDefaultPreferences(EPUBPreferences preferences) {
    _platform.setDefaultPreferences(preferences);
  }

  /// Sets the default PDF preferences, read when a reader widget is built so the PDF starts in the right layout.
  /// It does not change a reader that is already open; use [setPDFPreferences] for that, which also updates this default.
  void setDefaultPDFPreferences(PDFPreferences preferences) {
    _platform.setDefaultPDFPreferences(preferences);
  }

  /// Registers extra CSS assets to inject into every EPUB HTML resource,
  /// in addition to the built-in `flutterReadiumTools.css`.
  /// Call before opening a publication so the injections are active when the reader view is created.
  Future<void> setCssInjections(List<InjectionAsset> injections) =>
      _readiumCall(() => _platform.setCssInjections(injections));

  /// Registers extra JavaScript assets to inject into every EPUB HTML resource,
  /// in addition to the built-in `flutterReadiumTools.js`.
  /// Call before opening a publication so the injections are active when the reader view is created.
  Future<void> setJavaScriptInjections(List<InjectionAsset> injections) =>
      _readiumCall(() => _platform.setJavaScriptInjections(injections));

  /// Loads a publication from the given URL and returns a [Publication] object representing its metadata and structure. This does not open the publication for reading.
  ///
  /// Never affects the open publication, even when [pubUrl] is the URL of the open one.
  Future<Publication> loadPublication(String pubUrl) => _readiumCall(() => _platform.loadPublication(pubUrl));

  /// Opens a publication for reading from the given URL. This is required before any reading-related operations can be performed on the publication.
  ///
  /// Returns a [Publication] object representing the opened publication.
  ///
  /// If [pubUrl] is already open, returns the open publication without reloading it. Call [closePublication] first to reload.
  Future<Publication> openPublication(String pubUrl) async {
    try {
      return await _readiumCall(() => _platform.openPublication(pubUrl));
    } on PlatformException {
      rethrow;
    } catch (err) {
      _log.e('OpenPublication error: ${err.toString()}');
      throw ReadiumException.fromError(err);
    }
  }

  /// Opens a publication from the bytes of a packaged archive (.webpub, .audiobook,
  /// .divina, .cbz), e.g. a file picked with `file_picker`. [fileName] supplies the
  /// display title for archives without a manifest.
  ///
  /// Web-only, and there it requires the plugin's service worker to be served by
  /// the app; see docs/getting-started/installation.md. The archive is unpacked into
  /// browser storage and deleted when the publication is closed or another one is
  /// opened, so the returned publication's URL cannot be reopened after that: call
  /// this method again. On iOS and Android these archives are opened from a URL:
  /// write the bytes to a file and use [openPublication] instead.
  Future<Publication> openPublicationFromBytes(Uint8List bytes, String fileName) async {
    try {
      return await _readiumCall(() => _platform.openPublicationFromBytes(bytes, fileName));
    } on PlatformException {
      rethrow;
    } catch (err) {
      _log.e('OpenPublicationFromBytes error: ${err.toString()}');
      throw ReadiumException.fromError(err);
    }
  }

  /// Closes the currently opened publication, if any. This will release any resources associated with the publication and reset the reader state.
  Future<void> closePublication() => _fader.stopWith(() => _readiumCall(() => _platform.closePublication()));

  /// Stream emitting the current status of the visual reader.
  Stream<ReadiumReaderStatus> get onReaderStatusChanged => _platform.onReaderStatusChanged;

  /// Stream emitting the current text locator for the visual reader, such as when the user navigates to the next page or section of the publication.
  Stream<Locator> get onTextLocatorChanged => _platform.onTextLocatorChanged;

  /// Stream emitting the current time-based playback state (including audio Locator) during playback.
  Stream<ReadiumTimebasedState> get onTimebasedPlayerStateChanged => _platform.onTimebasedPlayerStateChanged;

  /// Stream emitting playback commands received from headphones, lock screen,
  /// Control Center, or Android media-session controls.
  Stream<ReadiumExternalPlaybackCommand> get onExternalPlaybackCommand => _platform.onExternalPlaybackCommand;

  /// Stream emitting any errors that occur within the reader, such as failed navigation or playback errors.
  Stream<ReadiumError> get onErrorEvent => _platform.onErrorEvent;

  /// Navigates backward in the publication, such as to the previous page or section.
  ///
  /// The exact behavior may depend on the publication's format and if audio or TTS is enabled.
  Future<void> goBackward() => _readiumCall(() => _platform.goBackward());

  /// Navigates forward in the publication, such as to the next page or section.
  ///
  /// The exact behavior may depend on the publication's format and if audio or TTS is enabled.
  Future<void> goForward() => _readiumCall(() => _platform.goForward());

  /// Skips to the next chapter in the publication's (flattened) table of contents.
  ///
  /// This is only applicable for publications that have a TOC and may not be supported for all formats.
  Future<void> skipToNextTOC({
    required final Publication publication,
    required final String currentTocHref,
  }) => _skipToTOCItem(publication, currentTocHref, 1);

  /// Skips to the previous chapter in the publication's (flattened) table of contents.
  ///
  /// This is only applicable for publications that have a TOC and may not be supported for all formats.
  Future<void> skipToPreviousTOC({
    required final Publication publication,
    required final String currentTocHref,
  }) => _skipToTOCItem(publication, currentTocHref, -1);

  /// Sets the EPUB preferences for the currently opened publication.
  ///
  /// These preferences will override any default preferences set by [setDefaultPreferences] for this publication.
  Future<void> setEPUBPreferences(EPUBPreferences preferences) =>
      _readiumCall(() => _platform.setEPUBPreferences(preferences));

  /// Sets the PDF preferences for the currently opened PDF publication.
  ///
  /// Each call replaces all PDF preferences: omitted fields fall back to the platform default, so always send the full set.
  Future<void> setPDFPreferences(PDFPreferences preferences) =>
      _readiumCall(() => _platform.setPDFPreferences(preferences));

  /// Applies a list of decorations to the visual reader.
  ///
  /// The decorations will be identified by the given [id], which can be used to update or remove them later by calling this method again with the same [id].
  ///
  /// A [DecorationStyle.marginMarker] decoration needs a [ReaderDecorationStyle.marker]; all platforms skip one without.
  Future<void> applyDecorations(
    String id,
    List<ReaderDecoration> decorations,
  ) {
    assert(
      decorations.every((d) => d.style.style != DecorationStyle.marginMarker || d.style.marker != null),
      'A marginMarker decoration requires a marker.',
    );
    return _readiumCall(() => _platform.applyDecorations(id, decorations));
  }

  /// Enables TTS (text-to-speech) for the currently opened publication, optionally applying the given [preferences].
  Future<void> ttsEnable(TTSPreferences? preferences) =>
      _fader.playWith(() => _readiumCall(() => _platform.ttsEnable(preferences)));

  /// Updates the TTS preferences for the current session without restarting TTS.
  Future<void> ttsSetPreferences(TTSPreferences preferences) =>
      _readiumCall(() => _platform.ttsSetPreferences(preferences));

  /// Plays TTS with audio from [synthesizer] instead of the platform speech engine; null restores the platform engine.
  ///
  /// Call it before [ttsEnable]. iOS and Android only. See `docs/guides/custom-tts-engine.md`.
  Future<void> ttsSetExternalEngine(ReaderTTSSynthesizer? synthesizer) =>
      _readiumCall(() => _platform.ttsSetExternalEngine(synthesizer));

  /// Sets the decoration styles used to highlight the active TTS utterance and the surrounding range.
  Future<void> setDecorationStyle(
    ReaderDecorationStyle? utteranceDecoration,
    ReaderDecorationStyle? rangeDecoration,
  ) => _readiumCall(() => _platform.setDecorationStyle(utteranceDecoration, rangeDecoration));

  /// Returns all TTS voices available on the user's device.
  Future<List<ReaderTTSVoice>> ttsGetAvailableVoices() async {
    await ReaderTTSVoiceUtils.ensureReadiumVoiceDataLoaded();

    return _readiumCall(() => _platform.ttsGetAvailableVoices());
  }

  /// Sets the TTS voice to use, identified by [voiceIdentifier].
  ///
  /// If [forLanguage] is provided, the voice is applied only when the content language matches; otherwise it is used as the default voice.
  Future<void> ttsSetVoice(String voiceIdentifier, String? forLanguage) =>
      _readiumCall(() => _platform.ttsSetVoice(voiceIdentifier, forLanguage));

  /// Starts playback from the given [fromLocator], or from the current position if `null`.
  Future<void> play(Locator? fromLocator) => _fader.playWith(() => _readiumCall(() => _platform.play(fromLocator)));

  /// Stops playback and tears down the active time-based navigator.
  ///
  /// Call [audioEnable] or [ttsEnable] again before resuming audio/TTS playback.
  Future<void> stop() => _fader.stopWith(() => _readiumCall(() => _platform.stop()));

  /// Pauses playback at the current position.
  Future<void> pause() => _fader.pause();

  /// Resumes playback from the current position.
  Future<void> resume() => _fader.playWith(() => _readiumCall(() => _platform.resume()));

  /// Skips to the next playback unit, such as the next TTS utterance or one audio seek interval.
  Future<void> next() => _readiumCall(() => _platform.next());

  /// Skips to the previous playback unit, such as the previous TTS utterance or one audio seek interval.
  Future<void> previous() => _readiumCall(() => _platform.previous());

  /// Navigates the reader to the given [locator].
  ///
  /// Returns `true` if navigation succeeded, `false` otherwise.
  Future<bool> goToLocator(Locator locator) => _readiumCall(() => _platform.goToLocator(locator));

  /// Navigates the reader to a specific progression in the current resource, where 0.0 is the start and 1.0 is the end.
  ///
  /// Returns `true` if navigation succeeded, `false` otherwise.
  Future<bool> goToProgression(double progression) => _readiumCall(() => _platform.goToProgression(progression));

  /// Toggles narration↔visual sync for the current publication.
  ///
  /// `true` = follow narration / re-sync now (clears any manual override and
  /// immediately re-pans / re-positions to the last narration region).
  /// `false` = manual mode (the reader no longer auto-follows narration cues).
  ///
  /// For comic (DiViNa) publications this controls audio-driven panel auto-pan;
  /// future implementations will also cover Media Overlay. No-op for publication
  /// types that have no narration track.
  Future<void> setNarrationSyncEnabled(bool enabled) => _readiumCall(() => _platform.setNarrationSyncEnabled(enabled));

  /// Stream emitting narration↔visual sync state changes.
  /// `true` = in sync; `false` = user took manual control (show re-sync UI).
  /// Currently fired by DiViNa comic navigators; future: Media Overlay.
  Stream<bool> get onNarrationSyncChanged => _platform.onNarrationSyncChanged;

  /// Enables audio playback for the currently opened publication, optionally applying [prefs] and
  /// positioned at [fromLocator]. It does not start playback: call [play] for that.
  Future<void> audioEnable({AudioPreferences? prefs, Locator? fromLocator}) =>
      _fader.playWith(() => _readiumCall(() => _platform.audioEnable(prefs: prefs, fromLocator: fromLocator)));

  /// Updates the audio preferences for the current session without restarting playback.
  Future<void> audioSetPreferences(AudioPreferences prefs) => _readiumCall(() => _platform.audioSetPreferences(prefs));

  /// Sets the volume of audiobook and media-overlay playback, from 0.0 to 1.0.
  ///
  /// Works at any time, also before a publication is opened or playback
  /// starts. The plugin keeps the value across publications and navigator
  /// rebuilds and applies it before the first sound. It takes effect at once
  /// with no other side effects. Defaults to 1.0. Values outside 0–1 are
  /// clamped, and a non-finite value throws an [ArgumentError]. Has no effect
  /// on TTS.
  ///
  /// To fade out, use [audioFadeOutAndPause]. A fade that is running continues
  /// from the new volume.
  Future<void> audioSetVolume(double volume) {
    // clamp() passes NaN through, and players reject or mishandle it.
    if (!volume.isFinite) throw ArgumentError.value(volume, 'volume', 'must be finite');
    return _fader.setVolume(volume.clamp(0.0, 1.0));
  }

  /// Fades audiobook and media-overlay playback to silence over [duration],
  /// then pauses, for example when a sleep timer ends.
  ///
  /// The volume from [audioSetVolume] is back when the returned future
  /// completes, so playback never resumes quietly, also from the lock screen.
  ///
  /// Returns true once playback is paused, also when [pause] or the lock screen
  /// paused it early. Returns false if the fade was cancelled, by
  /// [audioCancelFadeOut], by [play], [resume], [audioEnable], [ttsEnable],
  /// [stop] or [closePublication], or by a skip from the lock screen or a
  /// headset (Android and iOS only). Seeking and navigation from the app do not
  /// cancel it. A call during a fade joins that fade.
  ///
  /// Call it while audio plays. TTS volume cannot change, so TTS keeps speaking
  /// for [duration] and is then paused; call [pause] for TTS instead.
  Future<bool> audioFadeOutAndPause(Duration duration) => _fader.fadeOutAndPause(duration);

  /// Cancels a running [audioFadeOutAndPause] and continues playing at the
  /// volume from [audioSetVolume]. Does nothing when no fade is running.
  ///
  /// Call it when the user shows they are still listening, such as by seeking.
  Future<void> audioCancelFadeOut() => _fader.cancel();

  /// Seeks audio playback forward or backward by the given [offset].
  ///
  /// A negative [offset] seeks backward; a positive value seeks forward.
  Future<void> audioSeekBy(Duration offset) => _readiumCall(() => _platform.audioSeekBy(offset));

  /// Navigates the reader to the physical page matching [index] within the Publication [pub].
  ///
  /// The lookup is case-insensitive and matched against the publication's page list.
  /// Throws a [ReadiumException] if no matching page link is found.
  Future<bool> toPhysicalPageIndex(
    final String index,
    final Publication pub,
  ) async {
    final pageIndex = index.toLowerCase();
    final pageList = pub.pageList;
    final pageLink = pageList.firstWhereOrNull(
      (final link) => link.title?.toLowerCase() == pageIndex,
    );
    if (pageLink == null) {
      throw ReadiumException(ReadiumError('Page link not found'));
    }

    return goByLink(pageLink, pub);
  }

  /// Navigates the reader to the position corresponding to the given [link] within the Publication [pub].
  ///
  /// Throws a [ReadiumException] if the link cannot be resolved to a locator.
  Future<bool> goByLink(final Link link, final Publication pub) async {
    _log.d(() => 'Navigating to link: $link');

    final locator = pub.locatorFromLink(link);

    _log.d(locator);

    if (locator == null) {
      throw ReadiumException(ReadiumError('Link could not be resolved to locator'));
    }

    return goToLocator(locator);
  }

  /// Searches for [searchKey] in the currently opened publication and returns a list of matching results.
  Future<List<TextSearchResult>> searchInPublication(String searchKey) async =>
      _readiumCall(() => _platform.searchInPublication(searchKey));

  /// Resolves the publication resource identified by [href] to a loadable
  /// URL.
  ///
  /// [href] is the publication-relative href as reported in an [ImageTapEvent]
  /// (e.g. `images/cover.png`). On iOS/Android the resource is fetched
  /// natively and cached to an app-owned file, returning a `file://` URL; on
  /// Web it returns the resource's served URL directly.
  ///
  /// **Web caveat**: displaying the resulting URL via [imageProvider] (or any
  /// `Image.network`/`NetworkImage`) requires the resource's server to send
  /// `Access-Control-Allow-Origin` — Flutter Web's CanvasKit renderer always
  /// needs CORS to decode an image, even just to display it. Without it, the
  /// image fails to load with a CORS error in the browser console. This is a
  /// browser/renderer constraint, not fixable client-side. iOS/Android are
  /// unaffected (native-cached `file://` URLs are never subject to CORS).
  /// See `docs/troubleshooting.md` for details.
  ///
  /// Implemented on iOS, Android, and Web.
  Future<String> getResourceUrl(String href) => _readiumCall(() => _platform.getResourceUrl(href));

  /// Returns a Flutter [ImageProvider] that lazily loads the EPUB resource at
  /// [href] via [getResourceUrl].
  ///
  /// See [getResourceUrl] for a Web CORS caveat.
  ImageProvider imageProvider(String href) => ReadiumResourceImageProvider(href, _platform);

  ///////////////////////
  /// Private helpers ///
  ///////////////////////

  /// Helper method to skip to the next or previous TOC item based on the given [direction] (1 for next, -1 for previous).
  Future<void> _skipToTOCItem(
    Publication publication,
    String currentTocHref,
    int direction,
  ) async {
    final toc = publication.tocFlattened;
    final readingOrder = publication.readingOrder;
    if (toc.isEmpty && readingOrder.isEmpty) return;

    final tocIndex = toc.indexWhere((l) => l.href == currentTocHref);

    if (tocIndex == -1) {
      _log.w('Could not find currentTOCHref in the TOC attempting to use readingOrder instead');
    }

    final navigationLinks = tocIndex == -1 ? readingOrder : toc;
    final curIndex = tocIndex == -1 ? readingOrder.indexWhere((l) => l.href == currentTocHref) : tocIndex;

    // Throws exceptions so that they can either be handled to send a message to user or ignored
    if (curIndex == -1) {
      throw ReadiumException(ReadiumError('Could not find current toc or readingOrder index'));
    }
    if (direction == 1 && curIndex == navigationLinks.length - 1) {
      throw ReadiumException(ReadiumError('At the last chapter'));
    }

    final newIndex = (curIndex + direction).clamp(0, navigationLinks.length - 1);
    final locator = publication.locatorFromLink(navigationLinks[newIndex]);

    if (locator != null) {
      await goToLocator(locator);
    }
  }
}

/// An [ImageProvider] that lazily resolves an EPUB image resource to a URL
/// via the Readium platform bridge ([FlutterReadiumPlatform.getResourceUrl])
/// and loads it from there.
///
/// On iOS/Android the resolved URL is a `file://` path to a native-cached
/// copy of the resource, decoded directly from disk. On Web it is the
/// resource's served URL, fetched over the network.
///
/// Usage:
/// ```dart
/// Image(image: ReadiumResourceImageProvider('images/cover.png', platform))
/// ```
@immutable
class ReadiumResourceImageProvider extends ImageProvider<ReadiumResourceImageProvider> {
  const ReadiumResourceImageProvider(this.href, this._platform);

  /// Publication-relative href of the image resource (e.g. `images/cover.png`).
  final String href;

  final FlutterReadiumPlatform _platform;

  @override
  Future<ReadiumResourceImageProvider> obtainKey(
    ImageConfiguration configuration,
  ) => SynchronousFuture<ReadiumResourceImageProvider>(this);

  @override
  ImageStreamCompleter loadImage(
    ReadiumResourceImageProvider key,
    ImageDecoderCallback decode,
  ) => MultiFrameImageStreamCompleter(
    codec: _loadCodec(key, decode),
    scale: 1.0,
    debugLabel: 'ReadiumResource($href)',
  );

  Future<ui.Codec> _loadCodec(
    ReadiumResourceImageProvider key,
    ImageDecoderCallback decode,
  ) async {
    final url = await _convertReadiumErrors(() => key._platform.getResourceUrl(key.href));
    final uri = Uri.parse(url);
    if (uri.isScheme('file')) {
      final buffer = await ui.ImmutableBuffer.fromFilePath(uri.toFilePath());
      return decode(buffer);
    }
    return loadNetworkImageCodec(uri, decode);
  }

  @override
  bool operator ==(Object other) => other is ReadiumResourceImageProvider && other.href == href;

  @override
  int get hashCode => href.hashCode;

  @override
  String toString() => 'ReadiumResourceImageProvider("$href")';
}
