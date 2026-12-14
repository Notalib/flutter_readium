import Foundation
import ReadiumShared

struct FlutterMediaOverlay {
  let items: [FlutterMediaOverlayItem]
  
  let readingOrderDuration: TimeInterval?

  /// Matched narration containers can remain represented after every cue takes a deeper owner.
  let narrationContainerTocHrefs: Set<String>

  init(items: [FlutterMediaOverlayItem], readingOrderDuration: TimeInterval?, narrationContainerTocHrefs: Set<String> = []) {
    self.items = items
    self.readingOrderDuration = readingOrderDuration
    self.narrationContainerTocHrefs = narrationContainerTocHrefs
  }
  
  var audioFile: String? {
    items.first?.audioFile
  }
  
  var textFile: String? {
    items.first?.textFile
  }
  
  var totalDuration: TimeInterval? {
    items.reduce(0) { $0 + ($1.audioDuration ?? 0.0) }
  }

  /// A text resource can be split over several overlays, one per audio file, and a boundary cue
  /// can use the preceding audio file. Returns the cue for the locator's text anchor only if every
  /// matching cue uses one audio file; otherwise nil, so the normal lookup is used.
  static func unambiguousItemFromTextId(in overlays: [FlutterMediaOverlay], for locator: Locator, baseURL: HTTPURL? = nil) -> FlutterMediaOverlayItem? {
    guard [MediaType.html, MediaType.xhtml].contains(locator.mediaType),
          let textId = locator.textId, !textId.isEmpty else { return nil }
    func resourceHref(_ href: AnyURL) -> String {
      let clean = href.removingFragment().removingQuery().normalized
      let resolved = baseURL?.resolve(clean)?.anyURL ?? clean
      let relative = baseURL?.relativize(resolved)?.anyURL ?? clean
      return relative.relativeURL?.path.removingPrefix("/") ?? relative.string
    }
    let href = resourceHref(locator.href)
    let candidates = overlays.flatMap(\.items).filter { item in
      guard let url = AnyURL(string: item.textFile) ?? RelativeURL(epubHREF: item.textFile)?.anyURL else { return false }
      return item.textId == textId && resourceHref(url) == href
    }
    return Set(candidates.map(\.audioFile)).count == 1 ? candidates.first : nil
  }

  func itemInRangeOfTime(_ time: Double, inHref href: String) -> FlutterMediaOverlayItem? {
    if let current = items.first(where: {
      $0.isAudioInRangeOfTime(time, inHref: href)
    }) {
      return current
    }

    // No cue contains this time, select the next upcoming cue
    return items.first {item in guard item.audioFile == href || item.textFile == href, let start = item.audioStart else{
      return false
    }
      return time < start
    }
  }
  
  func itemFromTextId(_ textId: String, inHref href: String) -> FlutterMediaOverlayItem? {
    items.first(where: { $0.textFile == href && $0.textId == textId })
  }

  func itemFromTocHref(_ textId: String, inHref href: String) -> FlutterMediaOverlayItem? {
    items.first(where: { $0.tocHref == "\(href)#\(textId)" })
  }

  func withTocBoundaries(_ toc: [Link], trees: [String: XhtmlIdTree]) -> FlutterMediaOverlay {
    // Represented narration containers retain their caller scope when traversal returns.
    let represented = Set(items.flatMap { [$0.text, $0.tocHref].compactMap { $0 } }).union(narrationContainerTocHrefs)
    let boundaries = toc.filter { !represented.contains($0.href) }
    let corrected = items.map { item -> FlutterMediaOverlayItem in
      guard let owner = item.tocHref,
            owner.components(separatedBy: "#").first == item.textFile,
            let tree = trees[item.textFile] else { return item }
      let links = boundaries.filter { $0.href.components(separatedBy: "#").first == item.textFile }
      let ownerId = owner.components(separatedBy: "#").dropFirst().first
      guard let index = tree.boundaryOwner(textId: item.textId, ownerId: ownerId,
        tocIds: links.map { $0.href.components(separatedBy: "#").dropFirst().first ?? "" }) else { return item }
      return item.copyWith(tocTitle: links[index].title ?? item.tocTitle, tocHref: links[index].href)
    }
    return FlutterMediaOverlay(items: corrected, readingOrderDuration: readingOrderDuration, narrationContainerTocHrefs: narrationContainerTocHrefs)
  }

