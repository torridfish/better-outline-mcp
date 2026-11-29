import { describe, expect, it } from "vitest";
import { findSection, normalizeHeading, parseHeadings, splitLines } from "../src/outline/markdown.js";

const doc = splitLines(
  [
    "intro", // 1
    "", // 2
    "## Methods", // 3
    "text", // 4
    "### Results", // 5
    "a", // 6
    "```python", // 7
    "# not a heading", // 8
    "```", // 9
    "## Evaluation", // 10
    "### Results", // 11
    "b", // 12
    "#### Details", // 13
    "# Top", // 14
    "end", // 15
  ].join("\n"),
);

describe("splitLines", () => {
  it.each([
    ["", []],
    ["a", ["a"]],
    ["a\n", ["a"]],
    ["a\n\n", ["a", ""]],
    ["a\r\nb\r\n", ["a", "b"]],
    ["\n", [""]],
  ])("splits %j", (text, lines) => {
    expect(splitLines(text)).toEqual(lines);
  });
});

describe("parseHeadings", () => {
  it("finds headings with their section ranges and ancestors", () => {
    expect(parseHeadings(doc).map((h) => [h.line, h.level, h.text, h.endLine, h.ancestors])).toEqual([
      [3, 2, "Methods", 9, []],
      [5, 3, "Results", 9, ["Methods"]],
      [10, 2, "Evaluation", 13, []],
      [11, 3, "Results", 13, ["Evaluation"]],
      [13, 4, "Details", 13, ["Evaluation", "Results"]],
      [14, 1, "Top", 15, []],
    ]);
  });

  it("ignores headings in fenced code, also with longer and tilde fences", () => {
    const lines = splitLines(["````md", "```", "# inside", "```", "# still inside", "````", "~~~", "## tilde", "```", "~~~", "## real"].join("\n"));
    expect(parseHeadings(lines).map((h) => h.text)).toEqual(["real"]);
  });

  it("treats an unclosed fence as code to the end", () => {
    expect(parseHeadings(["```", "# x", "## y"])).toEqual([]);
  });

  it("does not close a fence with a line that has text after the marks", () => {
    expect(parseHeadings(["```", "``` not a close", "# inside", "```", "# outside"]).map((h) => h.text)).toEqual(["outside"]);
  });

  it.each([
    ["# Title", 1, "Title"],
    ["###### Deep", 6, "Deep"],
    ["   ## Indented", 2, "Indented"],
    ["## Closed ##", 2, "Closed"],
    ["##", 2, ""],
    ["## C# and F#", 2, "C# and F#"],
  ])("reads %j", (line, level, text) => {
    expect(parseHeadings([line])).toMatchObject([{ level, text }]);
  });

  it.each(["#hashtag", "####### seven", "    # code by indent", "text # not", "\\# escaped"])("does not read %j as a heading", (line) => {
    expect(parseHeadings([line])).toEqual([]);
  });

  it("returns nothing for an empty document", () => {
    expect(parseHeadings([])).toEqual([]);
  });
});

describe("normalizeHeading", () => {
  it.each([
    ["  The **GCG** `family`  ", "the gcg family"],
    ["## Search   space", "search space"],
    ["Snake\\_case \\[x\\]", "snakecase [x]"],
    ["~~Old~~ _New_", "old new"],
  ])("normalizes %j", (input, expected) => {
    expect(normalizeHeading(input)).toBe(expected);
  });
});

describe("findSection", () => {
  const headings = parseHeadings(doc);
  const line = (name: string) => {
    const match = findSection(headings, name);
    return match.kind === "found" ? match.heading.line : match.kind === "ambiguous" ? match.candidates.map((c) => c.line) : match.kind;
  };

  it("finds a heading by its text, ignoring case, marks and spaces", () => {
    expect(line("methods")).toBe(3);
    expect(line("  **Evaluation** ")).toBe(10);
    expect(line("## Methods")).toBe(3);
  });

  it("reports headings with the same text as ambiguous", () => {
    expect(line("Results")).toEqual([5, 11]);
  });

  it("chooses with a path, which can skip levels", () => {
    expect(line("Methods > Results")).toBe(5);
    expect(line("Evaluation > Results")).toBe(11);
    expect(line("Evaluation > Details")).toBe(13);
    expect(line("Evaluation > Results > Details")).toBe(13);
  });

  it("does not match a path in the wrong order or under the wrong parent", () => {
    expect(line("Results > Evaluation")).toBe("none");
    expect(line("Methods > Details")).toBe("none");
  });

  it("falls back to a unique heading that contains the name", () => {
    expect(line("Eval")).toBe(10);
    expect(line("e")).toEqual([3, 5, 10, 11, 13]);
  });

  it("prefers an equal heading to a heading that only contains the name", () => {
    const h = parseHeadings(["## Results", "## Results of the survey"]);
    expect(findSection(h, "Results")).toMatchObject({ kind: "found", heading: { line: 1 } });
  });

  it("finds a heading whose own text contains the path separator", () => {
    const h = parseHeadings(["## A > B", "## B"]);
    expect(findSection(h, "A > B")).toMatchObject({ kind: "found", heading: { line: 1 } });
  });

  it("returns none for no match and for an empty name", () => {
    expect(line("Conclusion")).toBe("none");
    expect(line("   ")).toBe("none");
    expect(line(" > ")).toBe("none");
  });
});
