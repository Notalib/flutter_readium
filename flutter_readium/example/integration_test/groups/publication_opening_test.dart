import 'package:flutter/foundation.dart' show Uint8List, kIsWeb;
import 'package:flutter/services.dart' show rootBundle;
import 'package:flutter_readium/flutter_readium.dart';
import 'package:flutter_test/flutter_test.dart';

import '../test_suite_setup.dart';
import '../test_fixtures.dart';
import '../web_resource_probe.dart' if (dart.library.js_interop) '../web_resource_probe_web.dart';

Future<Uint8List> _assetPublicationBytes(String fixtureKey) async {
  final data = await rootBundle.load('assets/pubs/$fixtureKey');
  return data.buffer.asUint8List(data.offsetInBytes, data.lengthInBytes);
}

void main() {
  final harness = suiteHarness();

  group('Publication opening contract', () {
    testWidgets('opens EPUB successfully', (_) async {
      final path = harness.fixturePath(
        FixtureKeys.reflowableEpub,
        reason: 'Fixture ${FixtureKeys.reflowableEpub} missing from asset bundle',
      );

      final pub = await harness.readium.openPublication(path);

      expect(pub.metadata.title, isNotEmpty);
      expect(pub.readingOrder, isNotEmpty);
      expect(pub.containsMediaOverlays, isFalse, reason: 'Plain EPUB should not report media overlays');
    });

    testWidgets(
      'opens PDF successfully',
      skip: kIsWeb,
      (_) async {
        final path = harness.fixturePath(
          FixtureKeys.pdfTest,
          reason: 'Fixture ${FixtureKeys.pdfTest} missing from asset bundle',
        );

        final pub = await harness.readium.openPublication(path);

        expect(pub.metadata.title, isNotEmpty);
        expect(pub.readingOrder, isNotEmpty);
        expect(pub.conformsToReadiumPDF, isTrue, reason: 'PDF fixture should conform to the Readium PDF profile');
      },
    );

    testWidgets('opens WebPub with media overlays', (_) async {
      final path = harness.fixturePath(
        FixtureKeys.overlayWebpub,
        reason: 'Fixture ${FixtureKeys.overlayWebpub} missing from asset bundle',
      );

      final pub = await harness.readium.openPublication(path);

      expect(pub.readingOrder, isNotEmpty);
      expect(pub.containsMediaOverlays, isTrue, reason: 'Overlay webpub should report media overlays');
    });

    testWidgets('opens audiobook', (_) async {
      final path = harness.fixturePath(
        FixtureKeys.audiobook,
        reason: 'Fixture ${FixtureKeys.audiobook} missing from asset bundle',
      );

      final pub = await harness.readium.openPublication(path);

      expect(pub.readingOrder, isNotEmpty);
      expect(
        pub.conformsToReadiumAudiobook,
        isTrue,
        reason: 'Audiobook fixture should conform to the Readium audiobook profile',
      );
    });

    testWidgets(
      'opens DiViNa comic',
      (_) async {
        final fixtureKey = kIsWeb ? FixtureKeys.divina : FixtureKeys.divinaComicCbz;
        final path = harness.fixturePath(
          fixtureKey,
          reason: 'Fixture $fixtureKey missing from asset bundle',
        );

        final pub = await harness.readium.openPublication(path);

        expect(
          pub.conformsToReadiumDivina,
          isTrue,
          reason: 'DiViNa fixture should conform to the Readium DiViNa profile',
        );
      },
    );

    // Runs against the real service worker and Cache Storage, which the Jest stubs only model.
    group('Zipped publication from bytes', skip: !kIsWeb, () {
      testWidgets('is served through the service worker and deleted on close', (_) async {
        final bytes = await _assetPublicationBytes(FixtureKeys.divinaComicCbz);

        final pub = await harness.readium.openPublicationFromBytes(bytes, FixtureKeys.divinaComicCbz);

        expect(pub.conformsToReadiumDivina, isTrue, reason: 'An image-only CBZ gets a DiViNa manifest');
        final selfUrl = pub.links.firstWhere((link) => link.rels.contains('self')).href;
        final pageUrl = Uri.parse(selfUrl).resolve(pub.readingOrder.first.href).toString();
        expect(await webResourceStatus(pageUrl), 200);
        expect(await webResourceStatus(pageUrl, range: 'bytes=0-9'), 206);

        final reopened = await harness.readium.openPublication(selfUrl);
        expect(reopened.readingOrder.length, pub.readingOrder.length);

        await harness.readium.closePublication();
        // The cache is deleted without the close waiting for it.
        var status = await webResourceStatus(pageUrl);
        for (var attempt = 0; attempt < 20 && status != 404; attempt++) {
          await Future<void>.delayed(const Duration(milliseconds: 100));
          status = await webResourceStatus(pageUrl);
        }
        expect(status, 404, reason: 'The archive must be gone once its publication is closed');
      });

      testWidgets('rejects an EPUB with formatNotSupported', (_) async {
        final bytes = await _assetPublicationBytes(FixtureKeys.reflowableEpub);

        await expectLater(
          harness.readium.openPublicationFromBytes(bytes, FixtureKeys.reflowableEpub),
          throwsA(
            isA<ReadiumException>().having(
              (error) => error.codeEnum,
              'codeEnum',
              ReadiumErrorCode.formatNotSupported,
            ),
          ),
        );
      });
    });

    group('Publication shapes', () {
      testWidgets('opens fixed-layout EPUB', (_) async {
        final path = harness.fixturePath(
          FixtureKeys.fixedLayout,
          reason: 'Fixture ${FixtureKeys.fixedLayout} missing',
        );

        final pub = await harness.readium.openPublication(path);

        expect(pub.readingOrder, isNotEmpty);
        expect(
          pub.metadata.presentation.layout,
          equals(EpubLayout.fixed),
          reason: 'Fixed-layout fixture should report a fixed presentation layout',
        );
      });

      testWidgets('opens guided-navigation publication', (_) async {
        final path = harness.fixturePath(
          FixtureKeys.guidedNav,
          reason: 'Fixture ${FixtureKeys.guidedNav} missing',
        );

        final pub = await harness.readium.openPublication(path);
        expect(pub.readingOrder, isNotEmpty);
      });

      testWidgets('opens comic media-overlay EPUB', (_) async {
        final path = harness.fixturePath(
          FixtureKeys.comic,
          reason: 'Fixture ${FixtureKeys.comic} missing',
        );

        final pub = await harness.readium.openPublication(path);

        expect(pub.readingOrder, isNotEmpty);
        expect(
          pub.containsMediaOverlays,
          isTrue,
          reason: 'Comic fixture should report media overlays',
        );
      });
    });
  });
}
