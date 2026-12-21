import 'dart:async';
import 'dart:convert';

import 'package:dfunc/dfunc.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import 'flutter_readium_platform_interface.dart';

final _log = ReadiumLog.tag('MethodChannel');

/// Pre-existing diagnostic, kept as-is: native has been seen sending a
/// `currentLocator` with a missing or non-positive position. Logged rather than
/// dropped, because the rest of the state is still usable.
ReadiumTimebasedState _warnOnSuspiciousPosition(final ReadiumTimebasedState state) {
  state.currentLocator?.locations?.let((locations) {
    if (locations.position == null) {
      debugPrint('Received timebased player state with currentLocator missing position: $state');
    } else if (locations.position! <= 0) {
      debugPrint('Received timebased player state with currentLocator invalid position: $state');
    }
  });

  return state;
}

/// An implementation of [FlutterReadiumPlatform] that uses method channels.
class MethodChannelFlutterReadium extends FlutterReadiumPlatform {
  /// The method channel used to interact with the native platform.
  @visibleForTesting
  MethodChannel methodChannel = const MethodChannel('dk.nota.flutter_readium/main');

  /// The event channel used to receive text Locator changes from the native platform.
  @visibleForTesting
  EventChannel textLocatorChannel = const EventChannel('dk.nota.flutter_readium/text-locator');

  @visibleForTesting
  EventChannel timebasedStateChannel = const EventChannel('dk.nota.flutter_readium/timebased-state');

  @visibleForTesting
  EventChannel externalPlaybackCommandChannel = const EventChannel('dk.nota.flutter_readium/external-playback-command');

  @visibleForTesting
  EventChannel errorEventChannel = const EventChannel('dk.nota.flutter_readium/error');

  /// The event channel used to receive text Locator changes from the native platform.
  @visibleForTesting
  EventChannel readerStatusChannel = const EventChannel('dk.nota.flutter_readium/reader-status');

  @visibleForTesting
  EventChannel narrationSyncChannel = const EventChannel('dk.nota.flutter_readium/narration-sync');

  /// The method channel the native external TTS engine calls to get the audio of each utterance.
  @visibleForTesting
  MethodChannel ttsEngineChannel = const MethodChannel('dk.nota.flutter_readium/tts-engine');

  Stream<Locator>? _onTextLocatorChanged;
  Stream<ReadiumTimebasedState>? _onTimebasedPlayerStateChanged;
  Stream<ReadiumExternalPlaybackCommand>? _onExternalPlaybackCommand;
  Stream<ReadiumReaderStatus>? _onReaderStatusChanged;
  Stream<ReadiumError>? _onErrorEvent;
  Stream<bool>? _onNarrationSyncChanged;

  /// Fires whenever the Reader's current Locator changes.
  ///
  /// The underlying event channel opts in to native-side buffering so the first
  /// event is never dropped even if it fires before the Dart [onListen]
  /// handshake completes (a race that can happen when the EPUB platform view
  /// initialises faster than the asynchronous channel setup).
  ///
  /// Undecodable events are logged and dropped rather than raised on the stream.
  /// Both platforms guard against emitting one, so this is defence against a
  /// native regression — and against a Locator that decodes but fails validation.
  @override
  Stream<Locator> get onTextLocatorChanged {
    _onTextLocatorChanged ??= textLocatorChannel
        .receiveBroadcastStream()
        .map(Locator.fromJsonDynamic)
        .where((locator) => locator != null)
        .cast<Locator>()
        .asBroadcastStream();
    return _onTextLocatorChanged!;
  }

  /// Fires whenever the TimebasedNavigator changes state.
  ///
  /// Undecodable events are logged and dropped, as for [onTextLocatorChanged].
  @override
  Stream<ReadiumTimebasedState> get onTimebasedPlayerStateChanged {
    _onTimebasedPlayerStateChanged ??= timebasedStateChannel
        .receiveBroadcastStream()
        .map(ReadiumTimebasedState.fromJsonDynamic)
        .where((state) => state != null)
        .cast<ReadiumTimebasedState>()
        .map(_warnOnSuspiciousPosition)
        .asBroadcastStream();

    return _onTimebasedPlayerStateChanged!;
  }

