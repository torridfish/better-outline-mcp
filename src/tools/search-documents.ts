import { z } from "zod";
import { isUuid } from "../outline/ids.js";
import type { OutlineDocument, OutlineSearchResult } from "../outline/types.js";
import { shortId } from "../outline/workspace.js";
import { cleanSnippet, displayTitle, documentStatus, isoDate, plural } from "./format.js";
import { guarded, ok, ToolInputError } from "./result.js";
import type { ToolContext, ToolRegistrar } from "./types.js";

const inputSchema = z.object({
  query: z
    .string()
    .optional()
    .describe("Words to search for in titles and content. Omit to list documents by the filters below, newest first."),
  title_only: z.boolean().optional().describe("Match the query against titles only. Needs query. Default false."),
  collection: z.string().optional().describe("Limit to one collection: its id in [brackets] from browse_collections, or its URL."),
  under: z
    .string()
    .optional()
    .describe("Limit to one part of the tree: a document id or URL. With query: that document and all documents below it. Without query: its direct children only."),
  status: z
    .enum(["published", "draft", "archived", "deleted"])
    .optional()
    .describe('Default "published". "draft": unpublished documents. "archived": archived documents. "deleted": documents in the trash (accepts no query and no filters; sort cannot be "relevance").'),
  created_by: z.string().optional().describe('Limit to documents that this user created: a user id from list_users, or "me".'),
  edited_by: z.string().optional().describe('Limit to documents that this user created or edited at any time: a user id from list_users, or "me".'),
  updated_after: z
    .string()
    .optional()
    .describe('Limit to documents updated at or after this time: an ISO 8601 date ("2026-11-01", read as 00:00 UTC), a date-time with seconds and offset ("2026-11-01T09:00:00+08:00"), or a duration before now ("-P7D" is 7 days ago).'),
  updated_before: z.string().optional().describe("Limit to documents updated at or before this time. Same formats as updated_after."),
  links_to: z.string().optional().describe("Limit to documents that contain a link to this document (backlinks): a document id or URL. Cannot be combined with query."),
  sort: z
    .enum(["relevance", "updated", "created", "title"])
    .optional()
    .describe('Default "relevance" with query, "updated" (newest first) without. "relevance" needs query.'),
  limit: z.coerce.number().int().min(1).max(50).optional().describe("Maximum number of results. Default 20, maximum 50."),
  offset: z.coerce.number().int().min(0).optional().describe("Number of results to skip, for the next page. Default 0."),
  response_format: z
    .enum(["concise", "detailed"])
    .optional()
    .describe('Default "concise": id, title, location, update date, revision and the matching text. "detailed" adds the URL, creation date, creator and last editor.'),
});

type Input = z.infer<typeof inputSchema>;

interface Filter {
  field: string;
  operator: string;
  value?: string;
}

interface Hit {
  document: OutlineDocument;
  context?: string;
}

interface Page {
  hits: Hit[];
  total?: number;
}

const dateSchema = z.iso.date();
const dateTimeSchema = z.iso.datetime({ offset: true });
/** A negative ISO 8601 duration in the forms that Outline accepts: weeks alone, or years to seconds without weeks. */
const DURATION = /^-P(?:\d+W|(?=\d|T\d)(?:\d+Y)?(?:\d+M)?(?:\d+D)?(?:T(?=\d)(?:\d+H)?(?:\d+M)?(?:\d+S)?)?)$/;

/** Checks a time filter with the same rules as Outline, so that a wrong value gets a message that says how to correct it. */
export function timeValue(name: string, value: string): string {
  const trimmed = value.trim();
  if (dateSchema.safeParse(trimmed).success || dateTimeSchema.safeParse(trimmed).success || DURATION.test(trimmed)) {
    return trimmed;
  }
  throw new ToolInputError(
    `${name} "${value}" is not valid. Give an ISO 8601 date ("2026-11-01"), a date-time with seconds and offset ("2026-11-01T09:00:00+08:00"), or a duration before now ("-P7D", "-P2W", "-PT12H").`,
  );
}

function userId(name: string, value: string, context: ToolContext): string {
  const trimmed = value.trim();
  if (trimmed.toLowerCase() === "me") {
    return context.user.id;
  }
  if (isUuid(trimmed)) {
    return trimmed.toLowerCase();
  }
  throw new ToolInputError(`${name} "${value}" is not a user id. Give "me", or the id of a user from list_users. Names are not accepted.`);
}

