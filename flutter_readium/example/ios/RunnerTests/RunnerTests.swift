import AVFoundation
import Flutter
import XCTest
import ReadiumNavigator
import ReadiumShared

@testable import flutter_readium

// All native iOS unit tests live in this app-hosted RunnerTests directory, because the plugin's
// `import Flutter` module is only resolvable inside the app host, not under plain `swift test`.
// A new test file must be registered in the RunnerTests target of Runner.xcodeproj; bin/unit_tests
// fails if one is missing. See bin/unit_tests for the rationale.

// Regression tests for media-overlay item range matching.
class FlutterMediaOverlayItemTests: XCTestCase {
  private func makeItem(audio: String) -> FlutterMediaOverlayItem {
    FlutterMediaOverlayItem(audio: audio, text: "ch1.html#p1", position: 0)
  }

  // Regression: a reversed `t=start,end` fragment (end < start) used to trap
  // `start...end` with "Range requires lowerBound <= upperBound".
  func testIsAudioInRangeOfTimeDoesNotTrapOnReversedFragment() {
    let item = makeItem(audio: "ch1.mp3#t=10,5")

    // Degrades to the open-ended rule (time >= start): 7 < 10 → false, no crash.
    XCTAssertFalse(item.isAudioInRangeOfTime(7, inHref: "ch1.mp3"))
    // time >= start still selects the item.
    XCTAssertTrue(item.isAudioInRangeOfTime(12, inHref: "ch1.mp3"))
  }

  // Regression: a non-finite bound (Double("nan") parses successfully) must not trap.
  func testIsAudioInRangeOfTimeDoesNotTrapOnNaNFragment() {
    let item = makeItem(audio: "ch1.mp3#t=nan,5")

    XCTAssertFalse(item.isAudioInRangeOfTime(3, inHref: "ch1.mp3"))
  }

  // Happy path unchanged: well-formed range still matches by containment.
  func testIsAudioInRangeOfTimeMatchesWellFormedRange() {
    let item = makeItem(audio: "ch1.mp3#t=5,10")

    XCTAssertFalse(item.isAudioInRangeOfTime(4, inHref: "ch1.mp3"))
    XCTAssertTrue(item.isAudioInRangeOfTime(5, inHref: "ch1.mp3"))
    XCTAssertTrue(item.isAudioInRangeOfTime(9.999, inHref: "ch1.mp3"))
    XCTAssertFalse(item.isAudioInRangeOfTime(10, inHref: "ch1.mp3"))
    XCTAssertFalse(item.isAudioInRangeOfTime(11, inHref: "ch1.mp3"))
  }

  // Open-ended item (start only, no end) matches any time at or after start.
  func testIsAudioInRangeOfTimeOpenEndedFromStart() {
    let item = makeItem(audio: "ch1.mp3#t=5")

    XCTAssertFalse(item.isAudioInRangeOfTime(4, inHref: "ch1.mp3"))
    XCTAssertTrue(item.isAudioInRangeOfTime(5, inHref: "ch1.mp3"))
    XCTAssertTrue(item.isAudioInRangeOfTime(999, inHref: "ch1.mp3"))
  }

  // Non-matching href short-circuits regardless of fragment.
  func testIsAudioInRangeOfTimeRejectsUnknownHref() {
    let item = makeItem(audio: "ch1.mp3#t=5,10")

    XCTAssertFalse(item.isAudioInRangeOfTime(7, inHref: "other.mp3"))
  }
}

final class AudioStreamErrorPolicyTests: XCTestCase {
  private func httpResponse(status: Int) -> HTTPResponse {
    let url = HTTPURL(string: "https://example.com/audio.mp3")!
    return HTTPResponse(
      request: HTTPRequest(url: url),
      url: url,
      status: HTTPStatus(rawValue: status),
      headers: [:],
      mediaType: nil,
      body: nil
    )
  }

  func testCancelledIsIgnored() {
    XCTAssertEqual(ReadError.cancelled.audioStreamAction, .ignore)
  }

  func testHttpCancelledIsIgnored() {
    XCTAssertEqual(ReadError.access(.http(.cancelled)).audioStreamAction, .ignore)
  }

  func testTimeoutOfflineUnreachableAreRetryable() {
    XCTAssertEqual(ReadError.access(.http(.timeout(nil))).audioStreamAction, .retry)
    XCTAssertEqual(ReadError.access(.http(.offline(nil))).audioStreamAction, .retry)
    XCTAssertEqual(ReadError.access(.http(.unreachable(nil))).audioStreamAction, .retry)
  }

  func testRangeNotSupportedIsTerminalWithRangeNotSupportedReason() {
    XCTAssertEqual(
      ReadError.access(.http(.rangeNotSupported)).audioStreamAction,
      .fail(code: "AudioStreamError", reason: .rangeNotSupported))
  }