  @override
  Stream<ReadiumExternalPlaybackCommand> get onExternalPlaybackCommand {
    _onExternalPlaybackCommand ??= externalPlaybackCommandChannel.receiveBroadcastStream().map((dynamic event) {
      final map = Map<String, dynamic>.from(event as Map);
      return ReadiumExternalPlaybackCommand.fromJson(map);
    }).asBroadcastStream();
    return _onExternalPlaybackCommand!;
  }

  /// Fires whenever the reader status changes.
  ///
  /// Like [onTextLocatorChanged], the underlying event channel opts in to
  /// native-side buffering to avoid dropping the first status event.
  @override
  Stream<ReadiumReaderStatus> get onReaderStatusChanged {
    _onReaderStatusChanged ??= readerStatusChannel.receiveBroadcastStream().map((dynamic event) {
      _log.i('Received reader status event: $event');
      try {
        return ReadiumReaderStatus.optFromString(json.decode(event) as String) ??
            ReadiumReaderStatus.optFromString(event) ??
            ReadiumReaderStatus.error;
      } on Exception catch (e) {
        _log.w('Error parsing reader status event: $e');
        return ReadiumReaderStatus.error;
      }
    }).asBroadcastStream();
    return _onReaderStatusChanged!;
  }

  @override
  Stream<ReadiumError> get onErrorEvent {
    _onErrorEvent ??= errorEventChannel.receiveBroadcastStream().map((dynamic event) {
      final jsonMap = json.decode(event as String) as Map<String, dynamic>;
      return ReadiumError.fromJson(jsonMap);
    }).asBroadcastStream();

    return _onErrorEvent!;
  }

  @override
  Stream<bool> get onNarrationSyncChanged {
    _onNarrationSyncChanged ??= narrationSyncChannel.receiveBroadcastStream().map((dynamic event) {
      if (event is bool) return event;
      try {
        return (json.decode(event as String) as bool?) ?? false;
      } on Exception catch (e) {
        _log.w('Error parsing narration sync event: $e');
        return false;
      }
    }).asBroadcastStream();
    return _onNarrationSyncChanged!;
  }

  @override
  Future<Publication> loadPublication(String pubUrl) async {
    final publicationString = await methodChannel
        .invokeMethod<String>('loadPublication', [pubUrl])
        .then<String>((dynamic result) => result);

    return Publication.fromJson(json.decode(publicationString) as Map<String, dynamic>)!;
  }

  @override
  Future<void> setCustomHeaders(Map<String, String> headers) async {
    await methodChannel.invokeMethod<void>('setCustomHeaders', {'httpHeaders': headers});
  }

  @override
  Future<void> setLogLevel(LogLevel level) async {
    await methodChannel.invokeMethod<void>('setLogLevel', level.index);
    // Set the log level for the Dart logger as well, to keep it in sync with the native side.
    ReadiumLog.setLevel(level);
  }

  @override
  Future<void> setCssInjections(List<InjectionAsset> injections) async {
    await methodChannel.invokeMethod<void>(
      'setCssInjections',
      injections.map((e) => e.toJson()).toList(),
    );
  }

  @override
  Future<void> setJavaScriptInjections(List<InjectionAsset> injections) async {
    await methodChannel.invokeMethod<void>(
      'setJavaScriptInjections',
      injections.map((e) => e.toJson()).toList(),
    );
  }

  @override
  Future<void> setAudioRecoveryPolicy(AudioRecoveryPolicy policy) async {
    await methodChannel.invokeMethod<void>('setAudioRecoveryPolicy', policy.toJson());
  }

  @override
  Future<void> setAudioSessionConfig(AudioSessionConfig config) async {
    await methodChannel.invokeMethod<void>('setAudioSessionConfig', config.toJson());
  }

