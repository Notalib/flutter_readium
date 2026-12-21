/**
 * @jest-environment jsdom
 *
 * Drives ProgressionHTMLResourceContentIterator over a real parsed resource, so it also
 * checks the upstream private fields the subclass reads.
 */
import { Locator, TextElement } from "@readium/shared";
import { ProgressionHTMLResourceContentIterator } from "../navigators/FlutterTTSNavigator";

// jsdom has no CSS.escape, which the iterator's selector generator calls.
(globalThis as { CSS?: unknown }).CSS ??= { escape: (value: string) => value.replace(/[^\w-]/g, "\\$&") };

const html = `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title></head><body>
<p id="p1">One</p><p id="p2">Two</p><p id="p3">Three</p><p id="p4">Four</p></body></html>`;

function makeIterator(): ProgressionHTMLResourceContentIterator {
  const resource = { readAsString: async () => html };
  const chapter = new Locator({ href: "chap.xhtml", type: "application/xhtml+xml" });
  return new ProgressionHTMLResourceContentIterator(resource as never, chapter);
}

function spoken(element: unknown): [string, number | undefined] {
  const text = element as TextElement;
  return [text.segments.map((s) => s.text).join(""), text.locator.locations.progression];
}

describe("ProgressionHTMLResourceContentIterator", () => {
  it("sets progression to the element's index over the element count", async () => {
    const iterator = makeIterator();
    const read: [string, number | undefined][] = [];
    while (await iterator.hasNext()) read.push(spoken(iterator.next()));

    expect(read).toEqual([["One", 0], ["Two", 0.25], ["Three", 0.5], ["Four", 0.75]]);
  });

  it("stops at the first element when going backward instead of wrapping to the last", async () => {
    const iterator = makeIterator();
    await iterator.hasNext();
    iterator.next();
    await iterator.hasNext();
    iterator.next();

    expect(await iterator.hasPrevious()).toBe(true);
    expect(spoken(iterator.previous())).toEqual(["One", 0]);
    expect(await iterator.hasPrevious()).toBe(false);
  });

  it("has nothing before the start of a fresh iterator", async () => {
    expect(await makeIterator().hasPrevious()).toBe(false);
  });
});
