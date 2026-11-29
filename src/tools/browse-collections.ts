import { z } from "zod";
import type { NavigationNode, OutlineCollection } from "../outline/types.js";
import { shortId } from "../outline/workspace.js";
import { displayTitle, documentStatus, OUTPUT_UNITS, plural, textCost, truncate } from "./format.js";
import { guarded, ok, ToolInputError } from "./result.js";
import type { ToolContext, ToolRegistrar } from "./types.js";

/** Upper limit for the number of document lines in one result. */
export const MAX_NODES = 300;
/** A collection or branch with up to this many documents shows all levels when no depth is given. */
export const SMALL_TREE = 50;
/** The depth that shows all levels. */
const ALL_LEVELS = 100;
/** The depth for a larger tree when no depth is given. */
const DEFAULT_DEPTH = 2;

/** The depth to show: the given one, or all levels for a small tree, or DEFAULT_DEPTH. */
function depthFor(given: number | undefined, total: number): number {
  return given ?? (total <= SMALL_TREE ? ALL_LEVELS : DEFAULT_DEPTH);
}

/** Number of collection trees that the every-collection mode reads at the same time. */
const TREE_BATCH = 4;

const inputSchema = z.object({
  collection: z.string().optional().describe("Show the document tree of this collection: its id in [brackets] or its URL."),
  document: z
    .string()
    .optional()
    .describe("Show only the tree below this document: a document id or URL. Use it to open a branch that an earlier result shortened to (+N below). Do not give collection with it."),
  depth: z.coerce
    .number()
    .int()
    .min(1)
    .max(10)
    .optional()
    .describe(`Number of tree levels to show. Default with collection or document: all levels for up to ${SMALL_TREE} documents, otherwise 2. Without collection and document, depth shows that many levels of every collection in one call (depth 10 shows all levels while the output limit allows).`),
});

type Input = z.infer<typeof inputSchema>;

function countNodes(nodes: NavigationNode[]): number {
  return nodes.reduce((total, node) => total + 1 + countNodes(node.children ?? []), 0);
}

/** The number of nodes in the top `depth` levels: the lines that renderTree writes without a limit. */
function visibleNodes(nodes: NavigationNode[], depth: number): number {
  return depth < 1 ? 0 : nodes.reduce((total, node) => total + 1 + visibleNodes(node.children ?? [], depth - 1), 0);
}

interface Rendered {
  lines: string[];
  /** True when MAX_NODES stopped the output. */
  truncated: boolean;
  /** True when the depth limit hid at least one document. */
  collapsed: boolean;
}

/**
 * Renders a tree as an indented list. A node whose children are below the depth limit gets "(+N below)",
 * where N is the number of documents below it.
 */
/** What a tree may still use: lines, and optionally output units (see OUTPUT_UNITS). */
export interface TreeBudget {
  left: number;
  units?: number;
}

/** A tree budget for one result: MAX_NODES lines, and the output units without a reserve for the header lines. */
function treeBudget(): TreeBudget {
  return { left: MAX_NODES, units: OUTPUT_UNITS - 2_000 };
}

export function renderTree(nodes: NavigationNode[], depth: number, budget: TreeBudget, indent = 0, empty?: ReadonlySet<string>): Rendered {
  const lines: string[] = [];
  let collapsed = false;
  if (depth < 1) {
    return { lines, truncated: false, collapsed: nodes.length > 0 };
  }
  for (const node of nodes) {
    if (budget.left <= 0) {
      return { lines, truncated: true, collapsed };
    }
    const children = node.children ?? [];
    const hide = depth === 1 && children.length > 0;
    const marks = `${empty?.has(node.id) ? " (empty)" : ""}${hide ? ` (+${countNodes(children)} below)` : ""}`;
    const line = `${"  ".repeat(indent)}- [${shortId(node)}] ${displayTitle(node.title)}${marks}`;
    // Long titles, for example in Chinese or Japanese, can fill the output before MAX_NODES lines.
    const cost = textCost(line) + 1;
    if (budget.units !== undefined) {
      if (budget.units < cost) {
        budget.left = 0;
        return { lines, truncated: true, collapsed };
      }
      budget.units -= cost;
    }
    budget.left -= 1;
    collapsed ||= hide;
    lines.push(line);
    if (depth > 1 && children.length > 0) {
      const below = renderTree(children, depth - 1, budget, indent + 1, empty);
      lines.push(...below.lines);
      collapsed ||= below.collapsed;
      if (below.truncated) {
        return { lines, truncated: true, collapsed };
      }
    }
  }
  return { lines, truncated: false, collapsed };
}

/**
 * One line for a collection: "[id] name | marks | about: description".
 * "read-only": the user cannot create documents in it. "personal": only its owner sees it.
 * "private": only invited members see it.
 */
