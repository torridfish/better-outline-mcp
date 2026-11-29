import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { findSection, headingLabel, parseHeadings, splitLines, type Heading } from "../outline/markdown.js";
import type { OutlineDocument } from "../outline/types.js";
import { shortId } from "../outline/workspace.js";
import { displayTitle, documentStatus, isoDate, plural, truncate } from "./format.js";
import { imageLabel, loadImages } from "./images.js";
import { guarded, ToolInputError } from "./result.js";
import type { ToolContext, ToolRegistrar } from "./types.js";

/**
 * Upper limit for the document text in one result, in cost units: 1 for an ASCII character, 2 for other
 * characters below U+2E80, and 4 for CJK and later characters. 40,000 units are about 10,000 tokens
 * for English and for Chinese or Japanese text.
 */
export const MAX_UNITS = 40_000;
/** Upper limit for the number of headings in an outline. */
export const MAX_OUTLINE_HEADINGS = 400;
const MAX_LISTED_HEADINGS = 40;

/** The cost of one code point, in the units of MAX_UNITS. */
function unitCost(codePoint: number): number {
  return codePoint < 0x80 ? 1 : codePoint < 0x2e80 ? 2 : 4;
}

export function textCost(text: string): number {
  let cost = 0;
  for (const char of text) {
    cost += unitCost(char.codePointAt(0)!);
  }
  return cost;
}

const inputSchema = z.object({
  document: z.string().describe("The document: its id in [brackets] from another tool, or its URL."),
  view: z
    .enum(["content", "outline"])
    .optional()
    .describe('Default "content": the markdown text. "outline": only the headings with their line numbers and sizes. Use "outline" first for a long document, then read one section.'),
  section: z
    .string()
    .optional()
    .describe('Read only the section under this heading, with its subsections. Give the heading text. For a heading text that occurs more than once, give the path: "Methods > Results".'),
  offset: z.coerce.number().int().min(1).optional().describe("Read from this line number (the first line is 1). Cannot be combined with section."),
  limit: z.coerce.number().int().min(1).optional().describe("Maximum number of lines to read. Default: to the end of the document or section, up to the output limit."),
  include_images: z.boolean().optional().describe("Also return the images in the lines that are read, so that you can see them (at most 5). Default false."),
});

type Input = z.infer<typeof inputSchema>;

function headerLines(document: OutlineDocument, location: string | undefined, lineCount: number, charCount: number): string[] {
  const status = documentStatus(document);
  const editor = document.updatedBy?.name ? ` by ${displayTitle(document.updatedBy.name)}` : "";
  const facts = [
    ...(location ? [`in: ${location}`] : []),
    `rev ${document.revision}`,
    `updated ${isoDate(document.updatedAt)}${editor}`,
    `${plural(lineCount, "line")}, ${charCount} characters`,
    ...(status === "published" ? [] : [status]),
  ];
  return [`[${shortId(document)}] ${displayTitle(document.title)}`, facts.join(" | ")];
}

function headingText(heading: Heading, max: number): string {
  return truncate(headingLabel(heading.text).replace(/\s+/g, " "), max);
}

function outlineText(headings: Heading[], lines: string[]): string {
  if (headings.length === 0) {
    return lines.length === 0 ? "The document is empty." : "The document has no headings. Read it with offset and limit.";
  }
  const width = String(lines.length).length;
  const rows: string[] = [];
  const firstHeadingLine = headings[0]!.line;
  if (firstHeadingLine > 1 && lines.slice(0, firstHeadingLine - 1).some((line) => line.trim() !== "")) {
    rows.push(`${"1".padStart(width)}  (text before the first heading, ${plural(firstHeadingLine - 1, "line")})`);
  }
  const minLevel = Math.min(...headings.map((heading) => heading.level));
  for (const heading of headings.slice(0, MAX_OUTLINE_HEADINGS)) {
    const indent = "  ".repeat(heading.level - minLevel);
    const size = heading.endLine - heading.line + 1;
    rows.push(`${String(heading.line).padStart(width)}  ${indent}${"#".repeat(heading.level)} ${headingText(heading, 120)} (${plural(size, "line")})`);
  }
  if (headings.length > MAX_OUTLINE_HEADINGS) {
    rows.push(`(${headings.length - MAX_OUTLINE_HEADINGS} more headings are not shown. Read the rest with offset and limit.)`);
  }
  return ["Line numbers and headings. A size includes subsections.", ...rows].join("\n");
}

