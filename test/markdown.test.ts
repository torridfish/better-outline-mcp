import { describe, expect, it } from "vitest";
import { codeLines, findSection, headingLabel, normalizeHeading, parseHeadings, splitLines } from "../src/outline/markdown.js";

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
    // "\r" stays in the line, so that joining with "\n" gives the text back.
    ["a\r\nb\r\n", ["a\r", "b\r"]],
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

  it("does not open a fence for a line that starts with an inline code span", () => {
    expect(parseHeadings(["```foo``` bar", "## Real Heading", "text"]).map((h) => h.text)).toEqual(["Real Heading"]);
  });

  it("closes a fence that has trailing spaces, and reads CRLF headings", () => {
    expect(parseHeadings(["```", "# in", "```   ", "## out\r"]).map((h) => h.text)).toEqual(["out"]);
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

describe("codeLines", () => {
  it("marks fence lines and the lines between them", () => {
    expect(codeLines(["a", "```js", "x", "```", "b", "~~~", "y"])).toEqual([false, true, true, true, false, true, true]);
  });
});

describe("headingLabel", () => {
  it("names an empty heading", () => {
    expect(headingLabel("")).toBe("(empty heading)");
    expect(headingLabel("Intro")).toBe("Intro");
  });
});

describe("normalizeHeading", () => {
  it.each([
    ["  The **GCG** `family`  ", "the gcg family"],
    ["## Search   space", "search space"],
    ["Snake\\_case \\[x\\]", "snakecase [x]"],
    ["~~Old~~ _New_", "old new"],
    ["[Paper \\[A\\]](https://x.example/a) notes", "paper [a] notes"],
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

  it("never matches a heading that only contains the name", () => {
    expect(line("Eval")).toBe("none");
    expect(findSection(parseHeadings(["## Non-Goals"]), "Goals")).toEqual({ kind: "none" });
  });

  it("matches the exact nearest ancestors before ancestors that skip levels", () => {
    const h = parseHeadings(["## Methods", "### Results", "x", "### Experiments", "#### Results"]);
    expect(findSection(h, "Methods > Results")).toMatchObject({ kind: "found", heading: { line: 2 } });
    expect(findSection(h, "Experiments > Results")).toMatchObject({ kind: "found", heading: { line: 5 } });
    expect(findSection(h, "Methods > Experiments > Results")).toMatchObject({ kind: "found", heading: { line: 5 } });
  });

  it("matches a path below a higher heading by its nearest ancestors", () => {
    const h = parseHeadings(["# Top", "## Methods", "### Results", "### Experiments", "#### Results"]);
    expect(findSection(h, "Methods > Results")).toMatchObject({ kind: "found", heading: { line: 3 } });
  });

  it("reports a literal heading and a path with the same name as ambiguous", () => {
    const h = parseHeadings(["## A", "### B", "## A > B"]);
    const match = findSection(h, "A > B");
    expect(match.kind).toBe("ambiguous");
    expect(match.kind === "ambiguous" && match.candidates.map((c) => c.line)).toEqual([2, 3]);
  });

  it("compares the label of a linked heading, not its URL", () => {
    const h = parseHeadings(["## [Paper A](https://arxiv.org/abs/2506.09935)", "### Results", "## LEO-VL Comparison"]);
    expect(findSection(h, "Paper A")).toMatchObject({ kind: "found", heading: { line: 1 } });
    expect(findSection(h, "Paper A > Results")).toMatchObject({ kind: "found", heading: { line: 2 } });
    expect(findSection(h, "2506.09935")).toEqual({ kind: "none" });
    expect(findSection(h, "LEO-VL")).toEqual({ kind: "none" });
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

describe("headings with links and shortened names", () => {
  const lines = splitLines(
    [
      "## Notes", // 1
      "### [Does latent CoT actually reason? A taxonomy](/doc/1931ee72-abcd)", // 2
      "x", // 3
      "### Does latent CoT help planning", // 4
      "y", // 5
      "## Wait...", // 6
      "z", // 7
      "## Waiting list", // 8
    ].join("\n"),
  );
  const headings = parseHeadings(lines);
  const line = (name: string) => {
    const match = findSection(headings, name);
    return match.kind === "found" ? match.heading.line : match.kind === "ambiguous" ? match.candidates.map((c) => c.line) : match.kind;
  };

  it("shows only the label of a link or an image", () => {
    expect(headingLabel("[Does latent CoT actually reason?](/doc/1931ee72-abcd)")).toBe("Does latent CoT actually reason?");
    expect(headingLabel("See ![chart](/api/attachments.redirect?id=1) and [a \\] b](x)")).toBe("See chart and a \\] b");
    expect(headingLabel("[](/doc/x)")).toBe("(empty heading)");
  });

  it("matches a name that ends with … as a prefix, also in a path", () => {
    expect(line("Does latent CoT actually…")).toBe(2);
    expect(line("Does latent CoT…")).toEqual([2, 4]);
    expect(line("Notes > Does latent CoT a…")).toBe(2);
    expect(line("Not… > Does latent CoT help planning")).toBe(4);
  });

  it("needs at least 3 characters before the …", () => {
    expect(line("Wai…")).toEqual([6, 8]);
    expect(line("Wa…")).toBe("none");
    expect(line("W…")).toBe("none");
  });

  it("matches the shown text of a link in a link, and of an escaped bracket", () => {
    const nested = parseHeadings(splitLines(["## [![badge](img.svg)](https://example.com) Build", "## [a[b](x)](y)", "## \\[not a link](x)"].join("\n")));
    for (const heading of nested) {
      const shown = headingLabel(heading.text);
      const match = findSection(nested, shown);
      expect(match.kind === "found" && match.heading.line, shown).toBe(heading.line);
    }
    expect(headingLabel(nested[0]!.text)).toBe("badge Build");
    expect(headingLabel(nested[2]!.text)).toBe("\\[not a link](x)");
  });

  it("refuses a name with an empty part", () => {
    expect(line("Notes > …")).toBe("none");
    expect(line("… > Does latent CoT help planning")).toBe("none");
  });

  it("prefers an exact heading only among the headings under the given parent", () => {
    const tree = parseHeadings(splitLines(["## FAQ...", "## Parent", "### FAQ Answers"].join("\n")));
    const found = findSection(tree, "Parent > FAQ...");
    expect(found.kind === "found" && found.heading.line).toBe(3);
  });

  it("prefers a heading that is exactly the name, also when it ends with ...", () => {
    expect(line("Wait...")).toBe(6);
    expect(line("Wai…")).toEqual([6, 8]);
  });

  it("does not match a shortened name without the … mark", () => {
    expect(line("Does latent CoT actually")).toBe("none");
  });
});
