import XCTest
import ReadiumShared
@testable import flutter_readium

private func makeItem(audio: String, text: String, position: Int = 0,
                      readingOrderDuration: TimeInterval? = nil) -> FlutterMediaOverlayItem {
  FlutterMediaOverlayItem(audio: audio, text: text, position: position, readingOrderDuration: readingOrderDuration)
}

private func makeOverlay(_ items: [FlutterMediaOverlayItem]) -> FlutterMediaOverlay {
  FlutterMediaOverlay(items: items, readingOrderDuration: nil)
}

private func htmlLocator(href: String, fragment: String? = nil) -> Locator {
  let frags: [String] = fragment.map { ["#\($0)"] } ?? []
  return Locator(
    href: URL(string: href)!,
    mediaType: MediaType.xhtml,
    locations: .init(fragments: frags)
  )
}

final class FlutterMediaOverlayTests: XCTestCase {

  private let overlay: FlutterMediaOverlay = {
    makeOverlay([
      makeItem(audio: "chap1.mp3#t=0,5",  text: "chap1.xhtml#p1"),
      makeItem(audio: "chap1.mp3#t=5,10", text: "chap1.xhtml#p2"),
      makeItem(audio: "chap2.mp3#t=0,8",  text: "chap2.xhtml#q1"),
    ])
  }()

  // MARK: Exact id match (always returns, regardless of flag)

  func testExactIdMatchReturnsItem() {
    let loc = htmlLocator(href: "chap1.xhtml", fragment: "p2")
    let item = overlay.itemFromLocator(loc, allowResourceFallback: false)
    XCTAssertEqual(item?.textId, "p2")
  }

  func testExactIdMatchUnaffectedByFallbackFlag() {
    let loc = htmlLocator(href: "chap1.xhtml", fragment: "p2")
    XCTAssertNotNil(overlay.itemFromLocator(loc, allowResourceFallback: true))
    XCTAssertNotNil(overlay.itemFromLocator(loc, allowResourceFallback: false))
  }

  // MARK: Unmatched id — gated fallback

  func testUnmatchedIdReturnsFirstItemWhenFallbackAllowed() {
    // ToC entry chap1.xhtml#title — "title" has no cue, cross-resource tap.
    let loc = htmlLocator(href: "chap1.xhtml", fragment: "title")
    let item = overlay.itemFromLocator(loc, allowResourceFallback: true)
    XCTAssertEqual(item?.textId, "p1")
  }

  func testUnmatchedIdReturnsNilWhenFallbackDisallowed() {
    // Same resource as currently playing — must not rewind.
    let loc = htmlLocator(href: "chap1.xhtml", fragment: "title")
    XCTAssertNil(overlay.itemFromLocator(loc, allowResourceFallback: false))
  }

  // MARK: No fragment on HTML resource — gated fallback

  func testNoFragmentReturnsFirstItemWhenFallbackAllowed() {
    let loc = htmlLocator(href: "chap1.xhtml")
    let item = overlay.itemFromLocator(loc, allowResourceFallback: true)
    XCTAssertEqual(item?.textId, "p1")
  }

  func testNoFragmentReturnsNilWhenFallbackDisallowed() {
    let loc = htmlLocator(href: "chap1.xhtml")
    XCTAssertNil(overlay.itemFromLocator(loc, allowResourceFallback: false))
  }

  // MARK: Wrong href — always nil

  func testWrongHrefReturnsNil() {
    let loc = htmlLocator(href: "chap3.xhtml", fragment: "p1")
    XCTAssertNil(overlay.itemFromLocator(loc, allowResourceFallback: true))
  }

  // MARK: Unambiguous text-id lookup across overlays

  private func cue(audio: String, text: String) -> FlutterMediaOverlayItem {
    makeItem(audio: audio, text: text, readingOrderDuration: 36)
  }

  private func anchorLocator(href: String = "chapter.xhtml", fragments: [String] = ["t=4"],
                             selector: String? = "#target", mediaType: MediaType = .xhtml) -> Locator {
    var locator = Locator(href: AnyURL(string: href)!, mediaType: mediaType,
                          locations: .init(fragments: fragments, progression: 1.0 / 3.0))
    if let selector { locator.locations.otherLocations["cssSelector"] = .string(selector) }
    return locator
  }

  @MainActor
  private func navigator(_ overlays: [FlutterMediaOverlay]) -> FlutterMediaOverlayNavigator {
    let publication = Publication(manifest: Manifest(metadata: Metadata(title: "Anchor test"),
      readingOrder: [Link(href: "chapter.xhtml", mediaType: .xhtml, duration: 36)]))
    let navigator = FlutterMediaOverlayNavigator(publication: publication, preferences: FlutterAudioPreferences(), initialLocator: nil)
    navigator.mediaOverlays = overlays
    return navigator
  }

  @MainActor
  func testTextIdMustIdentifyExactlyOneAudioFileAndOtherwiseKeepsTimeLookup() {
    let first = cue(audio: "first.mp3#t=0,12", text: "chapter.xhtml#target")
    let second = cue(audio: "second.mp3#t=0,12", text: "chapter.xhtml#target")
    let cases: [(String, [FlutterMediaOverlayItem], String?)] = [
      ("unique", [cue(audio: "first.mp3#t=0,12", text: "chapter.xhtml#other"), second], "second.mp3"),
      ("ambiguous", [first, second], nil),
      ("missing", [cue(audio: "first.mp3#t=0,12", text: "chapter.xhtml#other")], nil),
      ("multiple cues in one file", [second, cue(audio: "second.mp3#t=5,12", text: "chapter.xhtml#target")], "second.mp3"),
      ("same ID in another resource", [first, cue(audio: "second.mp3#t=0,12", text: "other.xhtml#target")], "first.mp3"),
    ]
    for (name, items, expected) in cases {
      let overlays = items.map { makeOverlay([$0]) }
      XCTAssertEqual(FlutterMediaOverlay.unambiguousItemFromTextId(in: overlays, for: anchorLocator())?.audioFile, expected, name)
      let mapped = navigator(overlays).mapTextLocatorToMediaOverlayAudioLocator(anchorLocator())
      XCTAssertEqual(mapped?.href.string, expected ?? "first.mp3", name)
      XCTAssertEqual(mapped?.timeOffset, 4, name)
    }
  }

