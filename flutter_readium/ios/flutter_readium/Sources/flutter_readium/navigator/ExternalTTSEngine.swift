import AVFAudio
import Flutter
import ReadiumNavigator
import ReadiumShared

enum ExternalTTSError: Error {
  case unavailable
  case synthesis(String)
  case playback(String)
}

/// Asks Dart for the audio of an utterance over the `tts-engine` channel.
final class ExternalTTSBridge {
  static let shared = ExternalTTSBridge()

  /// Set by `ttsSetExternalEngine`; read when a TTS navigator is created.
  var enabled = false
  private var channel: FlutterMethodChannel?

  func register(with messenger: FlutterBinaryMessenger) {
    channel = FlutterMethodChannel(name: "dk.nota.flutter_readium/tts-engine", binaryMessenger: messenger)
  }

  func synthesize(text: String, language: String?) async throws -> String {
    guard let channel else { throw ExternalTTSError.unavailable }
    return try await withCheckedThrowingContinuation { continuation in
      DispatchQueue.main.async {
        channel.invokeMethod("synthesize", arguments: ["text": text, "language": language as Any]) { response in
          if let path = response as? String {
            continuation.resume(returning: path)
          } else if let error = response as? FlutterError {
            continuation.resume(throwing: ExternalTTSError.synthesis(error.message ?? error.code))
          } else {
            continuation.resume(throwing: ExternalTTSError.synthesis("No audio file returned"))
          }
        }
      }
    }
  }
}

/// A `TTSEngine` that plays audio files produced by a Dart synthesizer.
final class ExternalTTSEngine: NSObject, TTSEngine, AVAudioPlayerDelegate {
  private final class SpeakToken {
    var cancelled = false
  }

  private let speed: () -> Float
  private var player: AVAudioPlayer?
  private var continuation: CheckedContinuation<Result<Void, TTSError>, Never>?

  init(speed: @escaping () -> Float) {
    self.speed = speed
    super.init()
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(audioSessionInterrupted(_:)),
      name: AVAudioSession.interruptionNotification,
      object: nil
    )
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
  }

  var availableVoices: [TTSVoice] { [] }

  func speak(
    _ utterance: TTSUtterance,
    onSpeakRange: @escaping (Range<String.Index>) -> Void
  ) async -> Result<Void, TTSError> {
    let path: String
    do {
      path = try await ExternalTTSBridge.shared.synthesize(
        text: utterance.text,
        language: utterance.language.code.bcp47
      )
    } catch {
      return Task.isCancelled ? .success(()) : .failure(.other(error))
    }
    if Task.isCancelled {
      return .success(())
    }

    let token = SpeakToken()
    return await withTaskCancellationHandler {
      await withCheckedContinuation { continuation in
        DispatchQueue.main.async {
          self.play(path: path, token: token, continuation: continuation)
        }
      }
    } onCancel: {
      DispatchQueue.main.async {
        token.cancelled = true
        self.stopPlayback()
      }
    }
  }

  private func play(
    path: String,
    token: SpeakToken,
    continuation: CheckedContinuation<Result<Void, TTSError>, Never>
  ) {
    stopPlayback()
    if token.cancelled {
      continuation.resume(returning: .success(()))
      return
    }
    do {
      let player = try AVAudioPlayer(contentsOf: URL(fileURLWithPath: path))
      player.delegate = self
      player.enableRate = true
      player.rate = min(max(speed(), 0.5), 2.0)
      self.player = player
      self.continuation = continuation
      if !player.play() {
        finish(.failure(.other(ExternalTTSError.playback("AVAudioPlayer refused to play \(path)"))))
      }
    } catch {
      continuation.resume(returning: .failure(.other(error)))
    }
  }

  private func finish(_ result: Result<Void, TTSError>) {
    let pending = continuation
    continuation = nil
    player = nil
    pending?.resume(returning: result)
  }

  private func stopPlayback() {
    player?.stop()
    finish(.success(()))
  }

  @objc private func audioSessionInterrupted(_ notification: Notification) {
    guard
      let info = notification.userInfo,
      let rawType = info[AVAudioSessionInterruptionTypeKey] as? UInt,
      AVAudioSession.InterruptionType(rawValue: rawType) == .ended,
      let rawOptions = info[AVAudioSessionInterruptionOptionKey] as? UInt,
      AVAudioSession.InterruptionOptions(rawValue: rawOptions).contains(.shouldResume)
    else { return }
    DispatchQueue.main.async {
      self.player?.play()
    }
  }

  func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
    guard player === self.player else { return }
    finish(.success(()))
  }

  func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
    guard player === self.player else { return }
    finish(.failure(.other(error ?? ExternalTTSError.playback("Could not decode the audio file"))))
  }
}
