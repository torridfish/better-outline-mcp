import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { blockDiff, diffLines, unifiedDiff } from "../outline/diff.js";
import { OutlineApiError } from "../outline/client.js";
import { codeLines, splitLines } from "../outline/markdown.js";
import type { OutlineDocument } from "../outline/types.js";
import { shortId } from "../outline/workspace.js";
import { displayTitle, OUTPUT_UNITS, plural, textCost } from "./format.js";
import { resolveMentions, type MentionCache } from "./mentions.js";
import { guarded, ToolInputError } from "./result.js";
import type { ToolContext, ToolRegistrar } from "./types.js";

export const MAX_EDITS = 20;
/** Upper limit for the replacements of one edit with replace_all. */
export const MAX_REPLACEMENTS = 50;

const editSchema = z.object({
  old_text: z.string().min(1).describe("Exact text of the document to replace, copied from read_document. It must occur once, unless replace_all is true."),
  new_text: z.string().describe("The text that replaces old_text. An empty string deletes it."),
  replace_all: z.boolean().optional().describe("Replace every occurrence of old_text. Default false."),
});

const inputSchema = z.object({
  document: z.string().describe("The document: its id in [brackets] from another tool, or its URL."),
  expected_revision: z.coerce
    .number()
    .int()
    .min(0)
    .describe("The revision number that read_document or search_documents showed (rev N). The edit is refused when the document has changed since then."),
  edits: z
    .array(editSchema)
    .max(MAX_EDITS)
    .optional()
    .describe(`Text replacements, applied in order, at most ${MAX_EDITS}. Each later edit sees the result of the earlier ones. Unchanged parts keep their formatting and comments.`),
  append: z.string().optional().describe("Markdown to add at the end of the document, as new blocks. Use instead of edits."),
  prepend: z.string().optional().describe("Markdown to add at the start of the document, as new blocks. Use instead of edits."),
  replace_content: z
    .string()
    .optional()
    .describe("Markdown that replaces the whole content. Use only to rewrite most of the document: it removes inline comments and formatting that markdown cannot hold. Use instead of edits."),
  title: z.string().optional().describe("A new title. Can be given alone or with a content change."),
  dry_run: z.boolean().optional().describe("Check the change and show its diff without saving it. Default false."),
});

type Input = z.infer<typeof inputSchema>;
type Edit = z.infer<typeof editSchema>;

/** All start positions of `needle` in `text`, without overlaps. */
export function occurrences(text: string, needle: string): number[] {
  const found: number[] = [];
  for (let index = text.indexOf(needle); index >= 0; index = text.indexOf(needle, index + needle.length)) {
    found.push(index);
  }
  return found;
}

/** 1-based line number of a character position. */
function lineOf(text: string, position: number): number {
  let line = 1;
  for (let index = text.indexOf("\n"); index >= 0 && index < position; index = text.indexOf("\n", index + 1)) {
    line++;
  }
  return line;
}

const isSpace = (char: string | undefined) => char === " " || char === "\t";

/**
 * The text around `[start, end)` that Outline's patch mode should be given, as a range of `text`.
 *
 * Outline replaces the first occurrence of the text that it is given, and edits only the top-level blocks
 * that the text touches; a text over two or more blocks makes Outline parse those blocks again, which drops
 * their inline comments. So the range:
 * - starts where its first occurrence starts (it is the first occurrence of itself);
 * - grows inside the block of the occurrence (between blank lines) first, and crosses a block only when the
 *   whole block occurs earlier in the document;
 * - does not start or end with a space or tab where the line goes on, because Outline trims the spaces at the
 *   edges of a replacement and would delete them.
 */