  func testAuthErrorsAreTerminalWithAuthCode() {
    XCTAssertEqual(
      ReadError.access(.http(.errorResponse(httpResponse(status: 401)))).audioStreamAction,
      .fail(code: "AudioStreamAuthError"))
    XCTAssertEqual(
      ReadError.access(.http(.errorResponse(httpResponse(status: 403)))).audioStreamAction,
      .fail(code: "AudioStreamAuthError"))
  }

  func testServerErrorsAreRetryableClientErrorsAreNot() {
    XCTAssertEqual(
      ReadError.access(.http(.errorResponse(httpResponse(status: 503)))).audioStreamAction,
      .retry)
    XCTAssertEqual(
      ReadError.access(.http(.errorResponse(httpResponse(status: 404)))).audioStreamAction,
      .fail(code: "AudioStreamHTTPError"))
  }

  func testDecodingErrorIsTerminal() {
    XCTAssertEqual(
      ReadError.decoding("bad data").audioStreamAction,
      .fail(code: "AudioStreamError"))
  }

  func testHttpStatusExtractsStatusFromErrorResponse() {
    XCTAssertEqual(
      ReadError.access(.http(.errorResponse(httpResponse(status: 401)))).httpStatus, 401)
    XCTAssertEqual(
      ReadError.access(.http(.errorResponse(httpResponse(status: 503)))).httpStatus, 503)
  }

  func testHttpStatusIsNilForNonErrorResponseCases() {
    XCTAssertNil(ReadError.access(.http(.timeout(nil))).httpStatus)
    XCTAssertNil(ReadError.access(.http(.offline(nil))).httpStatus)
    XCTAssertNil(ReadError.cancelled.httpStatus)
    XCTAssertNil(ReadError.decoding("bad data").httpStatus)
  }
}

final class AudioPlaybackStateMappingTests: XCTestCase {
  func testPlayingAtZeroWithPlaybackIntentMapsToLoading() {
    let info = MediaPlaybackInfo(resourceIndex: 0, state: .playing, time: 0, duration: 10)

    XCTAssertEqual(info.asClientTimebasedState(playbackIntent: true), .loading)
  }

  func testPlayingAtZeroWithoutPlaybackIntentStaysPlaying() {
    let info = MediaPlaybackInfo(resourceIndex: 0, state: .playing, time: 0, duration: 10)

    XCTAssertEqual(info.asClientTimebasedState(playbackIntent: false), .playing)
  }

  func testPlayingAfterProgressStaysPlaying() {
    let info = MediaPlaybackInfo(resourceIndex: 0, state: .playing, time: 0.01, duration: 10)

    XCTAssertEqual(info.asClientTimebasedState(playbackIntent: true), .playing)
  }

  func testNonPlayingStatesPassThrough() {
    XCTAssertEqual(
      MediaPlaybackInfo(resourceIndex: 0, state: .loading, time: 0, duration: 10)
        .asClientTimebasedState(playbackIntent: true),
      .loading)
    XCTAssertEqual(
      MediaPlaybackInfo(resourceIndex: 0, state: .paused, time: 0, duration: 10)
        .asClientTimebasedState(playbackIntent: true),
      .paused)
  }
}

final class FlutterReadiumErrorTests: XCTestCase {
  private func decodedJSON(_ jsonString: String) -> [String: Any] {
    let data = jsonString.data(using: .utf8)!
    return try! JSONSerialization.jsonObject(with: data) as! [String: Any]
  }

  func testSerializesStructuredDataObject() {
    let error = FlutterReadiumError(
      message: "boom", code: "AudioStreamRetry",
      data: ["href": "ch1.mp3", "attempt": 1, "maxAttempts": 3])
    let json = decodedJSON(error.toJsonString())

    XCTAssertEqual(json["message"] as? String, "boom")
    XCTAssertEqual(json["code"] as? String, "AudioStreamRetry")
    let data = json["data"] as? [String: Any]
    XCTAssertEqual(data?["href"] as? String, "ch1.mp3")
    XCTAssertEqual(data?["attempt"] as? Int, 1)
    XCTAssertEqual(data?["maxAttempts"] as? Int, 3)
  }

  func testOmitsDataKeyWhenNilOrEmpty() {
    XCTAssertNil(decodedJSON(FlutterReadiumError(message: "boom", code: "X", data: nil).toJsonString())["data"])
    XCTAssertNil(decodedJSON(FlutterReadiumError(message: "boom", code: "X", data: [:]).toJsonString())["data"])
  }

  func testToFlutterErrorPreservesCodeMessageAndStructuredDetails() {
    let flutterError = FlutterReadiumError(
      message: "boom",
      code: "notFound",
      data: ["message": "missing", "httpStatus": 404]
    ).toFlutterError()

    XCTAssertEqual(flutterError.code, "notFound")
    XCTAssertEqual(flutterError.message, "boom")
    let details = flutterError.details as? [String: Any]
    XCTAssertEqual(details?["message"] as? String, "missing")
    XCTAssertEqual(details?["httpStatus"] as? Int, 404)
  }

