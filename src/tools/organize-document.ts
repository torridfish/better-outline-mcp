import { z } from "zod";
import type { OutlineDocument } from "../outline/types.js";
import { shortId } from "../outline/workspace.js";
import { displayTitle, documentStatus } from "./format.js";
import { guarded, ok, ToolInputError } from "./result.js";
import { OutlineApiError } from "../outline/client.js";
import type { ToolContext, ToolRegistrar } from "./types.js";

const inputSchema = z.object({
  action: z
    .enum(["move", "publish", "unpublish", "restore", "duplicate"])
    .describe(
      '"move": to another place. "publish": a draft. "unpublish": make a published document a draft again. "restore": an archived document or one in the trash. "duplicate": copy a document.',
    ),
  document: z.string().describe("The document: its id in [brackets] or its URL."),
  collection: z
    .string()
    .optional()
    .describe(
      'For "move", "publish", "restore" and "duplicate": put the document at the top of this collection (id, URL, or "personal"). Use instead of parent. Without collection and parent, "restore" uses the original place and "duplicate" the top of the same collection.',
    ),
  parent: z.string().optional().describe('For "move", "publish" and "duplicate": put the document below this document (id or URL). Use instead of collection.'),
  position: z.coerce.number().int().min(0).optional().describe('For "move": the position among its siblings after the move, 0 is first. Default: last.'),
  title: z.string().optional().describe('For "duplicate": the title of the copy. Default: the original title.'),
  with_children: z.boolean().optional().describe('For "duplicate": also copy the documents below it. Default false.'),
});

type Input = z.infer<typeof inputSchema>;

const ACCEPTS: Record<Input["action"], Array<keyof Input>> = {
  move: ["collection", "parent", "position"],
  publish: ["collection", "parent"],
  unpublish: [],
  restore: ["collection"],
  duplicate: ["collection", "parent", "title", "with_children"],
};

const name = (document: OutlineDocument) => `[${shortId(document)}] ${displayTitle(document.title)}`;

/** Resolves collection or parent into the body fields of the Outline API, and a description of the place. */
async function place(input: Input, context: ToolContext): Promise<{ body: Record<string, unknown>; where: string } | undefined> {
  const collection = input.collection?.trim();
  const parent = input.parent?.trim();
  if (collection && parent) {
    throw new ToolInputError("Give collection or parent, not both. parent puts the document below that document, in its collection.");
  }
  if (parent) {
    const target = await context.workspace.resolveDocument(parent);
    if (target.deletedAt || target.archivedAt) {
      throw new ToolInputError(`The parent ${name(target)} is ${target.deletedAt ? "in the trash" : "archived"}. Choose another parent.`);
    }
    if (!target.publishedAt) {
      throw new ToolInputError(`The parent ${name(target)} is a draft, and Outline does not allow documents below a draft. Publish it first, or choose another parent.`);
    }
    return { body: { parentDocumentId: target.id, ...(target.collectionId ? { collectionId: target.collectionId } : {}) }, where: `below ${name(target)}` };
  }
  if (collection) {
    if (collection.toLowerCase() === "personal") {
      // documents.create accepts "personal", but move, update, duplicate and restore need the UUID.
      const personal = await context.workspace.personalCollection();
      if (!personal) {
        throw new ToolInputError('The user has no personal collection yet. create_document with collection "personal" creates it.');
      }
      return { body: { collectionId: personal.id }, where: "in the personal collection" };
    }
    const target = await context.workspace.resolveCollection(collection);
    if (target.archivedAt) {
      throw new ToolInputError(`The collection "${displayTitle(target.name)}" is archived. Choose another collection.`);
    }
    if (context.workspace.canCreateDocument(target.id) === false) {
      throw new ToolInputError(`The user cannot add documents to the collection "${displayTitle(target.name)}" (read-only).`);
    }
    return { body: { collectionId: target.id }, where: `in the collection "${displayTitle(target.name)}"` };
  }
  return undefined;
}