/** Reads the document that a filter refers to. A document in the trash cannot be the target of a filter. */
async function filterTarget(name: string, reference: string, context: ToolContext): Promise<string> {
  const document = await context.workspace.resolveDocument(reference);
  if (document.deletedAt) {
    throw new ToolInputError(`${name} refers to "${displayTitle(document.title)}", which is in the trash. Give a document that is not deleted.`);
  }
  return document.id;
}

const STATUS_FILTERS: Record<"published" | "draft" | "archived", Filter[]> = {
  published: [
    { field: "archivedAt", operator: "isNull" },
    { field: "publishedAt", operator: "isNotNull" },
  ],
  draft: [
    { field: "archivedAt", operator: "isNull" },
    { field: "publishedAt", operator: "isNull" },
  ],
  archived: [{ field: "archivedAt", operator: "isNotNull" }],
};

const SORTS: Record<"updated" | "created" | "title", { sort: string; direction: "ASC" | "DESC" }> = {
  updated: { sort: "updatedAt", direction: "DESC" },
  created: { sort: "createdAt", direction: "DESC" },
  title: { sort: "title", direction: "ASC" },
};

async function search(input: Input, context: ToolContext): Promise<Page> {
  const { client, workspace } = context;
  const query = input.query?.trim() || undefined;
  const status = input.status ?? "published";
  const limit = input.limit ?? 20;
  const offset = input.offset ?? 0;

  const given = (value: string | undefined) => value !== undefined && value.trim() !== "";

  // The trash is checked first: its messages must not ask for a parameter that the trash does not accept.
  if (status === "deleted") {
    const unsupported = [
      query ? "query" : "",
      input.title_only ? "title_only" : "",
      ...(["collection", "under", "created_by", "edited_by", "updated_after", "updated_before", "links_to"] as const).filter((name) => given(input[name])),
      input.sort === "relevance" ? 'sort "relevance"' : "",
    ].filter(Boolean);
    if (unsupported.length > 0) {
      throw new ToolInputError(`status "deleted" lists the trash and does not accept: ${unsupported.join(", ")}. Remove these parameters and filter the result yourself.`);
    }
    const sort = input.sort && input.sort !== "relevance" ? SORTS[input.sort] : undefined;
    const response = await client.post<OutlineDocument[]>("documents.deleted", { limit, offset, ...(sort ?? {}) });
    return { hits: response.data.map((document) => ({ document })), total: response.pagination?.total };
  }

  if (input.title_only && !query) {
    throw new ToolInputError("title_only needs a query. Give query, or remove title_only.");
  }
  if (input.sort === "relevance" && !query) {
    throw new ToolInputError('sort "relevance" needs a query. Give query, or use sort "updated", "created" or "title".');
  }
  if (given(input.links_to) && query) {
    throw new ToolInputError("links_to cannot be combined with query. Remove one of them.");
  }
  const sort = input.sort && input.sort !== "relevance" ? SORTS[input.sort] : undefined;

  const filters: Filter[] = [...STATUS_FILTERS[status]];
  if (given(input.collection)) {
    filters.push({ field: "collectionId", operator: "eq", value: (await workspace.resolveCollection(input.collection!)).id });
  }
  if (given(input.created_by)) {
    filters.push({ field: "createdById", operator: "eq", value: userId("created_by", input.created_by!, context) });
  }
  if (given(input.edited_by)) {
    filters.push({ field: "userId", operator: "eq", value: userId("edited_by", input.edited_by!, context) });
  }
  if (given(input.updated_after)) {
    filters.push({ field: "updatedAt", operator: "gte", value: timeValue("updated_after", input.updated_after!) });
  }
  if (given(input.updated_before)) {
    filters.push({ field: "updatedAt", operator: "lte", value: timeValue("updated_before", input.updated_before!) });
  }
  const under = given(input.under) ? await filterTarget("under", input.under!, context) : undefined;

  if (query) {
    if (under) {
      filters.push({ field: "documentId", operator: "eq", value: under });
    }
    const body = { query, limit, offset, filters, ...(sort ?? {}) };
    if (input.title_only) {
      const response = await client.post<OutlineDocument[]>("documents.search_titles", body);
      return { hits: response.data.map((document) => ({ document })), total: response.pagination?.total };
    }
    const response = await client.post<OutlineSearchResult[]>("documents.search", body);
    return { hits: response.data.map((result) => ({ document: result.document, context: result.context })), total: response.pagination?.total };
  }

  if (under) {
    filters.push({ field: "parentDocumentId", operator: "eq", value: under });
  }
  const body: Record<string, unknown> = { limit, offset, filters, ...(sort ?? SORTS.updated) };
  if (given(input.links_to)) {
    body.backlinkDocumentId = await filterTarget("links_to", input.links_to!, context);
  }
  const response = await client.post<OutlineDocument[]>("documents.list", body);
  return { hits: response.data.map((document) => ({ document })), total: response.pagination?.total };
}

