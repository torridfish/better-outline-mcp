import { describe, expect, it } from "vitest";
import { InvalidReferenceError, isUuid, parseReference, urlIdFromUrl } from "../src/outline/ids.js";

const uuid = "7f0c4d8a-ca82-4fcf-86d2-077e1ae6c82d";

describe("parseReference", () => {
  it.each([
    ["MUGzqqut4E", "MUGzqqut4E"],
    ["  MUGzqqut4E  ", "MUGzqqut4E"],
    ["[MUGzqqut4E]", "MUGzqqut4E"],
    ["gcg-study-MUGzqqut4E", "MUGzqqut4E"],
    ["2026-11-28-cOEBRahSNV", "cOEBRahSNV"],
    ["5asp5zu9-gb1xyYkkPv", "gb1xyYkkPv"],
    [uuid, uuid],
    [uuid.toUpperCase(), uuid],
    ["https://outline.example.com/doc/gcg-study-MUGzqqut4E", "MUGzqqut4E"],
    ["https://outline.example.com/doc/gcg-study-MUGzqqut4E#h-search-space", "MUGzqqut4E"],
    ["https://outline.example.com/doc/gcg-study-MUGzqqut4E/history?x=1", "MUGzqqut4E"],
    ["/doc/gcg-study-MUGzqqut4E", "MUGzqqut4E"],
    ["https://outline.example.com/doc/%E9%87%91%E6%98%9F-TUQvsR67kL", "TUQvsR67kL"],
    [`https://outline.example.com/doc/${uuid}`, uuid],
  ])("accepts the document reference %s", (input, expected) => {
    expect(parseReference("document", input)).toBe(expected);
  });

  it("accepts collection URLs for collections only", () => {
    expect(parseReference("collection", "https://outline.example.com/collection/music-D2vpoD4pxc")).toBe("D2vpoD4pxc");
    expect(() => parseReference("document", "https://outline.example.com/collection/music-D2vpoD4pxc")).toThrow(/is not a document URL/);
    expect(() => parseReference("collection", "/doc/gcg-study-MUGzqqut4E")).toThrow(/is not a collection URL/);
  });

  it.each(["", "   ", "music/guitar/note", "GCG Study", "short", "note", "abc-def", "MUGzqqut4E!", "https://outline.example.com/doc/"])(
    "rejects %j with a message that says what to give",
    (input) => {
      expect(() => parseReference("document", input)).toThrow(InvalidReferenceError);
      expect(() => parseReference("document", input)).toThrow(/\[brackets\]|not a valid URL/);
    },
  );
});

describe("isUuid", () => {
  it("separates UUIDs from url ids", () => {
    expect(isUuid(uuid)).toBe(true);
    expect(isUuid("MUGzqqut4E")).toBe(false);
  });
});

describe("urlIdFromUrl", () => {
  it.each([
    ["https://outline.example.com/doc/gcg-study-MUGzqqut4E", "MUGzqqut4E"],
    ["/doc/le-yuan-du-shi-5O17rsNUHq", "5O17rsNUHq"],
    ["/collection/music-D2vpoD4pxc", "D2vpoD4pxc"],
    ["/doc/MUGzqqut4E", "MUGzqqut4E"],
    ["/doc/gcg-study-MUGzqqut4E?foo=1#bar", "MUGzqqut4E"],
    ["", undefined],
    [null, undefined],
    ["/doc/", undefined],
  ])("reads %j", (input, expected) => {
    expect(urlIdFromUrl(input)).toBe(expected);
  });
});
