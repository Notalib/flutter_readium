import 'dart:async';
import 'dart:math';

import 'package:fake_async/fake_async.dart';
import 'package:flutter_readium/flutter_readium.dart';
import 'package:flutter_readium/src/audio_fader.dart';
import 'package:flutter_test/flutter_test.dart';

/// A player whose calls take time, can fail, and can answer before they take effect.
class FakePlayer {
  final _states = StreamController<ReadiumTimebasedState>.broadcast();
  Stream<ReadiumTimebasedState> get states => _states.stream;
  final commands = StreamController<ReadiumExternalPlaybackCommand>.broadcast();

  /// What each write set, and what playback did, in the order it took effect.
  final volumes = <double>[];
  final events = <String>[];

  var playing = true;
  var volume = 1.0;

  /// The volume at each moment playback started.
  final startVolumes = <double>[];

  var latency = Duration.zero;

  /// Extra time per write, so a later write can be faster than an earlier one.
  Duration Function() writeJitter = () => Duration.zero;

  /// iOS answers `pause` before it has paused.
  var pauseDelayAfterReply = Duration.zero;
  var reportsStop = true;
  var failWrites = false;
  var failedWritesLand = false;
  var failPause = false;

  Future<void> writeVolume(double value) async {
    await Future<void>.delayed(latency + writeJitter());
    if (failWrites && !failedWritesLand) throw StateError('volume');
    volume = value;
    volumes.add(value);
    if (failWrites) throw StateError('volume');
  }

  Future<void> pause() async {
    await Future<void>.delayed(latency);
    if (failPause) throw StateError('pause');
    if (pauseDelayAfterReply == Duration.zero) {
      stopPlaying();
    } else {
      Timer(pauseDelayAfterReply, stopPlaying);
    }
  }

  Future<void> play() async {
    await Future<void>.delayed(latency);
    startPlaying();
  }

  /// Also what the lock screen does, without the app knowing.
  void startPlaying() {
    playing = true;
    startVolumes.add(volume);
    events.add('play');
    emit(TimebasedState.playing);
  }

  void stopPlaying([TimebasedState state = TimebasedState.paused]) {
    playing = false;
    events.add('pause');
    if (reportsStop) emit(state);
  }

  void command(ExternalPlaybackCommandAction action) => commands.add(ReadiumExternalPlaybackCommand(action: action));

  void emit(TimebasedState state) => _states.add(ReadiumTimebasedState(state: state));
}

