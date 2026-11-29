import { z } from "zod";
import { diffLines, unifiedDiff } from "../outline/diff.js";
import { isUuid } from "../outline/ids.js";
import { splitLines } from "../outline/markdown.js";
import type { OutlineDocument, OutlineUserRef } from "../outline/types.js";
import { shortId } from "../outline/workspace.js";
import { displayTitle, plural, truncate } from "./format.js";
import { guarded, ok, ToolInputError } from "./result.js";
import type { ToolContext, ToolRegistrar } from "./types.js";

/** Upper limit for the diff in one result, in characters. */
export const MAX_DIFF_CHARS = 30_000;
/** Upper limit for the number of revisions that are read to find a starting point. */
const MAX_REVISIONS = 500;

export interface OutlineRevision {
  id: string;
  documentId: string;
  title: string;
  name?: string | null;
  createdAt: string;
  createdBy?: OutlineUserRef | null;
  createdById?: string;
  /** Markdown with the title as a level 1 heading. Only `revisions.info` returns it. */
  text?: string;
}

const inputSchema = z.object({
  document: z.string().describe("The document: its id in [brackets] from another tool, or its URL."),
  since: z
    .string()
    .optional()
    .describe(
      'Show the changes from this point to the current document as a diff. One of: a revision id from an earlier result, an ISO 8601 date or date-time with offset ("2026-11-28", "2026-11-28T09:00:00+08:00"), or "my_last_edit" (the changes that others made after the last edit of the user). Omit to list the revisions.',
    ),
  until: z.string().optional().describe("End the diff at this revision id instead of the current document. Needs since."),
  limit: z.coerce.number().int().min(1).max(100).optional().describe("Without since: the maximum number of revisions to list. Default 20."),
});

type Input = z.infer<typeof inputSchema>;