  func withTocTitles(_ toc: [Link]) -> FlutterMediaOverlay {
    let enriched = items.map { item -> FlutterMediaOverlayItem in
      guard let match = toc.first(where: { $0.href == item.tocHref }) else { return item }
      return item.copyWith(tocTitle: match.title ?? item.tocTitle, tocHref: match.href)
    }
    return FlutterMediaOverlay(items: enriched, readingOrderDuration: readingOrderDuration ?? totalDuration, narrationContainerTocHrefs: narrationContainerTocHrefs)
  }
  
  /// `allowResourceFallback` gates the *imprecise* resource-first fallbacks (an
  /// unmatched text id, or no id at all on an HTML resource): when true, an uncued
  /// anchor maps to the first cue of the resource; when false, returns nil so the
  /// caller can leave playback untouched. Pass false when audio is already playing
  /// in this same resource (cross-resource check is done at the navigator level).
  /// See issue #139.
  func itemFromLocator(_ locator: Locator, allowResourceFallback: Bool = true) -> FlutterMediaOverlayItem? {
    let href = locator.href.string

    // Audio time fragment → exact item by time range.
    let timeOffset = locator.timeOffset
    if (timeOffset != nil) {
      return itemInRangeOfTime(timeOffset!, inHref: href)
    }

    // DiViNa comic page: the page locator's only anchor is a generic "img" css selector
    // (which `textId` would otherwise pick up), not a media-overlay text id. Match the
    // page's first narrated item by href — the textref is the image itself.
    if (locator.mediaType.isBitmap) {
      return items.first(where: { $0.textFile == href })
    }

    // Known section anchors are precise matches even when resource fallback is disabled.
    if let textId = locator.textId {
      if let item = itemFromTextId(textId, inHref: href) { return item }
      if let item = itemFromTocHref(textId, inHref: href) { return item }
    }

    // No id, or id matched no cue → resource-first fallback, gated by policy.
    // Covers: no fragment on an HTML resource, AND an id that has no narration cue
    // (e.g. a ToC entry pointing at a heading that lacks its own sync data).
    if allowResourceFallback && [MediaType.html, MediaType.xhtml].contains(locator.mediaType) {
      if locator.textId != nil {
        Log.navigator.warn("itemFromLocator: textId matched no cue in \(href); falling back to first item in resource")
      }
      return items.first(where: { $0.textFile == href })
    }

    return nil
  }
  
  static func fromJson(
    _ json: [String: Any],
    atPosition position: Int,
    atTocHref: String? = nil,
    title: String? = nil,
    readingOrderDuration: TimeInterval? = nil,
    tocHrefs: [String] = []
  ) -> FlutterMediaOverlay? {
    guard let topNarration = json["narration"] as? [[String: Any]] else { return nil }
    var acc: [FlutterMediaOverlayItem] = []
    var containerTocHrefs: Set<String> = []
    var currentTocHref = atTocHref

    for obj in topNarration {
      let text = obj["text"] as? String
      if let text, !text.isEmpty {
        let textFile = text.substringBeforeLast("#")
        // Boundary page cues can reference the next file inside the previous file's container.
        if currentTocHref?.substringBeforeLast("#") != textFile {
          currentTocHref = tocHrefs.first(where: { $0 == textFile })
        }
      }
      let matchingTocHref = text.flatMap { text in tocHrefs.first(where: { $0 == text }) }
      let nodeTocHref = matchingTocHref ?? currentTocHref
      let hasChildren = (obj["narration"] as? [[String: Any]])?.isEmpty == false
      if hasChildren, let matchingTocHref { containerTocHrefs.insert(matchingTocHref) }

      if let item = FlutterMediaOverlayItem.fromJson(
        obj, atPosition: position, atTocHref: nodeTocHref, title: title, readingOrderDuration: readingOrderDuration
      ) {
        acc.append(item)
        if !hasChildren, let matchingTocHref { currentTocHref = matchingTocHref }
      }
      if let nested = FlutterMediaOverlay.fromJson(
        obj,
        atPosition: position,
        atTocHref: nodeTocHref,
        title: title,
        readingOrderDuration: readingOrderDuration,
        tocHrefs: tocHrefs
      ) {
        acc.append(contentsOf: nested.items)
        containerTocHrefs.formUnion(nested.narrationContainerTocHrefs)
      }
    }
    return FlutterMediaOverlay(items: acc, readingOrderDuration: readingOrderDuration, narrationContainerTocHrefs: containerTocHrefs)
  }
}

