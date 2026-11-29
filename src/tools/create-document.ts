import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { parseReference } from "../outline/ids.js";
import type { OutlineDocument } from "../outline/types.js";
import { shortId } from "../outline/workspace.js";
import { displayTitle, plural } from "./format.js";
import { resolveMentions, type MentionCache } from "./mentions.js";
import { describeError, guarded, ToolInputError } from "./result.js";
import { OutlineApiError } from "../outline/client.js";
import type { ToolContext, ToolRegistrar } from "./types.js";

/** Upper limit for the documents of one call. Outline allows 25 document creations per minute. */
export const MAX_DOCUMENTS = 10;

interface Node {
  title?: string;
  text?: string;
  children?: Node[];
}

// Three levels of children, written out: a recursive schema becomes a self-referencing $ref in tools/list,
// which some clients and model APIs cannot read.
const childTitle = z.string().optional().describe("The title. Can be omitted when text starts with a level 1 heading.");
const childText = z.string().optional().describe("Markdown content.");
const level3 = z.object({ title: childTitle, text: childText });
const level2 = z.object({ title: childTitle, text: childText, children: z.array(level3).optional().describe("Documents below this one.") });
const childSchema = z.object({ title: childTitle, text: childText, children: z.array(level2).optional().describe("Documents below this one.") });

const inputSchema = z.object({
  title: z.string().optional().describe("The title. Can be omitted when text starts with a level 1 heading, or when template gives one."),
  text: z.string().optional().describe("Markdown content. Write @[Display Name] to mention a user. Cannot be combined with template."),
  collection: z.string().optional().describe('Create the document at the top of this collection: its id in [brackets], its URL, or "personal" for the private collection of the user.'),
  parent: z.string().optional().describe("Create the document below this document: its id or URL. Use instead of collection."),
  template: z.string().optional().describe("Fill the document from this template: its id from list_templates. Cannot be combined with text."),
  publish: z.boolean().optional().describe("Default true. false creates a draft that only the user sees."),
  children: z
    .array(childSchema)
    .optional()
    .describe(`Documents to create below the new document, each with title, text and its own children, three levels deep. At most ${MAX_DOCUMENTS} documents in one call, counted with the first.`),
});

type Input = z.infer<typeof inputSchema>;

function countNodes(nodes: Node[] = []): number {
  return nodes.reduce((total, node) => total + 1 + countNodes(node.children), 0);
}

/**
 * Outline stores the title apart from the content, so content must not start with a level 1 heading.
 * A leading "# Heading" becomes the title when no title is given, and is removed when it repeats the title.
 */
export function splitTitle(title: string | undefined, text: string | undefined): { title: string | undefined; text: string | undefined } {
  if (text === undefined) {
    return { title, text };
  }
  // Blank lines, then a CommonMark ATX level 1 heading: up to 3 spaces, "#", a space or tab, optional closing #'s.
  const match = /^(?:[ \t]*\r?\n)* {0,3}#[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*\r?(?:\n|$)/.exec(text);
  const heading = match?.[1]?.trim();
  if (!match || !heading || /^#+$/.test(heading)) {
    return { title, text };
  }
  // Remove one blank line after the heading, not more.
  const rest = text.slice(match[0].length).replace(/^[ \t]*\r?\n/, "");
  if (title === undefined || title.trim() === "") {
    return { title: heading, text: rest };
  }
  return title.trim() === heading ? { title, text: rest } : { title, text };
}

interface Created {
  document: OutlineDocument;
  depth: number;
}

