import { z } from "zod";
import type { OutlineCollection } from "../outline/types.js";
import { shortId } from "../outline/workspace.js";
import { displayTitle } from "./format.js";
import { guarded, ok, ToolInputError } from "./result.js";
import type { ToolContext, ToolRegistrar } from "./types.js";

const inputSchema = z.object({
  action: z.enum(["create", "update"]).describe('"create": a new collection. "update": change an existing one.'),
  collection: z.string().optional().describe('For "update": the collection id in [brackets] or its URL.'),
  name: z.string().optional().describe('The name. Needed for "create".'),
  description: z.string().optional().describe("A markdown description. An empty string removes it."),
  access: z
    .enum(["read_write", "read", "private"])
    .optional()
    .describe('What all workspace members can do: "read_write" (edit), "read" (only read), or "private" (hidden from other members; workspace admins still see it). Default for "create": "read_write".'),
  icon: z.string().optional().describe('An emoji (safest), or an Outline icon name such as "collection", "book", "code" or "beaker". Outline refuses other names.'),
  color: z.string().optional().describe('The icon color as a hex value, for example "#FF0000".'),
});

type Input = z.infer<typeof inputSchema>;

const PERMISSION: Record<NonNullable<Input["access"]>, string | null> = { read_write: "read_write", read: "read", private: null };

function line(collection: OutlineCollection): string {
  const access = collection.permission === "read_write" ? "members can edit" : collection.permission === "read" ? "members can read" : "private";
  return `[${shortId(collection)}] ${displayTitle(collection.name)} | ${access}`;
}

async function manage(input: Input, context: ToolContext): Promise<string> {
  const body: Record<string, unknown> = {};
  if (input.name !== undefined) {
    if (input.name.trim() === "") {
      throw new ToolInputError("name must not be empty.");
    }
    body.name = input.name.trim();
  }
  if (input.description !== undefined) {
    body.description = input.description === "" ? null : input.description;
  }
  if (input.access !== undefined) {
    body.permission = PERMISSION[input.access];
  }
  if (input.icon !== undefined) {
    body.icon = input.icon.trim() === "" ? null : input.icon.trim();
  }
  if (input.color !== undefined) {
    if (input.color !== "" && !/^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})$/.test(input.color)) {
      throw new ToolInputError(`color "${input.color}" is not a hex color such as "#FF0000".`);
    }
    body.color = input.color === "" ? null : input.color;
  }

  if (input.action === "create") {
    // collections.create does not accept null for icon. A new collection has no value to remove, so leave cleared fields out.
    for (const key of Object.keys(body)) {
      if (body[key] === null && key !== "permission") {
        delete body[key];
      }
    }
    if (input.collection !== undefined) {
      throw new ToolInputError('action "create" does not accept collection. Use action "update" to change an existing collection.');
    }
    if (body.name === undefined) {
      throw new ToolInputError('action "create" needs name.');
    }
    const created = (await context.client.post<OutlineCollection>("collections.create", { permission: "read_write", ...body })).data;
    return `Created the collection ${line(created)}. Create documents in it with create_document and collection ${shortId(created)}.`;
  }

  if (!input.collection?.trim()) {
    throw new ToolInputError('action "update" needs collection.');
  }
  if (Object.keys(body).length === 0) {
    throw new ToolInputError('Nothing to change. Give name, description, access, icon or color.');
  }
  const collection = await context.workspace.resolveCollection(input.collection);
  if (collection.ownerId && (body.name !== undefined || body.permission !== undefined)) {
    throw new ToolInputError(`${displayTitle(collection.name)} is a personal collection: its name and access cannot change.`);
  }
  if (collection.archivedAt) {
    throw new ToolInputError(`${displayTitle(collection.name)} is archived, and Outline does not change an archived collection. Restore it in Outline first.`);
  }
  const updated = (await context.client.post<OutlineCollection>("collections.update", { id: collection.id, ...body })).data;
  const fields = Object.keys(body).map((key) => (key === "permission" ? "access" : key));
  const changed = fields.length > 1 ? `${fields.slice(0, -1).join(", ")} and ${fields.at(-1)}` : fields[0];
  return `Updated the ${changed} of the collection ${line(updated)}.`;
}

export const registerManageCollection: ToolRegistrar = (server, context) => {
  server.registerTool(
    "manage_collection",
    {
      title: "Create or update collection",
      description: "Creates a collection, or changes the name, description, access, icon or color of one. A change needs the right to manage the collection. To archive or delete a collection, use delete_collection.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema,
    },
    guarded(async (input: Input) => ok(await manage(input, context))),
  );
};
