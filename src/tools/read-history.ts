import { z } from "zod";
import { blockDiff, diffLines, unifiedDiff } from "../outline/diff.js";
import { OutlineApiError } from "../outline/client.js";
import { isUuid } from "../outline/ids.js";
import { splitLines } from "../outline/markdown.js";
import type { OutlineDocument, OutlineUserRef } from "../outline/types.js";
import { shortId } from "../outline/workspace.js";
import { displayTitle, OUTPUT_UNITS, plural, textCost, truncate } from "./format.js";
import { guarded, ok, ToolInputError } from "./result.js";
import type { ToolContext, ToolRegistrar } from "./types.js";

/** Upper limit for the number of revisions that are read to find a starting point. */
const MAX_REVISIONS = 500;
const MAX_LIST = 100;

export interface OutlineRevision {
  id: string;
  documentId: string;
  title: string;
  /** An emoji icon. Outline writes it before the title in the markdown of a revision. */
  icon?: string | null;
  name?: string | null;
  createdAt: string;
  createdBy?: OutlineUserRef | null;
  createdById?: string;
  collaborators?: OutlineUserRef[];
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
  limit: z.coerce.number().int().min(1).max(MAX_LIST).optional().describe("Without since: the maximum number of revisions to list. Default 20."),
});

type Input = z.infer<typeof inputSchema>;

type Since = { kind: "mine" } | { kind: "revision"; id: string } | { kind: "time"; time: number; text: string };

const DATE = z.iso.date();
const DATE_TIME = z.iso.datetime({ offset: true });

/** Checks the form of since before any API call. */
function parseSince(value: string): Since {
  if (value === "my_last_edit") {
    return { kind: "mine" };
  }
  if (isUuid(value)) {
    return { kind: "revision", id: value.toLowerCase() };
  }
  if (DATE.safeParse(value).success || DATE_TIME.safeParse(value).success) {
    return { kind: "time", time: Date.parse(value), text: value };
  }
  throw new ToolInputError(`since "${value}" is not valid. Give a revision id, an ISO 8601 date or date-time with offset, or "my_last_edit".`);
}

