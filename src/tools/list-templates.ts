import { z } from "zod";
import { parseReference } from "../outline/ids.js";
import { prosemirrorToMarkdown } from "../outline/prosemirror-markdown.js";
import type { ProsemirrorNode } from "../outline/prosemirror.js";
import type { OutlineUserRef } from "../outline/types.js";
import { shortId } from "../outline/workspace.js";
import { displayTitle, isoDate, OUTPUT_UNITS, plural, textCost } from "./format.js";
import { guarded, ok, ToolInputError } from "./result.js";
import type { ToolContext, ToolRegistrar } from "./types.js";

export interface OutlineTemplate {
  id: string;
  url: string;
  urlId?: string;
  title: string;
  data?: ProsemirrorNode | null;
  collectionId: string | null;
  updatedAt: string;
  updatedBy?: OutlineUserRef | null;
  publishedAt?: string | null;
}

const inputSchema = z.object({
  template: z.string().optional().describe("Show the content of this template as markdown: its id in [brackets] or its URL. Omit to list templates."),
  collection: z.string().optional().describe("List only the templates of this collection: its id or URL."),
  query: z.string().optional().describe("List only templates whose title contains these words."),
  limit: z.coerce.number().int().min(1).max(100).optional().describe("Maximum number of templates to list. Default 25."),
  offset: z.coerce.number().int().min(0).optional().describe("Number of templates to skip, for the next page. Default 0."),
});

type Input = z.infer<typeof inputSchema>;

async function templateLine(template: OutlineTemplate, context: ToolContext): Promise<string> {
  let scope = "workspace";
  if (template.collectionId) {
    const collection = await context.workspace.collection(template.collectionId).catch(() => undefined);
    scope = collection ? `collection ${displayTitle(collection.name)}` : "collection";
  }
  return `[${shortId(template)}] ${displayTitle(template.title)} | ${scope} | updated ${isoDate(template.updatedAt)}${template.publishedAt === null ? " | draft" : ""}`;
}

/**
 * The markdown of a template, as Outline itself writes it. The REST API returns templates as ProseMirror JSON only,
 * so the markdown comes from the `fetch` tool of the MCP server that is built into Outline. When that server is not
 * available, the JSON is converted here, which can differ in details.
 */
async function templateMarkdown(template: OutlineTemplate, context: ToolContext): Promise<{ markdown: string; exact: boolean }> {
  try {
    const result = await context.client.callBuiltinTool("fetch", { resource: "template", id: template.id });
    if (!result.isError && result.texts.length >= 2) {
      return { markdown: result.texts[1]!, exact: true };
    }
  } catch {
    // Use the conversion below.
  }
  return { markdown: prosemirrorToMarkdown(template.data), exact: false };
}

async function showTemplate(reference: string, context: ToolContext): Promise<string> {
  const id = parseReference("template", reference);
  const template = (await context.client.post<OutlineTemplate>("templates.info", { id })).data;
  const [line, content] = await Promise.all([templateLine(template, context), templateMarkdown(template, context)]);
  const body = withinBudget(content.markdown);
  return [
    line,
    `To use it: create_document with template set to this id.${content.exact ? "" : " The content below is converted from the stored format and can differ in details."}`,
    "---",
    body.text || "(the template is empty)",
    ...(body.cut ? ["", `(The template is longer than the output limit: lines 1-${body.shown} of ${body.total} are shown. To read the rest, create a document from it and use read_document.)`] : []),
  ].join("\n");
}

/** The lines of a text that fit into the output budget, with a reserve for the header lines. */
function withinBudget(text: string): { text: string; cut: boolean; shown: number; total: number } {
  const lines = text.split("\n");
  let left = OUTPUT_UNITS - 2_000;
  let shown = 0;
  for (const line of lines) {
    const cost = textCost(line) + 1;
    if (cost > left) {
      break;
    }
    left -= cost;
    shown += 1;
  }
  return { text: lines.slice(0, shown).join("\n"), cut: shown < lines.length, shown, total: lines.length };
}

async function listTemplates(input: Input, context: ToolContext): Promise<string> {
  const limit = input.limit ?? 25;
  const offset = input.offset ?? 0;
  const body: Record<string, unknown> = { limit, offset, sort: "title", direction: "ASC" };
  if (input.collection?.trim()) {
    body.collectionId = (await context.workspace.resolveCollection(input.collection)).id;
  }
  if (input.query?.trim()) {
    body.query = input.query.trim();
  }
  const response = await context.client.post<OutlineTemplate[]>("templates.list", body);
  const templates = response.data;
  const total = response.pagination?.total;
  if (templates.length === 0) {
    if (offset > 0) {
      return `No templates at offset ${offset}.`;
    }
    return body.collectionId || body.query ? "No templates match." : "There are no templates that the user can read.";
  }
  await context.workspace.prepareCollections(templates.map((template) => template.collectionId));
  const lines = await Promise.all(templates.map((template) => templateLine(template, context)));
  const more = total !== undefined && offset + templates.length < total ? ` Use offset=${offset + templates.length} for the next page.` : "";
  const head = total !== undefined ? `${plural(total, "template")}.${more}` : `${plural(templates.length, "template")}.`;
  return [head, ...lines, "", "Give template to see the content of one."].join("\n");
}

export const registerListTemplates: ToolRegistrar = (server, context) => {
  server.registerTool(
    "list_templates",
    {
      title: "List templates",
      description: "Lists the document templates that the user can use, or shows the content of one template as markdown. To create a document from a template, give its id to create_document.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema,
    },
    guarded(async (input: Input) => {
      const template = input.template?.trim();
      if (template) {
        const extra = (["collection", "query", "limit", "offset"] as const).filter((name) => input[name] !== undefined && input[name] !== "");
        if (extra.length > 0) {
          throw new ToolInputError(`template shows one template and does not accept: ${extra.join(", ")}. Remove them, or remove template to list templates.`);
        }
        return ok(await showTemplate(template, context));
      }
      return ok(await listTemplates(input, context));
    }),
  );
};