struct FlutterMediaOverlayItem {
  let audio: String
  let text: String
  let position: Int
  let readingOrderDuration: TimeInterval?
  
  let audioFile: String
  let audioMediaType: MediaType
  private let audioFragment: String

  let audioStart: Double?
  let audioEnd: Double?
  
  var audioDuration: Double? {
    guard let audioStart, let audioEnd else { return nil }
    return max(0, audioEnd - audioStart)
  }
  
  let textFile: String
  let textId: String
  
  let tocTitle: String?
  let tocHref: String?
  
  init(audio: String, text: String, position: Int, tocTitle: String? = nil, tocHref: String? = nil, readingOrderDuration: TimeInterval? = nil) {
    self.audio = audio
    self.text = text
    self.position = position
    self.tocTitle = tocTitle
    self.tocHref = tocHref
    self.readingOrderDuration = readingOrderDuration
    self.audioFile = audio.split(separator: "#", maxSplits: 1).first.map(String.init) ?? audio
    self.audioFragment = audio.split(separator: "#", maxSplits: 1).getOrNil(1).map(String.init) ?? ""
    self.textFile = text.split(separator: "#", maxSplits: 1).first.map(String.init) ?? ""
    self.textId = text.split(separator: "#", maxSplits: 1).getOrNil(1).map(String.init) ?? ""
    self.audioMediaType = switch (audioFile.split(separator: ".").last) {
      case "opus" :
        MediaType.opus
      default:
        MediaType.mpegAudio
    }
    
    if let range = MediaTimeFragment.range(from: audioFragment) {
      self.audioStart = range.start
      self.audioEnd = range.end
    } else {
      self.audioStart = nil
      self.audioEnd = nil
    }
  }
  
  func copyWith(tocTitle: String?, tocHref: String?) -> FlutterMediaOverlayItem {
    return FlutterMediaOverlayItem(audio: audio, text: text, position: position, tocTitle: tocTitle, tocHref: tocHref, readingOrderDuration: readingOrderDuration)
  }
  
  static func == (lhs: FlutterMediaOverlayItem, rhs: FlutterMediaOverlayItem) -> Bool {
    return lhs.audio == rhs.audio && lhs.text == rhs.text && lhs.position == rhs.position
  }
  
  /// Check if this MediaOverlayItem matched href and has time-fragment range matching a given time.
  func isAudioInRangeOfTime(_ time: Double, inHref href: String) -> Bool {
    if (textFile != href && audioFile != href) {
      return false
    }
    guard let start = audioStart else { return false }
    // The end is exclusive so a shared boundary belongs to the next cue.
    // Malformed or missing ends are treated as open-ended from the start.
    guard let end = audioEnd, end >= start else { return time >= start }
    return (time >= start && time < end)
  }
  
  // MARK: Locators
  
  /// Create a Text-based Locator representing this MediaOverlayItem
  var asTextLocator: Locator? {
    guard
      let href = URL(string: text.split(separator: "#", maxSplits: 1).first.map(String.init) ?? "")
    else { return nil }
    
    let frag = text.split(separator: "#", maxSplits: 1).dropFirst().first.map(String.init)
    var locator = Locator(
      href: href,
      mediaType: MediaType.xhtml,
      title: tocTitle,
      locations: .init(
        fragments: frag.map { [$0] } ?? [],
      )
    )
    if (frag != nil) {
      locator.locations.otherLocations["cssSelector"] = .string("#\(frag!)")
    }
    if (tocHref != nil) {
      locator.locations.otherLocations["tocHref"] = .string(tocHref!)
    }
    return locator
  }
  
