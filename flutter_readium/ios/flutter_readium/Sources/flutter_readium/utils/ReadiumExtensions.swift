import Foundation
import MediaPlayer
import ReadiumNavigator
import ReadiumShared
import ReadiumInternal

private func resolvedTemplateLink(
  _ link: Link,
  parameters: [String: String]
) -> Link? {
  switch LinkTemplateResolver.resolve(link, parameters: parameters) {
  case .success(let resolved):
    return resolved
  case .failure(let error):
    if LinkTemplateResolver.shouldReport(link, error: error) {
      Log.readium.warn("URI template could not be resolved for \(link.href): \(error)")
    }
    return nil
  }
}

extension Locator {
  var timeOffset: TimeInterval? {
    MediaTimeFragment.seconds(from: locations.fragments)
  }

  var textId: String? {
    let cssFragment = locations.cssSelector ?? locations.fragments.first(where: { !$0.isEmpty && !$0.contains("=") })
    return cssFragment?.removingPrefix("#")
  }

  /// Promote a simple `#id` css anchor into `fragments.first` for the swift visual navigator.
  ///
  /// The reflowable navigators across the toolkits prioritise locator fields differently:
  /// kotlin/ts resolve `cssSelector` first, but swift-toolkit's
  /// `EPUBReflowableSpreadView.go(to:)` only uses `text.highlight`, then `fragments.first`
  /// (interpreted as a DOM tag id), then `progression` — it *ignores* `cssSelector`.
  ///
  /// Media-overlay / combined locators keep their DOM anchor only in `cssSelector` while
  /// `fragments` holds an audio `t=…` fragment, so on iOS the navigator can't find the
  /// element and lands at the top of the resource. Promoting the css anchor to
  /// `fragments.first` lets `scroll(toTagID:)` position correctly. See
  /// docs/parity/locator-field-priority.md.
  ///
  /// Only a bare `#id` is promoted — complex selectors and locators without a `#id` anchor
  /// are returned unchanged, preserving the navigator's `progression` fallback.
  func promotingTextAnchorForVisualNav() -> Locator {
    guard let css = locations.cssSelector, css.hasPrefix("#") else { return self }
    let id = String(css.dropFirst())
    guard !id.isEmpty, !id.contains(where: { " >.#[]:,".contains($0) }) else { return self }
    if locations.fragments.first == id { return self }
    return copy(locations: { locs in
      locs.fragments = [id] + locs.fragments.filter { $0 != id }
    })
  }

  /// Prepares the Locator data to be sent over the Flutter bridge to clients.
  /// `totalProgression` is rounded for the bridge; the `t=` time fragment is
  /// re-emitted at full precision (and only when an offset is actually present).
  func toClientFriendlyLocator() -> Locator {
    let offset = timeOffset
    var totalProgress = locations.totalProgression

    if totalProgress != nil {
      totalProgress = Double(String(format: "%.4f", totalProgress!))
    }

    return copy(locations: { locs in
      locs.fragments.removeAll(where: { $0.starts(with: "t=") })
      // Only (re)emit a time fragment when the locator actually carries one;
      // a non-audio or offset-less locator must not force-unwrap a nil offset.
      if let offset {
        locs.fragments.append(MediaTimeFragment.string(offset))
      }
      locs.totalProgression = totalProgress
    })
  }

  /// Gets a Locator copy overriding fragments with a Readium compatible time fragment.
  func copyWithOffset(_ offset: Double) -> Locator {
    return copy(locations: { locs in locs.fragments = [MediaTimeFragment.string(offset)] })
  }

  func copyWithProgressionLocations(progression: Double) -> Locator {
    return copy(locations: { locs in
      locs.fragments = []
      locs.otherLocations = [:]
      locs.progression = progression
    })
  }
}

extension Publication {
  var containsMediaOverlays: Bool {
    self.readingOrder.contains(where: { $0.alternates.contains(where: { $0.mediaType?.matches(MediaType("application/vnd.syncnarr+json")) == true })})
  }

  var narrationLinks: [Link] {
    return self.readingOrder.compactMap {
      var link = $0.alternates.filterByMediaType(MediaType("application/vnd.syncnarr+json")!).first
      link?.title = $0.title
      return link
    }
  }

  /// Whether the publication has guided navigation and audio to play.
  /// A link alone is not enough: Readium's publication server adds a text-only one.
  var containsGuidedNavigationMediaOverlays: Bool {
    containsGuidedNavigationLink && containsAudioResources
  }

