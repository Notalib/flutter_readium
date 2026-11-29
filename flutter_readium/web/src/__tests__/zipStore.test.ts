import { zipIdFromVirtualUrl } from "../utils/zipStore";

describe("zipIdFromVirtualUrl", () => {
  it("extracts the id from a virtual URL", () => {
    expect(zipIdFromVirtualUrl("https://app/base/readium-zip/abc-123/manifest.json")).toBe("abc-123");
  });

  it("returns undefined for served URLs", () => {
    expect(zipIdFromVirtualUrl("https://app/books/dir/manifest.json")).toBeUndefined();
  });
});