  @MainActor
  func testCssSelectorAndBothFragmentFormsIdentifyTheSameTrack() {
    let reader = navigator([
      makeOverlay([cue(audio: "first.mp3#t=0,12", text: "chapter.xhtml#other")]),
      makeOverlay([cue(audio: "second.mp3#t=0,12", text: "chapter.xhtml#target")]),
    ])
    let cases = [anchorLocator(), anchorLocator(fragments: ["target", "t=4"], selector: nil),
      anchorLocator(fragments: ["#target", "t=4"], selector: nil), anchorLocator(fragments: ["other", "t=4"])]
    for request in cases {
      let mapped = reader.mapTextLocatorToMediaOverlayAudioLocator(request)
      XCTAssertEqual(mapped?.href.string, "second.mp3")
      XCTAssertEqual(mapped?.timeOffset, 4)
    }
  }

  func testTextIdResourceMatchingNormalizesEncodingPathsAndPublicationPrefix() {
    let overlays = [makeOverlay([cue(audio: "second.mp3#t=0,12", text: "EPUB/my chapter.xhtml#target")])]
    let baseURL = HTTPURL(string: "https://example.com/publication/")!
    let hrefs = ["EPUB/my%20chapter.xhtml", "/EPUB/my%20chapter.xhtml", "EPUB/./my%20chapter.xhtml?source=bookmark#target",
      "/publication/EPUB/my%20chapter.xhtml", "https://example.com/publication/EPUB/my%20chapter.xhtml"]
    for href in hrefs {
      XCTAssertEqual(FlutterMediaOverlay.unambiguousItemFromTextId(in: overlays, for: anchorLocator(href: href), baseURL: baseURL)?.audioFile,
                     "second.mp3", href)
    }
    for href in ["other/my%20chapter.xhtml", "https://other.example/publication/EPUB/my%20chapter.xhtml"] {
      XCTAssertNil(FlutterMediaOverlay.unambiguousItemFromTextId(in: overlays, for: anchorLocator(href: href), baseURL: baseURL), href)
    }
  }

  @MainActor
  func testEmptyMissingAndNonHtmlTextIdsLeaveTheFallbackAvailable() {
    let overlays = [makeOverlay([cue(audio: "first.mp3#t=0,12", text: "chapter.xhtml")])]
    for request in [anchorLocator(selector: "#"), anchorLocator(selector: nil), anchorLocator(mediaType: .mp3)] {
      XCTAssertNil(FlutterMediaOverlay.unambiguousItemFromTextId(in: overlays, for: request))
      XCTAssertEqual(navigator(overlays).mapTextLocatorToMediaOverlayAudioLocator(request)?.href.string, "first.mp3")
    }
    XCTAssertNil(FlutterMediaOverlay.unambiguousItemFromTextId(in: [], for: anchorLocator()))
  }
}

final class FlutterMediaOverlayTocTests: XCTestCase {
  private func parse(_ narration: String, toc: [String]) -> FlutterMediaOverlay {
    let json = try! JSONSerialization.jsonObject(with: Data(narration.utf8)) as! [String: Any]
    return FlutterMediaOverlay.fromJson(json, atPosition: 2, readingOrderDuration: 20, tocHrefs: toc)!
  }

  func testAudioLessParentOwnsNarratedChildren() {
    let overlay = parse("""
      {"narration":[{"text":"ch.xhtml#section","narration":[
        {"text":"ch.xhtml#heading","audio":"ch.mp3#t=0,5"},
        {"text":"ch.xhtml#p1","audio":"ch.mp3#t=5,10"}
      ]}]}
      """, toc: ["ch.xhtml#section"])
    XCTAssertEqual(overlay.items.map { $0.tocHref }, ["ch.xhtml#section", "ch.xhtml#section"])
    XCTAssertEqual(overlay.items.map { $0.position }, [2, 2])
    XCTAssertEqual(overlay.readingOrderDuration, 20)
  }

  func testSyntheticSubsectionHeadingContinuesOverParent() {
    let overlay = parse("""
      {"narration":[{"text":"ch.xhtml#chapter","narration":[
        {"text":"ch.xhtml#intro","audio":"ch.mp3#t=0,5"},
        {"text":"ch.xhtml#sub","audio":"ch.mp3#t=5,10"},
        {"text":"ch.xhtml#p1","audio":"ch.mp3#t=10,15"}
      ]}]}
      """, toc: ["ch.xhtml#chapter", "ch.xhtml#sub"])
    XCTAssertEqual(overlay.items.map { $0.tocHref }, ["ch.xhtml#chapter", "ch.xhtml#sub", "ch.xhtml#sub"])
  }

  func testFlatHeadingContinuesInsideGenericWrapper() {
    let overlay = parse("""
      {"narration":[{"text":"ch.xhtml#body","narration":[
        {"text":"ch.xhtml#heading","audio":"ch.mp3#t=0,5"},
        {"text":"ch.xhtml#p1","audio":"ch.mp3#t=5,10"}
      ]}]}
      """, toc: ["ch.xhtml#heading"])
    XCTAssertEqual(overlay.items.map { $0.tocHref }, ["ch.xhtml#heading", "ch.xhtml#heading"])
  }