  private var containsGuidedNavigationLink: Bool {
    let mt = MediaType("application/guided-navigation+json")!
    return !links.filterByMediaType(mt).isEmpty ||
      readingOrder.contains(where: { !$0.alternates.filterByMediaType(mt).isEmpty })
  }

  private var containsAudioResources: Bool {
    func isAudio(_ link: Link) -> Bool { link.mediaType?.isAudio == true }

    return (readingOrder + resources).contains(where: { isAudio($0) || $0.alternates.contains(where: isAudio) })
  }

  /// Whether the publication has any audio-text synchronization data,
  /// either as syncnarr media overlays or as guided navigation.
  var containsSyncNarration: Bool {
    containsMediaOverlays || containsGuidedNavigationMediaOverlays
  }

  /// Enriches a list of overlays with title and tocHref from the publication's table of contents.
  /// Uses a sliding-window approach: items that don't match a ToC entry directly inherit the last
  /// matched entry when they share the same text file.
  private func enrichOverlaysWithToc(_ overlays: [FlutterMediaOverlay]) -> [FlutterMediaOverlay] {
    let toc = getFlattenedToC()
    var lastTocMatch: Link? = nil
    return overlays.map { overlay in
      let items = overlay.items.map { item -> FlutterMediaOverlayItem in
        if let match = toc.first(where: { $0.href == item.text }) {
          lastTocMatch = match
          return item.copyWith(tocTitle: match.title ?? item.tocTitle, tocHref: match.href)
        } else if let last = lastTocMatch, last.href.substringBeforeLast("#") == item.textFile {
          return item.copyWith(tocTitle: last.title ?? item.tocTitle, tocHref: last.href)
        }
        return item
      }
      return FlutterMediaOverlay(items: items, readingOrderDuration: overlay.readingOrderDuration ?? overlay.totalDuration, narrationContainerTocHrefs: overlay.narrationContainerTocHrefs)
    }
  }

  func getSyncNarrationMediaOverlays() async -> [FlutterMediaOverlay]? {
    let overlays: [FlutterMediaOverlay]?
    if (containsGuidedNavigationMediaOverlays) {
      overlays = await getGuidedNavigationMediaOverlays()
    }
    else if (containsSyncNarration) {
      overlays = await getMediaOverlays()
    }
    else {
      return nil
    }
    guard let overlays else { return nil }
    let documentIds = await pageBreakDocumentIds(overlays)
    return overlays.withPhysicalPages(pageList, documentIds: documentIds)
  }

  /// Element ids in document order for every narrated text file that holds a page break without a
  /// narration cue, keyed by `FlutterMediaOverlayItem.textFile`. Other files are not read, since
  /// the cued page breaks already give the page.
  private func pageBreakDocumentIds(_ overlays: [FlutterMediaOverlay]) async -> [String: [String]] {
    var pending = overlays.textFilesWithUncuedPageBreaks(pageList).makeIterator()
    return await withTaskGroup(of: (String, [String])?.self) { group in
      let maxConcurrentReads = 8
      func readNext() -> Bool {
        guard let textFile = pending.next() else { return false }
        group.addTask {
          guard let tree = await self.xhtmlIdTree(hrefRelativePath: textFile) else { return nil }
          return (textFile, tree.ids)
        }
        return true
      }
      for _ in 0..<maxConcurrentReads where !readNext() { break }

      var result: [String: [String]] = [:]
      while let entry = await group.next() {
        if let (textFile, ids) = entry {
          result[textFile] = ids
        }
        _ = readNext()
      }
      return result
    }
  }

