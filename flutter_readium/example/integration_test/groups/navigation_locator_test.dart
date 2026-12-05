import 'dart:math' as math;

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/widgets.dart';
import 'package:flutter_readium/flutter_readium.dart';
import 'package:flutter_test/flutter_test.dart';

import '../readium_integration_harness.dart';
import '../test_suite_setup.dart';
import '../test_fixtures.dart';

void main() {
  final harness = suiteHarness();

  group('Navigation and locator round-tripping', () {
    testWidgets(
      'Android EPUB immediate goToLocator settles on the requested resource',
      (tester) async {
        final path = harness.fixturePath(
          FixtureKeys.reflowableEpub,
          reason: 'Fixture ${FixtureKeys.reflowableEpub} missing from asset bundle',
        );
        final pub = await harness.readium.openPublication(path);
        expect(pub.readingOrder.length, greaterThan(1));

        final initialLocator = pub.locatorFromLink(pub.readingOrder.first)!;
        final targetLocator = pub.locatorFromLink(pub.readingOrder[1])!;
        final locators = <Locator>[];
        final watch = Stopwatch()..start();
        final events = <String>[];
        final locatorSub = harness.readium.onTextLocatorChanged.listen((locator) {
          locators.add(locator);
          events.add('${watch.elapsedMilliseconds}ms locator=${locator.href}');
        });
        addTearDown(locatorSub.cancel);

        await tester.pumpWidget(bareReaderApp(pub, initialLocator: initialLocator));
        await tester.pump();

        events.add('${watch.elapsedMilliseconds}ms goToLocator requested');
        final navigated = await harness.readium.goToLocator(targetLocator);
        events.add('${watch.elapsedMilliseconds}ms goToLocator returned $navigated');
        expect(navigated, isTrue, reason: 'goToLocator should report success');

        await waitWithPump(
          tester,
          () => locators.isNotEmpty && locators.last.href == targetLocator.href,
          timeout: firstMountTimeout,
          reason: 'Immediate goToLocator did not settle on the requested resource',
          diagnostics: () => events.join(' | '),
        );
        await waitForListStable(tester, locators);

        expect(
          locators.last.href,
          equals(targetLocator.href),
          reason: 'The initial restore must not overwrite the explicit jump | ${events.join(' | ')}',
        );

        await tester.pumpWidget(const SizedBox());
      },
      skip: !isAndroid(),
    );

    testWidgets('EPUB goForward emits a new textLocator', (tester) async {
      final path = harness.fixturePath(
        FixtureKeys.reflowableEpub,
        reason: 'Fixture ${FixtureKeys.reflowableEpub} missing from asset bundle',
      );
      final pub = await harness.readium.openPublication(path);

      final locators = <Locator>[];
      ReadiumReaderStatus? readerStatus;
      final readerStatusSub = harness.readium.onReaderStatusChanged.listen((status) => readerStatus = status);
      final textLocatorSub = harness.readium.onTextLocatorChanged.listen(locators.add);
      addTearDown(textLocatorSub.cancel);
      addTearDown(readerStatusSub.cancel);

      await tester.pumpWidget(bareReaderApp(pub));

      await waitWithPump(
        tester,
        () => locators.isNotEmpty,
        timeout: firstMountTimeout,
        reason: 'ReadiumReaderWidget never emitted an initial textLocator',
        diagnostics: () => 'readerStatus=$readerStatus, locators=${locators.length}',
      );
      await waitForListStable(tester, locators);
      final initialLocator = locators.last;

      expect(
        readerStatus,
        equals(ReadiumReaderStatus.ready),
        reason: 'Reader should be in ready status after widget has mounted',
      );

      await harness.readium.goForward();

      await waitWithPump(
        tester,
        () => locators.last != initialLocator,
        timeout: const Duration(seconds: 15),
        reason: 'goForward() did not produce a new textLocator',
      );
      expect(
        locators.last,
        isNot(equals(initialLocator)),
        reason: 'goForward() should emit a textLocator distinct from the initial one.',
      );

      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('EPUB progressionEnd reaches 1 once the end of a resource is visible', (tester) async {
      final path = harness.fixturePath(
        FixtureKeys.reflowableEpub,
        reason: 'Fixture ${FixtureKeys.reflowableEpub} missing from asset bundle',
      );
      final pub = await harness.readium.openPublication(path);

      final locators = <Locator>[];
      final sub = harness.readium.onTextLocatorChanged.listen(locators.add);
      addTearDown(sub.cancel);

      String describe(Locator l) =>
          '${l.href} progression=${l.locations?.progression} progressionEnd=${l.locations?.progressionEnd}';

      await tester.pumpWidget(bareReaderApp(pub));
      await waitWithPump(
        tester,
        () => locators.isNotEmpty,
        timeout: firstMountTimeout,
        reason: 'ReadiumReaderWidget never emitted an initial textLocator',
      );
      await waitForListStable(tester, locators);

      // Paginated: page forward until we have left a resource that spans several pages.
      // Every resource we leave must have shown its end, and a long one starts well below 1.
      final maxEndByHref = <String, double>{};
      final trail = <String>[];
      Locator? longStart;
      for (var step = 0; step < 40; step++) {
        final current = locators.last;
        trail.add(describe(current));
        final end = current.locations?.progressionEnd;
        expect(end, isNotNull, reason: 'Missing progressionEnd: ${describe(current)}');
        expect(end, inInclusiveRange(0.0, 1.0), reason: describe(current));
        expect(end, greaterThanOrEqualTo(current.locations?.progression ?? 0), reason: describe(current));
        maxEndByHref.update(current.href, (v) => math.max(v, end!), ifAbsent: () => end!);
        if (longStart == null && end! < 0.5 && (current.locations?.progression ?? 0) < 0.01) {
          longStart = current;
        }
        if (longStart != null && current.href != longStart.href) break;

        await harness.readium.goForward();
        await waitWithPump(
          tester,
          () => locators.last != current,
          timeout: const Duration(seconds: 15),
          reason: 'goForward() produced no new locator after ${describe(current)}',
        );
        await waitForListStable(tester, locators);
      }

      expect(longStart, isNotNull, reason: 'No multi-page resource found | ${trail.join(' | ')}');
      final leftHrefs = maxEndByHref.keys.where((href) => href != locators.last.href);
      for (final href in leftHrefs) {
        expect(
          maxEndByHref[href],
          greaterThanOrEqualTo(0.98),
          reason: 'Left $href without progressionEnd reaching 1 | ${trail.join(' | ')}',
        );
      }

      // Scroll mode: the top of a tall resource reports less than 1, its bottom reports 1.
      await harness.readium.setEPUBPreferences(EPUBPreferences(scroll: true));
      Future<Locator> goToProgression(String href, double progression) async {
        final before = locators.last;
        await harness.readium.goToLocator(
          Locator(
            href: href,
            type: longStart!.type,
            locations: Locations(progression: progression),
          ),
        );
        // A jump to where the reader already is emits nothing, so a timeout is not a failure here.
        await waitWithPump(
          tester,
          () => locators.last != before && locators.last.href == href,
          timeout: const Duration(seconds: 5),
          failOnTimeout: false,
        );
        await waitForListStable(tester, locators);
        expect(locators.last.href, href, reason: 'Scroll-mode goToLocator($href, $progression) did not settle');
        return locators.last;
      }

      // A screen in scroll mode can hold several pages, so a resource that spans pages may still fit.
      Locator? top;
      final scrollTrail = <String>[];
      for (final link in pub.readingOrder) {
        final candidate = await goToProgression(link.href, 0);
        scrollTrail.add(describe(candidate));
        if ((candidate.locations?.progressionEnd ?? 1) < 0.98) {
          top = candidate;
          break;
        }
      }
      expect(top, isNotNull, reason: 'No resource taller than the viewport | ${scrollTrail.join(' | ')}');
      expect(top!.locations?.progressionEnd, greaterThan(0), reason: 'Scroll top: ${describe(top)}');

      // At the bottom, progression is the top edge of the viewport, so it stays below 1.
      final bottom = await goToProgression(top.href, 1);
      expect(
        bottom.locations?.progression,
        greaterThan(top.locations?.progression ?? 0),
        reason: 'Scroll bottom: ${describe(bottom)}',
      );
      expect(
        bottom.locations?.progressionEnd,
        greaterThanOrEqualTo(0.98),
        reason: 'Scroll bottom: ${describe(bottom)}',
      );

      await tester.pumpWidget(const SizedBox());
    });

    // Web still reports true for every jump (#370).
    testWidgets('goToLocator returns false without an open publication', skip: kIsWeb, (_) async {
      final navigated = await harness.readium.goToLocator(
        Locator(
          href: 'chapter1.xhtml',
          type: 'application/xhtml+xml',
          locations: const Locations(progression: 0.5),
        ),
      );
      expect(navigated, isFalse, reason: 'goToLocator must not report success without a publication');
    });

    testWidgets('EPUB goToLocator round-trips back to a saved position', (tester) async {
      final path = harness.fixturePath(
        FixtureKeys.reflowableEpub,
        reason: 'Fixture ${FixtureKeys.reflowableEpub} missing from asset bundle',
      );
      final pub = await harness.readium.openPublication(path);

      final locators = <Locator>[];
      final sub = harness.readium.onTextLocatorChanged.listen(locators.add);
      addTearDown(sub.cancel);

      ReadiumReaderStatus? readerStatus;
      final readerStatusSub = harness.readium.onReaderStatusChanged.listen((status) => readerStatus = status);
      addTearDown(readerStatusSub.cancel);

      await tester.pumpWidget(bareReaderApp(pub));

      await waitWithPump(
        tester,
        () => locators.isNotEmpty,
        timeout: firstMountTimeout,
        reason: 'No initial textLocator emitted',
        diagnostics: () => 'readerStatus=$readerStatus, locators=${locators.length}',
      );
      await waitForListStable(tester, locators);
      final savedLocator = locators.last;

      await harness.readium.goForward();
      await waitWithPump(
        tester,
        () => locators.last != savedLocator,
        timeout: const Duration(seconds: 30),
        reason: 'goForward() did not produce a new locator',
      );
      await waitForListStable(tester, locators);
      final afterForward = locators.last;

      final ok = await harness.readium.goToLocator(savedLocator);
      expect(ok, isTrue, reason: 'goToLocator should report success');

      await waitWithPump(
        tester,
        () =>
            locators.last != afterForward &&
            locators.last.href == savedLocator.href &&
            (savedLocator.locations?.cssSelector == null ||
                locators.last.locations?.cssSelector == savedLocator.locations?.cssSelector),
        timeout: const Duration(seconds: 30),
        reason: 'goToLocator() did not emit a new textLocator',
      );
      expect(
        locators.last.href,
        equals(savedLocator.href),
        reason: 'Restored locator should point to the saved resource',
      );

      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('EPUB goToLocator round-trips cssSelector precision', (tester) async {
      final path = harness.fixturePath(
        FixtureKeys.reflowableEpub,
        reason: 'Fixture ${FixtureKeys.reflowableEpub} missing from asset bundle',
      );
      final pub = await harness.readium.openPublication(path);

      final locators = <Locator>[];
      final sub = harness.readium.onTextLocatorChanged.listen(locators.add);
      addTearDown(sub.cancel);

      await tester.pumpWidget(bareReaderApp(pub));
      await waitWithPump(
        tester,
        () => locators.isNotEmpty,
        timeout: firstMountTimeout,
        reason: 'No initial textLocator emitted',
      );
      await waitForListStable(tester, locators);
      final savedLocator = locators.last;
      final savedCssSelector = savedLocator.locations?.cssSelector;

      await harness.readium.goForward();
      await waitWithPump(
        tester,
        () => locators.last != savedLocator,
        timeout: const Duration(seconds: 30),
        reason: 'goForward() did not produce a new locator',
      );

      final ok = await harness.readium.goToLocator(savedLocator);
      expect(ok, isTrue, reason: 'goToLocator should report success');
      // Wait on the cssSelector too, not just the href: onTextLocatorChanged has two
      // producers — the raw navigator location and the enriched page-changed locator,
      // and only the latter carries cssSelector. Settling on href alone can read the
      // raw one and see a null selector before the enriched emission lands.
      await waitWithPump(
        tester,
        () =>
            locators.last.href == savedLocator.href &&
            (savedCssSelector == null || locators.last.locations?.cssSelector == savedCssSelector),
        timeout: const Duration(seconds: 30),
        reason: 'goToLocator() did not return to the saved resource with its cssSelector',
        diagnostics: () => 'last=${locators.last}',
      );
      expect(locators.last.href, equals(savedLocator.href));

      if (savedCssSelector != null) {
        expect(
          locators.last.locations?.cssSelector,
          equals(savedCssSelector),
          reason: 'Restored locator should round-trip the saved cssSelector precisely',
        );
      }

      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('DiViNa goForward/goBackward changes and restores locator', (tester) async {
      final fixtureKey = kIsWeb ? FixtureKeys.divina : FixtureKeys.divinaComicCbz;
      final path = harness.fixturePath(
        fixtureKey,
        reason: 'Fixture $fixtureKey missing from asset bundle',
      );
      final pub = await harness.readium.openPublication(path);

      final locators = <Locator>[];
      final sub = harness.readium.onTextLocatorChanged.listen(locators.add);
      addTearDown(sub.cancel);

      ReadiumReaderStatus? readerStatus;
      final readerStatusSub = harness.readium.onReaderStatusChanged.listen((status) => readerStatus = status);
      addTearDown(readerStatusSub.cancel);

      await tester.pumpWidget(bareReaderApp(pub));

      await waitWithPump(
        tester,
        () => locators.isNotEmpty,
        timeout: firstMountTimeout,
        reason: 'DiViNa reader never emitted an initial textLocator',
        diagnostics: () => 'readerStatus=$readerStatus, locators=${locators.length}',
      );
      await waitForListStable(tester, locators);
      final initialLocator = locators.last;

      await harness.readium.goForward();
      await waitWithPump(
        tester,
        () => locators.last.href != initialLocator.href,
        timeout: const Duration(seconds: 15),
        reason: 'goForward() did not produce a new DiViNa locator',
      );
      final afterForward = locators.last;

      expect(
        afterForward.href,
        isNot(equals(initialLocator.href)),
        reason: 'goForward() should move away from the initial DiViNa resource',
      );

      await harness.readium.goBackward();
      await waitWithPump(
        tester,
        () => locators.last.href == initialLocator.href,
        timeout: const Duration(seconds: 15),
        reason: 'goBackward() did not produce a new DiViNa locator',
      );
      expect(
        locators.last.href,
        equals(initialLocator.href),
        reason: 'goBackward() should return to the initial DiViNa resource',
      );

      await tester.pumpWidget(const SizedBox());
    });

    testWidgets(
      'paginated PDF goForward/goBackward step exactly one page',
      (tester) async {
        final path = harness.fixturePath(
          FixtureKeys.timeMachinePdf,
          reason: 'Fixture ${FixtureKeys.timeMachinePdf} missing from asset bundle',
        );
        final pub = await harness.readium.openPublication(path);

        final locators = <Locator>[];
        final sub = harness.readium.onTextLocatorChanged.listen(locators.add);
        addTearDown(sub.cancel);

        ReadiumReaderStatus? readerStatus;
        final readerStatusSub = harness.readium.onReaderStatusChanged.listen((status) => readerStatus = status);
        addTearDown(readerStatusSub.cancel);

        await tester.pumpWidget(bareReaderApp(pub));

        await waitWithPump(
          tester,
          () => locators.isNotEmpty,
          timeout: firstMountTimeout,
          reason: 'No initial textLocator emitted',
          diagnostics: () => 'readerStatus=$readerStatus, locators=${locators.length}',
        );

        await harness.readium.setPDFPreferences(const PDFPreferences(layout: PDFLayout.paginated));
        await waitForListStable(tester, locators);
        final startPage = locators.last.locations!.position!;

        await harness.readium.goForward();
        await waitWithPump(
          tester,
          () => locators.last.locations?.position == startPage + 1,
          timeout: const Duration(seconds: 15),
          reason: 'goForward() did not settle on startPage + 1 (start=$startPage)',
        );
        expect(locators.last.locations?.position, equals(startPage + 1));

        final afterForward = locators.last.locations!.position!;
        await harness.readium.goBackward();
        await waitWithPump(
          tester,
          () => locators.last.locations?.position == afterForward - 1,
          timeout: const Duration(seconds: 15),
          reason: 'goBackward() did not return to afterForward - 1 (afterForward=$afterForward)',
        );
        expect(locators.last.locations?.position, equals(afterForward - 1));

        await tester.pumpWidget(const SizedBox());
      },
      skip: kIsWeb,
    );

    testWidgets(
      'vertical-scroll PDF goForward/goBackward advances and retreats page position',
      (tester) async {
        final path = harness.fixturePath(
          FixtureKeys.timeMachinePdf,
          reason: 'Fixture ${FixtureKeys.timeMachinePdf} missing from asset bundle',
        );
        final pub = await harness.readium.openPublication(path);

        final locators = <Locator>[];
        final sub = harness.readium.onTextLocatorChanged.listen(locators.add);
        addTearDown(sub.cancel);

        ReadiumReaderStatus? readerStatus;
        final readerStatusSub = harness.readium.onReaderStatusChanged.listen((status) => readerStatus = status);
        addTearDown(readerStatusSub.cancel);

        await tester.pumpWidget(bareReaderApp(pub));

        await waitWithPump(
          tester,
          () => locators.isNotEmpty,
          timeout: firstMountTimeout,
          reason: 'No initial textLocator emitted',
          diagnostics: () => 'readerStatus=$readerStatus, locators=${locators.length}',
        );

        await harness.readium.setPDFPreferences(const PDFPreferences(layout: PDFLayout.scrollVertical));
        await waitForListStable(tester, locators);
        final startPage = locators.last.locations!.position!;

        await harness.readium.goForward();
        await waitWithPump(
          tester,
          () => (locators.last.locations?.position ?? startPage) > startPage,
          timeout: const Duration(seconds: 15),
          reason: 'goForward() did not advance past the start page (start=$startPage)',
        );
        final advanced = locators.last.locations!.position!;
        expect(advanced, greaterThan(startPage));

        await harness.readium.goBackward();
        await waitWithPump(
          tester,
          () => (locators.last.locations?.position ?? advanced) < advanced,
          timeout: const Duration(seconds: 15),
          reason: 'goBackward() did not retreat past the advanced page (advanced=$advanced)',
        );
        expect(locators.last.locations!.position, lessThan(advanced));

        await tester.pumpWidget(const SizedBox());
      },
      skip: kIsWeb,
    );

    testWidgets(
      'PDF goToLocator round-trips back to a saved page',
      (tester) async {
        final path = harness.fixturePath(
          FixtureKeys.timeMachinePdf,
          reason: 'Fixture ${FixtureKeys.timeMachinePdf} missing from asset bundle',
        );
        final pub = await harness.readium.openPublication(path);

        final locators = <Locator>[];
        final sub = harness.readium.onTextLocatorChanged.listen(locators.add);
        addTearDown(sub.cancel);

        await tester.pumpWidget(bareReaderApp(pub));

        await waitWithPump(
          tester,
          () => locators.isNotEmpty,
          timeout: firstMountTimeout,
          reason: 'No initial locator emitted',
        );
        await waitForListStable(tester, locators);

        final baselinePage = locators.last.locations!.position!;
        await harness.readium.goForward();
        await waitWithPump(
          tester,
          () => locators.last.locations?.position != baselinePage,
          timeout: const Duration(seconds: 15),
          reason: 'goForward() did not produce a new locator (baseline=$baselinePage)',
        );
        await waitForListStable(tester, locators);
        final savedLocator = locators.last;
        final savedPage = savedLocator.locations!.position!;

        await harness.readium.goForward();
        await waitWithPump(
          tester,
          () => locators.last.locations?.position != savedPage,
          timeout: const Duration(seconds: 15),
          reason: 'second goForward() did not produce a new locator (saved=$savedPage)',
        );
        final afterSecondForward = locators.last;

        final ok = await harness.readium.goToLocator(savedLocator);
        expect(ok, isTrue, reason: 'goToLocator should report success');

        await waitWithPump(
          tester,
          () => locators.last.locations?.position == savedPage,
          timeout: const Duration(seconds: 15),
          reason: 'goToLocator() did not settle on the saved page (saved=$savedPage, lastBefore=$afterSecondForward)',
        );

        expect(
          locators.last.locations?.position,
          equals(savedPage),
          reason: 'Restored locator should be on the saved page',
        );

        await tester.pumpWidget(const SizedBox());
      },
      skip: kIsWeb,
    );

    testWidgets(
      'fixed-layout EPUB opens and navigates',
      (tester) async {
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

        final locators = <Locator>[];
        final sub = harness.readium.onTextLocatorChanged.listen(locators.add);
        addTearDown(sub.cancel);

        await tester.pumpWidget(bareReaderApp(pub));
        await waitWithPump(
          tester,
          () => locators.isNotEmpty,
          timeout: firstMountTimeout,
          reason: 'Fixed-layout reader never emitted an initial textLocator',
        );
        await waitForListStable(tester, locators);
        final initialLocator = locators.last;

        await harness.readium.goForward();
        await waitWithPump(
          tester,
          () => locators.last.href != initialLocator.href,
          timeout: const Duration(seconds: 15),
          reason: 'goForward() did not produce a new textLocator in fixed-layout EPUB',
        );
        final afterForward = locators.last;

        expect(
          afterForward,
          isNot(equals(initialLocator)),
          reason: 'goForward() should move away from the initial fixed-layout locator',
        );

        await harness.readium.goBackward();
        await waitWithPump(
          tester,
          () => locators.last.href == initialLocator.href,
          timeout: const Duration(seconds: 15),
          reason: 'goBackward() did not produce a new textLocator in fixed-layout EPUB',
        );
        expect(
          locators.last.href,
          equals(initialLocator.href),
          reason: 'goBackward() should return to the initial fixed-layout resource',
        );

        await tester.pumpWidget(const SizedBox());
      },
    );
  });
}
