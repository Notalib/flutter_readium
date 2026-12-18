import AVFAudio
import ReadiumShared

/// The `AVAudioSession` configuration Readium applies when audiobook or TTS playback starts,
/// set from Dart via `setIOSAudioSessionConfig`. Navigators read `current` when they are
/// created; the defaults are Readium's own.
enum IOSAudioSessionConfig {
  static var current = readiumDefault

  static let readiumDefault = AudioSession.Configuration(
    category: .playback,
    mode: .spokenAudio,
    routeSharingPolicy: .longFormAudio
  )

  /// Parses the flat map sent over the method channel. A missing or unknown value falls back
  /// to Readium's default, and an unknown option is dropped.
  static func fromMap(_ map: [String: Any]?) -> AudioSession.Configuration {
    guard let map else { return readiumDefault }

    let category: AVAudioSession.Category =
      switch map["category"] as? String {
      case "playAndRecord": .playAndRecord
      default: readiumDefault.category
      }

    let mode: AVAudioSession.Mode =
      switch map["mode"] as? String {
      case "default": .default
      case "voiceChat": .voiceChat
      case "videoChat": .videoChat
      default: readiumDefault.mode
      }

    let policy: AVAudioSession.RouteSharingPolicy =
      switch map["routeSharingPolicy"] as? String {
      case "default": .default
      default: readiumDefault.routeSharingPolicy
      }

    let options = (map["options"] as? [String] ?? []).reduce(into: AVAudioSession.CategoryOptions()) {
      switch $1 {
      case "mixWithOthers": $0.insert(.mixWithOthers)
      case "duckOthers": $0.insert(.duckOthers)
      // 0x4 is `.allowBluetoothHFP`, a name only iOS 26+ SDKs have; older SDKs call it the
      // now-deprecated `.allowBluetooth`.
      case "allowBluetoothHFP": $0.insert(AVAudioSession.CategoryOptions(rawValue: 0x4))
      case "allowBluetoothA2DP": $0.insert(.allowBluetoothA2DP)
      case "allowAirPlay": $0.insert(.allowAirPlay)
      case "defaultToSpeaker": $0.insert(.defaultToSpeaker)
      default: break
      }
    }

    return AudioSession.Configuration(
      category: category,
      mode: mode,
      // iOS rejects `.longFormAudio` with any category but `.playback`, so the session would
      // never activate.
      routeSharingPolicy: category == .playback ? policy : .default,
      options: options
    )
  }
}