  /// A narrated heading must stop owning cues at a later XHTML ToC section that the narration never lists.
  /// Otherwise playback reports the wrong section, and selecting that section in the ToC finds no cue.
  func testXhtmlBoundaryEndsHeadingContinuationBeforeOwnershipLookup() {
    // Given: narration only matches heading `h`, so `h` owns every cue. The XHTML puts `p2` in `side` and `p3` in `s2`.
    let overlay = parse("""
      {"narration":[
        {"text":"ch.xhtml#h","audio":"ch.mp3#t=0,5"},
        {"text":"ch.xhtml#p1","audio":"ch.mp3#t=5,10"},
        {"text":"ch.xhtml#p2","audio":"ch.mp3#t=10,15"},
        {"text":"ch.xhtml#p3","audio":"ch.mp3#t=15,20"}
      ]}
      """, toc: ["ch.xhtml#s1", "ch.xhtml#h", "ch.xhtml#side", "ch.xhtml#s2"])
    let tree = XhtmlIdTree(xhtml: Data("""
      <html><body><section id="s1"><h2 id="h"/><p id="p1"/>
      <aside id="side"><p id="p2"/></aside></section><section id="s2"><p id="p3"/></section></body></html>
      """.utf8))
    let toc = ["s1", "h", "side", "s2"].map { (id: String) in Link(href: "ch.xhtml#\(id)", title: id) }
    // When: the XHTML section boundaries are applied.
    let corrected = overlay.withTocBoundaries(toc, trees: ["ch.xhtml": tree])
    // Then: `p1` stays with its heading, `side` and `s2` take over their cues, and the emitted text locator
    // reports the corrected owner.
    XCTAssertEqual(corrected.items.map { $0.tocHref }, ["ch.xhtml#h", "ch.xhtml#h", "ch.xhtml#side", "ch.xhtml#s2"])
    XCTAssertEqual(corrected.items.last?.asTextLocator?.locations.otherLocations["tocHref"], .string("ch.xhtml#s2"))
    // Then: seeking a section starts at its first cue.
    XCTAssertEqual(corrected.itemFromTocHref("s2", inHref: "ch.xhtml")?.audioStart, 15)
    XCTAssertEqual(corrected.itemFromTocHref("h", inHref: "ch.xhtml")?.audioStart, 0)
    // Then: without a loaded XHTML tree, the narration owners are kept unchanged.
    XCTAssertEqual(overlay.withTocBoundaries(toc, trees: [:]).items.map { $0.tocHref }, overlay.items.map { $0.tocHref })
  }

  /// When the narration already lists a ToC container, the narration structure wins over the XHTML.
  /// A cue that the narration places after the container must not be pulled into it.
  func testXhtmlBoundaryPreservesRepresentedNestedContainerCallerScope() {
    // Given: narration lists `side` as a container holding only `p2`, with `p3` after it. The XHTML nests `p3`
    // inside `side`.
    let overlay = parse("""
      {"narration":[{"text":"ch.xhtml#h","audio":"ch.mp3#t=0,5"},
        {"text":"ch.xhtml#side","narration":[{"text":"ch.xhtml#p2","audio":"ch.mp3#t=5,10"}]},
        {"text":"ch.xhtml#p3","audio":"ch.mp3#t=10,15"}]}
      """, toc: ["ch.xhtml#h", "ch.xhtml#side"])
    let tree = XhtmlIdTree(xhtml: Data("""
      <html><body><h2 id="h"/><aside id="side"><p id="p2"/><p id="p3"/></aside></body></html>
      """.utf8))
    let toc = ["h", "side"].map { (id: String) in Link(href: "ch.xhtml#\(id)") }
    // When: the XHTML section boundaries are applied.
    // Then: `p3` keeps the owner from before the container (`h`).
    XCTAssertEqual(overlay.withTocBoundaries(toc, trees: ["ch.xhtml": tree]).items.map { $0.tocHref },
      ["ch.xhtml#h", "ch.xhtml#side", "ch.xhtml#h"])
  }

  /// A narration container stays known even when a child heading owns all of its cues, so no cue owner shows it.
  /// Otherwise the boundary correction treats it as missing and moves the cue after it into the container.
  func testXhtmlBoundaryPreservesContainerWhenEveryChildUsesDeeperOwner() {
    // Given: `side` contains narrated heading `sub`, so the cue owners never show `side`. The XHTML nests `p3`
    // inside `side`.
    let overlay = parse("""
      {"narration":[{"text":"ch.xhtml#h","audio":"ch.mp3#t=0,5"},
        {"text":"ch.xhtml#side","narration":[{"text":"ch.xhtml#sub","audio":"ch.mp3#t=5,10"},
          {"text":"ch.xhtml#p2","audio":"ch.mp3#t=10,15"}]},
        {"text":"ch.xhtml#p3","audio":"ch.mp3#t=15,20"}]}
      """, toc: ["ch.xhtml#h", "ch.xhtml#side", "ch.xhtml#sub"])
    let owners = ["ch.xhtml#h", "ch.xhtml#sub", "ch.xhtml#sub", "ch.xhtml#h"]
    // Then: parsing takes the owners from the narration and records `side` as a matched container.
    XCTAssertEqual(overlay.items.map(\.tocHref), owners)
    XCTAssertEqual(overlay.narrationContainerTocHrefs, ["ch.xhtml#side"])
    let tree = XhtmlIdTree(xhtml: Data("""
      <html><body><h2 id="h"/><aside id="side"><h3 id="sub"/><p id="p2"/><p id="p3"/></aside></body></html>
      """.utf8))
    let toc = ["h", "side", "sub"].map { (id: String) in Link(href: "ch.xhtml#\(id)", title: id) }
    // When: the ToC titles and XHTML boundaries are applied.
    let corrected = overlay.withTocTitles(toc).withTocBoundaries(toc, trees: ["ch.xhtml": tree]).withTocTitles(toc)
    // Then: the owners and the container record are unchanged, and `p3` is not moved into `side`.
    XCTAssertEqual(corrected.items.map(\.tocHref), owners)
    XCTAssertEqual(corrected.narrationContainerTocHrefs, overlay.narrationContainerTocHrefs)
    XCTAssertEqual(corrected.itemFromTocHref("h", inHref: "ch.xhtml")?.audioStart, 0)
    XCTAssertEqual(corrected.itemFromTocHref("sub", inHref: "ch.xhtml")?.audioStart, 5)
    // Then: `side` owns no cue, so an owner lookup for it finds nothing.
    XCTAssertNil(corrected.itemFromTocHref("side", inHref: "ch.xhtml"))
  }

