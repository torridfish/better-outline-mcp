import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { findSection, parseHeadings, splitLines, type Heading } from "../outline/markdown.js";
import type { OutlineDocument } from "../outline/types.js";
import { shortId } from "../outline/workspace.js";
import { displayTitle, documentStatus, isoDate, plural, truncate } from "./format.js";
import { loadImages, type LoadedImage } from "./images.js";
import { guarded, ToolInputError } from "./result.js";
import type { ToolContext, ToolRegistrar } from "./types.js";

/** Upper limit for the document text in one result, in characters. */
export const MAX_CHARS = 40_000;
/** Upper limit for the number of headings in an outline. */
export const MAX_OUTLINE_HEADINGS = 400;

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
  const facts = [
    ...(location ? [`in: ${location}`] : []),
    `rev ${document.revision}`,
    `updated ${isoDate(document.updatedAt)}${document.updatedBy?.name ? ` by ${document.updatedBy.name}` : ""}`,
    `${plural(lineCount, "line")}, ${charCount} characters`,
    ...(status === "published" ? [] : [status]),
  ];
  return [`[${shortId(document)}] ${displayTitle(document.title)}`, facts.join(" | ")];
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
    rows.push(`${String(heading.line).padStart(width)}  ${indent}${"#".repeat(heading.level)} ${truncate(heading.text.replace(/\s+/g, " "), 120)} (${plural(size, "line")})`);
  }
  if (headings.length > MAX_OUTLINE_HEADINGS) {
    rows.push(`(${headings.length - MAX_OUTLINE_HEADINGS} more headings are not shown. Read the rest with offset and limit.)`);
  }
  return ["Line numbers and headings. A size includes subsections.", ...rows].join("\n");
}

interface Range {
  /** 1-based, inclusive. */
  start: number;
  end: number;
  /** What the range is, for the note above the text. */
  label?: string;
}

function selectRange(input: Input, headings: Heading[], lineCount: number): Range {
  const section = input.section?.trim();
  if (section) {
    if (input.offset !== undefined) {
      throw new ToolInputError("section cannot be combined with offset. Give one of them. limit can be combined with section.");
    }
    const match = findSection(headings, section);
    if (match.kind === "none") {
      const known = headings.slice(0, 40).map((heading) => `  ${heading.line}  ${"#".repeat(heading.level)} ${truncate(heading.text, 80)}`);
      throw new ToolInputError(
        headings.length === 0
          ? `The document has no headings, so no section "${section}". Read it with offset and limit.`
          : [`No heading matches "${section}". Headings of this document (line number, heading):`, ...known, ...(headings.length > 40 ? [`  (${headings.length - 40} more: use view "outline")`] : [])].join("\n"),
      );
    }
    if (match.kind === "ambiguous") {
      const candidates = match.candidates.map((heading) => `  line ${heading.line}: ${[...heading.ancestors, heading.text].join(" > ")}`);
      throw new ToolInputError(
        [`${match.candidates.length} headings match "${section}":`, ...candidates, 'Give the path of one of them as section ("Parent > Heading"), or read by line number with offset and limit.'].join("\n"),
      );
    }
    const end = input.limit === undefined ? match.heading.endLine : Math.min(match.heading.endLine, match.heading.line + input.limit - 1);
    return { start: match.heading.line, end, label: `section "${truncate(match.heading.text, 80)}"` };
  }

  const start = input.offset ?? 1;
  if (start > lineCount && lineCount > 0) {
    throw new ToolInputError(`offset ${start} is past the end: the document has ${plural(lineCount, "line")}.`);
  }
  const end = input.limit === undefined ? lineCount : Math.min(lineCount, start + input.limit - 1);
  return { start, end };
}

/**
 * Takes lines from `range` until the output limit is reached.
 * At least one line is returned, also when that line alone is longer than the limit: it is then cut.
 */
export function takeLines(lines: string[], range: Range, maxChars: number): { text: string; end: number; cutLine: boolean } {
  const taken: string[] = [];
  let size = 0;
  let end = range.start - 1;
  for (let number = range.start; number <= range.end; number++) {
    const line = lines[number - 1] ?? "";
    if (taken.length > 0 && size + line.length + 1 > maxChars) {
      break;
    }
    taken.push(line);
    size += line.length + 1;
    end = number;
  }
  if (taken.length === 1 && taken[0]!.length > maxChars) {
    return { text: truncate(taken[0]!, maxChars), end, cutLine: true };
  }
  return { text: taken.join("\n"), end, cutLine: false };
}

function imageNote(images: LoadedImage[], skipped: string[]): string[] {
  const notes: string[] = [];
  if (images.length > 0) {
    notes.push(`${plural(images.length, "image")} of the lines above ${images.length === 1 ? "follows" : "follow"}, in the order of the text.`);
  }
  notes.push(...skipped);
  return notes;
}

async function read(input: Input, context: ToolContext): Promise<CallToolResult> {
  const document = await context.workspace.resolveDocument(input.document);
  const text = document.text ?? "";
  const lines = splitLines(text);
  const headings = parseHeadings(lines);
  const location = await context.workspace.breadcrumb(document).catch(() => undefined);
  const header = headerLines(document, location, lines.length, text.length);

  if (input.view === "outline") {
    const unsupported = (["section", "offset", "limit", "include_images"] as const).filter((name) => input[name] !== undefined && input[name] !== false && input[name] !== "");
    if (unsupported.length > 0) {
      throw new ToolInputError(`view "outline" shows the headings only and does not accept: ${unsupported.join(", ")}. Remove them, or remove view.`);
    }
    return { content: [{ type: "text", text: [...header, "", outlineText(headings, lines)].join("\n") }] };
  }

  if (lines.length === 0) {
    return { content: [{ type: "text", text: [...header, "", "The document is empty."].join("\n") }] };
  }

  const range = selectRange(input, headings, lines.length);
  const taken = takeLines(lines, range, MAX_CHARS);

  const whole = range.start === 1 && taken.end === lines.length && !taken.cutLine;
  const notes: string[] = [];
  if (!whole) {
    notes.push(`Lines ${range.start}-${taken.end} of ${lines.length}${range.label ? ` (${range.label})` : ""}.`);
  }
  if (taken.cutLine) {
    notes.push(`Line ${taken.end} is longer than the output limit of ${MAX_CHARS} characters and was cut.`);
  } else if (taken.end < range.end) {
    notes.push(`Stopped at the output limit. Continue with offset=${taken.end + 1}${range.label ? " (without section)" : ""}.`);
  } else if (!range.label && taken.end < lines.length) {
    notes.push(`Continue with offset=${taken.end + 1}.`);
  }

  const content: CallToolResult["content"] = [];
  let imageNotes: string[] = [];
  if (input.include_images) {
    const loaded = await loadImages(taken.text, context);
    imageNotes = imageNote(loaded.images, loaded.notes);
    for (const image of loaded.images) {
      content.push({ type: "image", data: image.data, mimeType: image.mimeType });
    }
  }

  // "---" separates what the tool says from the text of the document, which starts on the next line.
  const head = [...header, ...notes, ...imageNotes, "---"].join("\n");
  content.unshift({ type: "text", text: `${head}\n${taken.text}` });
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
        "The result starts with a header; the document text is everything after the line ---.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema,
    },
    guarded((input: Input) => read(input, context)),
  );
};