async function organize(input: Input, context: ToolContext): Promise<string> {
  const given = (key: keyof Input) => input[key] !== undefined && input[key] !== "" && !(typeof input[key] === "string" && (input[key] as string).trim() === "");
  const extra = (["collection", "parent", "position", "title", "with_children"] as const).filter((key) => given(key) && !ACCEPTS[input.action].includes(key));
  if (extra.length > 0) {
    throw new ToolInputError(`action "${input.action}" does not accept: ${extra.join(", ")}. Remove them.`);
  }
  if (input.action === "move" && !given("collection") && !given("parent")) {
    throw new ToolInputError('action "move" needs collection or parent.');
  }

  const { client, workspace } = context;
  const document = await workspace.resolveDocument(input.document);
  const status = documentStatus(document);
  // The status decides first, so that a wrong action costs no lookups of the target.
  const fits: Record<Input["action"], boolean> = {
    move: status === "published",
    publish: status === "draft",
    unpublish: status === "published",
    restore: status === "archived" || status === "deleted",
    duplicate: status === "published" || status === "draft",
  };
  if (!fits[input.action]) {
    const article = status === "draft" ? "a draft" : status === "deleted" ? "in the trash" : status;
    const hint: Record<Input["action"], string> = {
      move: status === "draft" ? 'Only published documents can be moved; use "publish" with collection or parent for a draft.' : 'Use "restore" first.',
      publish: "Only a draft can be published.",
      unpublish: status === "draft" ? "It is a draft already." : 'Use "restore" first.',
      restore: "To go back to an older revision, use read_history to compare and edit_document to change the text.",
      duplicate: 'Use "restore" first.',
    };
    throw new ToolInputError(`${name(document)} is ${article}. ${hint[input.action]}`);
  }
  const target = await place(input, context);

  switch (input.action) {
    case "move": {
      if (target!.body.parentDocumentId === document.id) {
        throw new ToolInputError("A document cannot be moved below itself.");
      }
      let index = input.position;
      if (index !== undefined) {
        // Outline counts the position before it takes the document out of its siblings. Within the same parent, a
        // position after the current one is one too small, so add one to get the position after the move.
        const sameCollection = target!.body.collectionId === document.collectionId;
        const sameParent = (target!.body.parentDocumentId ?? null) === (document.parentDocumentId ?? null);
        if (sameCollection && sameParent && document.collectionId) {
          const tree = await workspace.tree(document.collectionId).catch(() => undefined);
          const siblings = document.parentDocumentId ? (await workspace.locate({ id: document.parentDocumentId, collectionId: document.collectionId }))?.node.children : tree;
          const current = siblings?.findIndex((sibling) => sibling.id === document.id) ?? -1;
          if (current >= 0 && current < index) {
            index += 1;
          }
        }
      }
      const body = { id: document.id, ...target!.body, ...(index !== undefined ? { index } : {}) };
      await client.post("documents.move", body);
      return `Moved ${name(document)} ${target!.where}${input.position !== undefined ? ` at position ${input.position}` : ""}.`;
    }
    case "publish": {
      if (!target && !document.collectionId && !document.parentDocumentId) {
        throw new ToolInputError(`${name(document)} has no place yet. Give collection or parent to say where to publish it.`);
      }
      let published = false;
      if (target) {
        // Move the draft first: documents.update ignores a new collection for a draft that has one, and a failed
        // move then leaves the draft unpublished. A move into a personal collection also publishes it.
        const moved = (await client.post<{ documents?: OutlineDocument[] }>("documents.move", { id: document.id, ...target.body })).data;
        published = Boolean(moved.documents?.find((item) => item.id === document.id)?.publishedAt);
      }
      if (!published) {
        try {
          await client.post<OutlineDocument>("documents.update", { id: document.id, publish: true });
        } catch (error) {
          if (target) {
            throw new ToolInputError(`${name(document)} was moved ${target.where}, but publishing it failed (${error instanceof Error ? error.message : String(error)}). It is still a draft there.`);
          }
          throw error;
        }
      }
      return `Published ${name(document)}${target ? ` ${target.where}` : ""}.`;
    }
    case "unpublish": {
      const collection = document.collectionId ? await workspace.collection(document.collectionId).catch(() => undefined) : undefined;
      if (collection?.ownerId) {
        throw new ToolInputError(`${name(document)} is in a personal collection, which only its owner sees, so Outline does not unpublish it.`);
      }
      await client.post("documents.unpublish", { id: document.id });
      return `Unpublished ${name(document)}: it is a draft now, owned by the user, and its public share links no longer work.`;
    }
    case "restore": {
      let restored: OutlineDocument;
      try {
        restored = (await client.post<OutlineDocument>("documents.restore", { id: document.id, ...(target?.body.collectionId ? { collectionId: target.body.collectionId } : {}) })).data;
      } catch (error) {
        if (!target && error instanceof OutlineApiError && error.status === 400) {
          throw new ToolInputError(`${name(document)} cannot go back to its original place: its collection was deleted or archived. Give collection (from browse_collections, or "personal").`);
        }
        throw error;
      }
      const location = await workspace.breadcrumb(restored).catch(() => undefined);
      return `Restored ${name(restored)} from the ${status === "deleted" ? "trash" : "archive"}${location ? ` (in: ${location})` : ""}.`;
    }
    case "duplicate": {
      const body: Record<string, unknown> = { id: document.id, ...(target?.body ?? {}) };
      if (input.title !== undefined) {
        if (input.title.trim() === "") {
          throw new ToolInputError("title must not be empty. Omit it to keep the original title.");
        }
        body.title = input.title.trim();
      }
      if (input.with_children) {
        body.recursive = true;
      }
      const response = await client.post<OutlineDocument | { documents: OutlineDocument[] }>("documents.duplicate", body);
      const copies = Array.isArray((response.data as { documents?: OutlineDocument[] }).documents) ? (response.data as { documents: OutlineDocument[] }).documents : [response.data as OutlineDocument];
      return [`Duplicated ${name(document)}${target ? ` ${target.where}` : ""}:`, ...copies.map((copy) => `- ${name(copy)}`)].join("\n");
    }
  }
}

export const registerOrganizeDocument: ToolRegistrar = (server, context) => {
  server.registerTool(
    "organize_document",
    {
      title: "Organize document",
      description:
        "Moves a document, publishes or unpublishes it, restores it from the archive or the trash, or duplicates it. Does not delete: use archive_or_trash_document for that. Use browse_collections to choose a place.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema,
    },
    guarded(async (input: Input) => ok(await organize(input, context))),
  );
};