void main() {
  late FakePlayer player;
  late AudioFader fader;

  setUp(() {
    player = FakePlayer();
    fader = AudioFader(
      writeVolume: player.writeVolume,
      pausePlayer: player.pause,
      playerStates: () => player.states,
      externalCommands: () => player.commands.stream,
    );
  });

  /// Runs [body] with a fade of 5 s that has run for 2 s.
  void midFade(void Function(FakeAsync async, List<Object> result) body) {
    fakeAsync((async) {
      final result = <Object>[];
      unawaited(fader.fadeOutAndPause(const Duration(seconds: 5)).then(result.add, onError: result.add));
      async.elapse(const Duration(seconds: 2));
      expect(player.volume, inExclusiveRange(0, 1));
      body(async, result);
    });
  }

  group('fade', () {
    test('lowers the volume to silence, pauses, then sets the volume back', () {
      fakeAsync((async) {
        bool? paused;
        double? volumeAtPause;
        player.states.listen((_) => volumeAtPause = player.volume);
        unawaited(fader.fadeOutAndPause(const Duration(seconds: 1)).then((v) => paused = v));
        async.elapse(const Duration(milliseconds: 1200));

        expect(paused, isTrue);
        expect(volumeAtPause, 0);
        expect(player.events, ['pause']);
        expect(player.volumes.last, 1);
        final ramp = player.volumes.sublist(0, player.volumes.length - 1);
        expect(ramp.length, greaterThan(8));
        for (var i = 1; i < ramp.length; i++) {
          expect(ramp[i], lessThan(ramp[i - 1]));
        }
      });
    });

    test('ends on time when the timers are late', () {
      fakeAsync((async) {
        player.latency = const Duration(milliseconds: 700);
        unawaited(fader.fadeOutAndPause(const Duration(seconds: 2)));
        async.elapse(const Duration(milliseconds: 4300));

        expect(player.events, ['pause']);
      });
    });

    test('a zero duration pauses at once', () {
      fakeAsync((async) {
        unawaited(fader.fadeOutAndPause(Duration.zero));
        async.elapse(const Duration(milliseconds: 1));

        expect(player.events, ['pause']);
        expect(player.volume, 1);
      });
    });

    test('a second call joins the running fade', () {
      midFade((async, result) {
        final second = <bool>[];
        unawaited(fader.fadeOutAndPause(const Duration(seconds: 5)).then(second.add));
        async.elapse(const Duration(milliseconds: 3200));

        expect([...result, ...second], [true, true]);
        expect(player.events, ['pause']);
      });
    });

    test('playing and loading states do not end it', () {
      midFade((async, result) {
        player
          ..emit(TimebasedState.playing)
          ..emit(TimebasedState.loading);
        async.elapse(const Duration(seconds: 1));

        expect(result, isEmpty);
        expect(player.volume, inExclusiveRange(0, 1));
      });
    });

    test('scales with a volume set while it runs, and ends at that volume', () {
      midFade((async, result) {
        final before = player.volume;
        unawaited(fader.setVolume(0.5));
        async.elapse(Duration.zero);
        expect(player.volume, closeTo(before / 2, 0.01));

        async.elapse(const Duration(seconds: 4));
        expect(player.events, ['pause']);
        expect(player.volume, 0.5);
      });
    });
  });

  group('the volume is back', () {
    for (final state in [
      TimebasedState.paused,
      TimebasedState.ended,
      TimebasedState.none,
      TimebasedState.failure,
    ]) {
      test('after the player stops by itself mid-fade with ${state.name}', () {
        midFade((async, result) {
          player.stopPlaying(state);
          async.elapse(const Duration(milliseconds: 10));

          expect(result, [true]);
          expect(player.volume, 1);
        });
      });
    }

    test('when the lock screen starts playback right after the fade', () {
      midFade((async, result) {
        async.elapse(const Duration(milliseconds: 3200));
        player.startPlaying();
        async.elapse(const Duration(seconds: 5));

        expect(player.startVolumes, [1]);
        expect(player.playing, isTrue);
      });
    });

    test('but not before a player that answers early has paused', () {
      player.pauseDelayAfterReply = const Duration(milliseconds: 500);
      midFade((async, result) {
        async.elapse(const Duration(milliseconds: 3300));
        expect(player.playing, isTrue);
        player.emit(TimebasedState.playing);
        async.elapse(const Duration(milliseconds: 100));
        expect(player.volume, 0);

        async.elapse(const Duration(milliseconds: 500));
        expect(player.playing, isFalse);
        expect(player.volume, 1);
      });
    });

    test('when the player never reports that it stopped', () {
      player.reportsStop = false;
      midFade((async, result) {
        async.elapse(const Duration(milliseconds: 3200) + AudioFader.settleTimeout);

        expect(result, [true]);
        expect(player.volume, 1);
      });
    });

    test('when pausing fails, and the error reaches the caller', () {
      player.failPause = true;
      midFade((async, result) {
        async.elapse(const Duration(milliseconds: 3200));

        expect(result.single, isA<StateError>());
        expect(player.volume, 1);
      });
    });

    test('when the state stream fails', () {
      fader = AudioFader(
        writeVolume: player.writeVolume,
        pausePlayer: player.pause,
        playerStates: () => throw UnimplementedError(),
        externalCommands: () => player.commands.stream,
      );
      fakeAsync((async) {
        Object? error;
        unawaited(fader.fadeOutAndPause(const Duration(seconds: 1)).then((_) {}, onError: (Object e) => error = e));
        async.elapse(const Duration(seconds: 1));
        expect(error, isA<UnimplementedError>());

        unawaited(fader.playWith(player.play));
        async.elapse(const Duration(seconds: 1));
        expect(player.startVolumes, [1]);
      });
    });

    test('after a write failed mid-fade, which pauses at once', () {
      midFade((async, result) {
        player.failWrites = true;
        async.elapse(const Duration(milliseconds: 150));
        expect(result, [true]);
        expect(player.events, ['pause']);
        expect(player.volume, lessThan(1));

        // Setting it back failed too. The next play tries again.
        player.failWrites = false;
        unawaited(fader.playWith(player.play));
        async.elapse(const Duration(milliseconds: 1));
        expect(player.volume, 1);
      });
    });

    test('after a write that silenced the player but reported an error', () {
      fakeAsync((async) {
        unawaited(fader.setVolume(1));
        async.elapse(Duration.zero);
        player
          ..latency = const Duration(milliseconds: 10)
          ..failedWritesLand = true
          ..failWrites = true;
        unawaited(fader.fadeOutAndPause(Duration.zero));
        async.elapse(const Duration(milliseconds: 15));
        expect(player.volume, 0);

        player.failWrites = false;
        async.elapse(const Duration(seconds: 1));
        expect(player.volume, 1);
      });
    });

    test('at the next play when a rebuilt player missed it', () {
      midFade((async, result) {
        async.elapse(const Duration(seconds: 4));
        player.volume = 0;
        unawaited(fader.playWith(player.play));
        async.elapse(const Duration(milliseconds: 1));

        expect(player.volume, 1);
      });
    });

    test('at the first play after a restart that interrupted a fade', () {
      fakeAsync((async) {
        player.volume = 0.05;
        unawaited(fader.playWith(player.play));
        async.elapse(const Duration(milliseconds: 1));

        expect(player.volume, 1);
      });
    });
  });

  group('play', () {
    test('mid-fade cancels it, and starts at the volume', () {
      midFade((async, result) {
        unawaited(fader.playWith(player.play));
        async.elapse(const Duration(seconds: 5));

        expect(result, [false]);
        expect(player.startVolumes, [1]);
        expect(player.events, ['play']);
      });
    });

    test('between the pause and its report still has the volume back', () {
      player.pauseDelayAfterReply = const Duration(milliseconds: 50);
      midFade((async, result) {
        async.elapse(const Duration(milliseconds: 3110));
        unawaited(fader.playWith(player.play));
        async.elapse(const Duration(seconds: 5));

        expect(player.volume, 1);
      });
    });

    test('starts even when the volume cannot be set', () {
      midFade((async, result) {
        player.failWrites = true;
        unawaited(fader.playWith(player.play));
        async.elapse(const Duration(seconds: 5));

        expect(player.events.last, 'play');
      });
    });

    test('starts even when a volume write never answers', () {
      midFade((async, result) {
        player.latency = const Duration(days: 1);
        async.elapse(const Duration(milliseconds: 200));
        unawaited(fader.playWith(() async => player.startPlaying()));
        async.elapse(AudioFader.settleTimeout);

        expect(player.events, ['play']);
      });
    });

    test('without a fade calls the player synchronously', () {
      fakeAsync((async) {
        unawaited(fader.setVolume(1));
        async.elapse(Duration.zero);
        var called = false;
        unawaited(fader.playWith(() async => called = true));

        expect(called, isTrue);
      });
    });
  });

  group('pause', () {
    test('mid-fade pauses at once, and the volume comes back after it stopped', () {
      player.pauseDelayAfterReply = const Duration(milliseconds: 50);
      midFade((async, result) {
        final volumeMidFade = player.volume;
        unawaited(fader.pause());
        async.elapse(const Duration(milliseconds: 40));
        expect(player.volume, volumeMidFade);

        async.elapse(const Duration(milliseconds: 20));
        expect(player.events, ['pause']);
        expect(player.volume, 1);
        expect(result, [true]);
      });
    });

    test('is sent even when a volume write never answers', () {
      midFade((async, result) {
        player.latency = const Duration(days: 1);
        async.elapse(const Duration(milliseconds: 200));
        player.latency = Duration.zero;
        unawaited(fader.pause());
        async.elapse(Duration.zero);

        expect(player.events, ['pause']);
      });
    });

    test('right after play mid-fade keeps the call order', () {
      midFade((async, result) {
        unawaited(fader.playWith(player.play));
        unawaited(fader.pause());
        async.elapse(const Duration(seconds: 5));

        expect(player.events, ['play', 'pause']);
        expect(player.volume, 1);
      });
    });
  });

  test('cancel continues at the volume without pausing, and is a no-op without a fade', () {
    fakeAsync((async) {
      unawaited(fader.cancel());
      async.elapse(Duration.zero);
      expect(player.volumes, isEmpty);
    });
    midFade((async, result) {
      unawaited(fader.cancel());
      async.elapse(const Duration(seconds: 5));

      expect(result, [false]);
      expect(player.events, isEmpty);
      expect(player.volume, 1);
    });
  });

  group('a lock-screen or headset command', () {
    for (final action in ExternalPlaybackCommandAction.values) {
      final skips = const {
        ExternalPlaybackCommandAction.seekForward,
        ExternalPlaybackCommandAction.seekBackward,
        ExternalPlaybackCommandAction.seekTo,
        ExternalPlaybackCommandAction.next,
        ExternalPlaybackCommandAction.previous,
      }.contains(action);
      test('${action.name} ${skips ? 'cancels the fade' : 'leaves the fade running'}', () {
        midFade((async, result) {
          player.command(action);
          async.elapse(const Duration(seconds: 5));

          expect(result, [!skips]);
          expect(player.events, skips ? isEmpty : ['pause']);
          expect(player.volume, 1);
        });
      });
    }
  });

  test('a play right after a new fade is not overtaken by it', () {
    midFade((async, result) {
      unawaited(fader.cancel());
      unawaited(fader.fadeOutAndPause(const Duration(seconds: 1)));
      unawaited(fader.playWith(player.play));
      async.elapse(const Duration(seconds: 5));

      expect(player.events, ['play']);
      expect(player.volume, 1);
    });
  });

  test('stop mid-fade is not heard at full volume', () {
    midFade((async, result) {
      double? volumeAtStop;
      unawaited(
        fader.stopWith(() async {
          await Future<void>.delayed(const Duration(milliseconds: 20));
          volumeAtStop = player.volume;
          player.playing = false;
        }),
      );
      async.elapse(const Duration(seconds: 5));

      expect(volumeAtStop, lessThan(1));
      expect(player.volume, 1);
    });
  });

  test('stop right after play mid-fade keeps the call order', () {
    midFade((async, result) {
      unawaited(fader.playWith(player.play));
      unawaited(
        fader.stopWith(() async {
          await Future<void>.delayed(player.latency);
          player.events.add('stop');
        }),
      );
      async.elapse(const Duration(seconds: 5));

      expect(player.events, ['play', 'stop']);
    });
  });

  test('a slow volume write never lands after a newer one', () {
    fakeAsync((async) {
      final jitter = [const Duration(milliseconds: 100), Duration.zero];
      player.writeJitter = () => jitter.removeAt(0);
      unawaited(fader.setVolume(0.2));
      unawaited(fader.setVolume(0.8));
      async.elapse(const Duration(seconds: 1));

      expect(player.volume, 0.8);
    });
  });

  // Every path above ends at the app's volume. This looks for the paths nobody thought of.
  test('any order of calls and player events ends at the volume', () {
    for (var seed = 0; seed < 1000; seed++) {
      final random = Random(seed);
      final log = <String>[];
      fakeAsync((async) {
        player = FakePlayer()
          ..latency = Duration(milliseconds: random.nextInt(30))
          ..pauseDelayAfterReply = Duration(milliseconds: random.nextInt(3) * 40)
          ..writeJitter = (() => Duration(milliseconds: random.nextInt(60)))
          ..failedWritesLand = random.nextBool()
          ..reportsStop = random.nextInt(4) != 0;
        fader = AudioFader(
          writeVolume: player.writeVolume,
          pausePlayer: player.pause,
          playerStates: () => player.states,
          externalCommands: () => player.commands.stream,
        );
        var volume = 1.0;
        void ignore(Future<Object?> future) => unawaited(future.then((_) {}, onError: (Object _) {}));

        final steps = <String, void Function()>{
          'fade': () => ignore(fader.fadeOutAndPause(Duration(milliseconds: random.nextInt(1500)))),
          'fade again': () => ignore(fader.fadeOutAndPause(const Duration(seconds: 1))),
          'play': () => ignore(fader.playWith(player.play)),
          'pause': () => ignore(fader.pause()),
          'cancel': () => ignore(fader.cancel()),
          'stop': () => ignore(fader.stopWith(() async => player.stopPlaying(TimebasedState.none))),
          'setVolume': () => ignore(fader.setVolume(volume = random.nextInt(11) / 10)),
          'external play': player.startPlaying,
          'external pause': player.stopPlaying,
          'external skip': () => player.command(ExternalPlaybackCommandAction.next),
          'loading': () => player.emit(TimebasedState.loading),
          'ended': () => player.stopPlaying(TimebasedState.ended),
          'pause fails': () => player.failPause = !player.failPause,
          'writes fail': () => player.failWrites = !player.failWrites,
        };
        for (var i = 0; i < 12; i++) {
          final step = steps.keys.elementAt(random.nextInt(steps.length));
          log.add(step);
          steps[step]!();
          async.elapse(Duration(milliseconds: random.nextInt(4) * 150));
        }
        final hadFailingWrites = log.contains('writes fail');
        player.failWrites = false;
        async.elapse(const Duration(seconds: 10));
        if (hadFailingWrites) {
          // Only a later play or volume change can make up for a failed write.
          ignore(fader.playWith(player.play));
          async.elapse(const Duration(seconds: 1));
        }

        expect(player.volume, volume, reason: 'seed $seed: $log');
      });
    }
  });
}
