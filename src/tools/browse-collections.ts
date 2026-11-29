import { z } from "zod";
import type { NavigationNode, OutlineCollection } from "../outline/types.js";
import { shortId } from "../outline/workspace.js";
import { displayTitle, plural, truncate } from "./format.js";
import { guarded, ok, ToolInputError } from "./result.js";
import type { ToolContext, ToolRegistrar } from "./types.js";

/** Upper limit for the number of document lines in one result. */
export const MAX_NODES = 300;

const inputSchema = z.object({
  collection: z.string().optional().describe("Show the document tree of this collection: its id in [brackets] or its URL. Omit collection and document to list all collections."),
  document: z.string().optional().describe("Show only the tree below this document: a document id or URL. Use it to open a branch that an earlier result shortened to (+N)."),
  depth: z.coerce
    .number()
    .int()
    .min(0)
    .max(10)
    .optional()
    .describe("Number of tree levels to show. Default 2 with collection or document. Default 0 (collections only) without them; 1 or more then also shows the top levels of every collection."),
});

type Input = z.infer<typeof inputSchema>;

function countNodes(nodes: NavigationNode[]): number {
  return nodes.reduce((total, node) => total + 1 + countNodes(node.children ?? []), 0);
}

interface Rendered {
  lines: string[];
  /** True when MAX_NODES stopped the output. */
  truncated: boolean;
}

/**
 * Renders a tree as an indented list. A node whose children are below the depth limit gets "(+N)",
 * where N is the number of documents below it.
 */
export function renderTree(nodes: NavigationNode[], depth: number, budget: { left: number }, indent = 0): Rendered {
  const lines: string[] = [];
  for (const node of nodes) {
    if (budget.left <= 0) {
      return { lines, truncated: true };
    }
    budget.left -= 1;
    const children = node.children ?? [];
    const hidden = depth <= 1 && children.length > 0 ? ` (+${countNodes(children)})` : "";
    lines.push(`${"  ".repeat(indent)}- [${shortId(node)}] ${displayTitle(node.title)}${hidden}`);
    if (depth > 1 && children.length > 0) {
      const below = renderTree(children, depth - 1, budget, indent + 1);
      lines.push(...below.lines);
      if (below.truncated) {
        return { lines, truncated: true };
      }
    }
  }
  return { lines, truncated: false };
}

function collectionLine(collection: OutlineCollection): string {
  const marks = [collection.isPersonal ? "personal" : "", collection.archivedAt ? "archived" : ""].filter(Boolean);
  const description = (collection.description ?? "").replace(/\s+/g, " ").trim();
  const short = truncate(description, 100);
  return `[${shortId(collection)}] ${displayTitle(collection.name)}${marks.length > 0 ? ` (${marks.join(", ")})` : ""}${short ? `: ${short}` : ""}`;
}

const TRUNCATED = `Output stopped after ${MAX_NODES} documents. Use a smaller depth, or give document to open one branch.`;
const NOT_IN_TREE = "The tree has published documents only. For drafts and archived documents use search_documents with status.";

async function listCollections(depth: number, context: ToolContext): Promise<string> {
  const collections = await context.workspace.collections();
  if (collections.length === 0) {
    return "The user can read no collections.";
  }
  if (depth === 0) {
    return [`${plural(collections.length, "collection")}:`, ...collections.map(collectionLine), "", "Give collection to see its document tree."].join("\n");
  }

  const trees = await Promise.all(collections.map((collection) => context.workspace.tree(collection.id)));
  const budget = { left: MAX_NODES };
  const blocks: string[] = [];
  let truncated = false;
  collections.forEach((collection, index) => {
    const tree = trees[index];
    const header = collectionLine(collection);
    if (tree === undefined) {
      blocks.push(`${header}\n  (the tree is not readable)`);
      return;
    }
    if (tree.length === 0) {
      blocks.push(`${header}\n  (no published documents)`);
      return;
    }
    if (truncated || budget.left <= 0) {
      truncated = true;
      blocks.push(`${header} (+${countNodes(tree)})`);
      return;
    }
    const rendered = renderTree(tree, depth, budget, 1);
    truncated ||= rendered.truncated;
    blocks.push([header, ...rendered.lines].join("\n"));
  });
  return [`${plural(collections.length, "collection")}, ${depth === 1 ? "top level" : `top ${depth} levels`} of each:`, "", blocks.join("\n\n"), ...(truncated ? ["", TRUNCATED] : [])].join("\n");
}