  @override
  Future<Publication> openPublication(String pubUrl) async {
    final publicationString = await methodChannel
        .invokeMethod<String>('openPublication', [pubUrl])
        .then<String>((dynamic result) => result);
    return Publication.fromJson(json.decode(publicationString) as Map<String, dynamic>)!;
  }

  @override
  Future<void> closePublication() async {
    await methodChannel.invokeMethod<void>('closePublication');
    // Reset the lazy-stream fields so the next getter access creates a fresh
    // subscription and fires onListen on native before the next book's widget
    // mounts. The native side clears its event buffers in the same call, so no
    // stale locator or status from this publication will be replayed.
    _onTextLocatorChanged = null;
    _onReaderStatusChanged = null;
    _onNarrationSyncChanged = null;
  }

  @override
  Future<void> goBackward() async => await currentReaderWidget?.goBackward();

  @override
  Future<void> goForward() async => await currentReaderWidget?.goForward();

  @override
  Future<bool> goToLocator(Locator locator) async =>
      await methodChannel.invokeMethod<bool>('goToLocator', [locator.toJson()]) ?? false;

  @override
  Future<bool> goToProgression(double progression) async =>
      await methodChannel.invokeMethod<bool>('goToProgression', progression) ?? false;

  @override
  Future<void> setEPUBPreferences(EPUBPreferences preferences) async {
    _warnIfPublisherStylesOverrides(preferences);
    defaultPreferences = preferences;
    await currentReaderWidget?.setEPUBPreferences(preferences);
  }

  @override
  Future<void> setPDFPreferences(PDFPreferences preferences) async {
    defaultPDFPreferences = preferences;
    await currentReaderWidget?.setPDFPreferences(preferences);
  }

  @override
  Future<void> applyDecorations(String id, List<ReaderDecoration> decorations) async =>
      await currentReaderWidget?.applyDecorations(id, decorations);

  @override
  Future<void> ttsEnable(TTSPreferences? preferences) async =>
      await methodChannel.invokeMethod('ttsEnable', preferences?.toJson());

  @override
  Future<void> play(Locator? fromLocator) async => await methodChannel.invokeMethod('play', [fromLocator?.toJson()]);

  @override
  Future<void> stop() async => await methodChannel.invokeMethod('stop');

  @override
  Future<void> pause() async => await methodChannel.invokeMethod('pause');

  @override
  Future<void> resume() async => await methodChannel.invokeMethod('resume');

  @override
  Future<void> next() async => await methodChannel.invokeMethod('next');

  @override
  Future<void> previous() async => await methodChannel.invokeMethod('previous');

  @override
  Future<void> setDecorationStyle(ReaderDecorationStyle? utteranceDecoration, ReaderDecorationStyle? rangeDecoration) =>
      methodChannel.invokeMethod('setDecorationStyle', [utteranceDecoration?.toJson(), rangeDecoration?.toJson()]);

  @override
  Future<List<ReaderTTSVoice>> ttsGetAvailableVoices() async {
    final voicesStr = await methodChannel.invokeMethod<List<dynamic>>('ttsGetAvailableVoices');
    final voices =
        voicesStr
            ?.cast<String>()
            .map<Map<String, dynamic>>((str) => json.decode(str) as Map<String, dynamic>)
            .map<ReaderTTSVoice>((map) => ReaderTTSVoice.fromJson(map))
            .toList() ??
        <ReaderTTSVoice>[];
    return voices;
  }

  @override
  Future<void> ttsSetVoice(String voiceIdentifier, String? forLanguage) async {
    await methodChannel.invokeMethod('ttsSetVoice', [voiceIdentifier, forLanguage]);
  }

  @override
  Future<void> ttsSetPreferences(TTSPreferences preferences) =>
      methodChannel.invokeMethod('ttsSetPreferences', preferences.toJson());