  /// Matched containers are keyed by resource and fragment. A `side` container in one file must not block the
  /// boundary correction for a `side` section in another file.
  func testNestedContainerMetadataKeepsResourceIdentity() {
    // Given: in ch.xhtml the narration lists `side` and `inner` as containers, with `inner` behind a wrapper
    // that has no text. other.xhtml has a `side` section in its XHTML that its narration never lists.
    let hrefs = ["ch.xhtml#h", "ch.xhtml#side", "ch.xhtml#inner", "ch.xhtml#sub", "other.xhtml#h", "other.xhtml#side"]
    let overlay = parse("""
      {"narration":[{"text":"ch.xhtml#h","audio":"ch.mp3#t=0,5"},
        {"text":"ch.xhtml#side","narration":[{"narration":[{"text":"ch.xhtml#inner","narration":[
          {"text":"ch.xhtml#sub","audio":"ch.mp3#t=5,10"},{"text":"ch.xhtml#p2","audio":"ch.mp3#t=10,15"}]}]}]},
        {"text":"ch.xhtml#p3","audio":"ch.mp3#t=15,20"},
        {"text":"other.xhtml#h","audio":"other.mp3#t=0,5"},{"text":"other.xhtml#p","audio":"other.mp3#t=5,10"}]}
      """, toc: hrefs)
    let expectedContainers: Set<String> = ["ch.xhtml#side", "ch.xhtml#inner"]
    // Then: parsing records both containers, including the one behind the wrapper.
    XCTAssertEqual(overlay.narrationContainerTocHrefs, expectedContainers)
    let toc = hrefs.map { (href: String) in Link(href: href, title: href) }
    let trees = [
      "ch.xhtml": XhtmlIdTree(xhtml: Data("""
        <html><body><h2 id="h"/><aside id="side"><section id="inner"><h3 id="sub"/><p id="p2"/></section><p id="p3"/></aside></body></html>
        """.utf8)),
      "other.xhtml": XhtmlIdTree(xhtml: Data("""
        <html><body><h2 id="h"/><aside id="side"><p id="p"/></aside></body></html>
        """.utf8)),
    ]
    // When: the ToC titles and XHTML boundaries are applied.
    let corrected = overlay.withTocTitles(toc).withTocBoundaries(toc, trees: trees).withTocTitles(toc)
    // Then: ch.xhtml keeps its narration owners, and only `p` in other.xhtml moves to that file's `side`.
    XCTAssertEqual(corrected.narrationContainerTocHrefs, expectedContainers)
    XCTAssertEqual(corrected.items.map(\.tocHref), ["ch.xhtml#h", "ch.xhtml#sub", "ch.xhtml#sub", "ch.xhtml#h", "other.xhtml#h", "other.xhtml#side"])
    XCTAssertNil(corrected.itemFromTocHref("side", inHref: "ch.xhtml"))
    XCTAssertEqual(corrected.itemFromTocHref("side", inHref: "other.xhtml")?.audioStart, 5)
  }

  func testBoundaryPageUsesNextResourcesFileOnlyToc() {
    let overlay = parse("""
      {"narration":[{"text":"one.xhtml","narration":[
        {"text":"one.xhtml#p1","audio":"one.mp3#t=0,5"},
        {"text":"two.xhtml#page-3","audio":"two.mp3#t=0,1"}
      ]}]}
      """, toc: ["one.xhtml", "two.xhtml"])
    XCTAssertEqual(overlay.items.map { $0.tocHref }, ["one.xhtml", "two.xhtml"])
    XCTAssertEqual(overlay.items.last?.audioStart, 0)
  }

  func testUnknownNextResourceDoesNotInheritPreviousSection() {
    let overlay = parse("""
      {"narration":[{"text":"one.xhtml#section","narration":[
        {"text":"one.xhtml#p1","audio":"one.mp3#t=0,5"},
        {"text":"two.xhtml#page-3","audio":"two.mp3#t=0,1"}
      ]}]}
      """, toc: ["one.xhtml#section"])
    XCTAssertEqual(overlay.items.first?.tocHref, "one.xhtml#section")
    XCTAssertNil(overlay.items.last?.tocHref)
  }

  func testNestedListDoesNotReplaceCallersHeading() {
    let overlay = parse("""
      {"narration":[{"text":"ch.xhtml#chapter","narration":[
        {"text":"ch.xhtml#sub","narration":[{"text":"ch.xhtml#p1","audio":"ch.mp3#t=0,5"}]},
        {"text":"ch.xhtml#p2","audio":"ch.mp3#t=5,10"}
      ]}]}
      """, toc: ["ch.xhtml#chapter", "ch.xhtml#sub"])
    XCTAssertEqual(overlay.items.map { $0.tocHref }, ["ch.xhtml#sub", "ch.xhtml#chapter"])
  }

