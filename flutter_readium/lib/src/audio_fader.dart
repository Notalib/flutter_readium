import 'dart:async';
import 'dart:math';

import 'package:clock/clock.dart';
import 'package:flutter_readium_platform_interface/flutter_readium_platform_interface.dart';

/// Owns the audio output volume and fades it out before a pause.
///
/// The player gets the app's volume times a fade gain. The gain is below 1 only
/// while a fade runs, and the fade sets it back to 1 before it completes. Playback
/// that starts later, from the app or the lock screen, is therefore never quiet.
class AudioFader {
  AudioFader({
    required Future<void> Function(double volume) writeVolume,
    required Future<void> Function() pausePlayer,
    required Stream<ReadiumTimebasedState> Function() playerStates,
    required Stream<ReadiumExternalPlaybackCommand> Function() externalCommands,
  }) : _writeVolume = writeVolume,
       _pausePlayer = pausePlayer,
       _playerStates = playerStates,
       _externalCommands = externalCommands;

  static final _log = ReadiumLog.tag('AudioFader');

  static const _step = Duration(milliseconds: 100);
  static const _floorDb = -40;

  /// How long to wait for the player to report that it stopped. A player that is
  /// buffering may never report it.
  static const settleTimeout = Duration(seconds: 2);

  final Future<void> Function(double volume) _writeVolume;
  final Future<void> Function() _pausePlayer;
  final Stream<ReadiumTimebasedState> Function() _playerStates;
  final Stream<ReadiumExternalPlaybackCommand> Function() _externalCommands;

  var _volume = 1.0;
  var _gain = 1.0;

  /// The volume the player has. Null when that is unknown: before the first write, while
  /// one is in flight, and after a failed one, which may still have taken effect.
  double? _applied;
  Future<void>? _applying;
  _Fade? _fade;

  double get _target => _volume * _gain;

  /// Sets the app's volume. A running fade continues from the new volume.
  Future<void> setVolume(double volume) {
    _volume = volume;
    _applied = null;
    return _applyVolume();
  }

  /// Fades to silence over [duration], pauses, and sets the volume back.
  /// Returns false if the fade was cancelled before it paused. Joins a running fade.
  Future<bool> fadeOutAndPause(Duration duration) {
    final running = _fade;
    if (running != null) return running.result;
    final fade = _Fade();
    _fade = fade;
    fade.result = _run(fade, duration);
    return fade.result;
  }

  /// Stops a running fade at the app's volume, without pausing.
  Future<void> cancel() async {
    final fade = _fade;
    if (fade == null) return;
    fade.cancel();
    await fade.finished;
  }

  /// Cancels a running fade, then runs [play]. Without a fade, [play] is called synchronously.
  /// Always writes the volume: the native side outlives a Dart restart and can still hold
  /// the volume of an interrupted fade.
  Future<void> playWith(Future<void> Function() play) async {
    if (_fade != null) await cancel();
    _applied = null;
    unawaited(_applyVolumeOrLog());
    return play();
  }

  /// Pauses at once. A running fade then only waits for the player to stop before it
  /// sets the volume back, so the end of the audio is not heard at full volume.
  Future<void> pause() async {
    final fade = _fade;
    if (fade == null) return _pausePlayer();
    if (fade.cancelled) {
      // A play may be waiting for the same fade. Pause after it, in call order.
      await fade.finished;
      return _pausePlayer();
    }
    final pausing = _pausePlayer();
    fade
      ..pausing = pausing
      ..skipRamp();
    return pausing;
  }

  /// Runs [stop], which ends playback, and then drops a running fade.
  Future<void> stopWith(Future<void> Function() stop) async {
    final fade = _fade;
    // A play may be waiting for the same fade. Stop after it, in call order.
    if (fade != null && fade.cancelled) await fade.finished;
    await stop();
    fade?.cancel();
    await fade?.finished;
  }

