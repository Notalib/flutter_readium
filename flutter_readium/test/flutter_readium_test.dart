import 'dart:async';

import 'package:fake_async/fake_async.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_readium/flutter_readium.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:plugin_platform_interface/plugin_platform_interface.dart';

// ---------------------------------------------------------------------------
// Mock platform
// ---------------------------------------------------------------------------

class MockFlutterReadiumPlatform with MockPlatformInterfaceMixin implements FlutterReadiumPlatform {
  @override
  ReadiumReaderWidgetInterface? currentReaderWidget;

  @override
  EPUBPreferences? defaultPreferences;

  @override
  PDFPreferences? defaultPDFPreferences;

  final _textLocatorController = StreamController<Locator>.broadcast();
  final _statusController = StreamController<ReadiumReaderStatus>.broadcast();
  final _timebasedController = StreamController<ReadiumTimebasedState>.broadcast();
  final _externalPlaybackCommandController = StreamController<ReadiumExternalPlaybackCommand>.broadcast();
  final _errorController = StreamController<ReadiumError>.broadcast();
  final _narrationSyncController = StreamController<bool>.broadcast();

  String? methodToThrow;
  Object? errorToThrow;

  // Helper to simulate throwing an error for a specific method.
  Future<T> _maybeThrow<T>(String method, T value) async {
    if (methodToThrow == method && errorToThrow != null) {
      throw errorToThrow!;
    }
    return value;
  }

  @override
  Stream<Locator> get onTextLocatorChanged => _textLocatorController.stream;

  @override
  Stream<ReadiumReaderStatus> get onReaderStatusChanged => _statusController.stream;

  @override
  Stream<ReadiumTimebasedState> get onTimebasedPlayerStateChanged => _timebasedController.stream;

  @override
  Stream<ReadiumExternalPlaybackCommand> get onExternalPlaybackCommand => _externalPlaybackCommandController.stream;

  @override
  Stream<ReadiumError> get onErrorEvent => _errorController.stream;

  @override
  Stream<bool> get onNarrationSyncChanged => _narrationSyncController.stream;

  @override
  Future<void> setNarrationSyncEnabled(bool enabled) async {}

  @override
  void setDefaultPreferences(EPUBPreferences preferences) {
    defaultPreferences = preferences;
  }

  @override
  void setDefaultPDFPreferences(PDFPreferences preferences) {
    defaultPDFPreferences = preferences;
  }

  static Publication _pub(String title) => Publication(
    links: [],
    metadata: Metadata(
      localizedTitle: LocalizedString.fromStrings({'en': title}),
    ),
    readingOrder: [],
  );

  @override
  Future<Publication> loadPublication(String pubUrl) async => _maybeThrow('loadPublication', _pub('Loaded'));

  @override
  Future<Publication> openPublication(String pubUrl) async => _maybeThrow('openPublication', _pub('Opened'));

  @override
  Future<Publication> openPublicationFromBytes(Uint8List bytes, String fileName) async =>
      _maybeThrow('openPublicationFromBytes', _pub('OpenedFromBytes'));

  @override
  Future<void> closePublication() async {}

  @override
  Future<void> goBackward() async {}

  @override
  Future<void> goForward() async {}

  @override
  Future<bool> goToLocator(Locator locator) async => true;

  @override
  Future<bool> goToProgression(double progression) async => true;

  @override
  Future<void> setEPUBPreferences(EPUBPreferences preferences) async {}

  @override
  Future<void> setPDFPreferences(PDFPreferences preferences) async {}

  @override
  Future<void> applyDecorations(
    String id,
    List<ReaderDecoration> decorations,
  ) async {}

  @override
  Future<void> play(Locator? fromLocator) async => calls.add('play');

  @override
  Future<void> pause() async {
    calls.add('pause');
    _timebasedController.add(const ReadiumTimebasedState(state: TimebasedState.paused));
  }

  @override
  Future<void> resume() async => calls.add('resume');

