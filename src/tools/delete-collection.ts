import { z } from "zod";
import type { NavigationNode, OutlineCollection } from "../outline/types.js";
import { shortId } from "../outline/workspace.js";
import { displayTitle, plural } from "./format.js";
import { guarded, ok, ToolInputError } from "./result.js";
import type { ToolContext, ToolRegistrar } from "./types.js";

const inputSchema = z.object({
  collection: z.string().describe("The collection: its id in [brackets] or its URL."),
  action: z
    .enum(["archive", "delete"])
    .describe('"archive": archive the collection with its documents; it can be restored. "delete": remove the collection and move its documents that are not archived to the trash.'),
  dry_run: z.boolean().optional().describe("Default true: only count what would be affected. Set false to do it, after the user agreed."),
  reason: z.string().max(500).optional().describe("A short reason that Outline shows with the archived or deleted collection."),
});

type Input = z.infer<typeof inputSchema>;

function countNodes(nodes: NavigationNode[]): number {
  return nodes.reduce((total, node) => total + 1 + countNodes(node.children ?? []), 0);
}

/** Counts the documents of a collection by status. Drafts and archived documents are not in the tree. */
async function counts(collection: OutlineCollection, context: ToolContext): Promise<{ published: number; drafts?: number; archived?: number }> {
  const total = async (filters: object[]) =>
    context.client
      .post<unknown[]>("documents.list", { filters: [{ field: "collectionId", operator: "eq", value: collection.id }, ...filters], limit: 1, offset: 0 })
      .then((response) => response.pagination?.total)
      .catch(() => undefined);
  const [tree, drafts, archived] = await Promise.all([
    context.workspace.tree(collection.id),
    total([
      { field: "archivedAt", operator: "isNull" },
      { field: "publishedAt", operator: "isNull" },
    ]),
    total([{ field: "archivedAt", operator: "isNotNull" }]),
  ]);
  return { published: countNodes(tree ?? []), drafts, archived };
}

async function run(input: Input, context: ToolContext): Promise<string> {
  const collection = await context.workspace.resolveCollection(input.collection);
  const name = `[${shortId(collection)}] ${displayTitle(collection.name)}`;
  if (collection.ownerId) {
    throw new ToolInputError(`${name} is a personal collection, which cannot be archived or deleted.`);
  }
  if (input.action === "archive" && collection.archivedAt) {
    throw new ToolInputError(`${name} is already archived.`);
  }
  const found = await counts(collection, context);
  const parts = [
    plural(found.published, "published document"),
    found.drafts === undefined ? "an unknown number of your drafts (the count failed)" : found.drafts === 1 ? "1 of your drafts" : `${found.drafts} of your drafts`,
    found.archived === undefined ? "an unknown number of archived documents (the count failed)" : `${found.archived} archived`,
  ];
  // documents.list shows only the caller's own drafts, but archive and delete also affect the drafts of other users.
  const affected = `It holds ${parts.join(", ")}. Drafts of other users are not counted, because only their authors can see them, but they are affected too.`;
  const failed = found.drafts === undefined || found.archived === undefined;

  if (input.dry_run ?? true) {
    const effect =
      input.action === "archive"
        ? "Archiving archives these documents with it; restoring the collection restores them. Documents that were already archived stay archived after the restore."
        : "Deleting removes the collection and moves its documents that are not archived to the trash; each can be restored into another collection with organize_document (restore, with collection). Archived documents stay archived. Outline refuses to delete the last collection.";
    const next = failed ? "Run the dry run again to get all counts before you ask the user to confirm." : "Ask the user to confirm, then call again with dry_run false.";
    return [`Dry run for ${name}: nothing was changed.`, affected, effect, next].join("\n");
  }
  const reason = input.reason?.trim() ? { reason: input.reason.trim() } : {};
  await context.client.post(input.action === "archive" ? "collections.archive" : "collections.delete", { id: collection.id, ...reason });
  return input.action === "archive"
    ? `Archived the collection ${name}. ${affected} An admin can restore it from the archive.`
    : `Deleted the collection ${name}. ${affected} Its documents that were not archived are in the trash; restore one with organize_document (restore, with collection).`;
}

export const registerDeleteCollection: ToolRegistrar = (server, context) => {
  server.registerTool(
    "delete_collection",
    {
      title: "Archive or delete collection",
      description:
        "Archives or deletes a whole collection with its documents. By default it only counts what would be affected (dry_run true); do it only after the user agreed, with dry_run false.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema,
    },
    guarded(async (input: Input) => ok(await run(input, context))),
  );
};
