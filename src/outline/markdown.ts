/** One heading of a markdown document, with the lines that belong to it. */
export interface Heading {
  /** 1 to 6. */
  level: number;
  /** The heading text without the "#" marks. */
  text: string;
  /** 1-based number of the heading line. */
  line: number;
  /** 1-based number of the last line of the section: the line before the next heading of the same or a higher level. */
  endLine: number;
  /** Texts of the headings above this one, from the top level down. */
  ancestors: string[];
}

/** Splits document text into lines. A final newline does not make an extra line. */
export function splitLines(text: string): string[] {
  if (text === "") {
    return [];
  }
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") {
    lines.pop();
  }
  return lines;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;

/**
 * Finds the ATX headings ("## Title") of a markdown document.
 * Lines inside fenced code blocks are not headings, also when they start with "#".
 */
export function parseHeadings(lines: string[]): Heading[] {
  const headings: Heading[] = [];
  let fence: { char: string; length: number } | undefined;

  lines.forEach((line, index) => {
    const fenceMatch = FENCE.exec(line);
    if (fence) {
      // A fence closes with the same character, at least as many of them, and nothing else on the line.
      if (fenceMatch && fenceMatch[1]![0] === fence.char && fenceMatch[1]!.length >= fence.length && line.trim() === fenceMatch[1]) {
        fence = undefined;
      }
      return;
    }
    if (fenceMatch) {
      fence = { char: fenceMatch[1]![0]!, length: fenceMatch[1]!.length };
      return;
    }
    const match = ATX.exec(line);
    if (match) {
      headings.push({ level: match[1]!.length, text: (match[2] ?? "").trim(), line: index + 1, endLine: lines.length, ancestors: [] });
    }
  });

  const open: Heading[] = [];
  for (const heading of headings) {
    while (open.length > 0 && open.at(-1)!.level >= heading.level) {
      open.pop()!.endLine = heading.line - 1;
    }
    heading.ancestors = open.map((ancestor) => ancestor.text);
    open.push(heading);
  }
  return headings;
}

/** Heading text for comparison: no markdown emphasis or code marks, single spaces, lower case. */
export function normalizeHeading(text: string): string {
  return text
    .replace(/^#+\s*/, "")
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export type SectionMatch = { kind: "found"; heading: Heading } | { kind: "none" } | { kind: "ambiguous"; candidates: Heading[] };

/**
 * Finds the section that a model named.
 * The name is a heading text, or a path of heading texts joined with " > " ("Methods > Search space")
 * to choose between headings that have the same text.
 * Comparison ignores case, emphasis marks and extra spaces. When no heading is equal to the name,
 * a heading that contains the name matches, if it is the only one.
 */
export function findSection(headings: Heading[], name: string): SectionMatch {
  const parts = name.split(" > ").map(normalizeHeading).filter(Boolean);
  const wanted = parts.at(-1);
  if (wanted === undefined) {
    return { kind: "none" };
  }
  const wantedAncestors = parts.slice(0, -1);

  const underPath = (heading: Heading) => {
    // The given ancestors must appear in order in the ancestors of the heading. Levels between them can be skipped.
    let position = 0;
    for (const ancestor of heading.ancestors.map(normalizeHeading)) {
      if (ancestor === wantedAncestors[position]) {
        position += 1;
      }
    }
    return position === wantedAncestors.length;
  };

  const pick = (candidates: Heading[]): SectionMatch | undefined => {
    if (candidates.length === 1) {
      return { kind: "found", heading: candidates[0]! };
    }
    return candidates.length > 1 ? { kind: "ambiguous", candidates } : undefined;
  };

  const candidates = headings.filter(underPath);
  // A name that contains " > " can also be one heading text.
  const whole = normalizeHeading(name);
  return (
    pick(candidates.filter((heading) => normalizeHeading(heading.text) === wanted)) ??
    (parts.length > 1 ? pick(headings.filter((heading) => normalizeHeading(heading.text) === whole)) : undefined) ??
    pick(candidates.filter((heading) => normalizeHeading(heading.text).includes(wanted))) ?? { kind: "none" }
  );
}