  func testVoiceNotFoundFlutterErrorUsesVoiceNotFoundCode() {
    let flutterError = ReadiumError.voiceNotFound.toFlutterError()

    XCTAssertEqual(flutterError.code, "voiceNotFound")
  }
}

final class AudioRecoveryPolicyTests: XCTestCase {
  func testExponentialBackoffDelays() {
    let policy = AudioRecoveryPolicy()
    XCTAssertEqual(policy.maxAttempts, 3)
    XCTAssertTrue(policy.recoverOnResourceLoadingTimeout)
    XCTAssertEqual(policy.delay(forAttempt: 1), 1.0)
    XCTAssertEqual(policy.delay(forAttempt: 2), 2.0)
    XCTAssertEqual(policy.delay(forAttempt: 3), 4.0)
  }

  func testLoadingTimeoutRecoveryParsesAndInvalidValueDefaultsTrue() {
    XCTAssertFalse(AudioRecoveryPolicy.fromMap(["recoverOnResourceLoadingTimeout": false]).recoverOnResourceLoadingTimeout)
    XCTAssertTrue(AudioRecoveryPolicy.fromMap(["recoverOnResourceLoadingTimeout": "false"]).recoverOnResourceLoadingTimeout)
  }
}

final class AudioSessionConfigTests: XCTestCase {
  @MainActor
  func testEnablingMicrophoneWaitsBeforeCompleting() async {
    let original = AudioSessionConfig.current
    defer { AudioSessionConfig.current = original }
    AudioSessionConfig.current = AudioSessionConfig.readiumDefault
    let plugin = FlutterReadiumPlugin()
    let completed = expectation(description: "configuration completed")
    let started = ProcessInfo.processInfo.systemUptime
    plugin.handle(FlutterMethodCall(methodName: "setAudioSessionConfig", arguments: [
      "keepMicrophoneAvailable": true
    ])) { _ in
      XCTAssertGreaterThanOrEqual(ProcessInfo.processInfo.systemUptime - started, 0.19)
      completed.fulfill()
    }
    await fulfillment(of: [completed], timeout: 2)
    XCTAssertEqual(AudioSessionConfig.current, AudioSessionConfig.microphoneAvailable)
  }

  func testDefaultsToReadiumSession() {
    XCTAssertEqual(AudioSessionConfig.fromMap(nil), AudioSessionConfig.readiumDefault)
    XCTAssertEqual(AudioSessionConfig.fromMap([:]), AudioSessionConfig.readiumDefault)
    XCTAssertEqual(
      AudioSessionConfig.fromMap(["keepMicrophoneAvailable": false]), AudioSessionConfig.readiumDefault)
  }

  func testKeepMicrophoneAvailableUsesASessionIOSAccepts() throws {
    let config = AudioSessionConfig.fromMap(["keepMicrophoneAvailable": true])
    XCTAssertEqual(config.category, .playAndRecord)
    // Without these, books play through the earpiece and A2DP and AirPlay routes disappear.
    XCTAssertEqual(config.options, [.defaultToSpeaker, .allowBluetoothA2DP, .allowAirPlay])

    // iOS throws on an invalid combination, and Readium only logs that error.
    let session = AVAudioSession.sharedInstance()
    let (category, mode, policy, options) = (
      session.category, session.mode, session.routeSharingPolicy, session.categoryOptions
    )
    defer { try? session.setCategory(category, mode: mode, policy: policy, options: options) }
    try session.setCategory(
      config.category, mode: config.mode, policy: config.routeSharingPolicy, options: config.options)
  }
}

final class TTSSessionTests: XCTestCase {
  @MainActor
  func testDisposingNavigatorReleasesSynthesizerAndItsSessionUser() async {
    let publication = Publication(
      manifest: Manifest(
        metadata: Metadata(title: "Speech"),
        readingOrder: [Link(href: "chapter.xhtml", mediaType: .xhtml)]),
      servicesBuilder: .init(content: DefaultContentService.makeFactory(resourceContentIteratorFactories: [])))
    let navigator = FlutterTTSNavigator(publication: publication, initialLocator: nil)
    navigator.initNavigator()
    weak var synthesizer = navigator.synthesizer
    XCTAssertNotNil(synthesizer)

    navigator.dispose()

    // Readium posts the stopped state asynchronously before it releases the synthesizer.
    for _ in 0..<100 where synthesizer != nil {
      try? await Task.sleep(nanoseconds: 10_000_000)
    }
    withExtendedLifetime(navigator) {
      XCTAssertNil(synthesizer)
    }
  }
}

final class MicrophoneAudioSessionTests: XCTestCase {
  private final class Navigator: AudioSessionUser {
    func play() {}
  }