  func getMediaOverlays() async -> [FlutterMediaOverlay]? {
    guard containsMediaOverlays else { return nil }
    let toc = getFlattenedToC()

    let narrationLinks = readingOrder.enumerated().compactMap {
      position, resourceLink -> (position: Int, resource: Link, overlay: Link)? in
      guard var overlayLink = resourceLink.alternates
        .filterByMediaType(MediaType("application/vnd.syncnarr+json")!)
        .first else {
        return nil
      }
      overlayLink.title = resourceLink.title
      return (position: position, resource: resourceLink, overlay: overlayLink)
    }

    var narrationJson: [(position: Int, resource: Link, json: [String: Any])] = []
    for entry in narrationLinks {
      let parameters = LinkTemplateResolver.parameters(
        for: entry.resource,
        sidecarLink: entry.overlay
      )
      guard let resolved = resolvedTemplateLink(entry.overlay, parameters: parameters) else {
        continue
      }
      guard let json = try? await self.get(resolved)?.read().asJSONObject().get() else {
        continue
      }
      narrationJson.append((position: entry.position, resource: entry.resource, json: json))
    }
    let rawOverlays = narrationJson.compactMap { entry -> FlutterMediaOverlay? in
      return FlutterMediaOverlay.fromJson(
        entry.json,
        atPosition: entry.position,
        atTocHref: nil,
        title: entry.resource.title,
        readingOrderDuration: entry.resource.duration,
        tocHrefs: toc.map { $0.href }
      )
    }

    // Templated optional sidecars can be unresolved; only parsed overlays are returned.
    assert(rawOverlays.count <= narrationLinks.count)

    return rawOverlays.map { $0.withTocTitles(toc) }
  }

  func getGuidedNavigationMediaOverlays() async -> [FlutterMediaOverlay]? {
    guard containsGuidedNavigationMediaOverlays else { return nil }

    let guidedNavMediaType = MediaType("application/guided-navigation+json")!

    // Strategy 1: single guided navigation document in publication links (preferred).
    if let singleDocLink = links.filterByMediaType(guidedNavMediaType).first {
      guard let resolved = resolvedTemplateLink(singleDocLink, parameters: [:]) else {
        return nil
      }
      guard
        let json = try? await get(resolved)?.read().asJSONObject().get(),
        let document = GuidedNavigationDocument.fromJson(json)
      else { return nil }

      let rawOverlays = document.toMediaOverlays()
      let positionedOverlays = rawOverlays.compactMap { overlay -> FlutterMediaOverlay? in
        guard let textFile = overlay.textFile else { return nil }
        let roEntry = readingOrder.enumerated().first {
          $1.href.split(separator: "#", maxSplits: 1).first.map(String.init) == textFile
        }
        let position = roEntry?.offset ?? 0
        let duration = roEntry?.element.duration
        let items = overlay.items.map { item -> FlutterMediaOverlayItem in
          FlutterMediaOverlayItem(
            audio: item.audio, text: item.text, position: position,
            tocTitle: roEntry?.element.title, readingOrderDuration: duration)
        }
        return FlutterMediaOverlay(items: items, readingOrderDuration: duration, narrationContainerTocHrefs: overlay.narrationContainerTocHrefs)
      }
      guard !positionedOverlays.isEmpty else { return nil }
      return enrichOverlaysWithToc(positionedOverlays)
    }

    // Strategy 2: per-item alternates in reading order.
    var hasAny = false
    var allOverlays: [FlutterMediaOverlay] = []
    var seenHrefs = Set<String>()
    for (_, roLink) in readingOrder.enumerated() {
      guard let gnLink = roLink.alternates.filterByMediaType(guidedNavMediaType).first else { continue }
      hasAny = true
      let parameters = LinkTemplateResolver.parameters(for: roLink, sidecarLink: gnLink)
      guard let resolved = resolvedTemplateLink(gnLink, parameters: parameters) else {
        continue
      }
      guard !seenHrefs.contains(resolved.href) else { continue }
      seenHrefs.insert(resolved.href)
      guard
        let json = try? await get(resolved)?.read().asJSONObject().get(),
        let document = GuidedNavigationDocument.fromJson(json)
      else { continue }
      let rawOverlays = document.toMediaOverlays()
      let positionedOverlays = rawOverlays.compactMap { overlay -> FlutterMediaOverlay? in
        guard let textFile = overlay.textFile else { return nil }
        let roEntry = readingOrder.enumerated().first {
          $1.href.split(separator: "#", maxSplits: 1).first.map(String.init) == textFile
        }
        let position = roEntry?.offset ?? 0
        let duration = roEntry?.element.duration
        let items = overlay.items.map { item in
          FlutterMediaOverlayItem(
            audio: item.audio, text: item.text, position: position,
            tocTitle: roEntry?.element.title, readingOrderDuration: duration)
        }
        return FlutterMediaOverlay(items: items, readingOrderDuration: duration, narrationContainerTocHrefs: overlay.narrationContainerTocHrefs)
      }
      allOverlays += positionedOverlays
    }
    guard hasAny, !allOverlays.isEmpty else { return nil }
    return enrichOverlaysWithToc(allOverlays)
  }

