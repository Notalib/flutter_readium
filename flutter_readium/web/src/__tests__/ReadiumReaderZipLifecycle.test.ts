/**
 * An archive opened from bytes lives only as long as its publication: it is
 * released when the publication closes, when another one replaces it, and when
 * the open fails or is superseded.
 */
import { ReadiumPublication } from "../utils/ReadiumExtensions";

jest.mock("../utils/zipStore", () => ({
  ...jest.requireActual("../utils/zipStore"),
  registerZip: jest.fn(),
  releaseZip: jest.fn(() => Promise.resolve()),
}));

import { registerZip, releaseZip } from "../utils/zipStore";
import { __testing__ } from "../ReadiumReader";

const { ReadiumReader } = __testing__;

const ZIP_BASE = (id: string) => `https://app.example/readium-zip/${id}/`;
const MANIFEST = (id: string) => `${ZIP_BASE(id)}manifest.json`;
const SERVED = "https://example.test/book/manifest.json";

function publication(): ReadiumPublication {
  return {
    conformsToAudiobook: false,
    conformsToEpub: false,
    conformsToDivina: true,
    metadata: { identifier: "urn:test:zip" },
    readingOrder: { items: [] },
    resources: { items: [] },
    manifest: { links: undefined, toc: undefined, serialize: () => ({ metadata: {} }) },
  } as unknown as ReadiumPublication;
}

function newReader() {
  const reader = new ReadiumReader() as any;
  const fetch = jest.spyOn(reader._pubManager, "fetch").mockImplementation(async () => ({
    publication: publication(),
    manifestJson: "{}",
  }));
  return { reader, fetch };
}

let savedWindow: any;
let savedDocument: any;

beforeEach(() => {
  savedWindow = (globalThis as any).window;
  savedDocument = (globalThis as any).document;
  (globalThis as any).window = { updateReaderStatus: jest.fn() };
  (globalThis as any).document = { getElementById: () => null };
  (registerZip as jest.Mock).mockImplementation(async () => ZIP_BASE("id-1"));
});

afterEach(() => {
  if (savedWindow === undefined) delete (globalThis as any).window;
  else (globalThis as any).window = savedWindow;
  if (savedDocument === undefined) delete (globalThis as any).document;
  else (globalThis as any).document = savedDocument;
  jest.clearAllMocks();
});

describe("zip archive lifetime", () => {
  it("opens by the manifest URL and keeps the archive while the publication is open", async () => {
    const { reader, fetch } = newReader();
    await reader.openPublicationFromBytes(new Uint8Array(1), "book.cbz");
    expect(fetch).toHaveBeenCalledWith(MANIFEST("id-1"));
    expect(releaseZip).not.toHaveBeenCalled();
  });

  it("releases the open archive on closePublication", async () => {
    const { reader } = newReader();
    await reader.openPublicationFromBytes(new Uint8Array(1), "book.cbz");
    reader.closePublication();
    expect(releaseZip).toHaveBeenCalledTimes(1);
    expect(releaseZip).toHaveBeenCalledWith("id-1");
  });

  it("does not release anything when a served publication closes", async () => {
    const { reader } = newReader();
    await reader.loadAsCurrentPublication(SERVED);
    reader.closePublication();
    expect(releaseZip).not.toHaveBeenCalled();
  });

  it("releases the previous archive when a served publication replaces it", async () => {
    const { reader } = newReader();
    await reader.openPublicationFromBytes(new Uint8Array(1), "book.cbz");
    await reader.loadAsCurrentPublication(SERVED);
    expect(releaseZip).toHaveBeenCalledWith("id-1");
  });

  it("releases the previous archive, not the new one, when another archive replaces it", async () => {
    const { reader } = newReader();
    await reader.openPublicationFromBytes(new Uint8Array(1), "one.cbz");
    (registerZip as jest.Mock).mockImplementation(async () => ZIP_BASE("id-2"));
    await reader.openPublicationFromBytes(new Uint8Array(1), "two.cbz");
    expect(releaseZip).toHaveBeenCalledTimes(1);
    expect(releaseZip).toHaveBeenCalledWith("id-1");
  });

  it("serves a later open of the manifest's self link without fetching again", async () => {
    const { reader, fetch } = newReader();
    await reader.openPublicationFromBytes(new Uint8Array(1), "book.cbz");
    await reader.loadAsCurrentPublication(MANIFEST("id-1"));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(releaseZip).not.toHaveBeenCalled();
  });

  it("releases the new archive when the open fails", async () => {
    const { reader, fetch } = newReader();
    fetch.mockRejectedValue(new Error("bad manifest"));
    await expect(reader.openPublicationFromBytes(new Uint8Array(1), "book.cbz")).rejects.toThrow("bad manifest");
    expect(releaseZip).toHaveBeenCalledWith("id-1");
  });

  it("releases the new archive when a close lands while it is being registered", async () => {
    const { reader, fetch } = newReader();
    let finish!: (url: string) => void;
    (registerZip as jest.Mock).mockImplementation(() => new Promise<string>((resolve) => (finish = resolve)));
    const opening = reader.openPublicationFromBytes(new Uint8Array(1), "book.cbz");
    reader.closePublication();
    finish(ZIP_BASE("id-1"));
    await expect(opening).rejects.toThrow("superseded");
    expect(releaseZip).toHaveBeenCalledWith("id-1");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("releases the new archive when a close lands while its manifest is fetched", async () => {
    const { reader, fetch } = newReader();
    let finish!: () => void;
    fetch.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ publication: publication(), manifestJson: "{}" });
        })
    );
    const opening = reader.openPublicationFromBytes(new Uint8Array(1), "book.cbz");
    await new Promise((resolve) => setImmediate(resolve));
    reader.closePublication();
    finish();
    await expect(opening).rejects.toThrow("superseded");
    expect(releaseZip).toHaveBeenCalledWith("id-1");
  });
});
