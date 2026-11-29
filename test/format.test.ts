import { describe, expect, it } from "vitest";
import { cleanSnippet, displayTitle, documentStatus, isoDate, plural, truncate } from "../src/tools/format.js";

describe("isoDate", () => {
  it.each([
    ["2026-11-29T04:37:17.610Z", "2026-11-29"],
    ["2026-11-29T23:30:00-05:00", "2026-11-30"],
    [null, "?"],
    [undefined, "?"],
    ["", "?"],
    ["not a date", "?"],
  ])("formats %j", (input, expected) => {
    expect(isoDate(input)).toBe(expected);
  });
});

describe("documentStatus", () => {
  const base = { publishedAt: "2026-01-01T00:00:00Z", archivedAt: null, deletedAt: null };
  it("orders deleted before archived before draft", () => {
    expect(documentStatus(base)).toBe("published");
    expect(documentStatus({ ...base, publishedAt: null })).toBe("draft");
    expect(documentStatus({ ...base, archivedAt: "2026-02-01T00:00:00Z" })).toBe("archived");
    expect(documentStatus({ ...base, archivedAt: "2026-02-01T00:00:00Z", deletedAt: "2026-03-01T00:00:00Z" })).toBe("deleted");
    expect(documentStatus({ publishedAt: null, archivedAt: null, deletedAt: "2026-03-01T00:00:00Z" })).toBe("deleted");
  });
});

describe("displayTitle", () => {
  it.each([
    ["GCG Study", "GCG Study"],
    ["  two\nlines\t here ", "two lines here"],
    ["", "(untitled)"],
    ["   ", "(untitled)"],
    [null, "(untitled)"],
    [undefined, "(untitled)"],
  ])("formats %j", (input, expected) => {
    expect(displayTitle(input)).toBe(expected);
  });
});

describe("cleanSnippet", () => {
  it("removes highlight tags and joins lines", () => {
    expect(cleanSnippet(" rows.\nThe <b>GCG</b> family\nOriginal <b>GCG</b>\n")).toBe("rows. The GCG family Original GCG");
  });

  it("decodes entities once, with &amp; last", () => {
    expect(cleanSnippet("a &lt;b&gt; &amp;lt; &quot;q&quot; &#39;s&#39;")).toBe("a <b> &lt; \"q\" 's'");
  });

  it("shortens to the maximum length with an ellipsis", () => {
    const result = cleanSnippet("word ".repeat(100), 50);
    expect(result.length).toBeLessThanOrEqual(50);
    expect(result.endsWith("…")).toBe(true);
  });

  it("returns an empty string for no snippet", () => {
    expect(cleanSnippet(undefined)).toBe("");
    expect(cleanSnippet(null)).toBe("");
    expect(cleanSnippet("   ")).toBe("");
  });
});

describe("truncate", () => {
  it("keeps text that fits", () => {
    expect(truncate("abc", 3)).toBe("abc");
  });

  it("cuts to the maximum length, including the mark", () => {
    expect(truncate("abcdef", 4)).toBe("abc…");
  });

  it("does not split a surrogate pair", () => {
    const result = truncate("ab😀cdef", 4);
    expect(result).toBe("ab…");
    expect(result.isWellFormed()).toBe(true);
  });
});

describe("plural", () => {
  it("chooses the form by count", () => {
    expect(plural(0, "document")).toBe("0 documents");
    expect(plural(1, "document")).toBe("1 document");
    expect(plural(2, "match", "matches")).toBe("2 matches");
  });
});