  func testKnownSectionSeeksAfterEarlierCueWithFallbackDisabled() {
    let overlay = parse("""
      {"narration":[
        {"text":"ch.xhtml#intro","audio":"ch.mp3#t=0,5"},
        {"text":"ch.xhtml#section","narration":[{"text":"ch.xhtml#heading","audio":"ch.mp3#t=5,10"}]}
      ]}
      """, toc: ["ch.xhtml#section"])
    let item = overlay.itemFromLocator(htmlLocator(href: "ch.xhtml", fragment: "section"), allowResourceFallback: false)
    XCTAssertEqual(item?.textId, "heading")
    XCTAssertEqual(item?.audioStart, 5)
    XCTAssertNil(overlay.itemFromLocator(htmlLocator(href: "ch.xhtml", fragment: "unknown"), allowResourceFallback: false))
  }

  func testRepeatedAnchorsMatchTheActualTextResource() {
    let overlay = makeOverlay([
      makeItem(audio: "one.mp3#t=0,5", text: "one.xhtml#heading"),
      makeItem(audio: "two.mp3#t=0,5", text: "two.xhtml#heading")
    ])
    let item = overlay.itemFromLocator(htmlLocator(href: "two.xhtml", fragment: "heading"), allowResourceFallback: false)
    XCTAssertEqual(item?.audioFile, "two.mp3")
  }

  func testExplicitTimeWinsOverSectionAnchor() {
    let overlay = makeOverlay([
      FlutterMediaOverlayItem(audio: "ch.mp3#t=0,5", text: "ch.xhtml#p1", position: 0, tocHref: "ch.xhtml#section"),
      FlutterMediaOverlayItem(audio: "ch.mp3#t=5,10", text: "ch.xhtml#p2", position: 0, tocHref: "ch.xhtml#section")
    ])
    let locator = Locator(href: URL(string: "ch.xhtml")!, mediaType: .xhtml, locations: .init(fragments: ["#section", "t=5"]))
    XCTAssertEqual(overlay.itemFromLocator(locator, allowResourceFallback: false)?.textId, "p2")
  }

  func testTitleEnrichmentDoesNotReopenOwnershipWindow() {
    let overlay = parse("""
      {"narration":[
        {"text":"ch.xhtml#chapter","narration":[
          {"text":"ch.xhtml#sub","audio":"ch.mp3#t=0,5"},
          {"text":"ch.xhtml#p1","audio":"ch.mp3#t=5,10"}
        ]},
        {"text":"ch.xhtml#outside","audio":"ch.mp3#t=10,15"}
      ]}
      """, toc: ["ch.xhtml#chapter", "ch.xhtml#sub"])
    let enriched = overlay.withTocTitles([Link(href: "ch.xhtml#sub", title: "Subsection")])
    XCTAssertEqual(enriched.items.map { $0.tocHref }, ["ch.xhtml#sub", "ch.xhtml#sub", nil])
    XCTAssertEqual(enriched.items.map { $0.tocTitle }, ["Subsection", "Subsection", nil])
    XCTAssertEqual(enriched.readingOrderDuration, 20)
  }

  func testExactCueWinsOverEarlierOwnedCue() {
    let overlay = makeOverlay([
      FlutterMediaOverlayItem(audio: "ch.mp3#t=0,5", text: "ch.xhtml#p1", position: 0, tocHref: "ch.xhtml#section"),
      FlutterMediaOverlayItem(audio: "ch.mp3#t=5,10", text: "ch.xhtml#section", position: 0)
    ])
    XCTAssertEqual(overlay.itemFromLocator(htmlLocator(href: "ch.xhtml", fragment: "section"), allowResourceFallback: false)?.audioStart, 5)
  }

  func testActiveHeadingSurvivesMatchingNestedContainer() {
    let overlay = parse("""
      {"narration":[{"text":"ch.xhtml#parent","narration":[
        {"text":"ch.xhtml#A","audio":"ch.mp3#t=0,5"},
        {"text":"ch.xhtml#B","narration":[{"text":"ch.xhtml#inside","audio":"ch.mp3#t=5,10"}]},
        {"text":"ch.xhtml#after","audio":"ch.mp3#t=10,15"}
      ]}]}
      """, toc: ["ch.xhtml#parent", "ch.xhtml#A", "ch.xhtml#B"])
    XCTAssertEqual(overlay.items.map { $0.tocHref }, ["ch.xhtml#A", "ch.xhtml#B", "ch.xhtml#A"])
  }

  func testActiveHeadingSurvivesGenericWrapperHeading() {
    let overlay = parse("""
      {"narration":[{"text":"ch.xhtml#parent","narration":[
        {"text":"ch.xhtml#A","audio":"ch.mp3#t=0,5"},
        {"narration":[{"text":"ch.xhtml#B","audio":"ch.mp3#t=5,10"},{"text":"ch.xhtml#inside","audio":"ch.mp3#t=10,15"}]},
        {"text":"ch.xhtml#after","audio":"ch.mp3#t=15,20"}
      ]}]}
      """, toc: ["ch.xhtml#parent", "ch.xhtml#A", "ch.xhtml#B"])
    XCTAssertEqual(overlay.items.map { $0.tocHref }, ["ch.xhtml#A", "ch.xhtml#B", "ch.xhtml#B", "ch.xhtml#A"])
  }