  @override
  Future<void> stop() async => calls.add('stop');

  @override
  Future<void> next() async {}

  @override
  Future<void> previous() async {}

  @override
  Future<void> ttsEnable(TTSPreferences? preferences) async => calls.add('ttsEnable');

  @override
  Future<void> ttsSetPreferences(TTSPreferences preferences) async {}

  @override
  Future<void> ttsSetExternalEngine(ReaderTTSSynthesizer? synthesizer) async {}

  @override
  Future<List<ReaderTTSVoice>> ttsGetAvailableVoices() async => [];

  @override
  Future<void> ttsSetVoice(String voiceIdentifier, String? forLanguage) async {}

  @override
  Future<void> setDecorationStyle(
    ReaderDecorationStyle? utteranceDecoration,
    ReaderDecorationStyle? rangeDecoration,
  ) async {}

  @override
  Future<void> audioEnable({
    AudioPreferences? prefs,
    Locator? fromLocator,
  }) async {
    calls.add('audioEnable');
    await _maybeThrow('audioEnable', null);
  }

  @override
  Future<void> audioSetPreferences(AudioPreferences prefs) async {}

  final volumes = <double>[];

  /// Playback and volume calls, in order.
  final calls = <String>[];

  @override
  Future<void> audioSetVolume(double volume) async {
    volumes.add(volume);
    calls.add('volume $volume');
  }

  @override
  Future<void> audioSeekBy(Duration offset) async {}

  @override
  Future<void> setCustomHeaders(Map<String, String> headers) async {}

  @override
  Future<void> setLogLevel(LogLevel level) async {}

  AudioRecoveryPolicy? lastAudioRecoveryPolicy;

  @override
  Future<void> setCssInjections(List<InjectionAsset> injections) async {}

  @override
  Future<void> setJavaScriptInjections(List<InjectionAsset> injections) async {}

  @override
  Future<void> setAudioRecoveryPolicy(AudioRecoveryPolicy policy) async {
    lastAudioRecoveryPolicy = policy;
  }

  AudioSessionConfig? lastAudioSessionConfig;

  @override
  Future<void> setAudioSessionConfig(AudioSessionConfig config) async {
    lastAudioSessionConfig = config;
  }

  @override
  Future<String> getResourceUrl(String href) async => _maybeThrow('getResourceUrl', 'file:///tmp/$href');

  @override
  Future<List<TextSearchResult>> searchInPublication(String searchKey) async => [];

  void emitLocator(Locator l) => _textLocatorController.add(l);
  void emitStatus(ReadiumReaderStatus s) => _statusController.add(s);
  void emitExternalPlaybackCommand(ReadiumExternalPlaybackCommand command) =>
      _externalPlaybackCommandController.add(command);
  void emitError(ReadiumError e) => _errorController.add(e);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late FlutterReadium reader;
  late MockFlutterReadiumPlatform platform;

  setUp(() {
    platform = MockFlutterReadiumPlatform();
    FlutterReadiumPlatform.instance = platform;
    reader = FlutterReadium();
  });

  group('FlutterReadium singleton', () {
    test('returns the same instance on repeated calls', () {
      expect(FlutterReadium(), same(FlutterReadium()));
    });
  });

  group('ReadiumReaderWidget', () {
    test(
      'preserves scroll-mode page turns by default and supports disabling them',
      () {
        final publication = MockFlutterReadiumPlatform._pub('Test');

        expect(
          ReadiumReaderWidget(publication: publication).disablePageTurnsWhileScrolling,
          isFalse,
        );
        expect(
          ReadiumReaderWidget(
            publication: publication,
            disablePageTurnsWhileScrolling: true,
          ).disablePageTurnsWhileScrolling,
          isTrue,
        );
      },
    );
  });