  func searchInContentForQuery(_ query: String) async -> Result<[LocatorCollection], Error> {
    guard let searchService: SearchService = findService(SearchService.self) else {
      Log.readium.warn("No SearchService available")
      return Result.failure(SearchError.publicationNotSearchable)
    }
    var collections: [LocatorCollection] = []
    switch await searchService.search(query: query, options: .init()) {
    case .failure(let err):
      Log.readium.error("Search in publication content failed: \(err)")
      return Result.failure(err)
    case .success(let iterator):
      _ = await iterator.forEach { collection in
        collections.append(collection)
      }
    }
    return .success(collections)
  }

  /**
   * Helper for getting all cssSelectors for a HTML document in the Publication.
   */
  func findAllCssSelectors(hrefRelativePath: String) async -> [String] {
    if (!self.conforms(to: Publication.Profile.epub)) {
      Log.readium.warn("findAllCssSelectors only works for EPUBs")
      return []
    }
    guard let contentService: ContentService = findService(ContentService.self) else {
      Log.readium.warn("No ContentService available")
      return []
    }
    let cleanHref = hrefRelativePath,
        startLocator = Locator(href: RelativeURL(string: cleanHref)!, mediaType: MediaType.xhtml)

    guard let content = contentService.content(from: startLocator)?.iterator() else {
      Log.readium.warn("No content iterator obtained from ContentService")
      return []
    }

    var ids = [] as [String]

    do {
      while let element = try await content.next() {
        if (element.locator.href.path != cleanHref) {
          break
        }

        if let cssSelector = element.locator.locations.cssSelector {
          ids.append(cssSelector)
          Log.readium.debug("findAllCssSelectors: \(element.locator.href.path),id: \(cssSelector)")
        }
      }
    } catch (let err) {
      Log.readium.warn("ContentService failed to fetch next element: \(err)")
    }
    return ids
  }

  /// Parses the element ids of an XHTML resource, or nil if it cannot be read.
  func xhtmlIdTree(hrefRelativePath: String) async -> XhtmlIdTree? {
    guard let url = RelativeURL(string: hrefRelativePath),
          let data = try? await get(url)?.read().get() else {
      return nil
    }
    return XhtmlIdTree(xhtml: data)
  }

  /// Get a flattened Table of Contents from the manifest.
  /// This does not support LCP PDFs, as that would require using the TableOfContentsService.
  func getFlattenedToC() -> [Link] {
    return self.manifest.tableOfContents.flattened()
  }
}

extension MediaPlaybackState {
  var asTimebasedState: TimebasedState {
    switch self {
    case .paused: return .paused
    case .playing: return .playing
    case .loading: return .loading
    }
  }
}

extension MediaPlaybackInfo {
  func asClientTimebasedState(playbackIntent: Bool) -> TimebasedState {
    // Startup buffering normalization: AVPlayer can report `.playing` immediately
    // after play intent, before the first audio byte advances time. Present that
    // exact zero-offset startup window as loading, then pass through upstream state.
    if playbackIntent, state == .playing, time == 0 {
      return .loading
    }
    return state.asTimebasedState
  }
}

extension PublicationSpeechSynthesizer.State {
  var asTimebasedState: TimebasedState {
    switch self {
    case .paused: return .paused
    case .playing: return .playing
    case .stopped: return .ended
    }
  }
}

extension Link {
  init(fromJsonString jsonString: String) throws {
    do {
      let jsonObj = try JSONSerialization.jsonObject(with: jsonString.data(using: .utf8)!)
      guard let link = try Link(json: JSONValue(jsonObj), warnings: nil) else {
        throw JSONError.parsing(Self.self)
      }
      self = link
    } catch {
      Log.readium.error("Invalid Link object: \(error)")
      throw JSONError.parsing(Self.self)
    }
  }

  var fragment: String? {
    return URL(string: href)?.fragment
  }

  /// Returns only the path part of the Link href.
  var hrefPath: String? {
    return URL(string: href)?.path
  }

  /// Recursively flattens the Link and its children.
  func flattened() -> [Link] {
    return [self] + children.flatMap{ $0.flattened() }
  }