  func testOwnAudioAndChildrenPreserveOrderAndCallersActiveHeading() {
    let overlay = parse("""
      {"narration":[{"text":"ch.xhtml#parent","narration":[
        {"text":"ch.xhtml#A","audio":"ch.mp3#t=0,5"},
        {"text":"ch.xhtml#B","audio":"ch.mp3#t=5,10","narration":[{"text":"ch.xhtml#inside","audio":"ch.mp3#t=10,15"}]},
        {"text":"ch.xhtml#after","audio":"ch.mp3#t=15,20"}
      ]}]}
      """, toc: ["ch.xhtml#parent", "ch.xhtml#A", "ch.xhtml#B"])
    XCTAssertEqual(overlay.items.map { $0.tocHref }, ["ch.xhtml#A", "ch.xhtml#B", "ch.xhtml#B", "ch.xhtml#A"])
    XCTAssertEqual(overlay.items.map { $0.textId }, ["A", "B", "inside", "after"])
    XCTAssertEqual(overlay.items.map { $0.audioStart }, [0, 5, 10, 15])
  }

  func testDuplicateStructuralIdsMatchSecondResourceWithoutExactCue() {
    let overlay = parse("""
      {"narration":[
        {"text":"one.xhtml#section","narration":[{"text":"one.xhtml#p1","audio":"one.mp3#t=0,5"}]},
        {"text":"two.xhtml#section","narration":[{"text":"two.xhtml#p2","audio":"two.mp3#t=7,12"}]}
      ]}
      """, toc: ["one.xhtml#section", "two.xhtml#section"])
    let item = overlay.itemFromLocator(htmlLocator(href: "two.xhtml", fragment: "section"), allowResourceFallback: false)
    XCTAssertEqual(item?.textId, "p2")
    XCTAssertEqual(item?.audioFile, "two.mp3")
    XCTAssertEqual(item?.audioStart, 7)
  }

  func testAudioLessFlatHeadingDoesNotActivateContinuation() {
    let overlay = parse("""
      {"narration":[{"text":"ch.xhtml#A"},{"text":"ch.xhtml#after","audio":"ch.mp3#t=0,5"}]}
      """, toc: ["ch.xhtml#A"])
    XCTAssertEqual(overlay.items.count, 1)
    XCTAssertNil(overlay.items.first?.tocHref)
  }

  func testNoTocDoesNotFabricateOwnership() {
    let overlay = parse("""
      {"narration":[{"text":"ch.xhtml#p1","audio":"ch.mp3#t=0,5"}]}
      """, toc: [])
    XCTAssertEqual(overlay.items.count, 1)
    XCTAssertNil(overlay.items.first?.tocHref)
    XCTAssertNil(overlay.items.first?.tocTitle)
  }

  func testEmptyNarrationAndInvalidCueFieldsEmitNoItems() {
    XCTAssertTrue(parse("""
      {"narration":[]}
      """, toc: []).items.isEmpty)
    XCTAssertTrue(parse("""
      {"narration":[{},{"text":"ch.xhtml#p1"},{"text":"ch.xhtml#p2","audio":""},{"audio":"ch.mp3#t=0,5"}]}
      """, toc: []).items.isEmpty)
  }

  func testInvalidRootNarrationIsRejected() {
    for json in [[:], ["narration": "invalid"], ["narration": NSNull()], ["narration": [NSNull()]]] as [[String: Any]] {
      XCTAssertNil(FlutterMediaOverlay.fromJson(json, atPosition: 0))
    }
  }

  func testExplicitTimeGapSelectsNextCueAndAfterLastReturnsNoMatch() {
    let overlay = parse("""
      {"narration":[{"text":"ch.xhtml#p1","audio":"first.mp3#t=0,5"},{"text":"ch.xhtml#p2","audio":"second.mp3#t=10,15"}]}
      """, toc: [])
    for href in ["ch.xhtml", "second.mp3"] {
      let gap = Locator(href: URL(string: href)!, mediaType: .xhtml, locations: .init(fragments: ["#p1", "t=7"]))
      let item = overlay.itemFromLocator(gap, allowResourceFallback: false)
      XCTAssertEqual(item?.audioFile, "second.mp3")
      XCTAssertEqual(item?.audioStart, 10)
      let after = Locator(href: URL(string: href)!, mediaType: .xhtml, locations: .init(fragments: ["#p1", "t=20"]))
      XCTAssertNil(overlay.itemFromLocator(after, allowResourceFallback: true))
    }
  }
}

private struct BoundaryFixtureContainer: Container {
  let files: [String: String]
  var sourceURL: AbsoluteURL? { nil }
  var entries: Set<AnyURL> { Set(files.keys.compactMap { AnyURL(string: $0) }) }
  subscript(url: any URLConvertible) -> Resource? {
    files[url.anyURL.string].map { DataResource(data: Data($0.utf8)) }
  }
}