function collectionLine(collection: OutlineCollection, context: ToolContext): string {
  const marks = [
    collection.ownerId ? "personal" : collection.permission === null ? "private" : "",
    context.workspace.canCreateDocument(collection.id) === false ? "read-only" : "",
    collection.archivedAt ? "archived" : "",
  ].filter(Boolean);
  const description = truncate((collection.description ?? "").replace(/\s+/g, " ").trim(), 100);
  return [`[${shortId(collection)}] ${displayTitle(collection.name)}`, ...marks, ...(description ? [`about: ${description}`] : [])].join(" | ");
}

/** The largest collection whose empty documents are looked up: one documents.list page in the overview, three for one collection. */
const EMPTY_LOOKUP_OVERVIEW = 100;
const EMPTY_LOOKUP_ONE = MAX_NODES;

/**
 * The ids of the published documents of a collection that have no text, so that the tree can mark them "(empty)".
 * documents.list returns the text of each document, 100 per call, and Outline allows 100 such calls per minute.
 * A collection with more than `max` documents is not read: it returns undefined, and the tree has no marks.
 */
async function emptyDocuments(collectionId: string, total: number, max: number, context: ToolContext): Promise<Set<string> | undefined> {
  if (total === 0 || total > max) {
    return undefined;
  }
  try {
    const documents = await context.client.list<{ id: string; text?: string }>("documents.list", { filters: [{ field: "collectionId", operator: "eq", value: collectionId }] }, max);
    // A document without the text field gets no mark.
    return new Set(documents.filter((document) => typeof document.text === "string" && document.text.trim() === "").map((document) => document.id));
  } catch {
    // The marks are extra information: a failed lookup must not lose the tree.
    return undefined;
  }
}

function levels(depth: number, rendered: Rendered): string {
  if (rendered.truncated) {
    return `showing the first ${rendered.lines.length}`;
  }
  return rendered.collapsed ? `showing ${plural(depth, "level")}` : "showing all levels";
}

function truncatedNote(depth: number, mode: "all" | "one", shown: number): string {
  const stopped = `Output stopped after ${plural(shown, "document")} (the output limit).`;
  if (mode === "all") {
    return `${stopped} Give collection to see one collection${depth > 1 ? ", or use a smaller depth" : ""}.`;
  }
  return `${stopped} ${depth > 1 ? "Use a smaller depth, or give" : "Give"} document to open one branch.`;
}

const NOT_IN_TREE = "The tree has published documents only.";

async function listCollections(depth: number | undefined, context: ToolContext): Promise<string> {
  const { workspace } = context;
  const collections = await workspace.collections();
  if (collections.length === 0) {
    return "The user can read no collections.";
  }
  if (depth === undefined) {
    return [
      `${plural(collections.length, "collection")}:`,
      ...collections.map((collection) => collectionLine(collection, context)),
      "",
      "Give collection to see its document tree, or give depth alone (for example depth 10) to see the trees of all collections in one call.",
    ].join("\n");
  }

  const budget = treeBudget();
  const blocks: string[] = [];
  let shown = 0;
  let truncated = false;
  // Trees are read in small batches, and reading stops when the output is full:
  // a workspace with many collections must not cause one call per collection.
  for (let start = 0; start < collections.length; start += TREE_BATCH) {
    const batch = collections.slice(start, start + TREE_BATCH);
    if (truncated || budget.left <= 0) {
      truncated = true;
      blocks.push(...batch.map((collection) => `${collectionLine(collection, context)}\n  (not shown: give collection to see it)`));
      continue;
    }
    // A tree that fails does not fail the others.
    const trees = await Promise.allSettled(batch.map((collection) => workspace.tree(collection.id)));
    // Look up empty documents only for the trees that the output will show.
    let left = budget.left;
    const empties = await Promise.all(
      trees.map((result, index) => {
        if (result.status === "rejected" || !result.value || result.value.length === 0 || left <= 0) {
          return undefined;
        }
        left -= visibleNodes(result.value, depth);
        return emptyDocuments(batch[index]!.id, countNodes(result.value), EMPTY_LOOKUP_OVERVIEW, context);
      }),
    );
    batch.forEach((collection, index) => {
      const result = trees[index]!;
      if (result.status === "rejected" || result.value === undefined) {
        blocks.push(`${collectionLine(collection, context)}\n  (the tree is not readable)`);
        return;
      }
      const tree = result.value;
      const empty = empties[index];
      if (tree.length === 0) {
        blocks.push(`${collectionLine(collection, context)}\n  (no published documents; drafts are not in the tree)`);
        return;
      }
      const header = `${collectionLine(collection, context)} | ${plural(countNodes(tree), "published document")}`;
      if (budget.left <= 0) {
        truncated = true;
        blocks.push(`${header}\n  (not shown: give collection to see them)`);
        return;
      }
      const rendered = renderTree(tree, depth, budget, 1, empty);
      shown += rendered.lines.length;
      truncated ||= rendered.truncated;
      blocks.push([header, ...rendered.lines].join("\n"));
    });
  }
  return [`${plural(collections.length, "collection")}, top ${plural(depth, "level")} of each:`, "", blocks.join("\n\n"), ...(truncated ? ["", truncatedNote(depth, "all", shown)] : [])].join("\n");
}

