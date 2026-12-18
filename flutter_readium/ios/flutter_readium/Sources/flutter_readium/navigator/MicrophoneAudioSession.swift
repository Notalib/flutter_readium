import AVFAudio
import ReadiumShared

/// Keeps the `AVAudioSession` active when a book closes or playback moves to another book, so
/// the app's own recording keeps running. Used with `keepMicrophoneAvailable`.
///
/// Readium deactivates the session when its user ends or is replaced. This class stays
/// registered as the only user and passes calls on for whichever navigator is current.
/// Readium still handles interruptions, and still deactivates the session in the background
/// when nothing is playing.
///
/// Calls arrive on any thread, so all state is read and written on the main actor.
final class MicrophoneAudioSession: AudioSessionManaging {
  static let shared = MicrophoneAudioSession()

  private final class SessionUser: AudioSessionUser {
    let audioConfiguration = AudioSessionConfig.microphoneAvailable
    weak var navigator: AudioSessionUser?

    /// Called by Readium when an interruption ends.
    func play() { navigator?.play() }
  }

  private let delegate: AudioSessionManaging
  private let sessionUser = SessionUser()
  private var currentID: ObjectIdentifier?

  init(delegate: AudioSessionManaging = AudioSession.shared) {
    self.delegate = delegate
  }

  func start(with user: AudioSessionUser, isPlaying: Bool) {
    Task { @MainActor in
      let id = ObjectIdentifier(user)
      guard currentID != id else { return }
      currentID = id
      sessionUser.navigator = user
      applySession()
      delegate.start(with: sessionUser, isPlaying: isPlaying)
    }
  }

  /// Reports a pause instead of ending the session. A navigator that was already replaced is
  /// ignored, since it can be released after the next one started.
  func end(for user: AudioSessionUser) {
    // `user` is being deallocated, so only its identity may be captured.
    let id = ObjectIdentifier(user)
    Task { @MainActor in
      guard currentID == id else { return }
      currentID = nil
      delegate.user(sessionUser, didChangePlaying: false)
    }
  }

  func user(_ user: AudioSessionUser, didChangePlaying isPlaying: Bool) {
    let id = ObjectIdentifier(user)
    Task { @MainActor in
      guard currentID == id else { return }
      delegate.user(sessionUser, didChangePlaying: isPlaying)
    }
  }

  /// Readium only configures the session for a new user, so another audio plugin's changes
  /// would otherwise stick when the next book starts.
  private func applySession() {
    let config = sessionUser.audioConfiguration
    let session = AVAudioSession.sharedInstance()
    do {
      try session.setCategory(
        config.category, mode: config.mode, policy: config.routeSharingPolicy, options: config.options)
      try session.setActive(true)
    } catch {
      Log.navigator.error("Failed to apply the microphone audio session: \(error)")
    }
  }
}
