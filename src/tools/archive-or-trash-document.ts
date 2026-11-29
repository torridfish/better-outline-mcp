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
    .describe('"archive": hide it from the tree but keep it searchable with status "archived". "trash": move it to the trash. Both can be undone with organize_document action "restore".'),
  reason: z.string().max(500).optional().describe("A short reason that Outline shows with the archived or deleted document."),
  dry_run: z.boolean().optional().describe("Show what would be affected (documents below it, links to it) without changing anything. Default false."),
});

type Input = z.infer<typeof inputSchema>;

function countNodes(nodes: NavigationNode[]): number {
  return nodes.reduce((total, node) => total + 1 + countNodes(node.children ?? []), 0);
}

/** What else the action affects: the documents below it, which Outline archives or deletes with it, and links to it. */
async function impact(document: OutlineDocument, context: ToolContext): Promise<string[]> {
  const notes: string[] = [];
  const location = await context.workspace.locate(document).catch(() => undefined);
  const below = location ? countNodes(location.node.children ?? []) : 0;
  if (below > 0) {
    notes.push(`${plural(below, "published document")} below it ${below === 1 ? "goes" : "go"} with it.`);
  }
  const links = await context.client
    .post<OutlineDocument[]>("documents.list", { backlinkDocumentId: document.id, limit: 5, offset: 0 })
    .then((response) => ({ total: response.pagination?.total ?? response.data.length, examples: response.data }))
    .catch(() => undefined);
  if (links && links.total > 0) {
    const examples = links.examples.map((linking) => `[${shortId(linking)}] ${displayTitle(linking.title)}`).join(", ");
    notes.push(`${plural(links.total, "document")} ${links.total === 1 ? "links" : "link"} to it: ${examples}${links.total > links.examples.length ? ", …" : ""}. Those links will lead to an archived or deleted document.`);
  }
  return notes;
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
  const notes = await impact(document, context);

  if (input.dry_run) {
    const what = `Dry run: nothing was changed. ${input.action === "archive" ? "Archiving" : "Moving to the trash"} ${name}`;
    return notes.length > 0 ? [`${what} also affects:`, ...notes.map((note) => `- ${note}`)].join("\n") : `${what} affects no other document.`;
  }
  const reason = input.reason?.trim() ? { reason: input.reason.trim() } : {};
  await context.client.post(input.action === "archive" ? "documents.archive" : "documents.delete", { id: document.id, ...reason });
  return [
    `${input.action === "archive" ? "Archived" : "Moved to the trash:"} ${name}.`,
    ...notes,
    `To undo: organize_document with action "restore" and document ${shortId(document)}.`,
  ].join("\n");
}

export const registerArchiveOrTrashDocument: ToolRegistrar = (server, context) => {
  server.registerTool(
    "archive_or_trash_document",
    {
      title: "Archive or trash document",
      description:
        "Archives a document or moves it to the trash, together with the documents below it. Both can be undone. Use dry_run first to see what is affected. Never deletes permanently.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema,
    },
    guarded(async (input: Input) => ok(await run(input, context))),
  );
};