  private final class FakeSession: AudioSessionManaging {
    var starts: [ObjectIdentifier] = []
    var ends = 0
    var playing: [Bool] = []

    func start(with user: AudioSessionUser, isPlaying: Bool) { starts.append(ObjectIdentifier(user)) }
    func end(for user: AudioSessionUser) { ends += 1 }
    func user(_ user: AudioSessionUser, didChangePlaying isPlaying: Bool) { playing.append(isPlaying) }
  }

  @MainActor
  func testSessionStaysWithOneUserWhenPlaybackMovesToAnotherBook() async {
    let readium = FakeSession()
    let session = MicrophoneAudioSession(delegate: readium)
    let first = Navigator()
    let second = Navigator()

    session.start(with: first, isPlaying: false)
    session.user(first, didChangePlaying: true)
    session.start(with: second, isPlaying: false)
    session.user(second, didChangePlaying: true)
    // The first navigator is released late and must not mark the second as paused.
    session.user(first, didChangePlaying: false)
    session.end(for: first)
    await Task { @MainActor in }.value

    XCTAssertEqual(Set(readium.starts).count, 1)
    XCTAssertEqual(readium.playing, [true, true])

    session.end(for: second)
    await Task { @MainActor in }.value

    XCTAssertEqual(readium.playing, [true, true, false])
    XCTAssertEqual(readium.ends, 0)
  }
}

final class BackgroundPlaybackGapTests: XCTestCase {
  func testSameResourceAdvancesAfterHalfASecond() {
    XCTAssertFalse(playbackAdvancedPastGap(fromResourceIndex: 2, time: 10, toResourceIndex: 2, time: 10.5))
    XCTAssertTrue(playbackAdvancedPastGap(fromResourceIndex: 2, time: 10, toResourceIndex: 2, time: 10.6))
  }

  func testNextResourceAdvancesOnceItIsAudible() {
    XCTAssertFalse(playbackAdvancedPastGap(fromResourceIndex: 2, time: 300, toResourceIndex: 3, time: 0))
    XCTAssertTrue(playbackAdvancedPastGap(fromResourceIndex: 2, time: 300, toResourceIndex: 3, time: 0.6))
  }
}

final class StallCheckTests: XCTestCase {
  func testPlaybackMovedNeedsPlayingAndProgress() {
    XCTAssertFalse(playbackMoved(isPlaying: false, resourceChanged: true, time: 20, lastTime: 10))
    XCTAssertFalse(playbackMoved(isPlaying: true, resourceChanged: false, time: 10.1, lastTime: 10))
    XCTAssertTrue(playbackMoved(isPlaying: true, resourceChanged: false, time: 10.2, lastTime: 10))
  }

  func testPlaybackMovedCountsABackwardSeekAndANewResource() {
    XCTAssertTrue(playbackMoved(isPlaying: true, resourceChanged: false, time: 60, lastTime: 120))
    XCTAssertTrue(playbackMoved(isPlaying: true, resourceChanged: true, time: 0, lastTime: 0))
  }

  func testBufferStateMapping() {
    XCTAssertEqual(stallBufferState(status: .failed, isLikelyToKeepUp: true, isBufferFull: true), .failed)
    XCTAssertEqual(stallBufferState(status: .unknown, isLikelyToKeepUp: true, isBufferFull: false), .buffering)
    XCTAssertEqual(stallBufferState(status: .readyToPlay, isLikelyToKeepUp: false, isBufferFull: false), .buffering)
    XCTAssertEqual(stallBufferState(status: .readyToPlay, isLikelyToKeepUp: true, isBufferFull: false), .ready)
    XCTAssertEqual(stallBufferState(status: .readyToPlay, isLikelyToKeepUp: false, isBufferFull: true), .ready)
  }

  func testReadErrorWaitsWhileTheItemIsWatchedOrStillPlaying() {
    XCTAssertTrue(readErrorCanWaitForStallCheck(stallCheckRunning: true, isPlaying: false, bufferState: .failed))
    XCTAssertTrue(readErrorCanWaitForStallCheck(stallCheckRunning: false, isPlaying: true, bufferState: .unknown))
    XCTAssertFalse(readErrorCanWaitForStallCheck(stallCheckRunning: false, isPlaying: true, bufferState: .failed))
    XCTAssertFalse(readErrorCanWaitForStallCheck(stallCheckRunning: false, isPlaying: false, bufferState: .ready))
  }
}

final class ReadiumAVPlayerLookupTests: XCTestCase {
  // Fails when a toolkit update renames or wraps the private player. The stall check then
  // resumes blindly; see FlutterAudioNavigator.handlePlaybackStalled.
  func testFindsThePrivatePlayerOfTheToolkitNavigator() {
    let navigator = AudioNavigator(publication: Publication(manifest: Manifest(
      metadata: Metadata(title: "Audiobook"),
      readingOrder: [Link(href: "track1.mp3", mediaType: .mp3)])))
    // The player is created lazily; pause() touches it without loading anything.
    navigator.pause()
    XCTAssertNotNil(readiumAVPlayer(in: navigator))
  }