  /// Gets the time-fragment if part of the Link.
  var timeFragment: String? {
    if let url = URL(string: self.href),
       let timeFragment = url.fragment?.split(separator: "&").first(where: { $0.hasPrefix("t=") }),
       let timeComponent = timeFragment.split(separator: "=").last {
      return String(timeComponent)
    } else {
      return nil
    }
  }

  /// Gets the Begin part of a time-fragment as Double in in the Link.
  var timeFragmentBegin: Double? {
    if let timeComponent = timeFragment,
       let timeBegin = timeComponent.split(separator: ",").first {
      return Double(timeBegin)
    } else {
      return nil
    }
  }
}

extension Array where Element == Link {
  func flattened() -> [Link] {
    flatMap { $0.flattened() }
  }
}

extension Decoration {
  init(fromJson jsonString: String) throws {
    guard let data = jsonString.data(using: .utf8),
          let jsonMap = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      Log.readium.error("Invalid Decoration JSON string")
      throw JSONError.parsing(Self.self)
    }
    try self.init(fromMap: jsonMap)
  }

  init(fromMap jsonMap: [String: Any]?) throws {
    guard let jsonObject = jsonMap,
          let idString = jsonObject["id"] as? String else {
      Log.readium.error("Decoration parse error: `id` required")
      throw JSONError.parsing(Self.self)
    }

    // Locator arrives as a nested JSON object from the Dart method channel.
    // Re-serialise to a string so Locator(legacyJSONString:) can parse it.
    guard let locatorMap = jsonObject["locator"] as? [String: Any],
          let locatorData = try? JSONSerialization.data(withJSONObject: locatorMap),
          let locatorStr = String(data: locatorData, encoding: .utf8),
          let locator = try? Locator(legacyJSONString: locatorStr) else {
      Log.readium.error("Decoration parse error: `locator` must be a valid Locator JSON object")
      throw JSONError.parsing(Self.self)
    }

    // Style is a nested object with "style", "tint", and optional "isActive".
    guard let styleMap = jsonObject["style"] as? [String: Any] else {
      Log.readium.error("Decoration parse error: `style` object required")
      throw JSONError.parsing(Self.self)
    }
    guard let style = try? Decoration.Style.init(fromMap: styleMap) else {
      Log.readium.error("Decoration parse error: failed to parse style")
      throw JSONError.parsing(Self.self)
    }

    self.init(id: idString as Id, locator: locator, style: style)
  }
}

extension Decoration.Style {
  init(withStyle style: String, tintColor: Color?, isActive: Bool = false) throws {
    let styleId = Decoration.Style.Id(rawValue: style)
    self.init(id: styleId, config: HighlightConfig(tint: tintColor?.uiColor, isActive: isActive))
  }

  init(fromJson jsonString: String) throws {
    let jsonMap: [String: Any]?
    do {
      jsonMap = try JSONSerialization.jsonObject(with: jsonString.data(using: .utf8)!) as? [String: Any]
    } catch {
      Log.readium.error("Invalid Decoration.Style json map: \(error)")
      throw JSONError.parsing(Self.self)
    }
    try self.init(fromMap: jsonMap)
  }

  // Accepts the flat style map produced by ReaderDecorationStyle.toJson() on the Dart side:
  // { "style": "highlight", "tint": "#RRGGBB" (optional), "isActive": true/false,
  //   "marker": { "label"|"icon", "side", "anchor" } (only for "marginMarker") }
  // `tint` is optional — when absent the decoration has no background colour.
  init(fromMap jsonMap: [String: Any]?) throws {
    guard let map = jsonMap,
          let styleStr = map["style"] as? String
    else {
      Log.readium.error("Decoration parse error: `style` required")
      throw JSONError.parsing(Self.self)
    }
    let isActive = map["isActive"] as? Bool ?? false
    let tintColor: Color? = (map["tint"] as? String).flatMap { Color(hex: $0) }

    if styleStr == Decoration.Style.Id.marginMarker.rawValue {
      // A marker with neither a label nor a known icon would render nothing, so reject it.
      let marker = map["marker"] as? [String: Any]
      let label = (marker?["label"] as? String).flatMap { $0.isEmpty ? nil : $0 }
      let icon = (marker?["icon"] as? String).flatMap { MarginMarkerConfig.iconPaths[$0] != nil ? $0 : nil }
      guard label != nil || icon != nil else {
        Log.readium.error("Decoration parse error: `marginMarker` needs a `marker` with a label or a known icon")
        throw JSONError.parsing(Self.self)
      }
      let side = marker?["side"] as? String == "end" ? "end" : "start"
      let anchor = marker?["anchor"] as? String == "page" ? "page" : "text"
      self.init(
        id: .marginMarker,
        config: MarginMarkerConfig(label: label, icon: icon, side: side, anchor: anchor, tint: tintColor?.uiColor)
      )
      return
    }

    try self.init(withStyle: styleStr, tintColor: tintColor, isActive: isActive)
  }
}

