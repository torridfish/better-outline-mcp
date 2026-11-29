import { z } from "zod";
import { diffLines, blockDiff, unifiedDiff } from "../outline/diff.js";
import { OutlineApiError } from "../outline/client.js";
import { splitLines } from "../outline/markdown.js";
import type { OutlineDocument } from "../outline/types.js";
import { shortId } from "../outline/workspace.js";
import { displayTitle, OUTPUT_UNITS, plural, textCost, truncate } from "./format.js";
import { resolveMentions } from "./mentions.js";
import { guarded, ok, ToolInputError } from "./result.js";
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

/**
 * The shortest text around `[start, end)` whose first occurrence in `text` begins where the context begins.
 * Outline replaces the first occurrence of the text that it is given, so a replacement that is not
 * the first occurrence needs context that makes it the first.
 */
export function uniqueContext(text: string, start: number, end: number): { from: number; to: number } {
  let from = start;
  let to = end;
  while (text.indexOf(text.slice(from, to)) !== from) {
    if (from > 0) {
      from--;
    }
    if (to < text.length) {
      to++;
    }
  }
  return { from, to };
}

/** One call of Outline's patch mode: replace the first occurrence of findText with text. */
interface Patch {
  findText: string;
  text: string;
}

/**
 * Applies the edits to a local copy of the text and turns each replacement into one patch.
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
    // Replace from the first occurrence to the last. Positions after a replacement move by the change in length.
    let shift = 0;
    for (const position of found) {
      const start = position + shift;
      const end = start + edit.old_text.length;
      const { from, to } = uniqueContext(text, start, end);
      patches.push({ findText: text.slice(from, to), text: text.slice(from, start) + edit.new_text + text.slice(end, to) });
      text = text.slice(0, start) + edit.new_text + text.slice(end);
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

function checkInput(input: Input): "edits" | "append" | "prepend" | "replace_content" | "title" {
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
  if (input.title !== undefined && input.title.trim() === "") {
    throw new ToolInputError("title must not be empty.");
  }
  return modes[0]!;
}

async function edit(input: Input, context: ToolContext): Promise<string> {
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
  const before = document.text ?? "";

  // Mentions written as @[Name] become mention links. Done before the plan, so that the diff shows the result.
  const edits = await Promise.all((input.edits ?? []).map(async (item) => ({ ...item, new_text: await resolveMentions(item.new_text, context) })));
  const content = mode === "append" || mode === "prepend" || mode === "replace_content" ? await resolveMentions(input[mode]!, context) : undefined;

  let expected: string;
  let patches: Patch[] = [];
  switch (mode) {
    case "edits":
      ({ result: expected, patches } = planEdits(before, edits));
      break;
    case "append":
      expected = before === "" ? content! : `${before.replace(/\n*$/, "")}\n\n${content}`;
      break;
    case "prepend":
      expected = before === "" ? content! : `${content!.replace(/\n*$/, "")}\n\n${before}`;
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
    return [`Dry run for ${name} at rev ${document.revision}: nothing was saved.`, titleChange, "Expected diff (Outline can format the saved markdown a little differently):", summaryDiff(before, expected)].filter(Boolean).join("\n");
  }

  // Each call names the revision that it expects, so a change by someone else in between stops the edit.
  let revision = document.revision;
  let current: OutlineDocument = document;
  const update = async (body: Record<string, unknown>) => {
    current = (await client.post<OutlineDocument>("documents.update", { id: document.id, lastRevision: revision, ...body })).data;
    revision = current.revision;
  };
  let applied = 0;
  let planned = patches.length;
  const stopped = (cause: string) =>
    [
      `${name}: the edit stopped after ${applied} of ${plural(planned, "replacement")}: ${cause}`,
      `The document is now at rev ${revision}. The saved part of the change:`,
      summaryDiff(before, current.text ?? ""),
      "Read the document again before you continue.",
    ].join("\n");
  try {
    if (mode === "edits") {
      // Each edit is planned again on the text that Outline saved, because Outline can format the saved markdown
      // a little differently from the plain replacement.
      for (const [index, item] of edits.entries()) {
        let step: Patch[];
        try {
          step = planEdits(current.text ?? "", [item]).patches;
        } catch (error) {
          if (applied === 0) {
            throw error;
          }
          return stopped(`edit ${index + 1} no longer matches the saved text (${error instanceof Error ? error.message.replace(/^Edit 1: /, "") : String(error)})`);
        }
        for (const patch of step) {
          await update({ editMode: "patch", findText: patch.findText, text: patch.text, ...(applied === 0 && input.title !== undefined ? { title: input.title } : {}) });
          applied++;
        }
      }
      planned = applied;
    } else if (mode === "title") {
      await update({ title: input.title });
    } else {
      // Outline joins appended text to a last paragraph unless the text starts with a newline, and prepended text
      // to a first paragraph unless it ends with one. The parameters promise a new block, so add the newlines.
      const text = mode === "append" ? `\n\n${content!.replace(/^\n+/, "")}` : mode === "prepend" ? `${content!.replace(/\n+$/, "")}\n\n` : content;
      await update({ editMode: mode === "replace_content" ? "replace" : mode, text, ...(input.title !== undefined ? { title: input.title } : {}) });
      applied = 1;
    }
  } catch (error) {
    if (applied === 0) {
      if (error instanceof OutlineApiError && error.status === 409) {
        throw new ToolInputError(`${name} changed while the edit was saved. Nothing was saved. Read it again and repeat the edit.`);
      }
      throw error;
    }
    return stopped(`Outline refused the next replacement (${error instanceof OutlineApiError ? error.message : error instanceof Error ? error.message : String(error)}).`);
  }

  const after = current.text ?? "";
  const lines = [`Saved ${name}: rev ${document.revision} → ${revision}.${mode === "edits" ? ` ${plural(patches.length, "replacement")}.` : ""}`];
  if (titleChange) {
    lines.push(titleChange);
  }
  if (mode !== "title") {
    if (after !== expected) {
      lines.push("Outline saved the markdown with small format changes. The text now differs from the plain result of the edits: read it again before an exact edit of the changed part.");
    }
    lines.push(summaryDiff(before, after));
  }
  return lines.join("\n");
}

export const registerEditDocument: ToolRegistrar = (server, context) => {
  server.registerTool(
    "edit_document",
    {
      title: "Edit document",
      description:
        "Changes the content or title of an existing document. Prefer edits (exact text replacements): they keep the formatting and comments of the rest of the document. " +
        "Needs expected_revision from read_document, so that a change by someone else is not overwritten. Write @[Display Name] to mention a user. Returns the diff of the saved change.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema,
    },
    guarded(async (input: Input) => ok(await edit(input, context))),
  );
};
