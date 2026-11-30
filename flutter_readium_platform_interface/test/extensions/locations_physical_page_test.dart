import 'package:flutter_readium_platform_interface/flutter_readium_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('Locations.physicalPage', () {
    test('reads the physicalPage location sent by the native readers', () {
      expect(const Locations(additionalProperties: {'physicalPage': 'iv'}).physicalPage, 'iv');
    });

    test('falls back to a legacy physicalPage fragment', () {
      expect(const Locations(fragments: ['physicalPage=42']).physicalPage, '42');
    });

    test('prefers the physicalPage location over the fragment', () {
      const locations = Locations(fragments: ['physicalPage=1'], additionalProperties: {'physicalPage': '2'});
      expect(locations.physicalPage, '2');
    });

    test('is null without a page', () {
      expect(const Locations().physicalPage, isNull);
    });
  });

  group('Locations.copyWithPhysicalPageNumber', () {
    test('sets the page on locations without one', () {
      expect(const Locations().copyWithPhysicalPageNumber('42').physicalPage, '42');
    });

    test('replaces the physicalPage location', () {
      const locations = Locations(additionalProperties: {'physicalPage': '21'});
      expect(locations.copyWithPhysicalPageNumber('22').physicalPage, '22');
    });

    test('null removes the physicalPage location', () {
      const locations = Locations(additionalProperties: {'physicalPage': '21'});
      final cleared = locations.copyWithPhysicalPageNumber(null);
      expect(cleared.physicalPage, isNull);
      expect(cleared.additionalProperties.containsKey('physicalPage'), isFalse);
    });

    test('replaces a legacy fragment and drops it', () {
      const locations = Locations(fragments: ['physicalPage=1', 't=3']);
      final updated = locations.copyWithPhysicalPageNumber('2');
      expect(updated.physicalPage, '2');
      expect(updated.fragments, ['t=3']);
    });

    test('null removes both the location and a legacy fragment', () {
      const locations = Locations(fragments: ['physicalPage=1'], additionalProperties: {'physicalPage': '2'});
      final cleared = locations.copyWithPhysicalPageNumber(null);
      expect(cleared.physicalPage, isNull);
      expect(cleared.fragments, isEmpty);
    });

    test('keeps other additional properties', () {
      const locations = Locations(additionalProperties: {'tocHref': 'ch1.xhtml', 'physicalPage': '1'});
      final updated = locations.copyWithPhysicalPageNumber('2');
      expect(updated.tocHref, 'ch1.xhtml');
      expect(updated.physicalPage, '2');
    });
  });
}