export function uniqueContext(text: string, start: number, end: number): { from: number; to: number; crossesBlocks: boolean } {
  const isFirst = (from: number, to: number) => text.indexOf(text.slice(from, to)) === from;
  let from = start;
  let to = end;
  const previousBreak = text.lastIndexOf("\n\n", start - 1);
  const blockStart = previousBreak < 0 ? 0 : Math.min(start, previousBreak + 2);
  // A blank line that starts at the last character of the occurrence also ends its block.
  const nextBreak = text.indexOf("\n\n", end > start && text[end - 1] === "\n" ? end - 1 : end);
  const blockEnd = nextBreak < 0 ? text.length : Math.max(end, nextBreak);

  if (!isFirst(from, to)) {
    let found = false;
    // 1. Grow to the right inside the block.
    for (let t = to + 1; t <= blockEnd && !found; t++) {
      if (isFirst(from, t)) {
        to = t;
        found = true;
      }
    }
    // 2. Grow to the left inside the block.
    for (let f = from - 1; f >= blockStart && !found; f--) {
      if (isFirst(f, to)) {
        from = f;
        found = true;
      }
    }
    // 3. The whole block.
    if (!found && isFirst(blockStart, blockEnd)) {
      from = blockStart;
      to = blockEnd;
      found = true;
    }
    // 4. The same block text occurs earlier: the range must reach into neighbor blocks. A longer range that is
    //    the first occurrence stays the first occurrence when it grows, so the smallest growth to each side is
    //    found with doubling steps and a binary search. The side that adds less text wins.
    if (!found) {
      const left = smallestGrowth((step) => isFirst(blockStart - step, blockEnd), blockStart);
      const right = smallestGrowth((step) => isFirst(blockStart, blockEnd + step), text.length - blockEnd);
      if (right !== undefined && (left === undefined || right < left)) {
        from = blockStart;
        to = blockEnd + right;
      } else {
        // Growing to the start of the text always works: nothing occurs before position 0.
        from = blockStart - (left ?? blockStart);
        to = blockEnd;
      }
    }
  }

  // Widening keeps the range the first occurrence of itself: an earlier occurrence of the longer text would
  // contain an earlier occurrence of the shorter one.
  while (isSpace(text[from]) && from > 0 && text[from - 1] !== "\n") {
    from--;
  }
  while (isSpace(text[to - 1]) && to < text.length && text[to] !== "\n") {
    to++;
  }
  return { from, to, crossesBlocks: from < blockStart || to > blockEnd };
}

/** The smallest step in [1, max] for which `works` is true, when `works` stays true for larger steps. */
function smallestGrowth(works: (step: number) => boolean, max: number): number | undefined {
  if (max < 1 || !works(max)) {
    return undefined;
  }
  let high = 1;
  while (high < max && !works(high)) {
    high = Math.min(max, high * 2);
  }
  let low = Math.floor(high / 2);
  // works(low) is false (or low is 0), works(high) is true.
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (works(middle)) {
      high = middle;
    } else {
      low = middle;
    }
  }
  return high;
}

/** One call of Outline's patch mode: replace the first occurrence of findText with text. */
interface Patch {
  findText: string;
  text: string;
  /** The text reaches into a neighbor block, which Outline then parses again. */
  crossesBlocks?: boolean;
}

function patchAt(text: string, start: number, oldText: string, newText: string): Patch {
  const end = start + oldText.length;
  const { from, to, crossesBlocks } = uniqueContext(text, start, end);
  return { findText: text.slice(from, to), text: text.slice(from, start) + newText + text.slice(end, to), ...(crossesBlocks ? { crossesBlocks } : {}) };
}

/**
 * Applies the edits to a local copy of the text, and turns each replacement into one patch.
 * Nothing is saved. This finds every missing or ambiguous old_text before the first write.
 */
