import AVFAudio
import ReadiumShared

/// The `AVAudioSession` configuration Readium applies when audiobook or TTS playback starts,
/// set from Dart via `setAudioSessionConfig`. Navigators read `current` when they are created.
enum AudioSessionConfig {
  static var current = readiumDefault

  static let readiumDefault = AudioSession.Configuration(
    category: .playback,
    mode: .spokenAudio,
    routeSharingPolicy: .longFormAudio
  )

  /// `.playAndRecord` plays through the earpiece and hides A2DP and AirPlay routes unless the
  /// options say otherwise. iOS rejects `.longFormAudio` with this category.
  static let microphoneAvailable = AudioSession.Configuration(
    category: .playAndRecord,
    mode: .default,
    routeSharingPolicy: .default,
    options: [.defaultToSpeaker, .allowBluetoothA2DP, .allowAirPlay]
  )

  static func fromMap(_ map: [String: Any]?) -> AudioSession.Configuration {
    map?["keepMicrophoneAvailable"] as? Bool == true ? microphoneAvailable : readiumDefault
  }

  static func manager(for config: AudioSession.Configuration) -> AudioSessionManaging {
    config == microphoneAvailable ? MicrophoneAudioSession.shared : AudioSession.shared
  }
}
