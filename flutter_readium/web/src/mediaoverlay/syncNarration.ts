/**
 * Sync Narration (Media Overlay) parser for the web platform.
 *
 * Mirrors FlutterMediaOverlay / FlutterMediaOverlayItem in the Swift and Kotlin
 * plugin layers.  Reads the Readium "Sync Narration JSON" format embedded in EPUB
 * reading-order alternates and produces a flat list of SyncNarrationItem entries
 * that can be used to:
 *  - build a synthetic audio reading order for AudioNavigator, and
 *  - map AudioNavigator position events back to text locators.
 *
 * Sync Narration JSON format:
 *   { "narration": [{ "audio": "chap.mp3#t=0,3.5", "text": "chap.html#par001" }, ...] }
 *
 * The media type for a narration alternate is typically:
 *   application/vnd.readium.narration+json
 */

import { getTime, Link, Locator, LocatorLocations, LocatorText, Resource } from "@readium/shared";
import { ReadiumPublication } from "../utils/ReadiumExtensions";
import { createLogger } from "../utils/ReadiumPluginLogger";
import { linkTemplateContext, resolveLink } from "../utils/linkTemplate";

const log = createLogger("SyncNarration");

/** MIME type used by Readium to identify Sync Narration JSON alternates. */
const NARRATION_MEDIA_TYPE = "application/vnd.readium.narration+json";

/**
 * A rectangular panel region within a comic page image, in **source-image
 * pixels** (the units used by the Guided Navigation `imgref` `#xywh=pixel:...`
 * fragment). Consumed by the comic navigators to drive panel-level zoom/pan.
 */