@MainActor
final class GuidedBoundaryInitializationTests: XCTestCase {
  /// When a publication has both Guided Navigation and Sync Narration, the guided cues are used, and the navigator
  /// still corrects their owners at XHTML boundaries before navigation starts.
  func testGuidedPriorityWithBothInterfacesCorrectsOwnersBeforeNavigation() async throws {
    // Given: a publication with both interfaces. The guided cues are `h`, `p1` and `p2`, Sync Narration has one
    // `sync-only` cue, and the XHTML puts `p2` in section `s2`.
    let container = BoundaryFixtureContainer(files: [
      "guided.json": """
        {"guided":[{"textref":"ch.xhtml#h","audioref":"ch.mp3#t=0,5"},
          {"textref":"ch.xhtml#p1","audioref":"ch.mp3#t=5,10"},
          {"textref":"ch.xhtml#p2","audioref":"ch.mp3#t=10,15"}]}
        """,
      "sync.json": #"{"narration":[{"text":"ch.xhtml#sync-only","audio":"ch.mp3#t=0,15"}]}"#,
      "ch.xhtml": """
        <html><body><section id="s1"><h2 id="h"/><p id="p1"/></section>
          <section id="s2"><p id="p2"/></section></body></html>
        """,
    ])
    let publication = Publication(manifest: Manifest(
      metadata: Metadata(title: "Boundary test"),
      links: [Link(href: "guided.json", mediaType: MediaType("application/guided-navigation+json")!)],
      readingOrder: [Link(href: "ch.xhtml", mediaType: .xhtml, duration: 15,
        alternates: [Link(href: "sync.json", mediaType: MediaType("application/vnd.syncnarr+json")!)])],
      resources: [Link(href: "ch.mp3", mediaType: .mp3)],
      tableOfContents: [Link(href: "ch.xhtml#s1", title: "First", children: [Link(href: "ch.xhtml#h", title: "Detail")]),
        Link(href: "ch.xhtml#s2", title: "Second")]), container: container)
    XCTAssertTrue(publication.containsMediaOverlays)
    XCTAssertTrue(publication.containsGuidedNavigationMediaOverlays)
    // When: the overlays are loaded.
    let loaded = await publication.getSyncNarrationMediaOverlays()
    let overlays = try XCTUnwrap(loaded)
    // Then: the guided cues win, have no narration containers, and heading `h` still owns `p2` before correction.
    XCTAssertEqual(overlays.flatMap(\.items).map(\.textId), ["h", "p1", "p2"])
    XCTAssertTrue(overlays.allSatisfy { $0.narrationContainerTocHrefs.isEmpty })
    XCTAssertEqual(overlays.flatMap(\.items).last?.tocHref, "ch.xhtml#h")
    // When: the navigator resolves the XHTML boundaries, as it does during initialization.
    let navigator = FlutterMediaOverlayNavigator(publication: publication, preferences: FlutterAudioPreferences(), initialLocator: nil)
    let corrected = await navigator.resolveTocBoundaries(overlays)
    // Then: `p2` moves to `s2`, and seeking `s2` starts at its cue.
    XCTAssertEqual(corrected.flatMap(\.items).map(\.tocHref), ["ch.xhtml#h", "ch.xhtml#h", "ch.xhtml#s2"])
    XCTAssertEqual(corrected.first?.itemFromTocHref("s2", inHref: "ch.xhtml")?.audioStart, 10)
  }
}

final class CueStepTargetTests: XCTestCase {

  // Two resources; the first cue of chap1 starts at 1 s, with a gap between p2 (ends 8) and p3 (starts 9).
  private let overlays: [FlutterMediaOverlay] = [
    makeOverlay([
      makeItem(audio: "chap1.mp3#t=1,5",  text: "chap1.xhtml#p1"),
      makeItem(audio: "chap1.mp3#t=5,8",  text: "chap1.xhtml#p2"),
      makeItem(audio: "chap1.mp3#t=9,12", text: "chap1.xhtml#p3"),
    ]),
    makeOverlay([
      makeItem(audio: "chap2.mp3#t=0,8", text: "chap2.xhtml#q1"),
    ]),
  ]

  private func target(_ href: String, _ time: Double, forward: Bool) -> String? {
    overlays.cueStepTarget(audioHref: href, time: time, forward: forward)?.textId
  }

  func testNextStepsToFollowingCue() {
    XCTAssertEqual(target("chap1.mp3", 2, forward: true), "p2")
  }

  func testNextCrossesIntoNextResource() {
    XCTAssertEqual(target("chap1.mp3", 10, forward: true), "q1")
  }

  func testSeekLandingJustBeforeCueStartCountsAsThatCue() {
    XCTAssertEqual(target("chap1.mp3", 4.95, forward: true), "p3")
  }

  func testCueShorterThanLandingWindowStaysReachable() {
    let short = [makeOverlay([
      makeItem(audio: "s.mp3#t=0,5", text: "s.xhtml#s1"),
      makeItem(audio: "s.mp3#t=5,5.05", text: "s.xhtml#s2"),
      makeItem(audio: "s.mp3#t=5.05,9", text: "s.xhtml#s3"),
      makeItem(audio: "s.mp3#t=9,12", text: "s.xhtml#s4"),
    ])]
    func next(_ time: Double) -> String? { short.cueStepTarget(audioHref: "s.mp3", time: time, forward: true)?.textId }
    XCTAssertEqual(next(1), "s2")
    XCTAssertEqual(next(5), "s3")
    // An early landing on the short cue still counts as that cue.
    XCTAssertEqual(next(5.045), "s4")
  }

  func testNextOnLastCueIsNoOp() {
    XCTAssertNil(target("chap2.mp3", 3, forward: true))
  }

  func testNextBeforeFirstCueGoesToFirstCueOfFile() {
    XCTAssertEqual(target("chap1.mp3", 0.5, forward: true), "p1")
  }

  func testNextInGapTreatsEarlierCueAsCurrent() {
    XCTAssertEqual(target("chap1.mp3", 8.5, forward: true), "p3")
  }

  func testPreviousMoreThanTwoSecondsInRestartsCurrentCue() {
    XCTAssertEqual(target("chap1.mp3", 7.5, forward: false), "p2")
  }

  func testPreviousWithinTwoSecondsStepsBack() {
    XCTAssertEqual(target("chap1.mp3", 6, forward: false), "p1")
  }

  func testPreviousInGapAfterLongCueRestartsEarlierCue() {
    XCTAssertEqual(target("chap1.mp3", 8.5, forward: false), "p2")
  }

  func testPreviousCrossesIntoPreviousResource() {
    XCTAssertEqual(target("chap2.mp3", 1, forward: false), "p3")
  }

  func testPreviousOnFirstCueRestartsIt() {
    XCTAssertEqual(target("chap1.mp3", 1.5, forward: false), "p1")
  }

