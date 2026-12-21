import AVFAudio
import ReadiumNavigator
import ReadiumShared
import XCTest
@testable import flutter_readium

/// Speaks each utterance until it is cancelled.
private final class FakeEngine: TTSEngine {
  private(set) var spoken: [String] = []
  private(set) var cancelled = 0
  let availableVoices: [TTSVoice] = []

  func speak(
    _ utterance: TTSUtterance,
    onSpeakRange: @escaping (Range<String.Index>) -> Void
  ) async -> Result<Void, TTSError> {
    await MainActor.run { spoken.append(utterance.text) }
    try? await Task.sleep(nanoseconds: 60_000_000_000)
    if Task.isCancelled {
      await MainActor.run { cancelled += 1 }
    }
    return .success(())
  }
}

private final class FakeContent: ContentService, Content, ContentIterator {
  private let text: String
  private var done = false

  init(text: String) { self.text = text }

  func content(from start: Locator?) -> Content? { FakeContent(text: text) }
  func iterator() -> ContentIterator { self }
  func previous() async throws -> ContentElement? { nil }
  func next() async throws -> ContentElement? {
    guard !done else { return nil }
    done = true
    let locator = Locator(href: URL(string: "chap1.xhtml")!, mediaType: .xhtml)
    return TextContentElement(locator: locator, role: .body, segments: [.init(locator: locator, text: text)])
  }
}

@MainActor
final class TTSInterruptionTests: XCTestCase {
  private let sentence = "Call me Ishmael."
  private let secondSentence = "Some years ago I thought I would sail about a little."

  private func makeNavigator() -> FlutterTTSNavigator {
    var services = PublicationServicesBuilder()
    services.setContentServiceFactory { [sentence, secondSentence] _ in
      FakeContent(text: "\(sentence) \(secondSentence)")
    }
    let publication = Publication(
      manifest: Manifest(
        metadata: Metadata(title: "Test"),
        readingOrder: [Link(href: "chap1.xhtml", mediaType: .xhtml)]
      ),
      servicesBuilder: services
    )
    let navigator = FlutterTTSNavigator(publication: publication, initialLocator: nil)
    navigator.initNavigator()
    return navigator
  }

  /// A playing navigator whose engine is replaced with a fake.
  private func makePlaying() async -> (FlutterTTSNavigator, FakeEngine) {
    let navigator = makeNavigator()
    let engine = FakeEngine()
    navigator.synthesizer = PublicationSpeechSynthesizer(
      publication: navigator.publication,
      engineFactory: { engine }
    )
    navigator.synthesizer?.delegate = navigator
    await navigator.play(fromLocator: nil)
    await waitUntil("first utterance") { engine.spoken.count == 1 }
    return (navigator, engine)
  }

  private func waitUntil(_ what: String, _ condition: () -> Bool) async {
    for _ in 0..<100 where !condition() {
      try? await Task.sleep(nanoseconds: 20_000_000)
    }
    XCTAssertTrue(condition(), what)
  }

  private func interrupt(_ type: AVAudioSession.InterruptionType, shouldResume: Bool = false) async {
    var info: [AnyHashable: Any] = [AVAudioSessionInterruptionTypeKey: type.rawValue]
    if type == .ended {
      let options: AVAudioSession.InterruptionOptions = shouldResume ? .shouldResume : []
      info[AVAudioSessionInterruptionOptionKey] = options.rawValue
    }
    NotificationCenter.default.post(name: AVAudioSession.interruptionNotification, object: nil, userInfo: info)
    try? await Task.sleep(nanoseconds: 100_000_000)
  }

  private func isPaused(_ navigator: FlutterTTSNavigator) -> Bool {
    if case .paused = navigator.synthesizer?.state { return true }
    return false
  }

  func testInterruptionPausesAndRestartsTheUtterance() async {
    let (navigator, engine) = await makePlaying()

    await interrupt(.began)
    XCTAssertTrue(isPaused(navigator))

    await interrupt(.ended, shouldResume: true)
    await waitUntil("restarted utterance") { engine.spoken.count == 2 }
    XCTAssertEqual(engine.spoken, [sentence, sentence])
    navigator.dispose()
  }

  func testStaysPausedWhenTheSystemDoesNotAskToResume() async {
    let (navigator, engine) = await makePlaying()

    await interrupt(.began)
    await interrupt(.ended, shouldResume: false)

    XCTAssertTrue(isPaused(navigator))
    XCTAssertEqual(engine.spoken.count, 1)
    navigator.dispose()
  }

  func testDoesNotResumeWhenTheUserPausedDuringTheInterruption() async {
    let (navigator, engine) = await makePlaying()

    await interrupt(.began)
    await navigator.pause()
    await interrupt(.ended, shouldResume: true)

    XCTAssertTrue(isPaused(navigator))
    XCTAssertEqual(engine.spoken.count, 1)
    navigator.dispose()
  }

  func testKeepsPlayingWhenTheUserResumedBeforeTheInterruptionEnded() async {
    let (navigator, engine) = await makePlaying()

    await interrupt(.began)
    await navigator.resume()
    await waitUntil("user resumed") { engine.spoken.count == 2 }
    await interrupt(.ended, shouldResume: true)

    XCTAssertEqual(engine.cancelled, 1, "only the interrupted utterance is cancelled")
    XCTAssertEqual(engine.spoken.count, 2)
    navigator.dispose()
  }

  func testToggleContinuesFromThePausedUtterance() async {
    let (navigator, engine) = await makePlaying()
    _ = await navigator.seekForward()
    await waitUntil("second utterance") { engine.spoken.count == 2 }

    await navigator.togglePlayPause()
    XCTAssertTrue(isPaused(navigator))
    await navigator.togglePlayPause()

    await waitUntil("resumed utterance") { engine.spoken.count == 3 }
    XCTAssertEqual(engine.spoken.last?.trimmingCharacters(in: .whitespaces), secondSentence)
    navigator.dispose()
  }

  func testDoesNotResumeWhenPausedBeforeTheInterruption() async {
    let (navigator, engine) = await makePlaying()

    await navigator.pause()
    await interrupt(.began)
    await interrupt(.ended, shouldResume: true)

    XCTAssertTrue(isPaused(navigator))
    XCTAssertEqual(engine.spoken.count, 1)
    navigator.dispose()
  }

  func testRemoteCommandsStayUntilDispose() async {
    let (navigator, engine) = await makePlaying()
    let targets = { navigator.nowPlayingUpdater.commandTargets.count }
    let registered = targets()
    XCTAssertGreaterThan(registered, 0)

    // A late stopped state must not remove the targets of a session that plays again.
    navigator.synthesizer?.stop()
    await navigator.play(fromLocator: nil)
    await waitUntil("second play") { engine.spoken.count == 2 }
    XCTAssertEqual(targets(), registered)

    navigator.dispose()
    XCTAssertEqual(targets(), 0)
  }

  func testNavigatorIsFreedAfterDispose() async {
    ExternalTTSBridge.shared.enabled = true
    defer { ExternalTTSBridge.shared.enabled = false }
    weak var weakNavigator: FlutterTTSNavigator?
    do {
      let navigator = makeNavigator()
      weakNavigator = navigator
      await navigator.play(fromLocator: nil)
      navigator.dispose()
    }
    await waitUntil("navigator freed") { weakNavigator == nil }
  }
}