/** "2026-11-29 04:37 UTC" */
function timestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "?" : `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

const personName = (user: OutlineUserRef | null | undefined) => (user?.name ? displayTitle(user.name) : "unknown");

function revisionLine(revision: OutlineRevision): string {
  const name = revision.name ? ` | named "${truncate(revision.name, 60)}"` : "";
  return `${revision.id} | ${timestamp(revision.createdAt)} | ${personName(revision.createdBy)}${name}`;
}

/**
 * The text of a revision without its title heading: Outline renders a revision with the title as
 * "# Title" (or "# <emoji> Title" for an emoji icon) on the first line, and the document text of
 * `documents.info` has no title.
 */
export function revisionBody(revision: Pick<OutlineRevision, "text" | "title" | "icon">): string {
  const text = revision.text ?? "";
  const lines = text.split("\n");
  const first = lines[0] ?? "";
  if (first === "#" || first.startsWith("# ")) {
    const heading = first.slice(1).trim();
    const title = (revision.title ?? "").trim();
    const withIcon = revision.icon ? `${revision.icon} ${title}`.trim() : undefined;
    if (heading === title || heading === withIcon) {
      return lines.slice(lines[1] === "" ? 2 : 1).join("\n");
    }
  }
  return text;
}

async function listRevisions(document: OutlineDocument, input: Input, context: ToolContext): Promise<string> {
  const limit = input.limit ?? 20;
  const response = await context.client.post<OutlineRevision[]>("revisions.list", { documentId: document.id, sort: "createdAt", direction: "DESC", limit, offset: 0 });
  const revisions = response.data;
  const name = `[${shortId(document)}] ${displayTitle(document.title)} | current rev ${document.revision}`;
  if (revisions.length === 0) {
    return `${name}\nNo saved revisions.`;
  }
  let more = "";
  if (revisions.length === limit) {
    more = limit < MAX_LIST ? ": more may exist, raise limit to see them" : `: only the newest ${MAX_LIST} are listed; give a date as since to compare with an older state`;
  }
  return [name, `${plural(revisions.length, "revision")}, newest first${more}. Give one id as since to see what changed after it.`, ...revisions.map(revisionLine)].join("\n");
}

/**
 * Finds the revision that starts the range. Revisions are read newest first, one page at a time,
 * and reading stops when the start is found.
 * @returns the start revision and the newer revisions, newest first.
 */
async function findStart(document: OutlineDocument, since: Since, context: ToolContext): Promise<{ revision: OutlineRevision; newer: OutlineRevision[]; capped: boolean }> {
  const read: OutlineRevision[] = [];
  const matches = (revision: OutlineRevision): boolean => {
    switch (since.kind) {
      case "mine":
        return (revision.createdById ?? revision.createdBy?.id) === context.user.id || (revision.collaborators ?? []).some((user) => user.id === context.user.id);
      case "revision":
        return revision.id === since.id;
      case "time":
        // The state at that time: the newest revision that is not newer than the time.
        return Date.parse(revision.createdAt) <= since.time;
    }
  };
  while (read.length < MAX_REVISIONS) {
    const page = await context.client.post<OutlineRevision[]>("revisions.list", { documentId: document.id, sort: "createdAt", direction: "DESC", limit: 100, offset: read.length });
    for (const revision of page.data) {
      if (matches(revision)) {
        return { revision, newer: read, capped: false };
      }
      read.push(revision);
    }
    if (page.data.length < 100) {
      break;
    }
  }

  switch (since.kind) {
    case "mine":
      throw new ToolInputError(`The user has no saved revision in the last ${plural(read.length, "revision")} of this document. Give a date or a revision id as since.`);
    case "revision": {
      // An older revision: load it directly and check that it belongs to this document.
      const revision = await loadRevision(since.id, document, context);
      if (!revision) {
        throw new ToolInputError(`The revision ${since.id} is not a revision of this document. Call read_history without since to list the revision ids.`);
      }
      // The revisions in between are known only up to the newest MAX_REVISIONS.
      return { revision, newer: read, capped: read.length >= MAX_REVISIONS };
    }
    case "time":
      throw new ToolInputError(`No saved revision is older than ${since.text}${read.length >= MAX_REVISIONS ? ` among the last ${MAX_REVISIONS} revisions` : ""}. Give a later time.`);
  }
}

/**
 * Loads one revision and checks that it belongs to the document.
 * @returns undefined when it does not exist or belongs to another document; other errors are passed on.
 */
async function loadRevision(id: string, document: OutlineDocument, context: ToolContext): Promise<OutlineRevision | undefined> {
  try {
    const revision = (await context.client.post<OutlineRevision>("revisions.info", { id })).data;
    return revision.documentId === document.id ? revision : undefined;
  } catch (error) {
    if (error instanceof OutlineApiError && (error.status === 403 || error.status === 404)) {
      return undefined;
    }
    throw error;
  }
}

/** Takes whole diff lines until the shared output limit. */
function limitDiff(diff: string): { text: string; cut: boolean } {
  const lines = diff.split("\n");
  const kept: string[] = [];
  let cost = 0;
  for (const line of lines) {
    const lineCost = textCost(line) + 1;
    if (kept.length > 0 && cost + lineCost > OUTPUT_UNITS) {
      return { text: kept.join("\n"), cut: true };
    }
    kept.push(line);
    cost += lineCost;
  }
  return { text: kept.join("\n"), cut: false };
}

async function showDiff(document: OutlineDocument, since: Since, until: string | undefined, context: ToolContext): Promise<string> {
  const head = `[${shortId(document)}] ${displayTitle(document.title)}`;

  // Outline saves revisions on a schedule, so the current document can be newer than its newest revision.
  // When the current state is the start, nothing changed after it.
  if (!until) {
    if (since.kind === "mine" && document.updatedBy?.id === context.user.id) {
      return `${head}\nThe user made the latest edit of this document (${timestamp(document.updatedAt)}), so nothing changed after it.`;
    }
    if (since.kind === "time" && since.time >= Date.parse(document.updatedAt)) {
      return `${head}\nThe document was last changed at ${timestamp(document.updatedAt)}, which is not after ${since.text}: nothing changed after it.`;
    }
  }

  const { revision: start, newer, capped } = await findStart(document, since, context);
  let inRange = newer;
  let endRequest: Promise<OutlineRevision> | undefined;
  let rangeKnown = !capped;
  if (until) {
    const index = newer.findIndex((revision) => revision.id === until);
    if (index >= 0) {
      inRange = newer.slice(index);
      rangeKnown = true;
      endRequest = context.client.post<OutlineRevision>("revisions.info", { id: newer[index]!.id }).then((response) => response.data);
    } else {
      // An end older than the newest revisions that were read: load it and check its document and time.
      const end = capped ? await loadRevision(until, document, context) : undefined;
      if (!end || Date.parse(end.createdAt) <= Date.parse(start.createdAt)) {
        throw new ToolInputError(`The revision ${until} is not newer than the start revision ${start.id}. until must be a later revision of the same document.`);
      }
      inRange = [];
      rangeKnown = false;
      endRequest = Promise.resolve(end);
    }
  }
  const [startRevision, end] = await Promise.all([
    start.text !== undefined ? start : context.client.post<OutlineRevision>("revisions.info", { id: start.id }).then((response) => response.data),
    endRequest,
  ]);
  const startText = revisionBody(startRevision);
  const endText = end ? revisionBody(end) : (document.text ?? "");
  const endTitle = end ? end.title : document.title;

  const header = [head, `Changes from revision ${start.id} (${timestamp(start.createdAt)}) to ${end ? `revision ${end.id}` : `the current document (rev ${document.revision})`}.`];
  const authors = new Set<string>();
  for (const revision of inRange) {
    authors.add(personName(revision.createdBy));
    for (const collaborator of revision.collaborators ?? []) {
      authors.add(personName(collaborator));
    }
  }
  // Changes that are newer than the newest revision.
  const newest = inRange[0] ?? start;
  const unsaved = !end && Date.parse(document.updatedAt) > Date.parse(newest.createdAt) + 1000;
  if (unsaved) {
    authors.add(personName(document.updatedBy));
  }
  if (!rangeKnown && inRange.length === 0 && authors.size === 0) {
    header.push(`The revisions in between are older than the newest ${MAX_REVISIONS} and are not listed.`);
  } else if (!rangeKnown) {
    header.push(`More than ${MAX_REVISIONS} revisions in between: the authors are from the newest ${MAX_REVISIONS} only${authors.size > 0 ? `: ${[...authors].join(", ")}` : ""}.`);
  } else if (inRange.length > 0 || unsaved) {
    const parts = [inRange.length > 0 ? `${plural(inRange.length, "revision")} in between` : "", unsaved ? `changes after the newest revision (${timestamp(document.updatedAt)})` : ""].filter(Boolean);
    header.push(`${parts.join(" and ")}, by: ${[...authors].join(", ")}.`);
  }
  if (startRevision.title !== endTitle) {
    header.push(`Title changed from "${displayTitle(startRevision.title)}" to "${displayTitle(endTitle)}".`);
  }

  const oldLines = splitLines(startText);
  const newLines = splitLines(endText);
  let lines = diffLines(oldLines, newLines);
  if (!lines) {
    // Too many changes for the shortest diff: show the changed part as one block.
    lines = blockDiff(oldLines, newLines);
    header.push("The changes are large: the diff shows the whole changed part as removed and added lines.");
  }
  const diff = unifiedDiff(lines);
  if (diff === "") {
    return [...header, "The text did not change."].join("\n");
  }
  const note = 'Unified diff. "-" lines were removed, "+" lines were added, other lines are unchanged context. In "@@ -a,b +c,d @@", c is the line number in the newer text.';
  const limited = limitDiff(diff);
  return [...header, note, "---", limited.text, ...(limited.cut ? ["(The diff stops here at the output limit. Give a later since to see less.)"] : [])].join("\n");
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
      const sinceText = input.since?.trim();
      const until = input.until?.trim();
      if (until && !sinceText) {
        throw new ToolInputError("until needs since. Give since, or remove until.");
      }
      if (sinceText && input.limit !== undefined) {
        throw new ToolInputError("limit applies to the list of revisions, not to a diff. Remove limit, or remove since.");
      }
      if (until && !isUuid(until)) {
        throw new ToolInputError(`until "${until}" is not a revision id. Give a revision id from an earlier result, or omit until to compare with the current document.`);
      }
      const since = sinceText ? parseSince(sinceText) : undefined;
      const document = await context.workspace.resolveDocument(input.document);
      return ok(since ? await showDiff(document, since, until?.toLowerCase(), context) : await listRevisions(document, input, context));
    }),
  );
};
