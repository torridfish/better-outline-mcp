/** One heading of a markdown document, with the lines that belong to it. */
export interface Heading {
  /** 1 to 6. */
  level: number;
  /** The heading text without the "#" marks. Can be empty. */
  text: string;
  /** 1-based number of the heading line. */
  line: number;
  /** 1-based number of the last line of the section: the line before the next heading of the same or a higher level. */
  endLine: number;
  /** Texts of the headings above this one, from the top level down. */
  ancestors: string[];
}

/**
 * Splits document text into lines at "\n". A "\r" stays part of its line, so that joining the lines
 * with "\n" gives the text back. A final newline does not make an extra line.
 */
export function splitLines(text: string): string[] {
  if (text === "") {
    return [];
  }
  const lines = text.split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  return lines;
}

/** CommonMark section 4.5: the info string of a backtick fence cannot contain a backtick. */
const BACKTICK_FENCE = /^ {0,3}(`{3,})[^`]*$/;
const TILDE_FENCE = /^ {0,3}(~{3,})/;
const CLOSING_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*\r?$/;

/** For each line: true when it is inside a fenced code block, including the fence lines. */
export function codeLines(lines: string[]): boolean[] {
  const inCode: boolean[] = [];
  let fence: { char: string; length: number } | undefined;
  for (const line of lines) {
    if (fence) {
      inCode.push(true);
      const close = CLOSING_FENCE.exec(line);
      // A fence closes with the same character, at least as many of them, and nothing else on the line.
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) {
        fence = undefined;
      }
      continue;
    }
    const open = BACKTICK_FENCE.exec(line) ?? TILDE_FENCE.exec(line);
    if (open) {
      fence = { char: open[1]![0]!, length: open[1]!.length };
      inCode.push(true);
      continue;
    }
    inCode.push(false);
  }
  return inCode;
}

/**
 * Finds the ATX headings ("## Title") of a markdown document.
 * Lines inside fenced code blocks are not headings, also when they start with "#".
 */
export function parseHeadings(lines: string[]): Heading[] {
  const inCode = codeLines(lines);
  const headings: Heading[] = [];
  lines.forEach((line, index) => {
    if (inCode[index]) {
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

/** A link or an image, not after a backslash: group 1 is its label. */
const LINK = /(?<!\\)!?\[((?:\\.|[^\]\\])*)\]\([^)]*\)/g;

/**
 * Reduces each link and image to its label, until none is left. One pass is not enough for a link in a link
 * ("[![alt](img)](url)"), and the result must not change when it is reduced again: a shown heading must match itself.
 */
function linkLabels(text: string): string {
  for (let pass = 0; pass < 10; pass += 1) {
    const next = text.replace(LINK, "$1");
    if (next === text) {
      return text;
    }
    text = next;
  }
  return text;
}

/** Heading text for comparison: links reduced to their label, no emphasis or code marks, single spaces, lower case. */
export function normalizeHeading(text: string): string {
  return linkLabels(text.replace(/^#+\s*/, ""))
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * A heading text for display: a link or an image shows only its label, so that the text can be given to findSection.
 * "(empty heading)" for an empty one.
 */
export function headingLabel(text: string): string {
  const label = linkLabels(text);
  return label.trim() === "" ? "(empty heading)" : label;
}

/** The shortest prefix that matches: a shorter one is more likely a guess than a copied heading. */
const MIN_PREFIX = 3;

/** One part of a section name. A part that ends with "…" (copied from a shortened heading) matches as a prefix. */
interface NamePart {
  text: string;
  prefix: boolean;
  /** The whole part, with the "…", for a heading that really ends with it. */
  whole: string;
}

function namePart(raw: string): NamePart {
  const shortened = /(…|\.\.\.)\s*$/.test(raw);
  return { text: normalizeHeading(shortened ? raw.replace(/(…|\.\.\.)\s*$/, "") : raw), prefix: shortened, whole: normalizeHeading(raw) };
}

function partMatches(heading: string, part: NamePart): boolean {
  const text = normalizeHeading(heading);
  return text === part.whole || (part.prefix && [...part.text].length >= MIN_PREFIX && text.startsWith(part.text));
}

export type SectionMatch = { kind: "found"; heading: Heading } | { kind: "none" } | { kind: "ambiguous"; candidates: Heading[] };

/**
 * Finds the section that a model named.
 * The name is a heading text, or a path of heading texts joined with " > " ("Methods > Search space")
 * to choose between headings that have the same text. Comparison ignores case, link targets,
 * emphasis marks and extra spaces. A name never matches a heading that only contains it, but a name
 * (or a path part) that ends with "…" matches the headings that start with it.
 *
 * For a path, the headings whose nearest ancestors are exactly the given ones match first.
 * A heading whose own text is the whole name ("A > B") also matches at this step.
 * Only when nothing matches, the given ancestors may skip levels.
 */
export function findSection(headings: Heading[], name: string): SectionMatch {
  const parts = name.split(" > ").map(namePart);
  // An empty part ("A > …") names no heading. Dropping it would silently change what the name means.
  const wanted = parts.at(-1);
  if (wanted === undefined || parts.some((part) => part.text === "")) {
    return { kind: "none" };
  }
  const pick = (candidates: Heading[]): SectionMatch | undefined => {
    const unique = [...new Set(candidates)];
    if (unique.length === 1) {
      return { kind: "found", heading: unique[0]! };
    }
    return unique.length > 1 ? { kind: "ambiguous", candidates: unique.sort((a, b) => a.line - b.line) } : undefined;
  };
  const named = headings.filter((heading) => partMatches(heading.text, wanted));
  // Among the matches, a heading that is exactly the name wins over the headings that only start with it.
  const preferExact = (candidates: Heading[]) => {
    const exact = candidates.filter((heading) => normalizeHeading(heading.text) === wanted.whole);
    return exact.length > 0 ? exact : candidates;
  };
  if (parts.length === 1) {
    return pick(preferExact(named)) ?? { kind: "none" };
  }

  const wantedAncestors = parts.slice(0, -1);
  const endsWith = (heading: Heading) => {
    const tail = heading.ancestors.slice(heading.ancestors.length - wantedAncestors.length);
    return tail.length === wantedAncestors.length && tail.every((ancestor, index) => partMatches(ancestor, wantedAncestors[index]!));
  };
  const inOrder = (heading: Heading) => {
    let position = 0;
    for (const ancestor of heading.ancestors) {
      if (position < wantedAncestors.length && partMatches(ancestor, wantedAncestors[position]!)) {
        position += 1;
      }
    }
    return position === wantedAncestors.length;
  };
  const whole = normalizeHeading(name);
  const literal = headings.filter((heading) => normalizeHeading(heading.text) === whole);
  return pick([...preferExact(named.filter(endsWith)), ...literal]) ?? pick(preferExact(named.filter(inOrder))) ?? { kind: "none" };
}