  group('setDefaultPreferences', () {
    test('stores preferences on the platform', () {
      final prefs = EPUBPreferences(fontSize: 1.5);
      reader.setDefaultPreferences(prefs);
      expect(platform.defaultPreferences, prefs);
    });
  });

  group('setDefaultPDFPreferences', () {
    test('stores preferences on the platform', () {
      const prefs = PDFPreferences(layout: PDFLayout.scrollVertical);
      reader.setDefaultPDFPreferences(prefs);
      expect(platform.defaultPDFPreferences, prefs);
    });
  });

  group('setAudioRecoveryPolicy', () {
    test('delegates the policy to the platform', () async {
      const policy = AudioRecoveryPolicy(maxAttempts: 5, backoffBaseSeconds: 0.5);
      await reader.setAudioRecoveryPolicy(policy);
      expect(platform.lastAudioRecoveryPolicy, policy);
    });
  });

  group('setAudioSessionConfig', () {
    test('delegates the config to the platform', () async {
      const config = AudioSessionConfig(keepMicrophoneAvailable: true);
      await reader.setAudioSessionConfig(config);
      expect(platform.lastAudioSessionConfig, config);
    });
  });

  group('openPublication', () {
    test('returns a publication with the mock title', () async {
      final pub = await reader.openPublication('https://example.com/book.epub');
      expect(pub.metadata.title, 'Opened');
    });
  });

  group('openPublicationFromBytes', () {
    test('returns a publication with the mock title', () async {
      final pub = await reader.openPublicationFromBytes(Uint8List(0), 'book.webpub');
      expect(pub.metadata.title, 'OpenedFromBytes');
    });
  });

  group('loadPublication', () {
    test('returns a publication without side effects', () async {
      final pub = await reader.loadPublication('https://example.com/book.epub');
      expect(pub.metadata.title, 'Loaded');
    });

    test('maps platform domain failures to ReadiumException', () async {
      platform
        ..methodToThrow = 'loadPublication'
        ..errorToThrow = PlatformException(
          code: 'notFound',
          message: 'Publication not found',
          details: {'href': '/missing.epub', 'httpStatus': 404},
        );

      await expectLater(
        () => reader.loadPublication('https://example.com/missing.epub'),
        throwsA(
          isA<ReadiumException>()
              .having((e) => e.codeEnum, 'codeEnum', ReadiumErrorCode.notFound)
              .having((e) => e.href, 'href', '/missing.epub')
              .having((e) => e.httpStatus, 'httpStatus', 404),
        ),
      );
    });
  });

  group('audioEnable', () {
    test('maps platform domain failures to ReadiumException', () async {
      platform
        ..methodToThrow = 'audioEnable'
        ..errorToThrow = PlatformException(
          code: 'AudioStreamNetworkError',
          message: 'Timed out preparing audio playback',
          details: {'href': '/track.mp3'},
        );

      await expectLater(
        () => reader.audioEnable(),
        throwsA(
          isA<ReadiumException>()
              .having((e) => e.codeEnum, 'codeEnum', ReadiumErrorCode.audioStreamNetworkError)
              .having((e) => e.href, 'href', '/track.mp3'),
        ),
      );
    });

    test('leaves InvalidArgument platform misuse as PlatformException', () async {
      platform
        ..methodToThrow = 'audioEnable'
        ..errorToThrow = PlatformException(
          code: 'InvalidArgument',
          message: 'bad args',
        );

      await expectLater(
        () => reader.audioEnable(),
        throwsA(isA<PlatformException>().having((e) => e.code, 'code', 'InvalidArgument')),
      );
    });
  });

  group('audioSetVolume', () {
    test('clamps the volume to 0–1', () async {
      await reader.audioSetVolume(-0.5);
      await reader.audioSetVolume(0.3);
      await reader.audioSetVolume(2);

      expect(platform.volumes, [0.0, 0.3, 1.0]);
    });

    test('rejects a non-finite volume', () {
      expect(() => reader.audioSetVolume(double.nan), throwsArgumentError);
      expect(() => reader.audioSetVolume(double.infinity), throwsArgumentError);
      expect(platform.volumes, isEmpty);
    });
  });