  @override
  Future<void> ttsSetExternalEngine(ReaderTTSSynthesizer? synthesizer) async {
    if (synthesizer != null) {
      ttsEngineChannel.setMethodCallHandler((call) => _synthesize(call, synthesizer));
    }
    await methodChannel.invokeMethod('ttsSetExternalEngine', synthesizer != null);
  }

  Future<String> _synthesize(MethodCall call, ReaderTTSSynthesizer synthesizer) async {
    if (call.method != 'synthesize') {
      throw MissingPluginException('${call.method} is not handled on ${ttsEngineChannel.name}');
    }
    final args = Map<String, dynamic>.from(call.arguments as Map);
    try {
      return await synthesizer(ReaderTTSRequest(text: args['text'] as String, language: args['language'] as String?));
    } catch (e) {
      throw PlatformException(code: 'TTSSynthesisFailed', message: e.toString());
    }
  }

  @override
  Future<void> setNarrationSyncEnabled(bool enabled) => methodChannel.invokeMethod('setNarrationSyncEnabled', enabled);

  @override
  Future<void> audioEnable({AudioPreferences? prefs, Locator? fromLocator}) =>
      methodChannel.invokeMethod('audioEnable', [prefs?.toJson(), fromLocator?.toJson()]);

  @override
  Future<void> audioSetPreferences(AudioPreferences prefs) =>
      methodChannel.invokeMethod('audioSetPreferences', prefs.toJson());

  @override
  Future<void> audioSetVolume(double volume) => methodChannel.invokeMethod('audioSetVolume', {'volume': volume});

  @override
  Future<void> audioSeekBy(Duration offset) => methodChannel.invokeMethod('audioSeekBy', offset.inSeconds);

  @override
  Future<String> getResourceUrl(String href) async {
    final result = await methodChannel.invokeMethod<String>(
      'getResourceUrl',
      {'href': href},
    );
    if (result == null) {
      throw PlatformException(
        code: 'ResourceReadError',
        message: 'getResourceUrl returned null for href: $href',
        details: {'reason': 'notFound', 'href': href},
      );
    }
    return result;
  }

  @override
  Future<List<TextSearchResult>> searchInPublication(String searchKey) async {
    final resultList = await methodChannel.invokeMethod<List<dynamic>>('searchInPublication', searchKey);

    if (resultList == null || resultList.isEmpty) {
      return <TextSearchResult>[];
    }

    try {
      final results = resultList.map((e) => TextSearchResult.fromJsonDynamic(e)).whereType<TextSearchResult>().toList();
      return results;
    } on Exception catch (e) {
      throw Exception('Failed to parse search results: $e');
    }
  }
}

void _warnIfPublisherStylesOverrides(EPUBPreferences preferences) {
  // publisherStyles defaults to true when null — in either case the book's
  // own CSS takes precedence and the following preferences are silently ignored
  // by the Readium navigator.
  if (preferences.publisherStyles != false) {
    final ignored = <String>[
      if (preferences.fontFamily != null) 'fontFamily',
      if (preferences.fontWeight != null) 'fontWeight',
      if (preferences.letterSpacing != null) 'letterSpacing',
      if (preferences.wordSpacing != null) 'wordSpacing',
      if (preferences.lineHeight != null) 'lineHeight',
      if (preferences.textAlign != null) 'textAlign',
      if (preferences.hyphens != null) 'hyphens',
      if (preferences.ligatures != null) 'ligatures',
      if (preferences.paragraphIndent != null) 'paragraphIndent',
      if (preferences.paragraphSpacing != null) 'paragraphSpacing',
      if (preferences.textColor != null) 'textColor',
      if (preferences.backgroundColor != null) 'backgroundColor',
    ];
    if (ignored.isNotEmpty) {
      _log.w(
        'EPUBPreferences: publisherStyles is ${preferences.publisherStyles == null ? 'null (defaults to true)' : 'true'} '
        '— the following preferences will have no effect: ${ignored.join(', ')}',
      );
    }
  }
}