  Future<bool> _run(_Fade fade, Duration duration) async {
    StreamSubscription<ReadiumTimebasedState>? states;
    StreamSubscription<ReadiumExternalPlaybackCommand>? commands;
    try {
      states = _playerStates().listen(fade.onPlayerState, onError: (Object _) {});
      commands = _externalCommands().listen(fade.onExternalCommand, onError: (Object _) {});
      await _ramp(fade, duration);
      if (fade.cancelled) return false;
      // Also after the player reported a pause: Android reports one while it buffers.
      fade.pausing ??= _pausePlayer();
      await fade.pausing;
      // iOS answers before it has paused.
      await fade.stopped.timeout(settleTimeout, onTimeout: () => _log.w('No stop reported after the fade'));
      return true;
    } finally {
      unawaited(states?.cancel());
      unawaited(commands?.cancel());
      _gain = 1;
      await _applyVolumeOrLog();
      _fade = null;
    }
  }

  /// Returns early when the fade is interrupted or the volume cannot be set. Pausing
  /// without a fade beats playing on.
  Future<void> _ramp(_Fade fade, Duration duration) async {
    final stopwatch = clock.stopwatch()..start();
    final total = duration.inMicroseconds;
    while (!fade.interrupted) {
      final progress = total > 0 ? stopwatch.elapsedMicroseconds / total : 1.0;
      _gain = progress < 1 ? _gainAt(progress) : 0;
      try {
        await _applyVolume();
      } on Object catch (error) {
        _log.w('Fade stopped, volume not set: $error');
        return;
      }
      if (_gain == 0) return;
      await fade.interruption.timeout(_step, onTimeout: () {});
    }
  }

  /// Loudness falls in decibels, eased only at the start: the fade begins without a
  /// jolt and keeps falling to the end instead of lingering near silence.
  static double _gainAt(double progress) {
    final decibels = _floorDb * (1 - cos(pi * progress / 2));
    return pow(10, decibels / 20).toDouble();
  }

  Future<void> _applyVolumeOrLog() async {
    try {
      await _applyVolume();
    } on Object catch (error) {
      _log.w('Volume not set: $error');
    }
  }

  /// Writes the volume until the player has the latest one. Writes never overlap:
  /// Android handles calls on parallel threads, so an older one could land last.
  Future<void> _applyVolume() {
    if (_applied == _target) return Future.value();
    return _applying ??= _writeLatestVolume();
  }

  Future<void> _writeLatestVolume() async {
    try {
      while (_applied != _target) {
        final volume = _target;
        _applied = null;
        await _writeVolume(volume);
        _applied = volume;
      }
    } finally {
      _applying = null;
    }
  }
}

class _Fade {
  final _interruption = Completer<void>();
  final _stopped = Completer<void>();

  late final Future<bool> result;

  /// The last pause sent to the player, by the fade or by the app.
  Future<void>? pausing;

  var cancelled = false;

  /// Completes when the ramp must end early.
  Future<void> get interruption => _interruption.future;
  bool get interrupted => _interruption.isCompleted;

  /// Completes when the player reports that it stopped, or on [cancel].
  Future<void> get stopped => _stopped.future;

  /// Completes when the volume is set back, or after [AudioFader.settleTimeout] at most.
  /// Never fails, so a play waiting for it still starts.
  Future<void> get finished async {
    try {
      await result.timeout(AudioFader.settleTimeout);
    } on Object {
      // A failed or slow fade must not hold up playback.
    }
  }

  void cancel() {
    cancelled = true;
    skipRamp();
    _complete(_stopped);
  }

  void skipRamp() => _complete(_interruption);

  void onPlayerState(ReadiumTimebasedState state) {
    switch (state.state) {
      case TimebasedState.playing || TimebasedState.loading:
        return;
      case TimebasedState.paused || TimebasedState.ended || TimebasedState.none || TimebasedState.failure:
        skipRamp();
        _complete(_stopped);
    }
  }

  /// A skip from the lock screen or a headset means the user is still listening.
  void onExternalCommand(ReadiumExternalPlaybackCommand command) {
    switch (command.action) {
      case ExternalPlaybackCommandAction.seekForward ||
          ExternalPlaybackCommandAction.seekBackward ||
          ExternalPlaybackCommandAction.seekTo ||
          ExternalPlaybackCommandAction.next ||
          ExternalPlaybackCommandAction.previous:
        cancel();
      case ExternalPlaybackCommandAction.play ||
          ExternalPlaybackCommandAction.pause ||
          ExternalPlaybackCommandAction.togglePlayPause ||
          ExternalPlaybackCommandAction.unknown:
        return;
    }
  }

  static void _complete(Completer<void> completer) {
    if (!completer.isCompleted) completer.complete();
  }
}
