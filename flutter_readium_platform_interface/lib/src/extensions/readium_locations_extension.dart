import 'package:collection/collection.dart';
import 'package:meta/meta.dart';

import '../shared/index.dart';
import '../shared/publication.dart';
import 'index.dart';

extension LocationExtension on Locations {
  TimeFragment? get timeFragment => fragments.map((final e) => TimeFragment.fromFragment(e)).nonNulls.firstOrNull;

  String? get tocHref => this['tocHref'] as String?;

  /// Progression within the resource at the viewport's trailing edge (bottom in scroll mode), between 0 and 1.
  /// Reaches 1 when the end of the resource is visible, which [Locations.progression] (the leading edge) cannot show.
  double? get progressionEnd => (this['progressionEnd'] as num?)?.toDouble();

  Locations copyWithTimeFragment(final TimeFragment? fragment) {
    final newFragments = [
      ...fragments.where((final e) => TimeFragment.fromFragment(e) == null),
      if (fragment != null) fragment.fragment,
    ];

    return copyWith(fragments: newFragments);
  }

  /// Sets the `physicalPage` location read by [physicalPage]; `null` removes it.
  ///
  /// Any legacy `physicalPage=` fragment is dropped so it cannot resurface as fallback.
  Locations copyWithPhysicalPageNumber(final String? index) => copyWith(
    fragments: fragments.where((final e) => !e.startsWith('physicalPage=')).toList(),
    additionalProperties: <String, dynamic>{'physicalPage': index},
  );

  Locations copyWithPage(final int? index) {
    final newFragments = [
      ...fragments.where((final e) => !e.startsWith('page=')),
      if (index != null) 'page=$index',
    ];

    return copyWith(fragments: newFragments);
  }

  /// Duration must be in seconds.
  /// Passing `null` will remove the existing duration from fragment.
  Locations copyWithFragmentDuration(final num? duration) {
    final newFragments = [
      ...fragments.where((final e) => !e.startsWith('duration=')),
      if (duration != null) 'duration=$duration',
    ];

    return copyWith(fragments: newFragments);
  }

  /// Label of the latest physical page break, e.g. "42" or "iv".
  ///
  /// Read from the `physicalPage` location. A legacy `physicalPage=` fragment, as found in
  /// older saved locators, is used as fallback.
  String? get physicalPage =>
      this['physicalPage'] as String? ??
      fragments.firstWhereOrNull((final f) => f.startsWith('physicalPage='))?.split('=').last;

  int? get page => int.tryParse(
    fragments.firstWhereOrNull((final f) => f.startsWith('page='))?.split('=').last ?? '',
  );

  int? get totalPages => int.tryParse(
    fragments.firstWhereOrNull((final f) => f.startsWith('totalPages='))?.split('=').last ?? '',
  );

  String? get tocFragment => fragments.firstWhereOrNull((final f) => f.startsWith('toc='))?.split('=').last;

  int? get durationFragment => int.tryParse(
    fragments.firstWhereOrNull((final f) => f.startsWith('duration='))?.split('=').last ?? '',
  );
}

@immutable
class TimeFragment {
  const TimeFragment({this.begin = Duration.zero, this.end});

  final Duration begin;
  final Duration? end;

  static TimeFragment? fromFragment(final String fragment) {
    final match = _audioPattern.firstMatch(fragment);
    if (match == null) {
      return null;
    }
    final begin = match[1]!;
    final end = match[2];
    // Would be better syntax with !? https://github.com/dart-lang/language/issues/361
    return TimeFragment(begin: begin.toDuration(), end: end?.toDuration());
  }

  String get fragment {
    final end = this.end;

    return end == null ? 't=${begin.toSecondsString()}' : 't=${begin.toSecondsString()},${end.toSecondsString()}';
  }

  @override
  String toString() => fragment;
}

/// Should match any number such as '-6.180339887e-1'. Also matches weird “numbers” like '-.E-0000'.
const _num = r'-?(?:[0-9]*\.[0-9]*|[0-9]+)(?:[eE][+-]?[0-9]+)?';
final _audioPattern = RegExp('^t=($_num)?(?:,($_num)?)?\$');