  func testWaitOnStallTurnsOnWaitingForTheToolkitPlayer() {
    let navigator = AudioNavigator(publication: Publication(manifest: Manifest(
      metadata: Metadata(title: "Audiobook"),
      readingOrder: [Link(href: "track1.mp3", mediaType: .mp3)])))
    waitOnStall(in: navigator)
    XCTAssertEqual(readiumAVPlayer(in: navigator)?.automaticallyWaitsToMinimizeStalling, true)
  }
}

@MainActor
final class AudioOutputVolumeTests: XCTestCase {
  override func tearDown() {
    FlutterAudioNavigator.outputVolume = 1.0
    super.tearDown()
  }

  private func makeNavigator() async throws -> FlutterAudioNavigator {
    let navigator = FlutterAudioNavigator(
      publication: Publication(manifest: Manifest(
        metadata: Metadata(title: "Audiobook"),
        readingOrder: [Link(href: "track1.mp3", mediaType: .mp3)])),
      preferences: FlutterAudioPreferences(),
      initialLocator: nil)
    try await navigator.initNavigator()
    return navigator
  }

  private func playerVolume(_ navigator: FlutterAudioNavigator) -> Float? {
    navigator._audioNavigator.flatMap(readiumAVPlayer(in:))?.volume
  }

  func testNewNavigatorStartsAtTheOutputVolume() async throws {
    FlutterAudioNavigator.setOutputVolume(0.3, on: nil)

    let navigator = try await makeNavigator()

    XCTAssertEqual(playerVolume(navigator), 0.3)
  }

  func testSetOutputVolumeWritesTheCurrentPlayer() async throws {
    let navigator = try await makeNavigator()

    FlutterAudioNavigator.setOutputVolume(0.25, on: navigator)

    XCTAssertEqual(playerVolume(navigator), 0.25)
  }

  func testSettingPreferencesKeepsTheOutputVolume() async throws {
    let navigator = try await makeNavigator()
    FlutterAudioNavigator.setOutputVolume(0.4, on: navigator)

    navigator.setAudioPreferences(FlutterAudioPreferences(rate: 1.5))

    XCTAssertEqual(playerVolume(navigator), 0.4)
  }

  // The toolkit's own advance plays once the next track has loaded, undoing a pause made
  // while it loads. The navigator advances itself instead.
  func testPauseWhileTheNextTrackLoadsHolds() async throws {
    let navigator = try await makeTwoTrackNavigator()
    let audioNavigator = try XCTUnwrap(navigator._audioNavigator)
    navigator._playbackIntent = true

    XCTAssertFalse(navigator.navigator(audioNavigator, shouldPlayNextResource: MediaPlaybackInfo()))
    await navigator.pause()

    let deadline = Date().addingTimeInterval(5)
    while audioNavigator.playbackInfo.resourceIndex == 0, Date() < deadline {
      try await Task.sleep(nanoseconds: 20_000_000)
    }
    // Lets the advance task finish after the track has changed.
    try await Task.sleep(nanoseconds: 300_000_000)
    XCTAssertEqual(audioNavigator.playbackInfo.resourceIndex, 1)
    XCTAssertEqual(readiumAVPlayer(in: audioNavigator)?.rate, 0)
  }

  /// Two silent tracks that really load and play, so a play after the advance would show.
  private func makeTwoTrackNavigator() async throws -> FlutterAudioNavigator {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
    let tracks = ["track1.wav", "track2.wav"]
    for track in tracks {
      try silentWav(seconds: 1).write(to: directory.appendingPathComponent(track))
    }
    let navigator = FlutterAudioNavigator(
      publication: Publication(
        manifest: Manifest(
          metadata: Metadata(title: "Audiobook"),
          readingOrder: tracks.map { Link(href: $0, mediaType: .wav, duration: 1) }),
        container: DirectoryContainer(
          directory: try XCTUnwrap(FileURL(url: directory)),
          entries: Set(tracks.compactMap { RelativeURL(path: $0) }))),
      preferences: FlutterAudioPreferences(),
      initialLocator: nil)
    try await navigator.initNavigator()
    return navigator
  }

  /// 8 kHz, 16-bit mono PCM.
  private func silentWav(seconds: Int) -> Data {
    let dataSize = UInt32(8000 * 2 * seconds)
    var wav = Data()
    func append<T: FixedWidthInteger>(_ value: T) { withUnsafeBytes(of: value.littleEndian) { wav.append(contentsOf: $0) } }
    wav.append(contentsOf: Array("RIFF".utf8)); append(36 + dataSize)
    wav.append(contentsOf: Array("WAVEfmt ".utf8)); append(UInt32(16)); append(UInt16(1)); append(UInt16(1))
    append(UInt32(8000)); append(UInt32(16000)); append(UInt16(2)); append(UInt16(16))
    wav.append(contentsOf: Array("data".utf8)); append(dataSize)
    wav.append(Data(count: Int(dataSize)))
    return wav
  }
}