  func testPreviousBeforeFirstCueRestartsFirstCue() {
    XCTAssertEqual(target("chap1.mp3", 0.5, forward: false), "p1")
  }
}

final class PhysicalPageTests: XCTestCase {
  private let pageList = [
    Link(href: "one.xhtml#p21", title: "21"),
    Link(href: "two.xhtml#p22", title: "22"),
  ]

  private func pages(_ documentIds: [String: [String]] = [:], _ overlays: [String]...) -> [String?] {
    pages(pageList, documentIds, overlays)
  }

  private func pages(_ pageList: [Link], _ documentIds: [String: [String]], _ overlays: [[String]]) -> [String?] {
    overlays
      .map { texts in makeOverlay(texts.map { makeItem(audio: "a.mp3#t=0,1", text: $0) }) }
      .withPhysicalPages(pageList, documentIds: documentIds)
      .flatMap(\.items)
      .map(\.physicalPage)
  }

  private func filesToRead(_ overlays: [String]...) -> [String] {
    overlays
      .map { texts in makeOverlay(texts.map { makeItem(audio: "a.mp3#t=0,1", text: $0) }) }
      .textFilesWithUncuedPageBreaks(pageList + [Link(href: "two.xhtml#no-label")])
  }

  func testFilesWhosePageBreaksAllHaveNarrationCuesAreNotRead() {
    XCTAssertEqual(filesToRead(["one.xhtml#p21", "one.xhtml#a"], ["two.xhtml#p22"]), [])
  }

  func testOnlyFilesWithAnUncuedPageBreakAreRead() {
    XCTAssertEqual(filesToRead(["one.xhtml#p21", "one.xhtml#a"], ["two.xhtml#b"]), ["two.xhtml"])
  }

  func testNarratedPageBreakAdvancesThePageWithoutDocumentIds() {
    XCTAssertEqual(pages([:], ["one.xhtml#a", "one.xhtml#p21", "one.xhtml#b"]), [nil, "21", "21"])
  }

  func testPageBreakWithoutNarrationCueAppliesToTheTextAfterIt() {
    XCTAssertEqual(pages(["one.xhtml": ["a", "p21", "b"]], ["one.xhtml#a", "one.xhtml#b"]), [nil, "21"])
  }

  func testUncuedPageBreakAtTheStartOfAResourceAppliesToItsFirstText() {
    XCTAssertEqual(
      pages(["one.xhtml": ["p21", "a"], "two.xhtml": ["section", "p22", "b"]], ["one.xhtml#a"], ["two.xhtml#b"]),
      ["21", "22"])
  }

  func testTextBeforeTheFirstPageBreakInAResourceKeepsThePreviousPage() {
    XCTAssertEqual(
      pages(["one.xhtml": ["p21", "a"], "two.xhtml": ["b", "p22", "c"]], ["one.xhtml#a"], ["two.xhtml#b", "two.xhtml#c"]),
      ["21", "21", "22"])
  }

  func testItemMissingFromTheDocumentIdsFallsBackToAnExactPageBreakMatch() {
    XCTAssertEqual(pages(["two.xhtml": ["b"]], ["two.xhtml#p22", "two.xhtml#c"]), ["22", "22"])
  }

  func testUncuedPageBreakAfterTheLastNarratedTextCarriesIntoTheNextResource() {
    XCTAssertEqual(
      pages(
        [Link(href: "one.xhtml#p21", title: "21"), Link(href: "one.xhtml#p22", title: "22")],
        ["one.xhtml": ["p21", "a", "p22"]],
        [["one.xhtml#p21", "one.xhtml#a"], ["two.xhtml#b"]]),
      ["21", "21", "22"])
  }

  func testPageBreakInAResourceWithoutNarrationCarriesIntoTheNextResource() {
    XCTAssertEqual(
      pages(
        [Link(href: "one.xhtml#p21", title: "21"), Link(href: "image.xhtml#p22", title: "22"),
         Link(href: "three.xhtml#p23", title: "23")],
        [:],
        [["one.xhtml#p21"], ["three.xhtml#b", "three.xhtml#p23"]]),
      ["21", "22", "23"])
  }

  func testTextBeforeTheFirstPageBreakOfTheBookHasNoPage() {
    XCTAssertEqual(pages([:], ["intro.xhtml#a"], ["one.xhtml#p21"]), [nil, "21"])
  }

  /// The page break `p2` has no narration cue; loading the overlays reads the XHTML so `b` still gets page 2.
  func testLoadedOverlaysResolveAnUncuedPageBreakFromTheXhtml() async throws {
    let container = BoundaryFixtureContainer(files: [
      "sync.json": """
        {"narration":[{"text":"ch.xhtml#a","audio":"ch.mp3#t=0,5"},{"text":"ch.xhtml#b","audio":"ch.mp3#t=5,10"}]}
        """,
      "ch.xhtml": #"<html><body><p id="a"/><span id="p2"/><p id="b"/></body></html>"#,
    ])
    let publication = Publication(manifest: Manifest(
      metadata: Metadata(title: "Physical page test"),
      readingOrder: [Link(href: "ch.xhtml", mediaType: .xhtml, duration: 10,
        alternates: [Link(href: "sync.json", mediaType: MediaType("application/vnd.syncnarr+json")!)])],
      resources: [Link(href: "ch.mp3", mediaType: .mp3)],
      subcollections: ["pageList": [PublicationCollection(links: [Link(href: "ch.xhtml#p2", title: "2")])]]
    ), container: container)

    let loaded = await publication.getSyncNarrationMediaOverlays()
    let overlays = try XCTUnwrap(loaded)

    XCTAssertEqual(overlays.flatMap(\.items).map(\.physicalPage), [nil, "2"])
  }
}