export interface ComicRegion {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SyncNarrationItem {
  /** Original "audio" field, e.g. "chapter1.mp3#t=12.34,15.67" */
  audio: string;
  /** Original "text" field, e.g. "chapter1.html#p001" */
  text: string;
  /** Index of the parent reading-order link (for ordering). */
  position: number;
  /** Resolved audio file href (without fragment). */
  audioHref: string;
  audioStart: number | null;
  audioEnd: number | null;
  /** Resolved text file href (without fragment). */
  textHref: string;
  /** Text element ID (the fragment after '#' in the text field). */
  textId: string;
  tocTitle?: string;
  tocHref?: string;
  /** Matched narration containers, shared across a document's cues and never serialized. */
  narrationContainerTocHrefs?: ReadonlySet<string>;
  /**
   * Duration in seconds of the parent reading-order item, when declared in the
   * manifest. Used as an authoritative fallback for synthetic audio Link.duration
   * (the cue-sum can underestimate the real file length if cues don't cover the
   * whole file). Mirrors `readingOrderDuration` on FlutterMediaOverlay in the
   * native plugin.
   */
  readingOrderDuration?: number;
  /**
   * Readable text content at this item's position (the highlighted/spoken text).
   * Not present in the Sync Narration JSON itself; may be populated by
   * higher-level code (e.g. by reading the referenced HTML element's text).
   * When set, it is forwarded as `Locator.text.highlight` in the text locator.
   */
  highlight?: string;
  /**
   * Panel region (source-image pixels) for this cue, parsed from the Guided
   * Navigation `imgref` `#xywh=pixel:...` fragment. Absent for page-level cues.
   * Drives audio-synced panel zoom/pan in the comic navigators.
   */
  region?: ComicRegion;
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

/**
 * Returns true if the publication has at least one reading-order link with a
 * Sync Narration JSON alternate.
 */
export function detectSyncNarration(publication: ReadiumPublication): boolean {
  for (const link of publication.readingOrder.items) {
    if (_narrationAlternate(link) !== null) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/**
 * Fetches and parses all Sync Narration JSON alternates in the publication's
 * reading order.  Returns a flat, position-ordered list of SyncNarrationItem.
 */
export async function parseSyncNarration(
  publication: ReadiumPublication
): Promise<SyncNarrationItem[]> {
  const result: SyncNarrationItem[] = [];
  const toc = flattenToc(publication);

  for (let i = 0; i < publication.readingOrder.items.length; i++) {
    const link = publication.readingOrder.items[i];
    const narrationLink = _narrationAlternate(link);
    if (!narrationLink) continue;
    const resolved = resolveLink(
      narrationLink,
      linkTemplateContext(link, narrationLink),
      publication.baseURL
    );
    if (!resolved.ok) continue;

    try {
      const resource: Resource = publication.get(resolved.link);
      const json = await resource.readAsJSON();
      const items = _parseNarrationJson(json, i, link.duration, toc);
      result.push(...items);
    } catch (err) {
      log.warn("Failed to fetch/parse alternate for", link.href, err);
    }
  }

  return result.map((item) => ({
    ...item,
    tocTitle: toc.find((link) => link.href === item.tocHref)?.title,
  }));
}

// ---------------------------------------------------------------------------
// Locator helpers
// ---------------------------------------------------------------------------

/**
 * Builds a text-based Locator for a SyncNarrationItem.
 * Mirrors FlutterMediaOverlayItem.asTextLocator in the Swift plugin.
 *
 * `otherLocations` carries:
 *   - `cssSelector` — CSS ID selector for the active cue element (when textId is set).
 *   - `tocHref`     — TOC chapter href, so Dart-side `Locator.locations.tocHref`
 *                     returns the current chapter assigned to this cue.
 */
export function textLocatorForItem(item: SyncNarrationItem): Locator {
  const otherLocationEntries: [string, any][] = [];
  if (item.textId) otherLocationEntries.push(["cssSelector", `#${item.textId}`]);
  if (item.tocHref) otherLocationEntries.push(["tocHref", item.tocHref]);
  // Carry the comic panel region (DiViNa) so the comic navigator can pan to it.
  // Comic cues share an empty textId, so the region can't be re-derived
  // downstream — it must ride along on the locator.
  if (item.region) otherLocationEntries.push(["comicRegion", item.region]);
  const otherLocations =
    otherLocationEntries.length > 0 ? new Map<string, any>(otherLocationEntries) : undefined;
  return new Locator({
    href: item.textHref,
    type: "text/html",
    locations: new LocatorLocations({
      fragments: item.textId ? [item.textId] : [],
      // `item.position` is the 0-based reading-order index of the parent link;
      // emit it as a 1-based EPUB position, matching Android's syncTextLocator
      // (`position = position`) so the text channel reports where in the
      // publication the active cue is. progression/totalProgression are left to
      // the timebased-state currentLocator (the position-of-record), matching
      // native — neither iOS asTextLocator nor Android syncTextLocator set them.
      position: item.position + 1,
      otherLocations,
    }),
    title: item.tocTitle,
    text: item.highlight ? new LocatorText({ highlight: item.highlight }) : undefined,
  });
}

/**
 * Merges a text locator with audio progression data from an AudioNavigator
 * position locator.
 * Mirrors FlutterMediaOverlayItem.toCombinedLocator in the Swift plugin.
 *
 * Reuses `otherLocations` from `textLocatorForItem` (which carries `cssSelector`
 * and `tocHref`) so both fields survive in the combined locator without
 * rebuilding them here.
 */
export function combinedLocatorForItem(
  item: SyncNarrationItem,
  audioLocator: Locator
): Locator {
  const textLoc = textLocatorForItem(item);
  return new Locator({
    href: textLoc.href,
    type: textLoc.type,
    title: textLoc.title,
    locations: new LocatorLocations({
      // Text DOM id first, then the audio `t=` fragment, as in iOS toCombinedLocator.
      // Dropping `t=` loses the playback time for bookmarks and position sync.
      fragments: [
        ...(textLoc.locations?.fragments ?? []),
        ...(audioLocator.locations?.fragments ?? []),
      ],
      progression: audioLocator.locations?.progression,
      totalProgression: audioLocator.locations?.totalProgression,
      // 1-based EPUB position from the parent reading-order link, mirroring
      // iOS toCombinedLocator (`position: self.position + 1`). Without this the
      // timebased-state currentLocator has no position number for the player to
      // report. `totalProgression` is (re)computed in audioNavigator._emitState
      // from the audio locator, since the upstream AudioNavigator never sets it.
      position: item.position + 1,
      otherLocations: textLoc.locations?.otherLocations,
    }),
    text: textLoc.text,
  });
}

/**
 * Maps a text-based Locator to an audio Locator by finding the matching
 * SyncNarrationItem, then computing a time offset using (in priority order):
 *  1. A `t=<n>` fragment already present in the text locator.
 *  2. `progression × (audioEnd − audioStart)` offset within the item.
 *  3. Fallback to item.audioStart.
 *
 * Returns undefined when no matching item is found.
 *
 * `allowResourceFallback` gates the *imprecise* resource-first fallbacks (an
 * unmatched text id, or no id at all): when true, an uncued anchor maps to the
 * first cue of the resource; when false, it returns undefined so the caller
 * leaves playback untouched. Callers pass false when audio is already playing
 * *within the same resource* — an unknown anchor in the current chapter
 * should not rewind audio to the chapter top. See issue #139.
 *
 * `useSyncNarrationLookup` opts into time-first and assigned-owner lookup for
 * Sync Narration. Guided Navigation keeps the legacy default lookup behavior.
 */
export function textLocatorToAudioLocator(
  items: SyncNarrationItem[],
  textLocator: Locator,
  allowResourceFallback = true,
  useSyncNarrationLookup = false
): Locator | undefined {
  const targetHref = textLocator.href;
  log.debug(`Mapping text locator to audio: href="${targetHref}", ${items.length} items`);
  // Strip any fragment leaking into the href (e.g. ToC links like "chap1.xhtml#sec1")
  // so the href-only fallback still matches the right resource.
  const targetHrefNormalized = normalizeHref(targetHref);
  const fragments = textLocator.locations?.fragments ?? [];
  const requestedTime = useSyncNarrationLookup ? getTime(textLocator.locations) : undefined;
  // Android locators carry only `t=` in fragments and keep the text id in cssSelector.
  const targetId =
    fragments.find((fragment) => !fragment.startsWith("t=")) ??
    // cssSelector lives in otherLocations (a Map) — JSON.stringify would drop it,
    // so we access it via Map.get rather than as a direct property.
    textLocator.locations?.otherLocations?.get?.("cssSelector")?.replace(/^#/, "") ??
    "";

  const hrefMatches = items.filter(
    (item) => normalizeHref(item.textHref) === targetHrefNormalized
  );

  // Sync time selects its cue unless an anchor names one audio file; otherwise exact anchors
  // beat assigned owners.
  // Resource-start fallback remains gated for unknown same-file anchors.
  let match: SyncNarrationItem | undefined;
  if (requestedTime !== undefined && Number.isFinite(requestedTime) && requestedTime >= 0) {
    const resourceItems = items.filter((item) =>
      normalizeHref(item.textHref) === targetHrefNormalized ||
      normalizeHref(item.audioHref) === targetHrefNormalized
    );
    // Audio files narrating one resource can restart their clocks, so one time exists in several
    // files. An anchor whose cues all use one audio file picks a timed cue there (ADR 0001).
    // Files are compared by raw href, as on native: a query can name a separate file.
    const anchoredItems = targetId ? hrefMatches.filter((item) => item.textId === targetId) : [];
    const anchoredFiles = new Set(anchoredItems.map((item) => item.audioHref));
    match = (anchoredFiles.size === 1
      ? anchoredItems.find((item) => item.audioStart !== null)
      : undefined) ??
      resourceItems.find((item) => _isSyncTimeInRange(item, requestedTime)) ??
      resourceItems.find((item) => item.audioStart !== null && item.audioStart > requestedTime);
    if (!match) return undefined;
  } else if (targetId) {
    match = hrefMatches.find((item) => item.textId === targetId);
    if (!match && useSyncNarrationLookup) {
      match = items.find((item) => {
        if (!item.tocHref) return false;
        const owner = parseTextField(item.tocHref);
        return normalizeHref(owner.textHref) === targetHrefNormalized && owner.textId === targetId;
      });
    }
    if (!match && allowResourceFallback && hrefMatches.length > 0) {
      log.warn(
        `textLocatorToAudioLocator: no SyncNarrationItem matched textId "${targetId}" in ${targetHrefNormalized}; falling back to first item in resource.`
      );
      match = hrefMatches[0];
    }
  } else if (allowResourceFallback) {
    match = hrefMatches[0];
  }

  if (!match || match.audioStart === null) {
    log.warn(
      `textLocatorToAudioLocator: no audio match for href="${targetHrefNormalized}" (targetId="${targetId}"); returning undefined`
    );
    return undefined;
  }

  // Priority 1: t= fragment already in the incoming locator.
  const tFragment = (textLocator.locations as any)?.fragments?.find(
    (f: string) => f.startsWith("t=")
  );
  let timeOffset: number = match.audioStart;
  if (useSyncNarrationLookup && requestedTime !== undefined && Number.isFinite(requestedTime) && requestedTime >= 0) {
    timeOffset = requestedTime;
  } else if (!useSyncNarrationLookup && tFragment) {
    const parsed = parseFloat(tFragment.slice(2));
    if (!isNaN(parsed)) timeOffset = parsed;
  } else if (
    textLocator.locations?.progression != null &&
    match.audioEnd !== null
  ) {
    // Priority 2: progression within the item range.
    timeOffset =
      match.audioStart +
      textLocator.locations.progression * (match.audioEnd - match.audioStart);
  }
  // Priority 3: fallback to audioStart (already set as default above).

  log.debug(
    `textLocatorToAudioLocator: mapped "${targetHref}" -> audio "${match.audioHref}" t=${timeOffset}`
  );
  return new Locator({
    href: match.audioHref,
    type: "audio/mpeg",
    locations: new LocatorLocations({
      fragments: [`t=${timeOffset}`],
    }),
  });
}

/**
 * Finds the SyncNarrationItem that covers a given audio position.
 * Sync lookup uses native half-open intervals; Guided retains inclusive ends.
 *
 * @param items   All parsed items (ordered by position).
 * @param audioHref  The href of the currently-playing audio file.
 * @param timeSecs   Current playback time in seconds.
 */
export function findItemByAudioTime(
  items: SyncNarrationItem[],
  audioHref: string,
  timeSecs: number,
  useSyncNarrationLookup = false
): SyncNarrationItem | undefined {
  // Keep the query: it can name a separate audio file, as in the text-to-audio lookup and on native.
  const audioKey = (href: string) => href.replace(/^\//, "").split("#")[0];
  const normHref = audioKey(audioHref);

  for (const item of items) {
    if (audioKey(item.audioHref) !== normHref) continue;
    const start = item.audioStart ?? 0;
    const end = item.audioEnd;
    if (useSyncNarrationLookup
      ? _isSyncTimeInRange(item, timeSecs)
      : timeSecs >= start && (end === null || timeSecs <= end)) {
      return item;
    }
  }
  return undefined;
}

const CUE_SEEK_TOLERANCE_SECS = 0.1;

/**
 * Picks the cue that a one-cue step lands on, over the flat publication-wide cue list.
 *
 * The "current" cue is the one covering `timeSecs` (same lookup as `findItemByAudioTime`).
 * In a gap between cues, or after the file's last cue, it is the last cue that started at
 * or before `timeSecs`. Before the file's first cue there is no current cue.
 *
 * - `direction` 1: the cue after the current one (the file's first cue when there is
 *   no current cue). Returns undefined on the last cue.
 * - `direction` -1: the current cue when more than `restartThresholdSecs` into it,
 *   otherwise the cue before it. The first cue restarts itself.
 *
 * Items without an `audioStart` are never targets.
 */
export function findCueStepTarget(
  items: SyncNarrationItem[],
  audioHref: string,
  timeSecs: number,
  direction: 1 | -1,
  useSyncNarrationLookup = false,
  restartThresholdSecs = 2
): SyncNarrationItem | undefined {
  const cues = items.filter((item) => item.audioStart !== null);
  const normHref = normalizeHref(audioHref);
  const inFile = (item: SyncNarrationItem) => normalizeHref(item.audioHref) === normHref;
  // A seek to a cue start can land a few ms early; without this, the next step would pick
  // the cue just stepped to again. The window is at most half the distance from the previous
  // cue, so a cue shorter than it stays reachable.
  const fileStarts = cues.filter(inFile).map((item) => item.audioStart as number);
  const next = fileStarts.findIndex((start) => start > timeSecs);
  let lookupTime = timeSecs;
  if (next >= 0) {
    const gap = next > 0 ? (fileStarts[next] - fileStarts[next - 1]) / 2 : CUE_SEEK_TOLERANCE_SECS;
    if (fileStarts[next] - timeSecs <= Math.min(CUE_SEEK_TOLERANCE_SECS, gap)) lookupTime = fileStarts[next];
  }

  // Searched from the end: at a shared boundary, guided's inclusive ends also match the earlier cue.
  const covering = findItemByAudioTime([...cues].reverse(), audioHref, lookupTime, useSyncNarrationLookup);
  let current = covering ? cues.indexOf(covering) : -1;
  if (current < 0) {
    for (let i = cues.length - 1; i >= 0; i--) {
      if (inFile(cues[i]) && (cues[i].audioStart as number) <= lookupTime) {
        current = i;
        break;
      }
    }
  }

  if (current < 0) {
    const first = cues.findIndex(inFile);
    if (first < 0) return undefined;
    return direction === 1 ? cues[first] : cues[Math.max(first - 1, 0)];
  }

  if (direction === 1) return cues[current + 1];
  const intoCue = timeSecs - (cues[current].audioStart as number);
  return intoCue > restartThresholdSecs ? cues[current] : cues[Math.max(current - 1, 0)];
}

function _isSyncTimeInRange(item: SyncNarrationItem, time: number): boolean {
  const start = item.audioStart;
  const end = item.audioEnd;
  return start !== null && time >= start && (end === null || end < start || time < end);
}

// ---------------------------------------------------------------------------
// ToC enrichment
// ---------------------------------------------------------------------------

/**
 * Recursively flatten the publication's table of contents into a single list.
 *
 * Mirrors `Publication.getFlattenedToC()` (iOS / Android), which the native
 * plugins use to attach chapter titles to media-overlay items. The web
 * toolkit's `Links` class doesn't expose a `flattened()` helper, so we walk
 * `Link.children` ourselves.
 */
export function flattenToc(publication: ReadiumPublication): Link[] {
  const toc = publication.manifest.toc?.items;
  if (!toc) return [];

  const out: Link[] = [];
  const walk = (links: readonly Link[]): void => {
    for (const link of links) {
      out.push(link);
      const children = link.children?.items;
      if (children && children.length > 0) walk(children);
    }
  };
  walk(toc);
  return out;
}

/**
 * Enriches each item with `tocTitle` / `tocHref` derived from the publication's
 * table of contents. Uses a sliding-window match:
 *
 *   1. Look for a ToC entry whose href EXACTLY matches the item's raw text
 *      reference (full href, including fragment). On hit, attach title/href
 *      and remember it.
 *   2. Otherwise, if the previously-matched entry shares the same text file
 *      (ignoring its fragment) as the current item, inherit title/href from it.
 *   3. Otherwise, leave the item unenriched.
 *
 * Retained for Guided Navigation; Sync Narration assigns owners before flattening.
 */
export function enrichItemsWithToc(
  items: SyncNarrationItem[],
  publication: ReadiumPublication
): SyncNarrationItem[] {
  const toc = flattenToc(publication);
  if (toc.length === 0) return items;

  let lastMatch: Link | undefined;

  return items.map((item) => {
    const exact = toc.find((link) => link.href === item.text);
    if (exact) {
      lastMatch = exact;
      return { ...item, tocTitle: exact.title, tocHref: exact.href };
    }

    if (lastMatch && normalizeHref(lastMatch.href) === normalizeHref(item.textHref)) {
      return { ...item, tocTitle: lastMatch.title, tocHref: lastMatch.href };
    }

    return item;
  });
}

// ---------------------------------------------------------------------------
// Shared helpers (exported for use by guidedNavigation.ts and tests)
// ---------------------------------------------------------------------------

/** Parses "chapter.mp3#t=12.34,15.67" into its components. */
export function parseAudioField(audio: string): {
  audioHref: string;
  audioStart: number | null;
  audioEnd: number | null;
} {
  const hashIdx = audio.indexOf("#");
  if (hashIdx === -1) {
    return { audioHref: audio, audioStart: null, audioEnd: null };
  }

  const audioHref = audio.slice(0, hashIdx);
  const fragment = audio.slice(hashIdx + 1); // "t=12.34,15.67"

  let audioStart: number | null = null;
  let audioEnd: number | null = null;

  const match = fragment.match(/^t=([^,]+)(?:,(.+))?$/);
  if (match) {
    const s = parseFloat(match[1]);
    audioStart = isNaN(s) ? null : s;
    const e = match[2] ? parseFloat(match[2]) : NaN;
    audioEnd = isNaN(e) ? null : e;
  }

  return { audioHref, audioStart, audioEnd };
}

/**
 * Parses a Guided Navigation `imgref`, e.g.
 * "image0001.jpg#xywh=pixel:44,113,757,226", into its href and panel region.
 * `percent:` is not supported. The `pixel:` prefix is optional — bare `xywh=`
 * is treated as pixels per the W3C Media Fragments spec. A missing/malformed/
 * percent/zero-sized fragment yields `region: null` (page-level cue).
 */
export function parseImgField(img: string): {
  imgHref: string;
  region: ComicRegion | null;
} {
  const hashIdx = img.indexOf("#");
  if (hashIdx === -1) return { imgHref: img, region: null };
  const imgHref = img.slice(0, hashIdx);
  const fragment = img.slice(hashIdx + 1); // "xywh=pixel:44,113,757,226"
  const match = fragment.match(/^xywh=(?:pixel:)?(\d+),(\d+),(\d+),(\d+)$/);
  if (!match) return { imgHref, region: null };
  const [x, y, w, h] = match.slice(1, 5).map((n) => parseInt(n, 10));
  if (w <= 0 || h <= 0) return { imgHref, region: null };
  return { imgHref, region: { x, y, w, h } };
}

/** Parses "chapter.html#p001" into href and fragment id. */
export function parseTextField(text: string): { textHref: string; textId: string } {
  const hashIdx = text.indexOf("#");
  if (hashIdx === -1) {
    return { textHref: text, textId: "" };
  }
  return {
    textHref: text.slice(0, hashIdx),
    textId: text.slice(hashIdx + 1),
  };
}

export function normalizeHref(href: string): string {
  // Strip leading slash and query/fragment for comparison purposes.
  return href.replace(/^\//, "").split("?")[0].split("#")[0];
}

/**
 * Narrows an `unknown` JSON value to a plain object (excluding arrays). Used
 * by the JSON parsers so that property access goes through the type system
 * instead of relying on `any`.
 */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

function _narrationAlternate(link: Link): Link | null {
  // `alternates` is a `Links` instance (not a plain array): use `.items` for
  // iteration and `findWithMediaType` for the typed lookup.
  const alternates = link.alternates;
  if (!alternates) return null;
  const byType = alternates.findWithMediaType(NARRATION_MEDIA_TYPE);
  if (byType) return byType;
  return alternates.items.find((alt) => alt.href.endsWith(".json")) ?? null;
}

/** Recursively parse { narration: [{audio, text}, ...] } entries. */
function _parseNarrationJson(
  json: unknown,
  position: number,
  readingOrderDuration: number | undefined,
  toc: Link[],
  inheritedTocHref?: string,
  narrationContainerTocHrefs = new Set<string>()
): SyncNarrationItem[] {
  const items: SyncNarrationItem[] = [];

  if (!isJsonObject(json) || !Array.isArray(json["narration"])) return items;

  let currentTocHref = inheritedTocHref;
  for (const entry of json["narration"]) {
    if (!isJsonObject(entry)) continue;
    const audio = entry["audio"];
    const text = entry["text"];
    const hasChildren = Array.isArray(entry["narration"]) && entry["narration"].length > 0;
    let direct: Link | undefined;
    if (typeof text === "string" && text.length > 0) {
      const resource = normalizeHref(text);
      if (!currentTocHref || normalizeHref(currentTocHref) !== resource) {
        currentTocHref = toc.find((link) => !link.href.includes("#") && normalizeHref(link.href) === resource)?.href;
      }
      direct = toc.find((link) => link.href === text);
    }
    if (direct && hasChildren) narrationContainerTocHrefs.add(direct.href);
    const effectiveTocHref = direct?.href ?? currentTocHref;
    if (typeof audio === "string" && typeof text === "string") {
      items.push({ ..._parseEntry(audio, text, position, readingOrderDuration), tocHref: effectiveTocHref, narrationContainerTocHrefs });
      if (direct && !hasChildren) currentTocHref = direct.href;
    }
    if (hasChildren) {
      items.push(..._parseNarrationJson(entry, position, readingOrderDuration, toc, effectiveTocHref, narrationContainerTocHrefs));
    }
  }

  return items;
}

function _parseEntry(
  audio: string,
  text: string,
  position: number,
  readingOrderDuration: number | undefined
): SyncNarrationItem {
  const { audioHref, audioStart, audioEnd } = parseAudioField(audio);
  const { textHref, textId } = parseTextField(text);

  return {
    audio,
    text,
    position,
    audioHref,
    audioStart,
    audioEnd,
    textHref,
    textId,
    readingOrderDuration,
  };
}