export function planEdits(original: string, edits: Edit[]): { result: string; patches: Patch[] } {
  let text = original;
  const patches: Patch[] = [];
  edits.forEach((edit, index) => {
    const label = `Edit ${index + 1}`;
    const found = occurrences(text, edit.old_text);
    if (found.length === 0) {
      const hint = index > 0 ? " Earlier edits of this call have already changed the text." : "";
      const trimmed = edit.old_text.trim();
      const nearly = trimmed !== edit.old_text && text.includes(trimmed) ? " The text occurs when its leading and trailing whitespace is removed." : "";
      throw new ToolInputError(`${label}: old_text was not found in the document.${hint}${nearly} Copy it exactly from read_document (the text after the --- line), including spaces and markdown marks.`);
    }
    if (found.length > 1 && !edit.replace_all) {
      const lines = found.slice(0, 10).map((position) => lineOf(text, position));
      throw new ToolInputError(
        `${label}: old_text occurs ${found.length} times (lines ${lines.join(", ")}${found.length > 10 ? ", …" : ""}). Add more of the text around it so that it occurs once, or set replace_all to true.`,
      );
    }
    if (found.length > MAX_REPLACEMENTS) {
      throw new ToolInputError(`${label}: old_text occurs ${found.length} times; one edit replaces at most ${MAX_REPLACEMENTS}. Split it into edits with more specific old_text.`);
    }
    if (edit.old_text === edit.new_text) {
      throw new ToolInputError(`${label}: new_text is the same as old_text. Remove this edit.`);
    }
    let shift = 0;
    for (const position of found) {
      const start = position + shift;
      patches.push(patchAt(text, start, edit.old_text, edit.new_text));
      text = text.slice(0, start) + edit.new_text + text.slice(start + edit.old_text.length);
      shift += edit.new_text.length - edit.old_text.length;
    }
  });
  return { result: text, patches };
}

function summaryDiff(before: string, after: string): string {
  const oldLines = splitLines(before);
  const newLines = splitLines(after);
  const diff = unifiedDiff(diffLines(oldLines, newLines) ?? blockDiff(oldLines, newLines), 1);
  if (diff === "") {
    return "(no change to the text)";
  }
  const kept: string[] = [];
  let cost = 0;
  for (const line of diff.split("\n")) {
    cost += textCost(line) + 1;
    if (kept.length > 0 && cost > OUTPUT_UNITS / 4) {
      kept.push("(the diff is longer: use read_document to see the result)");
      break;
    }
    kept.push(line);
  }
  return kept.join("\n");
}

/** Text for comparing the saved result with the plan: Outline adds an id to each mention link and trims the end. */
function comparable(text: string): string {
  return text.replace(/mention:\/\/[0-9a-f-]{36}\/(\w+)\//g, "mention://$1/").trimEnd();
}

type Mode = "edits" | "append" | "prepend" | "replace_content" | "title";

function checkInput(input: Input): Mode {
  if (input.title !== undefined && input.title.trim() === "") {
    throw new ToolInputError("title must not be empty.");
  }
  for (const name of ["append", "prepend"] as const) {
    if (input[name] !== undefined && input[name]!.trim() === "") {
      throw new ToolInputError(`${name} must not be empty.`);
    }
  }
  const modes = (["edits", "append", "prepend", "replace_content"] as const).filter((name) => (name === "edits" ? (input.edits?.length ?? 0) > 0 : input[name] !== undefined));
  if (modes.length > 1) {
    throw new ToolInputError(`Give only one of edits, append, prepend and replace_content. This call gives: ${modes.join(", ")}.`);
  }
  if (modes.length === 0) {
    if (input.title === undefined) {
      throw new ToolInputError("Nothing to change. Give edits, append, prepend, replace_content or title.");
    }
    return "title";
  }
  return modes[0]!;
}

const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})/;

/** Whether a position of the text is inside a fenced code block. A fence line itself does not count: text can be added before it. */
function inCodeAt(text: string, position: number): boolean {
  const lines = splitLines(text);
  const index = lineOf(text, position) - 1;
  return codeLines(lines)[index] === true && !FENCE_LINE.test(lines[index] ?? "");
}

class Stopped extends Error {}