async function showCollection(collection: OutlineCollection, givenDepth: number | undefined, context: ToolContext): Promise<string> {
  const tree = await context.workspace.tree(collection.id);
  if (tree === undefined) {
    throw new ToolInputError(`The document tree of the collection "${displayTitle(collection.name)}" is not readable for this user.`);
  }
  const total = countNodes(tree);
  const depth = depthFor(givenDepth, total);
  const header = collectionLine(collection, context);
  if (total === 0) {
    return `${header}\nNo published documents. ${NOT_IN_TREE} For drafts and archived documents use search_documents with status.`;
  }
  const rendered = renderTree(tree, depth, treeBudget(), 0, await emptyDocuments(collection.id, total, EMPTY_LOOKUP_ONE, context));
  return [header, `${plural(total, "published document")}, ${levels(depth, rendered)}:`, ...rendered.lines, ...(rendered.truncated ? ["", truncatedNote(depth, "one", rendered.lines.length)] : [])].join("\n");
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

async function showDocument(reference: string, givenDepth: number | undefined, context: ToolContext): Promise<string> {
  const { workspace } = context;
  const document = await workspace.resolveDocument(reference);
  const name = `"${displayTitle(document.title)}" [${shortId(document)}]`;

  // Only published documents are in a tree. Say which status the document has, without reading the tree.
  const status = documentStatus(document);
  if (status !== "published") {
    const article = status === "archived" ? "an archived document" : status === "deleted" ? "a deleted document (in the trash)" : "a draft";
    throw new ToolInputError(`The document ${name} is ${article}, so it has no place in a tree. ${NOT_IN_TREE} To list such documents, use search_documents with status "${status}".`);
  }
  if (!document.collectionId) {
    throw new ToolInputError(`The document ${name} is not in a collection, so it has no place in a tree.`);
  }

  const [collection, tree] = await Promise.all([workspace.collection(document.collectionId), workspace.tree(document.collectionId)]);
  if (tree === undefined) {
    throw new ToolInputError(`The document tree of the collection of ${name} is not readable for this user. The document itself is readable: use read_document.`);
  }
  const found = findNode(tree, document.id);
  if (!found) {
    throw new ToolInputError(`The document ${name} is not in the tree of its collection. Use read_document to read it.`);
  }
  const location = [...(collection ? [collection.name] : []), ...found.ancestors].map(displayTitle).join(" › ");
  const children = found.node.children ?? [];
  const empty = children.length > 0 ? await emptyDocuments(document.collectionId, countNodes(tree), EMPTY_LOOKUP_ONE, context) : undefined;
  const header = `[${shortId(found.node)}] ${displayTitle(found.node.title)}${typeof document.text === "string" && document.text.trim() === "" ? " (empty)" : ""}${location ? ` (in: ${location})` : ""}`;
  if (children.length === 0) {
    return `${header}\nNo documents below this document.`;
  }
  const depth = depthFor(givenDepth, countNodes(children));
  const rendered = renderTree(children, depth, treeBudget(), 0, empty);
  return [header, `${plural(countNodes(children), "document")} below, ${levels(depth, rendered)}:`, ...rendered.lines, ...(rendered.truncated ? ["", truncatedNote(depth, "one", rendered.lines.length)] : [])].join("\n");
}

export const registerBrowseCollections: ToolRegistrar = (server, context) => {
  server.registerTool(
    "browse_collections",
    {
      title: "Browse collections",
      description:
        "Shows how the workspace is organized. Without parameters: the list of collections, with a mark on those where the user cannot create documents, and \"about:\" with the description of a collection that has one. " +
        "With collection or document: the tree of published documents below it, as an indented list of ids in [brackets] and titles; (empty) marks a document that has no text at all (its children can have text). With depth alone: the top levels of every collection in one call. " +
        "Use it to find where a document is or where a new one belongs. To find documents by content, date or status, use search_documents.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema,
    },
    guarded(async (input: Input) => {
      const document = input.document?.trim();
      const collection = input.collection?.trim();
      if (document && collection) {
        throw new ToolInputError("Give document or collection, not both. document alone shows the tree below that document.");
      }
      if (document) {
        return ok(await showDocument(document, input.depth, context));
      }
      if (collection) {
        return ok(await showCollection(await context.workspace.resolveCollection(collection), input.depth, context));
      }
      return ok(await listCollections(input.depth, context));
    }),
  );
};
