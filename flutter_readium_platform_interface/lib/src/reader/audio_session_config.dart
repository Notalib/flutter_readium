import 'package:equatable/equatable.dart';
import 'package:meta/meta.dart';

/// Configures how audiobook and TTS playback shares audio with the rest of the app.
///
/// Plugin-owned flat config — serialized as a flat `Map`, not `json.encode`. Set via
/// `FlutterReadium().setAudioSessionConfig(...)`; navigators created afterwards use it.
@immutable
class AudioSessionConfig with Equatable {
  const AudioSessionConfig({this.keepMicrophoneAvailable = false});

  /// Whether the app can capture the microphone while a book plays, e.g. for wake-word
  /// detection or voice commands. Defaults to `false`.
  ///
  /// This does not request microphone permission or start recording.
  ///
  /// - iOS only: playback otherwise cuts off microphone input. Any other audio plugin in the
  ///   app must use the same session settings, see `docs/guides/microphone-during-playback.md`.
  /// - Ignored on Android and web, where playback does not cut off the microphone.
  final bool keepMicrophoneAvailable;

  Map<String, Object?> toJson() => {'keepMicrophoneAvailable': keepMicrophoneAvailable};

  @override
  List<Object?> get props => [keepMicrophoneAvailable];
}