async function edit(input: Input, context: ToolContext): Promise<{ text: string; isError?: boolean }> {
  const mode = checkInput(input);
  const { client, workspace } = context;
  const document = await workspace.resolveDocument(input.document);
  const name = `[${shortId(document)}] ${displayTitle(document.title)}`;
  if (document.revision !== input.expected_revision) {
    throw new ToolInputError(
      `${name} has changed: it is at rev ${document.revision}, and the edit expected rev ${input.expected_revision}. Read it again with read_document (read_history shows what changed), then repeat the edit with the new revision.`,
    );
  }
  if (document.deletedAt) {
    throw new ToolInputError(`${name} is in the trash. Restore it before you edit it.`);
  }
  if (document.archivedAt) {
    throw new ToolInputError(`${name} is archived. Restore it before you edit it.`);
  }
  if (mode === "title" && input.title === document.title) {
    return { text: `${name} already has this title. Nothing was saved.` };
  }
  const before = document.text ?? "";

  // Mentions written as @[Name] become mention links, except in new text that goes into a code block.
  const cache: MentionCache = new Map();
  // The text before each edit comes from the plain result of the earlier edits.
  const edits: Edit[] = [];
  let planned_text = before;
  for (const item of input.edits ?? []) {
    const positions = occurrences(planned_text, item.old_text);
    const inCode = positions.length > 0 && positions.every((position) => inCodeAt(planned_text, position));
    const resolved = { ...item, new_text: await resolveMentions(item.new_text, context, cache, inCode) };
    edits.push(resolved);
    planned_text = item.replace_all ? planned_text.split(item.old_text).join(resolved.new_text) : planned_text.replace(item.old_text, () => resolved.new_text);
  }
  const content = mode === "append" || mode === "prepend" || mode === "replace_content" ? await resolveMentions(input[mode]!, context, cache) : undefined;

  let expected: string;
  let planned = 0;
  switch (mode) {
    case "edits": {
      const plan = planEdits(before, edits);
      expected = plan.result;
      planned = plan.patches.length;
      break;
    }
    case "append":
      expected = before.trim() === "" ? content!.trim() : `${before.replace(/\s+$/, "")}\n\n${content!.replace(/^\s*\n/, "").trimEnd()}`;
      break;
    case "prepend":
      expected = before.trim() === "" ? content!.trim() : `${content!.replace(/\s+$/, "")}\n\n${before}`;
      break;
    case "replace_content":
      expected = content!;
      break;
    case "title":
      expected = before;
      break;
  }
  const titleChange = input.title !== undefined && input.title !== document.title ? `Title: "${displayTitle(document.title)}" → "${displayTitle(input.title)}".` : "";

  if (input.dry_run) {
    return { text: [`Dry run for ${name} at rev ${document.revision}: nothing was saved.`, titleChange, "Expected diff (Outline can format the saved markdown a little differently):", summaryDiff(before, expected)].filter(Boolean).join("\n") };
  }

  // Each call names the revision that it expects, so a change by someone else in between stops the edit.
  let revision = document.revision;
  let current: OutlineDocument = document;
  let titleSaved = false;
  const update = async (body: Record<string, unknown>) => {
    const withTitle = !titleSaved && input.title !== undefined ? { title: input.title } : {};
    current = (await client.post<OutlineDocument>("documents.update", { id: document.id, lastRevision: revision, ...body, ...withTitle })).data;
    revision = current.revision;
    titleSaved = true;
  };
  let applied = 0;
  let editIndex = 0;
  /** Lines of replacements whose patch reached into a neighbor block. */
  const crossed: number[] = [];

  try {
    if (mode === "edits") {
      for (const [index, item] of edits.entries()) {
        editIndex = index;
        // Each replacement is found again in the text that Outline saved last: Outline can format the saved
        // markdown a little differently from the plain replacement, so positions from the plan can be wrong.
        let text = current.text ?? "";
        const found = occurrences(text, item.old_text);
        if (found.length === 0 || (found.length > 1 && !item.replace_all)) {
          throw new Stopped(`edit ${index + 1} no longer matches the saved text: old_text ${found.length === 0 ? "was not found" : `occurs ${found.length} times`}.`);
        }
        // Replace from the last occurrence to the first, each time in the text that Outline saved last. Text that a
        // replacement adds (also an old_text inside new_text) lies after the occurrences that are left, so these stay
        // the first `left` ones, as long as Outline does not change the text before the replaced occurrence. Outline
        // can (for example when a replacement splits a markdown mark of the same paragraph), so each count is checked.
        if (found.length > MAX_REPLACEMENTS) {
          throw new Stopped(`edit ${index + 1} now matches ${found.length} times in the saved text; one edit replaces at most ${MAX_REPLACEMENTS}.`);
        }
        let left = item.replace_all ? found.length : 1;
        while (left > 0) {
          const now = occurrences(text, item.old_text);
          if (now.length < left) {
            throw new Stopped(`edit ${index + 1} no longer matches the saved text: ${plural(left, "occurrence")} of old_text should be left, but ${now.length} ${now.length === 1 ? "is" : "are"}.`);
          }
          const position = now[left - 1]!;
          const { crossesBlocks, ...patch } = patchAt(text, position, item.old_text, item.new_text);
          await update({ editMode: "patch", ...patch });
          if (crossesBlocks) {
            crossed.push(lineOf(text, position));
          }
          applied++;
          left--;
          if ((current.text ?? "") === text) {
            // Outline formatted the replacement back into the old text, for example "- " into "* ".
            throw new Stopped(`Outline saved edit ${index + 1} unchanged: it writes the new text in the same form as old_text.`);
          }
          text = current.text ?? "";
        }
      }
    } else if (mode === "title") {
      await update({});
    } else {
      // Outline joins appended text to a last paragraph unless the text starts with a newline, and prepended text
      // to a first paragraph unless it ends with one. The parameters promise new blocks, so add the newlines.
      const text = mode === "append" ? `\n\n${content!.replace(/^\n+/, "")}` : mode === "prepend" ? `${content!.replace(/\n+$/, "")}\n\n` : content;
      await update({ editMode: mode === "replace_content" ? "replace" : mode, text });
      applied = 1;
    }
  } catch (error) {
    if (applied === 0) {
      if (error instanceof Stopped) {
        throw new ToolInputError(`${name}: ${error.message} Nothing was saved. Read it again and repeat the edit.`);
      }
      if (error instanceof OutlineApiError && error.status === 409) {
        throw new ToolInputError(`${name} changed while the edit was saved. Nothing was saved. Read it again and repeat the edit.`);
      }
      throw error;
    }
    const cause =
      error instanceof Stopped
        ? error.message
        : `Outline refused a replacement of edit ${editIndex + 1} (${error instanceof OutlineApiError ? error.message : error instanceof Error ? error.message : String(error)}).`;
    return {
      isError: true,
      text: [
        `${name}: the edit stopped after ${applied} of about ${plural(planned, "replacement")}. ${cause}`,
        `The document is now at rev ${revision}.${titleSaved && titleChange ? ` ${titleChange}` : ""} The saved part of the change:`,
        summaryDiff(before, current.text ?? ""),
        "Read the document again before you continue.",
      ].join("\n"),
    };
  }

  const after = current.text ?? "";
  const lines = [`Saved ${name}: rev ${document.revision} → ${revision}.${mode === "edits" ? ` ${plural(applied, "replacement")}.` : ""}`];
  if (titleChange) {
    lines.push(titleChange);
  }
  if (crossed.length > 0) {
    lines.push(
      `The block at line ${[...new Set(crossed)].sort((a, b) => a - b).join(", ")} has the same text as an earlier block, so the change also reached into a neighbor block, which Outline rewrote: inline comments in that block can be lost.`,
    );
  }
  if (mode !== "title") {
    if (comparable(after) !== comparable(expected)) {
      lines.push("Outline saved the markdown with small format changes. The text now differs from the plain result of the edits: read it again before an exact edit of the changed part.");
    }
    lines.push(summaryDiff(before, after));
  }
  return { text: lines.join("\n") };
}

export const registerEditDocument: ToolRegistrar = (server, context) => {
  server.registerTool(
    "edit_document",
    {
      title: "Edit document",
      description:
        "Changes the content or title of an existing document. Prefer edits (exact text replacements): they keep the formatting and comments of the rest of the document. " +
        "Needs expected_revision from read_document, so that a change by someone else is not overwritten. Write @[Display Name] to mention a user. Returns the diff of the saved change.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema,
    },
    guarded(async (input: Input): Promise<CallToolResult> => {
      const result = await edit(input, context);
      return { content: [{ type: "text", text: result.text }], ...(result.isError ? { isError: true } : {}) };
    }),
  );
};