interface Range {
  /** 1-based, inclusive. */
  start: number;
  /** The last line to read, after `limit`. */
  end: number;
  /** For a section: its heading and its last line. */
  section?: { heading: Heading; end: number };
}

function selectRange(input: Input, section: string | undefined, headings: Heading[], lineCount: number): Range {
  if (section) {
    const match = findSection(headings, section);
    if (match.kind === "none") {
      const known = headings.slice(0, MAX_LISTED_HEADINGS).map((heading) => `  ${heading.line}  ${"#".repeat(heading.level)} ${headingText(heading, 80)}`);
      const more = headings.length > MAX_LISTED_HEADINGS ? [`  (${headings.length - MAX_LISTED_HEADINGS} more: use view "outline")`] : [];
      throw new ToolInputError(
        headings.length === 0
          ? `The document has no headings, so no section "${section}". Read it with offset and limit.`
          : [`No heading is "${section}". Headings of this document (line number, heading):`, ...known, ...more].join("\n"),
      );
    }
    if (match.kind === "ambiguous") {
      const path = (heading: Heading) => [...heading.ancestors.map((text) => truncate(headingLabel(text), 40)), headingText(heading, 80)].join(" > ");
      const shown = match.candidates.slice(0, MAX_LISTED_HEADINGS).map((heading) => `  line ${heading.line}: ${path(heading)}`);
      const more = match.candidates.length > MAX_LISTED_HEADINGS ? [`  (${match.candidates.length - MAX_LISTED_HEADINGS} more: use view "outline")`] : [];
      throw new ToolInputError(
        [`${match.candidates.length} headings match "${section}":`, ...shown, ...more, 'Give the path of one of them as section ("Parent > Heading"), or read by line number with offset and limit.'].join("\n"),
      );
    }
    const { heading } = match;
    const end = input.limit === undefined ? heading.endLine : Math.min(heading.endLine, heading.line + input.limit - 1);
    return { start: heading.line, end, section: { heading, end: heading.endLine } };
  }

  const start = input.offset ?? 1;
  if (start > lineCount) {
    throw new ToolInputError(`offset ${start} is past the end: the document has ${plural(lineCount, "line")}.`);
  }
  const end = input.limit === undefined ? lineCount : Math.min(lineCount, start + input.limit - 1);
  return { start, end };
}

/**
 * Takes lines from `range` until the output limit is reached. The text is exactly the text of those lines.
 * At least one line is returned. When that line alone costs more than the limit, only its start is returned
 * and `cutAt` is the number of characters that are shown.
 */
export function takeLines(lines: string[], range: Pick<Range, "start" | "end">, maxUnits: number): { text: string; end: number; cutAt?: number } {
  const taken: string[] = [];
  let cost = 0;
  let end = range.start - 1;
  for (let number = range.start; number <= range.end; number++) {
    const line = lines[number - 1] ?? "";
    const lineCost = textCost(line) + (taken.length > 0 ? 1 : 0);
    if (taken.length > 0 && cost + lineCost > maxUnits) {
      break;
    }
    taken.push(line);
    cost += lineCost;
    end = number;
  }
  if (taken.length === 1 && cost > maxUnits) {
    let shown = "";
    let shownCost = 0;
    for (const char of taken[0]!) {
      const charCost = unitCost(char.codePointAt(0)!);
      if (shownCost + charCost > maxUnits) {
        break;
      }
      shown += char;
      shownCost += charCost;
    }
    return { text: shown, end, cutAt: shown.length };
  }
  return { text: taken.join("\n"), end };
}