@MainActor
final class AudioRecoveryPauseTests: XCTestCase {
  override func tearDown() {
    AudioRecoveryPolicy.current = AudioRecoveryPolicy()
    super.tearDown()
  }

  /// A navigator that was playing when a retryable read error started its only recovery attempt.
  private func makeRecoveringNavigator(backoff: TimeInterval) async throws -> FlutterAudioNavigator {
    AudioRecoveryPolicy.current = AudioRecoveryPolicy(
      maxAttempts: 1, backoffBaseSeconds: backoff, connectionTimeoutSeconds: 3)
    let navigator = FlutterAudioNavigator(
      publication: Publication(manifest: Manifest(
        metadata: Metadata(title: "Audiobook"),
        readingOrder: [Link(href: "track1.mp3", mediaType: .mp3)])),
      preferences: FlutterAudioPreferences(),
      initialLocator: nil)
    try await navigator.initNavigator()
    navigator._playbackIntent = true
    navigator.handleResourceReadError(href: AnyURL(string: "track1.mp3")!, error: .access(.http(.offline(nil))))
    XCTAssertNotNil(navigator._recoveryTask)
    return navigator
  }

  private func assertPaused(_ navigator: FlutterAudioNavigator, line: UInt = #line) {
    XCTAssertFalse(navigator._hasFailed, line: line)
    XCTAssertEqual(navigator._lastTimebasedPlayerState?.state, .paused, line: line)
    // Only a player that was told to play loads an item.
    let player = navigator._audioNavigator.flatMap(readiumAVPlayer(in:))
    XCTAssertNotNil(player, line: line)
    XCTAssertNil(player?.currentItem, line: line)
  }

  func testPauseWhileWaitingToRetryHolds() async throws {
    let navigator = try await makeRecoveringNavigator(backoff: 0.3)

    await navigator.pause()
    await navigator._recoveryTask?.value

    assertPaused(navigator)
  }

  func testPauseWhileTheRebuiltPlayerIsCheckedIsNotAFailure() async throws {
    let navigator = try await makeRecoveringNavigator(backoff: 0)
    let failed = navigator._audioNavigator
    while navigator._audioNavigator === failed { try await Task.sleep(nanoseconds: 10_000_000) }

    await navigator.pause()
    await navigator._recoveryTask?.value

    assertPaused(navigator)
  }

  func testPlayAfterAPauseWhileWaitingStillRecovers() async throws {
    let navigator = try await makeRecoveringNavigator(backoff: 0.3)

    await navigator.pause()
    await navigator.resume()
    await navigator._recoveryTask?.value

    // The track does not exist, so an attempt that played it fails.
    XCTAssertTrue(navigator._hasFailed)
  }
}

final class AudioResourceLoadingWatchdogTests: XCTestCase {
  func testWatchesExactlyWhilePlaybackIsIntended() {
    XCTAssertFalse(shouldWatchForResourceLoading(playbackIntent: false))
    XCTAssertTrue(shouldWatchForResourceLoading(playbackIntent: true))
    XCTAssertFalse(shouldWatchForResourceLoading(playbackIntent: true, isInterrupted: true))
  }

  func testFrozenPositionReportsOnceAtDeadline() {
    var watchdog = AudioResourceLoadingWatchdog()

    watchdog.arm(resourceIndex: 0, time: 10, now: 0, timeout: 3)
    XCTAssertFalse(watchdog.observe(resourceIndex: 0, time: 10, now: 2.99, timeout: 3))
    XCTAssertTrue(watchdog.observe(resourceIndex: 0, time: 10, now: 3, timeout: 3))
    XCTAssertFalse(watchdog.observe(resourceIndex: 0, time: 10, now: 6, timeout: 3))
  }

  func testForwardProgressPermanentlyDisarmsResource() {
    var watchdog = AudioResourceLoadingWatchdog()

    watchdog.arm(resourceIndex: 0, time: 10, now: 0, timeout: 3)
    XCTAssertFalse(watchdog.observe(resourceIndex: 0, time: 10.2, now: 2, timeout: 3))
    XCTAssertFalse(watchdog.observe(resourceIndex: 0, time: 10.2, now: 50, timeout: 3))
  }

  func testBackwardMovementDoesNotCountAsProgress() {
    var watchdog = AudioResourceLoadingWatchdog()

    watchdog.arm(resourceIndex: 0, time: 10, now: 0, timeout: 3)
    XCTAssertFalse(watchdog.observe(resourceIndex: 0, time: 2, now: 2, timeout: 3))
    XCTAssertTrue(watchdog.observe(resourceIndex: 0, time: 2, now: 3, timeout: 3))
  }