function findNode(nodes: NavigationNode[], id: string, ancestors: string[] = []): { node: NavigationNode; ancestors: string[] } | undefined {
  for (const node of nodes) {
    if (node.id === id) {
      return { node, ancestors };
    }
    const found = findNode(node.children ?? [], id, [...ancestors, node.title]);
    if (found) {
      return found;
    }
  }
  return undefined;
}

async function showCollection(collection: OutlineCollection, depth: number, context: ToolContext): Promise<string> {
  const tree = await context.workspace.tree(collection.id);
  if (tree === undefined) {
    throw new ToolInputError(`The document tree of the collection "${collection.name}" is not readable for this user.`);
  }
  const total = countNodes(tree);
  const header = collectionLine(collection);
  if (total === 0) {
    return `${header}\nNo published documents. ${NOT_IN_TREE}`;
  }
  const rendered = renderTree(tree, depth, { left: MAX_NODES });
  return [`${header}`, `${plural(total, "published document")}, showing ${plural(depth, "level")}:`, ...rendered.lines, ...(rendered.truncated ? ["", TRUNCATED] : [])].join("\n");
}

async function showDocument(reference: string, collectionReference: string | undefined, depth: number, context: ToolContext): Promise<string> {
  const { workspace } = context;
  const document = await workspace.resolveDocument(reference);
  if (!document.collectionId) {
    throw new ToolInputError(`The document "${displayTitle(document.title)}" is a draft without a collection, so it has no place in a tree. ${NOT_IN_TREE}`);
  }
  if (collectionReference) {
    const given = await workspace.resolveCollection(collectionReference);
    if (given.id !== document.collectionId) {
      throw new ToolInputError(`The document "${displayTitle(document.title)}" is not in the collection "${given.name}". Give document without collection.`);
    }
  }
  const [collection, tree] = await Promise.all([workspace.collection(document.collectionId), workspace.tree(document.collectionId)]);
  const found = tree ? findNode(tree, document.id) : undefined;
  if (!found) {
    throw new ToolInputError(
      `The document "${displayTitle(document.title)}" [${shortId(document)}] is not in the tree of its collection: it is a draft, archived or deleted. ${NOT_IN_TREE}`,
    );
  }
  const location = [collection?.name, ...found.ancestors].filter(Boolean).join(" › ");
  const header = `[${shortId(found.node)}] ${displayTitle(found.node.title)}${location ? ` (in: ${location})` : ""}`;
  const children = found.node.children ?? [];
  if (children.length === 0) {
    return `${header}\nNo documents below this document.`;
  }
  const rendered = renderTree(children, depth, { left: MAX_NODES });
  return [header, `${plural(countNodes(children), "document")} below, showing ${plural(depth, "level")}:`, ...rendered.lines, ...(rendered.truncated ? ["", TRUNCATED] : [])].join("\n");
}

export const registerBrowseCollections: ToolRegistrar = (server, context) => {
  server.registerTool(
    "browse_collections",
    {
      title: "Browse collections",
      description:
        "Shows how the workspace is organized. Without parameters: the list of collections. With collection or document: the tree of published documents below it, as an indented list of ids in [brackets] and titles. " +
        "Use it to find where a document is or where a new one belongs. To find documents by content, date or status, use search_documents.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema,
    },
    guarded(async (input: Input) => {
      if (input.document) {
        return ok(await showDocument(input.document, input.collection, input.depth ?? 2, context));
      }
      if (input.collection) {
        const depth = input.depth ?? 2;
        if (depth === 0) {
          throw new ToolInputError("depth must be 1 or more when collection is given.");
        }
        return ok(await showCollection(await context.workspace.resolveCollection(input.collection), depth, context));
      }
      return ok(await listCollections(input.depth ?? 0, context));
    }),
  );
};
