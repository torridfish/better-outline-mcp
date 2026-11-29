import { z } from "zod";
import type { NavigationNode, OutlineDocument } from "../outline/types.js";
import { shortId } from "../outline/workspace.js";
import { displayTitle, documentStatus, plural } from "./format.js";
import { guarded, ok, ToolInputError } from "./result.js";
import type { ToolContext, ToolRegistrar } from "./types.js";

const inputSchema = z.object({
  document: z.string().describe("The document: its id in [brackets] or its URL."),
  action: z
    .enum(["archive", "trash"])
    .describe('"archive": hide it from the tree but keep it searchable with status "archived"; no time limit. "trash": move it to the trash, which Outline empties after 30 days. Undo either with organize_document action "restore".'),
  reason: z.string().max(500).optional().describe("A short reason that Outline shows with the archived or deleted document."),
  dry_run: z.boolean().optional().describe("Show what would be affected (documents below it, links to it) without changing anything. Default false."),
});

type Input = z.infer<typeof inputSchema>;

/** The documents below the given nodes, each parent before its children. */
function flatten(nodes: NavigationNode[]): NavigationNode[] {
  return nodes.flatMap((node) => [node, ...flatten(node.children ?? [])]);
}

/** How many ids the trash result lists for restoring. */
const MAX_LISTED = 10;

interface Impact {
  notes: string[];
  /** The published documents below it, each parent before its children. */
  below: NavigationNode[];
}

/** What else the action affects: the documents below it, the drafts directly below it, and published documents that link to it. */
async function impact(document: OutlineDocument, action: Input["action"], context: ToolContext): Promise<Impact> {
  const notes: string[] = [];
  const location = await context.workspace.locate(document).catch(() => undefined);
  const below = location ? flatten(location.node.children ?? []) : [];
  if (below.length > 0) {
    notes.push(`${plural(below.length, "published document")} below it ${below.length === 1 ? "goes" : "go"} with it.`);
  }
  // documents.list shows only the caller's own drafts. Outline archives drafts below with the document, but leaves them out of the trash.
  const drafts = await context.client
    .post<OutlineDocument[]>("documents.list", {
      filters: [
        { field: "parentDocumentId", operator: "eq", value: document.id },
        { field: "archivedAt", operator: "isNull" },
        { field: "publishedAt", operator: "isNull" },
      ],
      limit: 1,
      offset: 0,
    })
    .then((response): number | undefined => response.pagination?.total ?? response.data.length)
    .catch(() => undefined);
  if (drafts === undefined || drafts > 0) {
    const of = drafts === undefined ? "An unknown number of your drafts (the count failed) are" : drafts === 1 ? "1 of your drafts is" : `${drafts} of your drafts are`;
    const are = drafts === 1 ? "is" : "are";
    notes.push(
      action === "archive"
        ? `${of} directly below it and ${are} archived with it. Drafts deeper below it are archived too.`
        : `${of} directly below it. Outline does not move drafts to the trash with it, so they stay drafts.`,
    );
  }
  const links = await context.client
    .post<OutlineDocument[]>("documents.list", { backlinkDocumentId: document.id, limit: 5, offset: 0 })
    .then((response) => ({ total: response.pagination?.total ?? response.data.length, examples: response.data }))
    .catch(() => undefined);
  if (links && links.total > 0) {
    const examples = links.examples.map((linking) => `[${shortId(linking)}] ${displayTitle(linking.title)}`).join(", ");
    notes.push(`${plural(links.total, "published document")} that ${links.total === 1 ? "is" : "are"} not archived ${links.total === 1 ? "links" : "link"} to it: ${examples}${links.total > links.examples.length ? ", …" : ""}. Those links will lead to an archived or deleted document.`);
  }
  return { notes, below };
}

/** How to undo the action. Outline restores the documents below an archived document, but not those below a trashed one. */
function undo(document: OutlineDocument, action: Input["action"], below: NavigationNode[]): string[] {
  const restore = `organize_document with action "restore" and document ${shortId(document)}`;
  if (action === "archive" || below.length === 0) {
    return [`To undo: ${restore}.${action === "trash" ? " Outline deletes it permanently after 30 days in the trash." : ""}`];
  }
  const listed = below.slice(0, MAX_LISTED).map((node) => shortId(node)).join(", ");
  const more = below.length > MAX_LISTED ? `, and ${below.length - MAX_LISTED} more (see them in Outline's trash)` : "";
  return [
    `To undo: ${restore}, then restore each document below it in this order, because Outline does not restore them with it: ${listed}${more}.`,
    "Outline deletes documents permanently after 30 days in the trash.",
  ];
}

async function run(input: Input, context: ToolContext): Promise<string> {
  const document = await context.workspace.resolveDocument(input.document);
  const name = `[${shortId(document)}] ${displayTitle(document.title)}`;
  const status = documentStatus(document);
  if (status === "deleted") {
    throw new ToolInputError(`${name} is already in the trash.`);
  }
  if (input.action === "archive" && status === "archived") {
    throw new ToolInputError(`${name} is already archived. To move it to the trash, use action "trash".`);
  }
  if (input.action === "archive" && status === "draft") {
    throw new ToolInputError(`${name} is a draft, and Outline archives only published documents. Use action "trash" for a draft.`);
  }
  const { notes, below } = await impact(document, input.action, context);

  if (input.dry_run) {
    const what = `Dry run: nothing was changed. ${input.action === "archive" ? "Archiving" : "Moving to the trash"} ${name}`;
    return notes.length > 0 ? [`${what} also affects:`, ...notes.map((note) => `- ${note}`)].join("\n") : `${what} affects no other document.`;
  }
  const reason = input.reason?.trim() ? { reason: input.reason.trim() } : {};
  await context.client.post(input.action === "archive" ? "documents.archive" : "documents.delete", { id: document.id, ...reason });
  return [
    `${input.action === "archive" ? "Archived" : "Moved to the trash:"} ${name}.`,
    ...notes,
    ...undo(document, input.action, below),
  ].join("\n");
}

export const registerArchiveOrTrashDocument: ToolRegistrar = (server, context) => {
  server.registerTool(
    "archive_or_trash_document",
    {
      title: "Archive or trash document",
      description:
        "Archives a document or moves it to the trash, together with the published documents below it. Use dry_run first to see what is affected. It never deletes permanently itself, but Outline empties the trash after 30 days.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema,
    },
    guarded(async (input: Input) => ok(await run(input, context))),
  );
};