async function formatHit(hit: Hit, detailed: boolean, context: ToolContext): Promise<string> {
  const { document } = hit;
  const status = documentStatus(document);
  // The location is extra information: a failed lookup must not lose the result.
  const location = await context.workspace.breadcrumb(document).catch(() => undefined);

  const facts = [`updated ${isoDate(document.updatedAt)}`, `rev ${document.revision}`];
  if (status !== "published") {
    facts.push(status);
  }
  if (location) {
    facts.unshift(`in: ${location}`);
  } else if (!document.collectionId) {
    facts.unshift("in: no collection (also not the personal one)");
  }
  const lines = [`[${shortId(document)}] ${displayTitle(document.title)}`, `  ${facts.join(" | ")}`];

  if (detailed) {
    const people = [`created ${isoDate(document.createdAt)}${document.createdBy?.name ? ` by ${document.createdBy.name}` : ""}`];
    if (document.updatedBy?.name) {
      people.push(`last edited by ${document.updatedBy.name}`);
    }
    if (document.tasks && document.tasks.total > 0) {
      people.push(`tasks ${document.tasks.completed}/${document.tasks.total}`);
    }
    lines.push(`  ${people.join(" | ")}`, `  url: ${context.publicUrl}${document.url}`);
  }
  // Outline returns about 250 characters. The limit only protects against a longer answer.
  const snippet = cleanSnippet(hit.context, 300);
  if (snippet) {
    lines.push(`  match: ${snippet}`);
  }
  return lines.join("\n");
}

function header(page: Page, input: Input): string {
  const offset = input.offset ?? 0;
  const limit = input.limit ?? 20;
  const count = page.hits.length;

  if (count === 0) {
    const total = page.total;
    if (offset > 0 && total === undefined) {
      return `No results at offset ${offset}. Use a smaller offset.`;
    }
    if (offset > 0 && total !== undefined && total > 0) {
      return `No results at offset ${offset}: only ${plural(total, "document")} ${total === 1 ? "matches" : "match"}.`;
    }
    const hints: string[] = [];
    if (input.query?.trim() && !input.title_only) {
      hints.push("Full-text search matches whole words: try fewer or different words.");
    }
    if (!input.status) {
      hints.push('Drafts, archived and deleted documents need the status parameter.');
    }
    return ["No documents match.", ...hints].join(" ");
  }

  const range = `Showing ${offset + 1}-${offset + count}`;
  if (page.total !== undefined) {
    const more = offset + count < page.total ? ` Use offset=${offset + count} for the next page.` : "";
    return `${plural(page.total, "document")} ${page.total === 1 ? "matches" : "match"}. ${range}.${more}`;
  }
  const more = count >= limit ? ` More may exist: use offset=${offset + count}.` : " No more results.";
  return `${range}.${more}`;
}

export const registerSearchDocuments: ToolRegistrar = (server, context) => {
  server.registerTool(
    "search_documents",
    {
      title: "Search documents",
      description:
        "Finds documents by full-text query, or lists them by filters (collection, subtree, status, creator, editor, update time, backlinks). " +
        "Returns for each document its id in [brackets], title, location and revision, not its content: use read_document for the content. " +
        "To see the tree of a collection, use browse_collections.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema,
    },
    guarded(async (input: Input) => {
      const page = await search(input, context);
      const detailed = input.response_format === "detailed";
      await context.workspace.prepareCollections(page.hits.map((hit) => hit.document.collectionId));
      const blocks = await Promise.all(page.hits.map((hit) => formatHit(hit, detailed, context)));
      return ok([header(page, input), ...blocks].join("\n\n"));
    }),
  );
};
