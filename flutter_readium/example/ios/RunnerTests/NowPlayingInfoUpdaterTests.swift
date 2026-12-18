import ReadiumShared
import XCTest
@testable import flutter_readium

// MPRemoteCommand cannot list or fire its targets, so these count the tokens the updater keeps.
final class NowPlayingInfoUpdaterTests: XCTestCase {
  private func makeUpdater() -> NowPlayingInfoUpdater {
    NowPlayingInfoUpdater(withPublication: Publication(manifest: Manifest(metadata: Metadata(title: "Test"))))
  }

  func testSettingUpAgainReplacesTheTargets() {
    let updater = makeUpdater()
    updater.setupCommandCenterControls(preferredIntervals: [30], skipTrackEnabled: true, seekToEnabled: true)
    let registered = updater.commandTargets.count
    XCTAssertEqual(registered, 8)

    updater.setupCommandCenterControls(preferredIntervals: [30], skipTrackEnabled: true, seekToEnabled: true)
    XCTAssertEqual(updater.commandTargets.count, registered)

    updater.setupCommandCenterControls(preferredIntervals: [])
    XCTAssertEqual(updater.commandTargets.count, 3, "play, pause and toggle only")

    updater.removeCommandCenterControls()
    XCTAssertTrue(updater.commandTargets.isEmpty)
  }
}