  func testResourceChangeStartsFreshWindowAfterProgress() {
    var watchdog = AudioResourceLoadingWatchdog()

    watchdog.arm(resourceIndex: 0, time: 10, now: 0, timeout: 3)
    XCTAssertFalse(watchdog.observe(resourceIndex: 0, time: 10.2, now: 1, timeout: 3))
    XCTAssertFalse(watchdog.observe(resourceIndex: 1, time: 0, now: 2, timeout: 3))
    XCTAssertTrue(watchdog.observe(resourceIndex: 1, time: 0, now: 5, timeout: 3))
  }

  func testResetStartsFreshWindow() {
    var watchdog = AudioResourceLoadingWatchdog()

    watchdog.arm(resourceIndex: 0, time: 10, now: 0, timeout: 3)
    watchdog.reset(resourceIndex: 0)
    watchdog.arm(resourceIndex: 0, time: 10, now: 10, timeout: 3)
    XCTAssertFalse(watchdog.observe(resourceIndex: 0, time: 10, now: 12, timeout: 3))
  }
}

/// Resource stub whose reads always fail with the given error.
private final class FailingResource: Resource {
  let error: ReadError
  init(error: ReadError) { self.error = error }
  var sourceURL: AbsoluteURL? { nil }
  func properties() async -> ReadResult<ResourceProperties> { .failure(error) }
  func estimatedLength() async -> ReadResult<UInt64?> { .failure(error) }
  func stream(range: Range<UInt64>?, consume: @escaping (Data) -> Void) async -> ReadResult<Void> {
    .failure(error)
  }
}

private struct SingleResourceContainer: Container {
  let href: AnyURL
  let resource: Resource
  var sourceURL: AbsoluteURL? { nil }
  var entries: Set<AnyURL> { [href] }
  subscript(url: any URLConvertible) -> Resource? {
    url.anyURL.normalized == href ? resource : nil
  }
}

final class ResourceReadErrorReportingTests: XCTestCase {
  func testStreamFailureIsReportedWithHref() async {
    let href = AnyURL(string: "https://example.com/ch1.mp3")!
    let observer = ResourceReadErrorObserver()
    var reported: (AnyURL, ReadError)?
    observer.setHandler { reported = ($0, $1) }

    let container = ReadErrorReportingContainer(
      wrapping: SingleResourceContainer(href: href, resource: FailingResource(error: .access(.http(.timeout(nil))))),
      observer: observer)

    let result = await container[href]!.stream(range: nil, consume: { _ in })

    guard case .failure = result else { return XCTFail("expected failure passthrough") }
    XCTAssertEqual(reported?.0, href)
    if case .access(.http(.timeout)) = reported?.1 {} else { XCTFail("wrong error: \(String(describing: reported?.1))") }
  }

  func testPropertiesFailuresAreNotReported() async {
    let href = AnyURL(string: "https://example.com/ch1.mp3")!
    let observer = ResourceReadErrorObserver()
    var reportCount = 0
    observer.setHandler { _, _ in reportCount += 1 }

    let container = ReadErrorReportingContainer(
      wrapping: SingleResourceContainer(href: href, resource: FailingResource(error: .access(.other(DebugError("probe failed"))))),
      observer: observer)

    guard case .failure = await container[href]!.properties() else {
      return XCTFail("expected properties failure passthrough")
    }

    XCTAssertEqual(reportCount, 0)
  }

  func testEstimatedLengthFailureIsReportedWithHref() async {
    let href = AnyURL(string: "https://example.com/ch1.mp3")!
    let observer = ResourceReadErrorObserver()
    var reported: (AnyURL, ReadError)?
    observer.setHandler { reported = ($0, $1) }

    let container = ReadErrorReportingContainer(
      wrapping: SingleResourceContainer(href: href, resource: FailingResource(error: .access(.http(.offline(nil))))),
      observer: observer)

    guard case .failure = await container[href]!.estimatedLength() else {
      return XCTFail("expected estimatedLength failure passthrough")
    }

    XCTAssertEqual(reported?.0, href)
    if case .access(.http(.offline)) = reported?.1 {} else { XCTFail("wrong error: \(String(describing: reported?.1))") }
  }

  func testSuccessIsNotReported() async {
    let href = AnyURL(string: "https://example.com/ch1.mp3")!
    let observer = ResourceReadErrorObserver()
    var reportCount = 0
    observer.setHandler { _, _ in reportCount += 1 }

    let container = ReadErrorReportingContainer(
      wrapping: SingleResourceContainer(href: href, resource: DataResource(data: Data([1, 2, 3]))),
      observer: observer)

    _ = await container[href]!.read()
    XCTAssertEqual(reportCount, 0)
  }
}