  group('audioFadeOutAndPause', () {
    /// Starts a 5 s fade, runs [during] after 2 s, and returns the calls from then on, then the fade's result.
    List<Object?> during(Future<void> Function() during) {
      late List<String> calls;
      bool? result;
      fakeAsync((async) {
        unawaited(reader.audioSetVolume(1));
        async.flushMicrotasks();
        unawaited(reader.audioFadeOutAndPause(const Duration(seconds: 5)).then((v) => result = v));
        async.elapse(const Duration(seconds: 2));
        expect(platform.volumes.last, inExclusiveRange(0, 1));

        platform.calls.clear();
        unawaited(during());
        async.elapse(const Duration(milliseconds: 50));
        calls = [...platform.calls];
        // Leave the singleton without a fade for the next test.
        unawaited(reader.audioCancelFadeOut());
        async.elapse(const Duration(seconds: 5));
      });
      return [...calls, result];
    }

    test('pauses and sets the volume back', () {
      fakeAsync((async) {
        unawaited(reader.audioSetVolume(0.6));
        unawaited(reader.audioFadeOutAndPause(const Duration(seconds: 1)));
        async.elapse(const Duration(milliseconds: 1100));

        expect(platform.calls.sublist(platform.calls.length - 3), ['volume 0.0', 'pause', 'volume 0.6']);
      });
    });

    // Each of these starts playback, so a new one belongs here too.
    final starts = <String, Future<void> Function()>{
      'play': () => reader.play(null),
      'resume': () => reader.resume(),
      'audioEnable': () => reader.audioEnable(),
      'ttsEnable': () => reader.ttsEnable(null),
    };
    for (final MapEntry(key: name, value: start) in starts.entries) {
      test('$name cancels it and sets the volume back first', () {
        expect(during(start), ['volume 1.0', 'volume 1.0', name, false]);
      });
    }

    test('pause pauses first, then sets the volume back', () {
      expect(during(() => reader.pause()), ['pause', 'volume 1.0', true]);
    });

    test('stop stops first, then sets the volume back', () {
      expect(during(() => reader.stop()), ['stop', 'volume 1.0', false]);
    });

    test('closePublication drops it and sets the volume back', () {
      expect(during(() => reader.closePublication()), ['volume 1.0', false]);
    });

    test('audioCancelFadeOut sets the volume back without pausing', () {
      expect(during(() => reader.audioCancelFadeOut()), ['volume 1.0', false]);
    });

    test('a skip from the lock screen cancels it and sets the volume back', () {
      const skip = ReadiumExternalPlaybackCommand(action: ExternalPlaybackCommandAction.seekForward);
      expect(during(() async => platform.emitExternalPlaybackCommand(skip)), ['volume 1.0', false]);
    });

    test('seeking and navigation leave it running', () {
      final calls = during(() async {
        await reader.audioSeekBy(const Duration(seconds: 10));
        await reader.next();
        await reader.previous();
      });

      expect(calls, isNot(contains('volume 1.0')));
    });
  });

  group('goToLocator', () {
    test('returns true on success', () async {
      final locator = Locator(
        href: '/ch1.xhtml',
        type: 'application/xhtml+xml',
      );
      expect(await reader.goToLocator(locator), isTrue);
    });
  });

  group('goToProgression', () {
    test('returns true on success', () async {
      expect(await reader.goToProgression(0.5), isTrue);
    });
  });

  group('ttsGetAvailableVoices', () {
    test('returns a list (empty from mock)', () async {
      final voices = await reader.ttsGetAvailableVoices();
      expect(voices, isEmpty);
    });
  });

  group('searchInPublication', () {
    test('returns a list (empty from mock)', () async {
      final results = await reader.searchInPublication('whale');
      expect(results, isEmpty);
    });
  });