/** Rejects parameter combinations that do not apply, before any API call. */
function checkInput(input: Input, section: string | undefined): void {
  if (input.view === "outline") {
    const unsupported = [section ? "section" : "", input.offset !== undefined ? "offset" : "", input.limit !== undefined ? "limit" : "", input.include_images ? "include_images" : ""].filter(Boolean);
    if (unsupported.length > 0) {
      throw new ToolInputError(`view "outline" shows the headings only and does not accept: ${unsupported.join(", ")}. Remove them, or remove view.`);
    }
  }
  if (section && input.offset !== undefined) {
    throw new ToolInputError("section cannot be combined with offset. Give one of them. limit can be combined with section.");
  }
}

function rangeNotes(range: Range, taken: { end: number; cutAt?: number }, lineCount: number): string[] {
  const notes: string[] = [];
  const whole = range.start === 1 && taken.end === lineCount && taken.cutAt === undefined;
  if (!whole) {
    const section = range.section ? ` (section "${headingText(range.section.heading, 80)}")` : "";
    notes.push(`Lines ${range.start}-${taken.end} of ${lineCount}${section}.`);
  }
  if (taken.cutAt !== undefined) {
    notes.push(`Line ${taken.end} is longer than the output limit: only its first ${taken.cutAt} characters are shown.`);
  } else if (taken.end < range.end) {
    notes.push("Stopped at the output limit.");
  }
  const scopeEnd = range.section ? range.section.end : lineCount;
  if (taken.end < scopeEnd) {
    notes.push(
      range.section
        ? `The section ends at line ${scopeEnd}. Continue it with offset=${taken.end + 1} and limit=${scopeEnd - taken.end} (without section).`
        : `Continue with offset=${taken.end + 1}.`,
    );
  }
  return notes;
}

async function read(input: Input, context: ToolContext): Promise<CallToolResult> {
  const section = input.section?.trim() || undefined;
  checkInput(input, section);

  const document = await context.workspace.resolveDocument(input.document);
  const text = document.text ?? "";
  const lines = splitLines(text);
  const headings = parseHeadings(lines);
  const location = () => context.workspace.breadcrumb(document).catch(() => undefined);

  if (input.view === "outline") {
    const header = headerLines(document, await location(), lines.length, text.length);
    return { content: [{ type: "text", text: [...header, "", outlineText(headings, lines)].join("\n") }] };
  }
  if (lines.length === 0) {
    const header = headerLines(document, await location(), 0, text.length);
    return { content: [{ type: "text", text: [...header, "", "The document is empty."].join("\n") }] };
  }

  // Select first: a wrong section or offset fails without the location lookups.
  const range = selectRange(input, section, headings, lines.length);
  const taken = takeLines(lines, range, MAX_UNITS);
  const header = headerLines(document, await location(), lines.length, text.length);
  const notes = rangeNotes(range, taken, lines.length);

  const content: CallToolResult["content"] = [];
  if (input.include_images) {
    const loaded = await loadImages(taken.text, range.start, context);
    if (loaded.images.length > 0) {
      notes.push(`${plural(loaded.images.length, "image")} of these lines ${loaded.images.length === 1 ? "follows" : "follow"} after the text, each with its line number.`);
    }
    notes.push(...loaded.notes);
    for (const image of loaded.images) {
      content.push({ type: "text", text: `Image at ${imageLabel(image)}:` }, { type: "image", data: image.data, mimeType: image.mimeType });
    }
  }

  // The first "---" line separates what the tool says from the text of the document, which starts on the next line.
  content.unshift({ type: "text", text: `${[...header, ...notes, "---"].join("\n")}\n${taken.text}` });
  return { content };
}

export const registerReadDocument: ToolRegistrar = (server, context) => {
  server.registerTool(
    "read_document",
    {
      title: "Read document",
      description:
        "Reads one document as markdown: all of it, one section, or a range of lines. Also returns the revision number, which edit_document needs. " +
        'For a long document, call it with view "outline" first and then read the section that you need. ' +
        "The result starts with a header; the document text is everything after the first line that is ---.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema,
    },
    guarded((input: Input) => read(input, context)),
  );
};
