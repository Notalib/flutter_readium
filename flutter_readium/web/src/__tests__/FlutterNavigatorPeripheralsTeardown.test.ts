/**
 * @jest-environment jsdom
 */
// The reader's key listener lives on the top window, so it must go when the reader
// destroys the navigator, or keys keep driving a closed book.
const goRight = jest.fn();

jest.mock("@readium/navigator", () => {
  class Nav {
    goRight = goRight;
    async load() {}
    async destroy() {}
  }
  return { ...jest.requireActual("@readium/navigator"), EpubNavigator: Nav, WebPubNavigator: Nav };
});

import { Link, Links } from "@readium/shared";
import { FlutterEpubNavigator } from "../navigators/FlutterEpubNavigator";
import { FlutterWebPubNavigator } from "../navigators/FlutterWebPubNavigator";

const readingOrder = new Links([new Link({ href: "chap.xhtml" })]);
const publication = {
  positionsFromManifest: async () => [],
  readingOrder,
  manifest: { readingOrder, toc: undefined },
} as any;

const pressRight = () =>
  document.body.dispatchEvent(new KeyboardEvent("keydown", { code: "ArrowRight", bubbles: true, cancelable: true }));

describe.each([
  ["EPUB", FlutterEpubNavigator],
  ["WebPub", FlutterWebPubNavigator],
])("%s navigator key listener", (_name, Navigator) => {
  beforeEach(() => goRight.mockClear());

  it("turns the page while open and stops after destroy", async () => {
    let nav: { destroy(): Promise<void> } | undefined;
    await (Navigator as any).create(document.createElement("div"), publication, undefined, "{}", (n: any) => (nav = n));

    pressRight();
    expect(goRight).toHaveBeenCalledTimes(1);

    await nav!.destroy();
    pressRight();
    expect(goRight).toHaveBeenCalledTimes(1);
  });
});