  group('onTextLocatorChanged stream', () {
    test('emits locators from the platform', () async {
      final locator = Locator(
        href: '/ch1.xhtml',
        type: 'application/xhtml+xml',
        locations: Locations(progression: 0.5, totalProgression: 0.1),
      );

      final future = reader.onTextLocatorChanged.first;
      platform.emitLocator(locator);
      expect(await future, locator);
    });
  });

  group('onReaderStatusChanged stream', () {
    test('emits reader status from the platform', () async {
      final future = reader.onReaderStatusChanged.first;
      platform.emitStatus(ReadiumReaderStatus.ready);
      expect(await future, ReadiumReaderStatus.ready);
    });
  });

  group('onExternalPlaybackCommand stream', () {
    test('emits commands from the platform', () async {
      const command = ReadiumExternalPlaybackCommand(
        action: ExternalPlaybackCommandAction.seekForward,
      );
      final future = reader.onExternalPlaybackCommand.first;

      platform.emitExternalPlaybackCommand(command);

      expect(await future, same(command));
    });
  });

  group('onErrorEvent stream', () {
    test('emits errors from the platform', () async {
      final error = ReadiumError('something went wrong', code: 'ERR_42');
      final future = reader.onErrorEvent.first;
      platform.emitError(error);
      expect(await future, error);
    });
  });

  group('skipToNextTOC', () {
    test('throws when current href not in TOC', () async {
      final pub = Publication(
        links: [],
        metadata: Metadata(
          localizedTitle: LocalizedString.fromStrings({'en': 'Test'}),
        ),
        readingOrder: [],
        tableOfContents: [
          Link(href: '/ch1.xhtml'),
          Link(href: '/ch2.xhtml'),
        ],
      );
      await expectLater(
        () => reader.skipToNextTOC(
          publication: pub,
          currentTocHref: '/unknown.xhtml',
        ),
        throwsA(isA<ReadiumException>()),
      );
    });

    test('throws when already at last chapter', () async {
      final pub = Publication(
        links: [],
        metadata: Metadata(
          localizedTitle: LocalizedString.fromStrings({'en': 'Test'}),
        ),
        readingOrder: [],
        tableOfContents: [
          Link(href: '/ch1.xhtml'),
          Link(href: '/ch2.xhtml'),
        ],
      );
      await expectLater(
        () => reader.skipToNextTOC(
          publication: pub,
          currentTocHref: '/ch2.xhtml',
        ),
        throwsA(isA<ReadiumException>()),
      );
    });
  });

  group('toPhysicalPageIndex', () {
    test('throws when page not found', () async {
      final pub = Publication(
        links: [],
        metadata: Metadata(
          localizedTitle: LocalizedString.fromStrings({'en': 'Test'}),
        ),
        readingOrder: [],
      );
      await expectLater(
        () => reader.toPhysicalPageIndex('999', pub),
        throwsA(isA<ReadiumException>()),
      );
    });
  });

  group('ReadiumResourceImageProvider', () {
    test('converts platform resource-load failures to ReadiumException', () async {
      platform
        ..methodToThrow = 'getResourceUrl'
        ..errorToThrow = PlatformException(
          code: 'notFound',
          message: 'Resource not found',
          details: {'href': 'images/cover.png'},
        );

      final provider = ReadiumResourceImageProvider('images/cover.png', platform);
      final stream = provider.resolve(ImageConfiguration.empty);

      final errorCompleter = Completer<Object>();
      late ImageStreamListener listener;
      listener = ImageStreamListener(
        (image, synchronousCall) {},
        onError: (error, stackTrace) {
          errorCompleter.complete(error);
          stream.removeListener(listener);
        },
      );
      stream.addListener(listener);

      final error = await errorCompleter.future;
      expect(
        error,
        isA<ReadiumException>().having((e) => e.codeEnum, 'codeEnum', ReadiumErrorCode.notFound),
      );
    });
  });
}