// Bounds an operation that ignores cancellation, verifying withTimeout resolves to
// nil rather than hanging forever. See FlutterAudioNavigator.goBounded(to:).
final class WithTimeoutTests: XCTestCase {
  func testWithTimeoutReturnsNilForOperationThatIgnoresCancellation() async {
    let result: Void? = await withTimeout(seconds: 1) {
      // Never resumes and ignores cancellation, without spinning after the timeout fires.
      await withUnsafeContinuation { (_: UnsafeContinuation<Void, Never>) in }
    }

    XCTAssertNil(result)
  }
}

// Regression: the Text-based initial locator must map to an Audio locator once the media-overlays
// are loaded. Mapping it in `init` always failed, as `mediaOverlays` is empty until `initNavigator`.
@MainActor
final class FlutterMediaOverlayNavigatorInitialLocatorTests: XCTestCase {
  private let overlays = [
    FlutterMediaOverlay(
      items: [
        FlutterMediaOverlayItem(audio: "chap1.mp3#t=0,5", text: "chap1.xhtml#p1", position: 0),
        FlutterMediaOverlayItem(audio: "chap1.mp3#t=5,10", text: "chap1.xhtml#p2", position: 0),
      ],
      readingOrderDuration: nil),
    FlutterMediaOverlay(
      items: [
        FlutterMediaOverlayItem(audio: "chap2.mp3#t=0,3", text: "chap2.xhtml#q1", position: 1),
        FlutterMediaOverlayItem(audio: "chap2.mp3#t=3,8", text: "chap2.xhtml#q2", position: 1),
      ],
      readingOrderDuration: nil),
  ]

  private func makeNavigator(initialLocator: Locator?) -> FlutterMediaOverlayNavigator {
    let publication = Publication(manifest: Manifest(
      metadata: Metadata(title: "Narrated"),
      readingOrder: [
        Link(href: "chap1.xhtml", mediaType: .xhtml),
        Link(href: "chap2.xhtml", mediaType: .xhtml),
      ]))
    return FlutterMediaOverlayNavigator(
      publication: publication,
      preferences: FlutterAudioPreferences(),
      initialLocator: initialLocator)
  }

  func testInitialTextLocatorMapsToAudioLocatorOnceOverlaysAreLoaded() throws {
    let navigator = makeNavigator(initialLocator: Locator(
      href: URL(string: "chap2.xhtml")!,
      mediaType: .xhtml,
      locations: .init(fragments: ["#q2"])))

    navigator.applyMediaOverlays(overlays)

    let audio = try XCTUnwrap(navigator.initialLocator, "initialLocator was not mapped to an audio locator")
    XCTAssertEqual(audio.href.string, "chap2.mp3")
    XCTAssertEqual(audio.timeOffset, 3)
  }

  // A saved combined locator (text id + audio time) must keep its more precise time.
  func testInitialCombinedLocatorKeepsItsTimeOffset() throws {
    let navigator = makeNavigator(initialLocator: Locator(
      href: URL(string: "chap2.xhtml")!,
      mediaType: .xhtml,
      locations: .init(fragments: ["#q2", "t=5.5"])))

    navigator.applyMediaOverlays(overlays)

    let audio = try XCTUnwrap(navigator.initialLocator, "initialLocator was not mapped to an audio locator")
    XCTAssertEqual(audio.href.string, "chap2.mp3")
    XCTAssertEqual(audio.timeOffset, 5.5)
  }
}

final class GuidedNavigationDetectionTests: XCTestCase {
  private let audio = Link(href: "chapter1.mp3", mediaType: .mp3)

  private func guidedNavigationEbook(alternates: [Link] = [], resources: [Link] = []) -> Publication {
    Publication(manifest: Manifest(
      metadata: Metadata(conformsTo: [.epub], title: "Guided navigation publication"),
      links: [Link(href: "guided-navigation.json", mediaType: MediaType("application/guided-navigation+json")!)],
      readingOrder: [Link(href: "chapter1.xhtml", mediaType: .xhtml, alternates: alternates)],
      resources: resources))
  }

  func testGuidedNavigationLinkWithAudioResourcesIsDetected() {
    let publication = guidedNavigationEbook(resources: [audio])

    XCTAssertTrue(publication.containsGuidedNavigationMediaOverlays)
  }

  func testGuidedNavigationLinkWithAudioAlternateIsDetected() {
    let publication = guidedNavigationEbook(alternates: [audio])

    XCTAssertTrue(publication.containsGuidedNavigationMediaOverlays)
  }

  func testGuidedNavigationLinkWithoutAudioResourcesIsIgnored() {
    let publication = guidedNavigationEbook(resources: [Link(href: "page01.jpg", mediaType: .jpeg)])

    XCTAssertFalse(publication.containsGuidedNavigationMediaOverlays)
  }
}
