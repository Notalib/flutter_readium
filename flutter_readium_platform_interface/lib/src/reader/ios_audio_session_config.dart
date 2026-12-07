import 'package:equatable/equatable.dart';
import 'package:meta/meta.dart';
import '../utils/constants.dart';

/// `AVAudioSession.Category` values offered by [IOSAudioSessionConfig].
enum IOSAudioSessionCategory {
  /// `.playback`: output only. Readium's default.
  playback('playback'),

  /// `.playAndRecord`: output plus microphone input, for apps that listen while playing
  /// (wake word, voice commands).
  playAndRecord('playAndRecord');

  const IOSAudioSessionCategory(this.value);

  /// The `AVAudioSession.Category` name sent to iOS.
  final String value;

  static IOSAudioSessionCategory? fromValue(Object? value) =>
      IOSAudioSessionCategory.values.where((e) => e.value == value).firstOrNull;
}

/// `AVAudioSession.Mode` values offered by [IOSAudioSessionConfig].
enum IOSAudioSessionMode {
  /// `.default`.
  defaultMode('default'),

  /// `.spokenAudio`: Readium's default, tuned for narration and podcasts.
  spokenAudio('spokenAudio'),

  /// `.voiceChat`: enables iOS voice processing (echo cancellation) when the microphone
  /// is captured with it, at the cost of playback quality.
  voiceChat('voiceChat'),

  /// `.videoChat`: like [voiceChat], but routes to the speaker by default.
  videoChat('videoChat');

  const IOSAudioSessionMode(this.value);

  /// The `AVAudioSession.Mode` name sent to iOS.
  final String value;

  static IOSAudioSessionMode? fromValue(Object? value) =>
      IOSAudioSessionMode.values.where((e) => e.value == value).firstOrNull;
}

/// `AVAudioSession.RouteSharingPolicy` values offered by [IOSAudioSessionConfig].
enum IOSAudioRouteSharingPolicy {
  /// `.default`.
  defaultPolicy('default'),

  /// `.longFormAudio`: Readium's default. iOS accepts it only with
  /// [IOSAudioSessionCategory.playback].
  longFormAudio('longFormAudio');

  const IOSAudioRouteSharingPolicy(this.value);

  /// The `AVAudioSession.RouteSharingPolicy` name sent to iOS.
  final String value;

  static IOSAudioRouteSharingPolicy? fromValue(Object? value) =>
      IOSAudioRouteSharingPolicy.values.where((e) => e.value == value).firstOrNull;
}

/// `AVAudioSession.CategoryOptions` values offered by [IOSAudioSessionConfig].
enum IOSAudioSessionOption {
  /// `.mixWithOthers`. Note: a mixable session does not become the Now Playing app, so
  /// lock-screen and Control Center controls stop working.
  mixWithOthers('mixWithOthers'),

  /// `.duckOthers`.
  duckOthers('duckOthers'),

  /// `.allowBluetoothHFP` (formerly `.allowBluetooth`): lets a Bluetooth headset microphone
  /// be used as input, which switches the headset to low-quality call audio.
  allowBluetoothHFP('allowBluetoothHFP'),

  /// `.allowBluetoothA2DP`: high-quality Bluetooth output with
  /// [IOSAudioSessionCategory.playAndRecord].
  allowBluetoothA2DP('allowBluetoothA2DP'),

  /// `.allowAirPlay`.
  allowAirPlay('allowAirPlay'),

  /// `.defaultToSpeaker`: with [IOSAudioSessionCategory.playAndRecord], play through the
  /// speaker instead of the earpiece.
  defaultToSpeaker('defaultToSpeaker');

  const IOSAudioSessionOption(this.value);

  /// The `AVAudioSession.CategoryOptions` name sent to iOS.
  final String value;

  static IOSAudioSessionOption? fromValue(Object? value) =>
      IOSAudioSessionOption.values.where((e) => e.value == value).firstOrNull;
}

/// The iOS `AVAudioSession` configuration Readium applies when audiobook or TTS playback
/// starts.
///
/// The defaults match Readium's own (playback, spoken audio, long-form route sharing).
/// Apps that capture the microphone during playback, such as wake-word detection, need
/// [IOSAudioSessionCategory.playAndRecord]; give any other audio plugin the same values,
/// since the session is shared by the whole app. See
/// `docs/guides/ios-audio-session.md`.
///
/// Plugin-owned flat config — serialized as a flat `Map`, not `json.encode`. Set via
/// `FlutterReadium().setIOSAudioSessionConfig(...)`; navigators created afterwards use it.
/// Has no effect on Android and web.
@immutable
class IOSAudioSessionConfig with Equatable {
  const IOSAudioSessionConfig({
    this.category = IOSAudioSessionCategory.playback,
    this.mode = IOSAudioSessionMode.spokenAudio,
    this.routeSharingPolicy = IOSAudioRouteSharingPolicy.longFormAudio,
    this.options = const {},
  });

  factory IOSAudioSessionConfig.fromJson(Map<String, dynamic> json) => IOSAudioSessionConfig(
    category: IOSAudioSessionCategory.fromValue(json['category']) ?? IOSAudioSessionCategory.playback,
    mode: IOSAudioSessionMode.fromValue(json['mode']) ?? IOSAudioSessionMode.spokenAudio,
    routeSharingPolicy:
        IOSAudioRouteSharingPolicy.fromValue(json['routeSharingPolicy']) ?? IOSAudioRouteSharingPolicy.longFormAudio,
    options: {
      for (final option in json['options'] as List? ?? const []) ?IOSAudioSessionOption.fromValue(option),
    },
  );

  final IOSAudioSessionCategory category;
  final IOSAudioSessionMode mode;
  final IOSAudioRouteSharingPolicy routeSharingPolicy;
  final Set<IOSAudioSessionOption> options;

  Map<String, Object?> toJson() => {
    'category': category.value,
    'mode': mode.value,
    'routeSharingPolicy': routeSharingPolicy.value,
    'options': [
      for (final option in IOSAudioSessionOption.values)
        if (options.contains(option)) option.value,
    ],
  };

  IOSAudioSessionConfig copyWith({
    Object? category = unset,
    Object? mode = unset,
    Object? routeSharingPolicy = unset,
    Object? options = unset,
  }) => IOSAudioSessionConfig(
    category: identical(category, unset) ? this.category : (category as IOSAudioSessionCategory),
    mode: identical(mode, unset) ? this.mode : (mode as IOSAudioSessionMode),
    routeSharingPolicy: identical(routeSharingPolicy, unset)
        ? this.routeSharingPolicy
        : (routeSharingPolicy as IOSAudioRouteSharingPolicy),
    options: identical(options, unset) ? this.options : (options as Set<IOSAudioSessionOption>),
  );

  @override
  List<Object?> get props => [category, mode, routeSharingPolicy, options];
}