/** "2026-11-29 04:37 UTC" */
function timestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "?" : `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function revisionLine(revision: OutlineRevision): string {
  const name = revision.name ? ` | named "${truncate(revision.name, 60)}"` : "";
  return `${revision.id} | ${timestamp(revision.createdAt)} | ${revision.createdBy?.name ? displayTitle(revision.createdBy.name) : "unknown"}${name}`;
}

/**
 * The text of a revision without its title heading: Outline renders a revision with the title as
 * "# Title" on the first line, and the document text of `documents.info` has no title.
 */
export function revisionBody(revision: Pick<OutlineRevision, "text" | "title">): string {
  const text = revision.text ?? "";
  const lines = text.split("\n");
  if (lines[0]?.startsWith("# ") && lines[0].slice(2).trim() === (revision.title ?? "").trim()) {
    return lines.slice(lines[1] === "" ? 2 : 1).join("\n");
  }
  return text;
}

const DATE = z.iso.date();
const DATE_TIME = z.iso.datetime({ offset: true });

async function listRevisions(document: OutlineDocument, input: Input, context: ToolContext): Promise<string> {
  const limit = input.limit ?? 20;
  const response = await context.client.post<OutlineRevision[]>("revisions.list", { documentId: document.id, limit, offset: 0 });
  const revisions = response.data;
  const name = `[${shortId(document)}] ${displayTitle(document.title)} | current rev ${document.revision}`;
  if (revisions.length === 0) {
    return `${name}\nNo saved revisions.`;
  }
  return [
    name,
    `${plural(revisions.length, "revision")}, newest first${revisions.length === limit ? `: more may exist, raise limit to see them` : ""}. Give one id as since to see what changed after it.`,
    ...revisions.map(revisionLine),
  ].join("\n");
}

/** Finds the revision that starts the range. Revisions are read newest first, up to MAX_REVISIONS. */
async function findStart(document: OutlineDocument, since: string, context: ToolContext): Promise<{ revision: OutlineRevision; newer: OutlineRevision[] }> {
  const all = await context.client.list<OutlineRevision>("revisions.list", { documentId: document.id }, MAX_REVISIONS);
  let index: number;
  if (since === "my_last_edit") {
    index = all.findIndex((revision) => (revision.createdById ?? revision.createdBy?.id) === context.user.id);
    if (index < 0) {
      throw new ToolInputError(`The user has no saved revision in the last ${plural(all.length, "revision")} of this document. Give a date or a revision id as since.`);
    }
  } else if (isUuid(since)) {
    index = all.findIndex((revision) => revision.id === since.toLowerCase());
    if (index < 0) {
      throw new ToolInputError(`The revision ${since} is not one of the last ${plural(all.length, "revision")} of this document. Call read_history without since to list the revision ids.`);
    }
  } else if (DATE.safeParse(since).success || DATE_TIME.safeParse(since).success) {
    const time = Date.parse(since);
    // The state at that time: the newest revision that is not newer than the time.
    index = all.findIndex((revision) => Date.parse(revision.createdAt) <= time);
    if (index < 0) {
      throw new ToolInputError(`No saved revision is older than ${since}${all.length >= MAX_REVISIONS ? ` among the last ${MAX_REVISIONS} revisions` : ""}. Give a later time.`);
    }
  } else {
    throw new ToolInputError(`since "${since}" is not valid. Give a revision id, an ISO 8601 date or date-time with offset, or "my_last_edit".`);
  }
  return { revision: all[index]!, newer: all.slice(0, index) };
}

async function showDiff(document: OutlineDocument, input: Input, context: ToolContext): Promise<string> {
  const since = input.since!.trim();
  const { revision: start, newer } = await findStart(document, since, context);

  let endText: string;
  let endTitle: string;
  let endLabel: string;
  let inRange = newer;
  const until = input.until?.trim();
  if (until) {
    if (!isUuid(until)) {
      throw new ToolInputError(`until "${until}" is not a revision id. Give a revision id from an earlier result, or omit until to compare with the current document.`);
    }
    const index = newer.findIndex((revision) => revision.id === until.toLowerCase());
    if (index < 0) {
      throw new ToolInputError(`The revision ${until} is not newer than the start revision ${start.id}. until must be a later revision of the same document.`);
    }
    inRange = newer.slice(index);
    const end = (await context.client.post<OutlineRevision>("revisions.info", { id: until })).data;
    endText = revisionBody(end);
    endTitle = end.title;
    endLabel = `revision ${end.id}`;
  } else {
    endText = document.text ?? "";
    endTitle = document.title;
    endLabel = `the current document (rev ${document.revision})`;
  }
  const startRevision = (await context.client.post<OutlineRevision>("revisions.info", { id: start.id })).data;
  const startText = revisionBody(startRevision);

  const header = [`[${shortId(document)}] ${displayTitle(document.title)}`, `Changes from revision ${start.id} (${timestamp(start.createdAt)}) to ${endLabel}.`];
  const authors = [...new Set(inRange.map((revision) => (revision.createdBy?.name ? displayTitle(revision.createdBy.name) : "unknown")))];
  header.push(inRange.length > 0 ? `${plural(inRange.length, "revision")} in between, by: ${authors.join(", ")}.` : "No saved revision in between: only changes that are not saved as a revision yet.");
  if (startRevision.title !== endTitle) {
    header.push(`Title changed from "${displayTitle(startRevision.title)}" to "${displayTitle(endTitle)}".`);
  }

  const lines = diffLines(splitLines(startText), splitLines(endText));
  if (!lines) {
    return [...header, "The changes are too large to show as a diff. Give a later since, or read the document."].join("\n");
  }
  const diff = unifiedDiff(lines);
  if (diff === "") {
    return [...header, "The text did not change."].join("\n");
  }
  const note = 'Unified diff. "-" lines were removed, "+" lines were added, other lines are unchanged context. In "@@ -a,b +c,d @@", c is the line number in the newer text.';
  if (diff.length > MAX_DIFF_CHARS) {
    const cut = diff.slice(0, MAX_DIFF_CHARS);
    return [...header, note, "---", cut.slice(0, cut.lastIndexOf("\n")), `(The diff stops here: it has ${diff.length} characters. Give a later since to see less.)`].join("\n");
  }
  return [...header, note, "---", diff].join("\n");
}

export const registerReadHistory: ToolRegistrar = (server, context) => {
  server.registerTool(
    "read_history",
    {
      title: "Read document history",
      description:
        "Without since: lists the saved revisions of a document (id, time, author). With since: shows what changed from that point to the current document as a unified diff, and who changed it. " +
        'Use since "my_last_edit" before an edit to see what others changed after the user\'s last edit.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema,
    },
    guarded(async (input: Input) => {
      const since = input.since?.trim();
      if (input.until?.trim() && !since) {
        throw new ToolInputError("until needs since. Give since, or remove until.");
      }
      if (since && input.limit !== undefined) {
        throw new ToolInputError("limit applies to the list of revisions, not to a diff. Remove limit, or remove since.");
      }
      const document = await context.workspace.resolveDocument(input.document);
      return ok(since ? await showDiff(document, input, context) : await listRevisions(document, input, context));
    }),
  );
};
