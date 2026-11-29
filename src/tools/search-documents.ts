import { z } from "zod";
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
    .describe('Default "published". "draft": unpublished documents. "archived": archived documents. "deleted": documents in the trash (accepts only sort, limit and offset).'),
  created_by: z.string().optional().describe('Limit to documents that this user created: a user id from list_users, or "me".'),
  edited_by: z.string().optional().describe('Limit to documents that this user edited: a user id from list_users, or "me".'),
  updated_after: z
    .string()
    .optional()
    .describe('Limit to documents updated at or after this time: an ISO 8601 date ("2026-11-01", read as 00:00 UTC), a date-time with offset, or a duration before now ("-P7D" is 7 days ago).'),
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
    .describe('Default "concise": id, title, location, update date, revision and a short match. "detailed" adds the URL, creator, last editor and a longer match.'),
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

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const DURATION = /^-P(?=\d|T\d)(\d+Y)?(\d+M)?(\d+W)?(\d+D)?(T(\d+H)?(\d+M)?(\d+S)?)?$/;

function timeValue(name: string, value: string): string {
  const trimmed = value.trim();
  if (DATE.test(trimmed) || DATE_TIME.test(trimmed) || DURATION.test(trimmed)) {
    return trimmed;
  }
  throw new ToolInputError(
    `${name} "${value}" is not valid. Give an ISO 8601 date ("2026-11-01"), a date-time with offset ("2026-11-01T09:00:00+08:00"), or a duration before now ("-P7D").`,
  );
}

function userId(name: string, value: string, context: ToolContext): string {
  const trimmed = value.trim();
  if (trimmed.toLowerCase() === "me") {
    return context.user.id;
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  throw new ToolInputError(`${name} "${value}" is not a user id. Give "me", or the id of a user from list_users. Names are not accepted.`);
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

  if (input.title_only && !query) {
    throw new ToolInputError("title_only needs a query. Give query, or remove title_only.");
  }
  if (input.sort === "relevance" && !query) {
    throw new ToolInputError('sort "relevance" needs a query. Give query, or use sort "updated", "created" or "title".');
  }
  if (input.links_to && query) {
    throw new ToolInputError("links_to cannot be combined with query. Remove one of them.");
  }
  const sort = input.sort && input.sort !== "relevance" ? SORTS[input.sort] : undefined;

  if (status === "deleted") {
    const unsupported = (["query", "title_only", "collection", "under", "created_by", "edited_by", "updated_after", "updated_before", "links_to"] as const).filter(
      (name) => input[name] !== undefined && input[name] !== false && input[name] !== "",
    );
    if (unsupported.length > 0) {
      throw new ToolInputError(`status "deleted" lists the trash and does not accept: ${unsupported.join(", ")}. Remove these parameters and filter the result yourself.`);
    }
    const response = await client.post<OutlineDocument[]>("documents.deleted", { limit, offset, ...(sort ?? {}) });
    return { hits: response.data.map((document) => ({ document })), total: response.pagination?.total };
  }

  const filters: Filter[] = [...STATUS_FILTERS[status]];
  if (input.collection) {
    filters.push({ field: "collectionId", operator: "eq", value: (await workspace.resolveCollection(input.collection)).id });
  }
  if (input.created_by) {
    filters.push({ field: "createdById", operator: "eq", value: userId("created_by", input.created_by, context) });
  }
  if (input.edited_by) {
    filters.push({ field: "userId", operator: "eq", value: userId("edited_by", input.edited_by, context) });
  }
  if (input.updated_after) {
    filters.push({ field: "updatedAt", operator: "gte", value: timeValue("updated_after", input.updated_after) });
  }
  if (input.updated_before) {
    filters.push({ field: "updatedAt", operator: "lte", value: timeValue("updated_before", input.updated_before) });
  }
  const under = input.under ? await workspace.resolveDocumentId(input.under) : undefined;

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
  if (input.links_to) {
    body.backlinkDocumentId = await workspace.resolveDocumentId(input.links_to);
  }
  const response = await client.post<OutlineDocument[]>("documents.list", body);
  return { hits: response.data.map((document) => ({ document })), total: response.pagination?.total };
}

async function formatHit(hit: Hit, detailed: boolean, context: ToolContext): Promise<string> {
  const { document } = hit;
  const status = documentStatus(document);
  const location = await context.workspace.breadcrumb(document).catch(() => undefined);

  const facts = [`updated ${isoDate(document.updatedAt)}`, `rev ${document.revision}`];
  if (status !== "published") {
    facts.push(status);
  }
  if (location) {
    facts.unshift(`in: ${location}`);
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
  const snippet = cleanSnippet(hit.context, detailed ? 600 : 240);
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
    if (offset > 0) {
      return page.total !== undefined
        ? `No results at offset ${offset}: only ${plural(page.total, "document")} match.`
        : `No results at offset ${offset}. Use a smaller offset.`;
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
  const more = count === limit ? ` More may exist: use offset=${offset + count}.` : " No more results.";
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
      const blocks = await Promise.all(page.hits.map((hit) => formatHit(hit, detailed, context)));
      return ok([header(page, input), ...blocks].join("\n\n"));
    }),
  );
};