  /// Create an Audio-based Locator representing this MediaOverlayItem
  var asAudioLocator: Locator? {
    guard let href = URL(string: audioFile) else { return nil }
    let start = audioStart ?? 0.0
    return Locator(
      href: href,
      mediaType: audioMediaType,
      locations: .init(fragments: [MediaTimeFragment.string(start)])
    )
  }
  
  /// Combine this MediaOverlayItem as a Text-based Locator, with an Audio-based Locator.
  /// This is generally used to report back a synchronizable Locator to Flutter client and backends.
  func toCombinedLocator(fromAudioLocator audioLocator: Locator) -> Locator? {
    guard var textLocator = self.asTextLocator else { return nil }
    // Combine the text-locator with given audio-locator's locations.
    // We keep the otherLocations("cssSelector") from text-locator.
    // We get the position from they MediaOverlay.position
    //
    // Keep the text DOM-id fragment ahead of the audio `t=…` fragment so the combined
    // locator stays self-sufficient for swift-toolkit's reflowable navigator, which
    // positions via `fragments.first` and ignores `cssSelector` (unlike kotlin/ts).
    // `Locator.timeOffset` still finds the `t=` fragment by prefix regardless of order, so
    // audio mapping is unaffected. See docs/parity/locator-field-priority.md.
    let textFragments = textLocator.locations.fragments
    textLocator.locations = Locator.Locations(
      fragments: textFragments + audioLocator.locations.fragments,
      progression: audioLocator.locations.progression,
      totalProgression: audioLocator.locations.totalProgression,
      position: self.position + 1,
      otherLocations: textLocator.locations.otherLocations,
    )
    return textLocator
  }
  
  // MARK: JSON
  static func fromJson(_ json: [String: Any], atPosition position: Int, atTocHref: String?, title: String? = nil, readingOrderDuration: TimeInterval?) -> FlutterMediaOverlayItem? {
    guard
      let audio = json["audio"] as? String, !audio.isEmpty,
      let text  = json["text"]  as? String, !text.isEmpty
    else { return nil }
    return FlutterMediaOverlayItem(audio: audio, text: text, position: position, tocTitle: title, tocHref: atTocHref, readingOrderDuration: readingOrderDuration)
  }
}

/// Seconds into a cue after which "previous" restarts it instead of stepping back.
let cueRestartThreshold: TimeInterval = 2.0
/// A seek to a cue start can land a few ms early; without this, the next step would pick the
/// cue just stepped to again.
let cueSeekTolerance: TimeInterval = 0.1

extension Array where Element == FlutterMediaOverlay {
  /// Picks the cue a next/previous step lands on, over all overlays' cues flattened in order.
  ///
  /// The current cue is the last one in `audioHref` that started at or before `time`, so a gap
  /// between two cues belongs to the earlier one. Before the file's first cue there is no current
  /// cue: forward goes to that first cue, backward to the cue before it (or the first cue itself
  /// at the start of the publication). Returns nil when there is nothing to step to.
  func cueStepTarget(audioHref: String, time: TimeInterval, forward: Bool) -> FlutterMediaOverlayItem? {
    let cues = flatMap(\.items).filter { $0.audioStart != nil }
    guard !cues.isEmpty else { return nil }

    let current = cues.lastIndex { $0.audioFile == audioHref && $0.audioStart! <= time + cueSeekTolerance }
    if forward {
      if let current { return current + 1 < cues.count ? cues[current + 1] : nil }
      return cues.first { $0.audioFile == audioHref }
    }
    if let current {
      let elapsed = time - cues[current].audioStart!
      return elapsed > cueRestartThreshold ? cues[current] : cues[Swift.max(0, current - 1)]
    }
    guard let upcoming = cues.firstIndex(where: { $0.audioFile == audioHref }) else { return nil }
    return cues[Swift.max(0, upcoming - 1)]
  }
}
