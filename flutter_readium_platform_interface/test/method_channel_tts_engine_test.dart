import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter_readium_platform_interface/method_channel_flutter_readium.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  final messenger = TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  late MethodChannelFlutterReadium readium;
  late List<MethodCall> mainCalls;

  setUp(() {
    readium = MethodChannelFlutterReadium();
    mainCalls = [];
    messenger.setMockMethodCallHandler(readium.methodChannel, (call) async {
      mainCalls.add(call);
      return null;
    });
  });

  tearDown(() {
    messenger.setMockMethodCallHandler(readium.methodChannel, null);
    readium.ttsEngineChannel.setMethodCallHandler(null);
  });

  /// Sends a `synthesize` call the way the native external engine does and returns the decoded reply.
  Future<Object?> nativeSynthesize(final String method, final Map<String, Object?> args) async {
    final reply = Completer<ByteData?>();
    await messenger.handlePlatformMessage(
      readium.ttsEngineChannel.name,
      readium.ttsEngineChannel.codec.encodeMethodCall(MethodCall(method, args)),
      reply.complete,
    );
    final data = await reply.future;
    if (data == null) {
      throw MissingPluginException();
    }
    return readium.ttsEngineChannel.codec.decodeEnvelope(data);
  }

  test('ttsSetExternalEngine enables the native external engine', () async {
    await readium.ttsSetExternalEngine((_) async => '/tmp/audio.wav');

    expect(mainCalls.single.method, 'ttsSetExternalEngine');
    expect(mainCalls.single.arguments, true);
  });

  test('ttsSetExternalEngine(null) restores the platform engine', () async {
    await readium.ttsSetExternalEngine(null);

    expect(mainCalls.single.method, 'ttsSetExternalEngine');
    expect(mainCalls.single.arguments, false);
  });

  test('native synthesize calls get the path returned by the synthesizer', () async {
    final received = <(String, String?)>[];
    await readium.ttsSetExternalEngine((request) async {
      received.add((request.text, request.language));
      return '/tmp/utterance.wav';
    });

    final path = await nativeSynthesize('synthesize', {'text': 'Bonjour.', 'language': 'fr-FR'});

    expect(path, '/tmp/utterance.wav');
    expect(received, [('Bonjour.', 'fr-FR')]);
  });

  test('a missing language reaches the synthesizer as null', () async {
    String? receivedLanguage = 'unset';
    await readium.ttsSetExternalEngine((request) async {
      receivedLanguage = request.language;
      return '/tmp/utterance.wav';
    });

    await nativeSynthesize('synthesize', {'text': 'Bonjour.', 'language': null});

    expect(receivedLanguage, isNull);
  });

  test('a synthesizer failure reaches native as TTSSynthesisFailed', () async {
    await readium.ttsSetExternalEngine((_) async => throw StateError('no voice'));

    expect(
      nativeSynthesize('synthesize', {'text': 'Bonjour.', 'language': 'fr'}),
      throwsA(
        isA<PlatformException>()
            .having((e) => e.code, 'code', 'TTSSynthesisFailed')
            .having((e) => e.message, 'message', contains('no voice')),
      ),
    );
  });

  test('a running session keeps its synthesizer after the external engine is removed', () async {
    await readium.ttsSetExternalEngine((_) async => '/tmp/utterance.wav');
    await readium.ttsSetExternalEngine(null);

    expect(await nativeSynthesize('synthesize', {'text': 'Bonjour.', 'language': 'fr'}), '/tmp/utterance.wav');
  });

  test('a replaced synthesizer answers the next utterance', () async {
    await readium.ttsSetExternalEngine((_) async => '/tmp/first.wav');
    await readium.ttsSetExternalEngine((_) async => '/tmp/second.wav');

    expect(await nativeSynthesize('synthesize', {'text': 'Bonjour.', 'language': 'fr'}), '/tmp/second.wav');
  });

  test('unknown methods on the tts-engine channel are rejected', () async {
    await readium.ttsSetExternalEngine((_) async => '/tmp/utterance.wav');

    expect(nativeSynthesize('speak', {'text': 'Bonjour.'}), throwsA(isA<MissingPluginException>()));
  });
}