extension TTSVoice.Quality {
  // Returns string matching TTSVoiceQuality enum on Flutter side.
  // Biggest difference is that medium = normal.
  public var toFlutterString: String {
    switch self {
    case .low, .lower:
      return "low"
    case .medium:
      return "normal"
    case .high, .higher:
      return "high"
    @unknown default:
      return "normal"
    }
  }
}

extension TTSVoice {
  public var json: [String: Any] {
    [
      "identifier": identifier,
      "name": name,
      "gender": String.init(describing: gender),
      "quality": quality?.toFlutterString ?? "normal",
      "language": language.description,
    ]
  }
  public var jsonString: String? {
    guard let data = try? JSONSerialization.data(withJSONObject: json) else { return nil }
    return String(data: data, encoding: .utf8)
  }
}

extension EPUBPreferences {
  init(fromMap jsonMap: Dictionary<String, Any>) {
    self.init()

    for (key, value) in jsonMap {
      switch key {
      case "backgroundColor":
        if let colorStr = value as? String {
          backgroundColor = Color(hex: colorStr)
        }
      case "columnCount":
        if let columnCountStr = value as? String {
          columnCount = ColumnCount(rawValue: columnCountStr)
        }
      case "fit":
        if let fitStr = value as? String {
          fit = Fit(rawValue: fitStr)
        }
      case "fontFamily":
        if let fontFamilyStr = value as? String {
          fontFamily = FontFamily(rawValue: fontFamilyStr)
        }
      case "fontSize":
        if let fontSizeValue = value as? Double {
          fontSize = fontSizeValue
        }
      case "fontWeight":
        if let fontWeightValue = value as? Double {
          fontWeight = fontWeightValue
        }
      case "hyphens":
        hyphens = value as? Bool
      case "imageFilter":
        if let imageFilterStr = value as? String {
          imageFilter = ImageFilter(rawValue: imageFilterStr)
        }
      case "language":
        if let languageCode = value as? Language.Code {
          language = Language(code: languageCode)
        }
      case "letterSpacing":
        if let letterSpacingValue = value as? Double {
          letterSpacing = letterSpacingValue
        }
      case "ligatures":
        ligatures = value as? Bool
      case "lineHeight":
        lineHeight = value as? Double
      case "offsetFirstPage":
        offsetFirstPage = value as? Bool
      case "pageMargins":
        pageMargins = value as? Double
      case "paragraphIndent":
        paragraphIndent = value as? Double
      case "paragraphSpacing":
        paragraphSpacing = value as? Double
      case "publisherStyles":
        publisherStyles = value as? Bool
      case "readingProgression":
        if let readingProgressionStr = value as? String {
          readingProgression = ReadingProgression(rawValue: readingProgressionStr)
        }
      case "scroll":
        scroll = value as? Bool
      case "spread":
        if let spreadValueStr = value as? String {
          spread = Spread(rawValue: spreadValueStr)
        }
      case "textAlign":
        if let textAlignStr = value as? String {
          textAlign = TextAlignment(rawValue: textAlignStr)
        }
      case "textColor":
        if let colorStr = value as? String, let color = Color(hex: colorStr) {
          textColor = color
        }
      case "textNormalization":
        textNormalization = value as? Bool
      case "typeScale":
          typeScale = value as? Double
      case "verticalText":
        verticalText = value as? Bool
      case "wordSpacing":
        wordSpacing = value as? Double
      default:
        Log.readium.debug("EPUBPreferences unable to map JSON property: \(key)=\(value)")
      }
    }
  }
}

// Map our extended AudioPreferences to Readium version.
extension AudioPreferences {
  /// Volume is not a Flutter preference; it is set with `audioSetVolume`, see `FlutterAudioNavigator.outputVolume`.
  public init(fromFlutterPrefs prefs: FlutterAudioPreferences, volume: Double) {
    self.init(
      volume: volume,
      speed: prefs.speed,
    )
  }
}
