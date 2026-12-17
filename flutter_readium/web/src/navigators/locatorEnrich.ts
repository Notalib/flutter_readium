import { getTime, Locator, LocatorLocations, Link } from "@readium/shared";
import { VisualNavigatorViewport } from "@readium/navigator";

/**
 * Adds `totalProgression`, which upstream's navigators leave unset. A resource spanning several
 * positions is interpolated over its span, so the value stays inside the locator's position.
 */
export function enrichWithTotalProgression(locator: Locator, positions: Locator[]): Locator {
  const total = positions.length;
  if (total === 0) return locator;
  const position = locator.locations?.position;
  if (position === undefined || position <= 0) return locator;
  const progression = locator.locations?.progression;
  const targetPath = stripFragment(locator.href);
  const inResource = positions.filter((p) => stripFragment(p.href) === targetPath);
  const first = inResource[0]?.locations?.position;
  // Without a progression or the resource in the list, only the position itself is known.
  const raw =
    progression == null || first == null
      ? (position - 1 + (progression ?? 0)) / total
      : (first - 1 + progression * inResource.length) / total;
  const totalProgression = Math.min(1, Math.max(0, raw));
  return locator.copyWithLocations({ totalProgression });
}

/**
 * Adds a missing `position`, and `title`, from the last `positions` entry in the locator's
 * resource that starts at or before its `progression`. Upstream's TTS iterator sets neither.
 */
export function enrichWithPosition(locator: Locator, positions: Locator[]): Locator {
  if (locator.locations?.position != null) return locator;
  const targetPath = stripFragment(locator.href);
  const progression = locator.locations?.progression ?? 0;
  let match: Locator | undefined;
  for (const p of positions) {
    if (stripFragment(p.href) !== targetPath) continue;
    // An entry without progression can't be placed, so only the first one counts.
    if (match && !((p.locations?.progression ?? Infinity) <= progression)) break;
    match = p;
  }
  const position = match?.locations?.position;
  if (position == null) return locator;
  return new Locator({
    ...locator,
    title: locator.title ?? match?.title,
    locations: new LocatorLocations({ ...locator.locations, position }),
  });
}

/** One position per reading-order item, for publications without a positions list. */
export function readingOrderPositions(readingOrder: Link[], defaultType: string): Locator[] {
  return readingOrder.map(
    (link, index) =>
      new Locator({
        href: link.href,
        type: link.type ?? defaultType,
        title: link.title,
        locations: new LocatorLocations({ position: index + 1 }),
      })
  );
}

/**
 * Adds `progressionEnd` to `locator.locations.otherLocations`: the progression
 * within the resource at the viewport's trailing edge (bottom in scroll mode).
 */
export function enrichWithProgressionEnd(
  locator: Locator,
  navViewport: VisualNavigatorViewport
): Locator {
  const end = navViewport.progressions.get(locator.href)?.end;
  if (end === undefined) return locator;
  const merged = new Map(locator.locations?.otherLocations ?? []);
  merged.set("progressionEnd", end);
  return locator.copyWithLocations({ otherLocations: merged });
}

/**
 * Walks the `toc` link tree and returns a flat list of every entry.
 */
export function flattenToc(items: Link[]): Link[] {
  const out: Link[] = [];
  for (const link of items) {
    out.push(link);
    const children = link.children?.items;
    if (children && children.length > 0) {
      out.push(...flattenToc(children));
    }
  }
  return out;
}

/**
 * Adds the current chapter from the ToC, as iOS and Android do. Matches by resource href; when
 * the ToC has several entries in the same resource, the first one wins.
 */
export function enrichWithToc(locator: Locator, flatTocItems: Link[]): Locator {
  const targetPath = stripFragment(locator.href);
  return withTocLink(locator, flatTocItems.find((l) => stripFragment(l.href) === targetPath));
}

/**
 * Sets `tocHref`, which the Dart `Locator.locations.tocHref` getter reads, and the entry's
 * `title` from a ToC entry. Keeps the locator's own title when the entry has none.
 */
export function withTocLink(locator: Locator, link: Link | undefined): Locator {
  if (!link) return locator;
  const otherLocations = new Map(locator.locations?.otherLocations ?? []);
  otherLocations.set("tocHref", link.href);
  return new Locator({
    ...locator,
    title: link.title ?? locator.title,
    locations: new LocatorLocations({ ...locator.locations, otherLocations }),
  });
}

/**
 * Returns the ToC entry playing at `time` in the audio resource `href`: the last entry
 * for that resource whose `t=` start is at or before `time`, like iOS. ToC order is taken
 * as time order. When no timed entry matches (for example one ToC entry per file, without
 * `t=`), the first entry for the resource is used.
 */
export function findAudioTocLink(
  href: string,
  time: number | undefined,
  flatTocItems: Link[],
  baseURL?: string
): Link | undefined {
  const target = resourceUrl(href, baseURL);
  const sameResource = flatTocItems.filter((link) => resourceUrl(link.href, baseURL) === target);
  let match: Link | undefined;
  for (const link of time === undefined ? [] : sameResource) {
    const i = link.href.indexOf("#");
    if (i === -1) continue;
    const tocTime = getTime(new LocatorLocations({ fragments: [link.href.substring(i + 1)] }));
    if (tocTime === undefined) continue;
    if (tocTime > time!) break;
    match = link;
  }
  return match ?? sameResource[0];
}

/**
 * `href` resolved against the publication base URL, without its fragment, so `./a.mp3`,
 * `a.mp3#t=5` and an absolute URL to the same file compare equal, while different queries don't.
 */
function resourceUrl(href: string, baseURL: string | undefined): string {
  try {
    const url = new URL(href, new URL(baseURL ?? "", "http://localhost/"));
    url.hash = "";
    return url.href;
  } catch {
    return stripFragment(href);
  }
}

function stripFragment(href: string): string {
  const i = href.indexOf("#");
  return i === -1 ? href : href.substring(0, i);
}