async function create(input: Input, context: ToolContext): Promise<{ text: string; isError?: boolean }> {
  const { client, workspace } = context;
  const collectionRef = input.collection?.trim();
  const parentRef = input.parent?.trim();
  if (collectionRef && parentRef) {
    throw new ToolInputError("Give collection or parent, not both. parent places the document below that document, in its collection.");
  }
  if (!collectionRef && !parentRef) {
    throw new ToolInputError('Give collection (a collection id, or "personal") or parent (a document id) to say where the document goes. browse_collections shows the options.');
  }
  if (input.template?.trim() && input.text !== undefined) {
    throw new ToolInputError("Give template or text, not both. To change a template's content, read it with list_templates and give the changed markdown as text.");
  }
  const total = 1 + countNodes(input.children);
  if (total > MAX_DOCUMENTS) {
    throw new ToolInputError(`This call would create ${total} documents; the limit is ${MAX_DOCUMENTS}. Create the rest with more calls, with parent set to a document that this call created.`);
  }
  if (input.title !== undefined && input.title.trim() === "") {
    throw new ToolInputError("title must not be empty. Omit it to take the title from a heading or a template.");
  }
  if (input.publish === false && (input.children?.length ?? 0) > 0) {
    throw new ToolInputError("Outline does not allow documents below a draft. Create the documents published, or create each draft on its own.");
  }
  const first = splitTitle(input.title, input.text);
  if (!first.title?.trim() && !input.template?.trim()) {
    throw new ToolInputError("Give a title, or start text with a level 1 heading.");
  }

  // Where the document goes.
  const location: Record<string, unknown> = {};
  let where: string;
  if (parentRef) {
    const parent = await workspace.resolveDocument(parentRef);
    if (parent.deletedAt || parent.archivedAt) {
      throw new ToolInputError(`The parent "${displayTitle(parent.title)}" is ${parent.deletedAt ? "in the trash" : "archived"}. Choose another parent.`);
    }
    if (!parent.publishedAt) {
      throw new ToolInputError(`The parent "${displayTitle(parent.title)}" is a draft, and Outline does not allow documents below a draft. Publish it first (organize_document), or choose another parent.`);
    }
    location.parentDocumentId = parent.id;
    where = `below "${displayTitle(parent.title)}" [${shortId(parent)}]`;
  } else if (collectionRef!.toLowerCase() === "personal") {
    location.collectionId = "personal";
    where = "in the personal collection";
  } else {
    const collection = await workspace.resolveCollection(collectionRef!);
    if (workspace.canCreateDocument(collection.id) === false) {
      throw new ToolInputError(`The user cannot create documents in the collection "${displayTitle(collection.name)}". browse_collections marks such collections read-only.`);
    }
    location.collectionId = collection.id;
    where = `in the collection "${displayTitle(collection.name)}"`;
  }
  let templateId: string | undefined;
  if (input.template?.trim()) {
    const reference = parseReference("template", input.template);
    templateId = (await client.post<{ id: string }>("templates.info", { id: reference })).data.id;
  }

  // Resolve every mention before the first write, so that a wrong name creates nothing.
  const cache: MentionCache = new Map();
  const rootInput: Node = { title: first.title, text: first.text, children: input.children };
  const resolve = async (node: Node): Promise<Node> => {
    // The root was split above; splitting it again would remove a second heading.
    const split = node === rootInput ? { title: node.title, text: node.text } : splitTitle(node.title, node.text);
    if (node !== rootInput && node.title !== undefined && node.title.trim() === "") {
      throw new ToolInputError("A child title must not be empty. Omit it to take the title from a level 1 heading of its text.");
    }
    if (!split.title?.trim() && node !== rootInput) {
      throw new ToolInputError("Each child needs a title, or text that starts with a level 1 heading.");
    }
    const children: Node[] = [];
    for (const child of node.children ?? []) {
      children.push(await resolve(child));
    }
    return { title: split.title, text: split.text === undefined ? undefined : await resolveMentions(split.text, context, cache), children };
  };
  const tree = await resolve(rootInput);
  const publish = input.publish ?? true;

  const created: Created[] = [];
  let currentTitle = "";
  const createNode = async (node: Node, place: Record<string, unknown>, depth: number, isFirst: boolean): Promise<void> => {
    const body: Record<string, unknown> = { ...place, publish };
    if (node.title !== undefined) {
      body.title = node.title;
    }
    if (node.text !== undefined) {
      body.text = node.text;
    }
    if (isFirst && templateId) {
      body.templateId = templateId;
    }
    currentTitle = node.title ?? "(from the template)";
    const document = (await client.post<OutlineDocument>("documents.create", body)).data;
    created.push({ document, depth });
    for (const child of node.children ?? []) {
      await createNode(child, { parentDocumentId: document.id }, depth + 1, false);
    }
  };

  const report = () =>
    created.map(({ document, depth }) => `${"  ".repeat(depth)}- [${shortId(document)}] ${displayTitle(document.title)} | rev ${document.revision}${document.publishedAt ? "" : " | draft"}`);
  try {
    await createNode(tree, location, 0, true);
  } catch (error) {
    if (created.length === 0) {
      throw error;
    }
    const refusedAccess = error instanceof OutlineApiError && (error.status === 401 || error.status === 403);
    return {
      isError: true,
      text: [
        `Created ${created.length} of ${plural(total, "document")} ${where}, then the document "${displayTitle(currentTitle)}" failed: ${describeError(error)}`,
        "Created:",
        ...report(),
        ...(refusedAccess ? [] : ["Create the rest with parent set to one of these ids."]),
      ].join("\n"),
    };
  }
  const head = total === 1 ? `Created ${where}:` : `Created ${plural(total, "document")} ${where}:`;
  return { text: [head, ...report(), `URL: ${context.publicUrl}${created[0]!.document.url}`].join("\n") };
}

export const registerCreateDocument: ToolRegistrar = (server, context) => {
  server.registerTool(
    "create_document",
    {
      title: "Create document",
      description:
        "Creates a document from markdown or from a template, at the top of a collection or below another document, optionally with child documents. " +
        "Returns the id of each new document. Use browse_collections to choose where it goes.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema,
    },
    guarded(async (input: Input): Promise<CallToolResult> => {
      const result = await create(input, context);
      return { content: [{ type: "text", text: result.text }], ...(result.isError ? { isError: true } : {}) };
    }),
  );
};
