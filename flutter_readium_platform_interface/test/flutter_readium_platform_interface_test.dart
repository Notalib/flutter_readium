import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter_readium_platform_interface/method_channel_flutter_readium.dart';
import 'package:flutter_readium_platform_interface/src/index.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('$MethodChannelFlutterReadium', () {
    final log = <MethodCall>[];
    late MethodChannelFlutterReadium methodChannelReadium;
    final testTextLocator = Locator(
      href: 'chapter1.html',
      type: 'text/xhtml',
      locations: Locations(cssSelector: '#loc1'),
      text: LocatorText(before: 'a', highlight: 'b', after: 'c'),
    );
    const testExternalPlaybackCommand = ReadiumExternalPlaybackCommand(
      action: ExternalPlaybackCommandAction.seekTo,
      position: Duration(seconds: 42),
    );

    setUp(() async {
      methodChannelReadium = MethodChannelFlutterReadium();

      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(
        methodChannelReadium.methodChannel,
        (
          methodCall,
        ) async {
          log.add(methodCall);
          return null;
        },
      );
      log.clear();

      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(
        MethodChannel(methodChannelReadium.textLocatorChannel.name),
        (methodCall) async {
          switch (methodCall.method) {
            case 'listen':
              await TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.handlePlatformMessage(
                methodChannelReadium.textLocatorChannel.name,
                methodChannelReadium.textLocatorChannel.codec.encodeSuccessEnvelope(
                  jsonEncode(testTextLocator.toJson()),
                ),
                (_) {},
              );
              break;
            case 'cancel':
            default:
              return null;
          }
          return null;
        },
      );

      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(
        MethodChannel(methodChannelReadium.externalPlaybackCommandChannel.name),
        (methodCall) async {
          switch (methodCall.method) {
            case 'listen':
              await TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.handlePlatformMessage(
                methodChannelReadium.externalPlaybackCommandChannel.name,
                methodChannelReadium.externalPlaybackCommandChannel.codec.encodeSuccessEnvelope(
                  testExternalPlaybackCommand.toJson(),
                ),
                (_) {},
              );
              break;
            case 'cancel':
            default:
              return null;
          }
          return null;
        },
      );
    });

    test(
      'onTextLocatorChanged emits the locator sent from the platform',
      () async {
        final result = await methodChannelReadium.onTextLocatorChanged.first;
        expect(result, testTextLocator);
      },
    );

    test('setAudioSessionConfig invokes the channel with a flat map (not json-encoded)', () async {
      const config = AudioSessionConfig(keepMicrophoneAvailable: true);
      await methodChannelReadium.setAudioSessionConfig(config);
      expect(
        log,
        contains(
          isA<MethodCall>().having((c) => c.method, 'method', 'setAudioSessionConfig').having(
            (c) => c.arguments,
            'arguments',
            {'keepMicrophoneAvailable': true},
          ),
        ),
      );
    });

    test('setAudioRecoveryPolicy invokes the channel with a flat map (not json-encoded)', () async {
      const policy = AudioRecoveryPolicy(
        maxAttempts: 5,
        backoffBaseSeconds: 2.0,
        stallTimeoutSeconds: 15.0,
      );
      await methodChannelReadium.setAudioRecoveryPolicy(policy);
      expect(
        log,
        contains(
          isA<MethodCall>()
              .having((c) => c.method, 'method', 'setAudioRecoveryPolicy')
              .having((c) => c.arguments, 'arguments', policy.toJson()),
        ),
      );
    });

    test(
      'onExternalPlaybackCommand emits the command sent from the platform',
      () async {
        final result = await methodChannelReadium.onExternalPlaybackCommand.first;
        expect(result.action, testExternalPlaybackCommand.action);
        expect(result.position, testExternalPlaybackCommand.position);
      },
    );

    test('onExternalPlaybackCommand keeps its subscription across publication closes', () async {
      final stream = methodChannelReadium.onExternalPlaybackCommand;

      await methodChannelReadium.closePublication();

      expect(methodChannelReadium.onExternalPlaybackCommand, same(stream));
    });

    test('closePublication resets the locator, status and narration-sync streams', () async {
      final streams = <String, Stream<Object?> Function()>{
        'onTextLocatorChanged': () => methodChannelReadium.onTextLocatorChanged,
        'onReaderStatusChanged': () => methodChannelReadium.onReaderStatusChanged,
        'onNarrationSyncChanged': () => methodChannelReadium.onNarrationSyncChanged,
      };
      final before = {for (final e in streams.entries) e.key: e.value()};

      await methodChannelReadium.closePublication();

      // A fresh stream means a fresh native listen, so no event buffered for the closed publication is replayed.
      for (final e in streams.entries) {
        expect(e.value(), isNot(same(before[e.key])), reason: e.key);
      }
    });

    test('setPDFPreferences stores the preferences as the default for later readers', () async {
      const preferences = PDFPreferences(layout: PDFLayout.paginated);

      await methodChannelReadium.setPDFPreferences(preferences);

      expect(methodChannelReadium.defaultPDFPreferences?.toJson(), preferences.toJson());
    });

    test('setNarrationSyncEnabled invokes the channel with the bool argument', () async {
      await methodChannelReadium.setNarrationSyncEnabled(true);
      await methodChannelReadium.setNarrationSyncEnabled(false);
      expect(
        log,
        containsAllInOrder(<Matcher>[
          isA<MethodCall>()
              .having((c) => c.method, 'method', 'setNarrationSyncEnabled')
              .having((c) => c.arguments, 'arguments', true),
          isA<MethodCall>()
              .having((c) => c.method, 'method', 'setNarrationSyncEnabled')
              .having((c) => c.arguments, 'arguments', false),
        ]),
      );
    });
  });
}
