import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { document, ids, workspaceRoutes } from "../fixtures.js";
import { authInfo, callTool, fakeOutline, jsonResponse, mcpRequest, testConfig, toolDefinition, type Route } from "../helpers.js";

const published = [
  { field: "archivedAt", operator: "isNull" },
  { field: "publishedAt", operator: "isNotNull" },
];

const page = (data: unknown[], total?: number) => (body: { limit: number; offset: number }) =>
  jsonResponse(200, { data, pagination: { limit: body.limit, offset: body.offset, ...(total === undefined ? {} : { total }) } });

const hit = (overrides = {}, context = " rows.\nThe <b>GCG</b> family\n") => ({ ranking: 0.7, context, document: document(overrides) });

/** documents.info for the references that the tests use. */
const info: Route = (body: { id: string }) => {
  const known: Record<string, object> = {
    mKdTAojAQw: document({ id: ids.guitar, urlId: "mKdTAojAQw", title: "guitar", parentDocumentId: null }),
    [ids.guitar]: document({ id: ids.guitar, urlId: "mKdTAojAQw", title: "guitar", parentDocumentId: null }),
    xx1Ea07nhJ: document({ id: ids.note, urlId: "xx1Ea07nhJ", title: "note", parentDocumentId: ids.guitar }),
    [ids.note]: document({ id: ids.note, urlId: "xx1Ea07nhJ", title: "note", parentDocumentId: ids.guitar }),
    TrashedDoc1: document({ id: ids.draft, urlId: "TrashedDoc1", title: "old plan", deletedAt: "2026-11-20T00:00:00Z" }),
  };
  return known[body.id] ?? jsonResponse(404, { error: "not_found", message: "Document not found" });
};

function search(routes: Record<string, Route>, args: Record<string, unknown>) {
  return callTool({ ...workspaceRoutes, "/api/documents.info": info, ...routes }, "search_documents", args);
}

/** The call to the search or list endpoint, without the lookups for breadcrumbs. */
const main = (calls: Awaited<ReturnType<typeof search>>["calls"]) => calls.find((call) => /documents\.(search|search_titles|list|deleted)$/.test(call.url))!;

describe("search_documents definition", () => {
  it("is a read-only tool with documented parameters", async () => {
    const tool = await toolDefinition("search_documents");
    expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(
      ["collection", "created_by", "edited_by", "limit", "links_to", "offset", "query", "response_format", "sort", "status", "title_only", "under", "updated_after", "updated_before"].sort(),
    );
    expect(tool.inputSchema.required ?? []).toEqual([]);
    for (const [name, property] of Object.entries<any>(tool.inputSchema.properties)) {
      expect(property.description, name).toBeTruthy();
    }
    // The definition is sent with every session: keep it small.
    expect(JSON.stringify(tool).length).toBeLessThan(4000);
  });
});

describe("search_documents routing", () => {
  it("uses documents.search for a query, with the published filter and defaults", async () => {
    const result = await search({ "/api/documents.search": page([hit()], 1) }, { query: "  GCG " });
    expect(result.isError).toBe(false);
    expect(main(result.calls).url).toBe("http://outline:3000/api/documents.search");
    expect(main(result.calls).body).toEqual({ query: "GCG", limit: 20, offset: 0, filters: published });
  });

  it("uses documents.search_titles for title_only", async () => {
    const result = await search({ "/api/documents.search_titles": page([document()]) }, { query: "note", title_only: true });
    expect(main(result.calls).url).toContain("/api/documents.search_titles");
    expect(main(result.calls).body).toEqual({ query: "note", limit: 20, offset: 0, filters: published });
  });

  it("uses documents.list without a query, newest first", async () => {
    const result = await search({ "/api/documents.list": page([document()], 1) }, {});
    expect(main(result.calls).url).toContain("/api/documents.list");
    expect(main(result.calls).body).toEqual({ limit: 20, offset: 0, filters: published, sort: "updatedAt", direction: "DESC" });
  });

  it("treats an empty query as no query", async () => {
    const result = await search({ "/api/documents.list": page([]) }, { query: "   " });
    expect(main(result.calls).url).toContain("/api/documents.list");
  });

  it("uses documents.deleted for the trash", async () => {
    const result = await search({ "/api/documents.deleted": page([document({ deletedAt: "2026-11-29T00:00:00Z" })]) }, { status: "deleted", sort: "title", limit: 5 });
    expect(main(result.calls).body).toEqual({ limit: 5, offset: 0, sort: "title", direction: "ASC" });
    expect(result.text).toContain("| deleted");
  });

  it.each([
    ["draft", [{ field: "archivedAt", operator: "isNull" }, { field: "publishedAt", operator: "isNull" }]],
    ["archived", [{ field: "archivedAt", operator: "isNotNull" }]],
  ])("builds the %s filter", async (status, filters) => {
    const result = await search({ "/api/documents.list": page([]) }, { status });
    expect((main(result.calls).body as any).filters).toEqual(filters);
  });

  it("builds all filters", async () => {
    const result = await search(
      { "/api/documents.search": page([]) },
      {
        query: "chord",
        collection: "[D2vpoD4pxc]",
        under: "mKdTAojAQw",
        created_by: "me",
        edited_by: ids.other.toUpperCase(),
        updated_after: "-P7D",
        updated_before: "2026-11-29T09:00:00+08:00",
        sort: "created",
        limit: 5,
        offset: 10,
      },
    );
    expect(result.isError).toBe(false);
    expect(main(result.calls).body).toEqual({
      query: "chord",
      limit: 5,
      offset: 10,
      sort: "createdAt",
      direction: "DESC",
      filters: [
        ...published,
        { field: "collectionId", operator: "eq", value: ids.music },
        { field: "createdById", operator: "eq", value: ids.user },
        { field: "userId", operator: "eq", value: ids.other },
        { field: "updatedAt", operator: "gte", value: "-P7D" },
        { field: "updatedAt", operator: "lte", value: "2026-11-29T09:00:00+08:00" },
        { field: "documentId", operator: "eq", value: ids.guitar },
      ],
    });
  });

  it("lists the direct children for under without a query", async () => {
    const result = await search({ "/api/documents.list": page([]) }, { under: ids.guitar });
    expect((main(result.calls).body as any).filters).toEqual([...published, { field: "parentDocumentId", operator: "eq", value: ids.guitar }]);
  });

  it("lists backlinks", async () => {
    const result = await search({ "/api/documents.list": page([]) }, { links_to: "https://outline.example.com/doc/note-xx1Ea07nhJ" });
    expect(main(result.calls).body).toMatchObject({ backlinkDocumentId: ids.note, filters: published });
  });

  it("sends no sort for relevance", async () => {
    const result = await search({ "/api/documents.search": page([]) }, { query: "a", sort: "relevance" });
    expect(main(result.calls).body).not.toHaveProperty("sort");
  });

  it.each(["2026-11-01", "2026-11-01T09:00:00+08:00", "2026-11-01T01:00:00Z", "2026-11-01T01:00:00.123Z", "-P7D", "-P2W", "-P1Y2M3D", "-PT12H", "-P1DT2H30M"])(
    "accepts the time value %s",
    async (value) => {
      const result = await search({ "/api/documents.list": page([]) }, { updated_after: value });
      expect(result.isError, result.text).toBe(false);
      expect((main(result.calls).body as any).filters.at(-1)).toEqual({ field: "updatedAt", operator: "gte", value });
    },
  );

  it("treats whitespace-only values as not given", async () => {
    const blank = { query: "  ", collection: " ", under: "", created_by: " ", edited_by: "", updated_after: " ", updated_before: "", links_to: " " };
    const result = await search({ "/api/documents.list": page([]) }, blank);
    expect(result.isError, result.text).toBe(false);
    expect(main(result.calls).body).toEqual({ limit: 20, offset: 0, filters: published, sort: "updatedAt", direction: "DESC" });

    const trash = await search({ "/api/documents.deleted": page([]) }, { ...blank, status: "deleted" });
    expect(trash.isError, trash.text).toBe(false);
  });

  it("accepts limit and offset as strings", async () => {
    const result = await search({ "/api/documents.list": page([]) }, { limit: "5", offset: "10" });
    expect(main(result.calls).body).toMatchObject({ limit: 5, offset: 10 });
  });
});

describe("search_documents input errors", () => {
  it.each([
    [{ title_only: true }, /title_only needs a query/],
    [{ sort: "relevance" }, /"relevance" needs a query/],
    [{ query: "a", links_to: ids.note }, /links_to cannot be combined with query/],
    [{ status: "deleted", query: "a", collection: "D2vpoD4pxc" }, /does not accept: query, collection\./],
    // The trash message comes first: it must not ask for a parameter that the trash rejects.
    [{ status: "deleted", title_only: true }, /does not accept: title_only\./],
    [{ status: "deleted", sort: "relevance" }, /does not accept: sort "relevance"\./],
    [{ status: "deleted", query: "a", links_to: "xx1Ea07nhJ", sort: "relevance" }, /does not accept: query, links_to, sort "relevance"\./],
    [{ under: "TrashedDoc1", query: "a" }, /under refers to "old plan", which is in the trash/],
    [{ links_to: "TrashedDoc1" }, /links_to refers to "old plan", which is in the trash/],
    [{ under: "AAAAAAAAAA" }, /did not find.*documents\.info/],
    [{ under: "00000000-0000-4000-8000-000000000000", query: "a" }, /did not find.*documents\.info/],
    [{ links_to: "00000000-0000-4000-8000-000000000000" }, /did not find.*documents\.info/],
    // Outline rejects these time values, so the tool must reject them first, with its own message.
    [{ updated_after: "2026-11-28T09:00Z" }, /is not valid.*seconds and offset/],
    [{ updated_after: "2026-11-28T09:00+08:00" }, /is not valid/],
    [{ updated_after: "-P1W2D" }, /is not valid/],
    [{ updated_after: "-P1DT" }, /is not valid/],
    [{ updated_after: "2026-02-31" }, /is not valid/],
    [{ updated_after: "P7D" }, /is not valid/],
    [{ updated_after: "yesterday" }, /updated_after "yesterday" is not valid.*-P7D/],
    [{ updated_before: "2026-11-29T09:00:00" }, /updated_before .* is not valid/],
    [{ updated_after: "-P" }, /is not valid/],
    [{ created_by: "Kuan-Ting Wu" }, /created_by .* is not a user id.*list_users/],
    [{ collection: "music" }, /is not a collection id/],
    [{ under: "music/guitar" }, /is not a document id/],
  ])("explains %j", async (args, message) => {
    const result = await search({ "/api/documents.list": page([]) }, args);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(message);
    // Nothing was searched.
    expect(result.calls.filter((call) => /documents\.(search|search_titles|list|deleted)$/.test(call.url))).toHaveLength(0);
  });

  it.each([{ limit: 0 }, { limit: 51 }, { offset: -1 }, { status: "trash" }, { sort: "newest" }, { response_format: "json" }, { limit: 1.5 }])(
    "rejects %j in schema validation",
    async (args) => {
      const result = await search({ "/api/documents.list": page([]) }, args);
      expect(result.isError).toBe(true);
      expect(result.calls).toHaveLength(0);
    },
  );

  it("explains an unknown collection", async () => {
    const result = await search({ "/api/collections.info": () => jsonResponse(404, { error: "not_found", message: "Not found" }) }, { collection: "Unknown0000" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/did not find.*collections\.info/);
  });

  it("explains an Outline validation error", async () => {
    const result = await search({ "/api/documents.search": () => jsonResponse(400, { error: "validation_error", message: "filters: bad" }) }, { query: "a" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("HTTP 400, validation_error): filters: bad");
  });
});

describe("search_documents output", () => {
  it("formats a concise result with location, date, revision and match", async () => {
    const result = await search({ "/api/documents.search": page([hit()], 1) }, { query: "GCG" });
    expect(result.text).toBe(
      ["1 document matches. Showing 1-1.", "", "[cOEBRahSNV] 2026-11-28", "  in: music › guitar › note | updated 2026-11-29 | rev 24", "  match: rows. The GCG family"].join("\n"),
    );
  });

  it("adds people and URL in the detailed format", async () => {
    const result = await search(
      { "/api/documents.search": page([hit({ tasks: { completed: 2, total: 5 } })], 1) },
      { query: "GCG", response_format: "detailed" },
    );
    expect(result.text).toContain("  created 2026-11-28 by Test User | last edited by Other User | tasks 2/5");
    expect(result.text).toContain("  url: https://outline.example.com/doc/2026-11-28-cOEBRahSNV");
  });

  it("never returns the document text, UUIDs or avatar data", async () => {
    const secret = "FULL DOCUMENT TEXT THAT MUST NOT APPEAR";
    const result = await search({ "/api/documents.search": page([hit({ text: secret })], 1) }, { query: "GCG", response_format: "detailed" });
    expect(result.text).not.toContain(secret);
    expect(result.text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  });

  it("marks drafts and shows only the collection for documents outside the tree", async () => {
    const draft = document({ id: ids.draft, urlId: "6tKrYmG8RH", url: "/doc/plan-6tKrYmG8RH", title: "plan", publishedAt: null });
    const result = await search({ "/api/documents.list": page([draft], 1) }, { status: "draft" });
    expect(result.text).toContain("[6tKrYmG8RH] plan\n  in: music | updated 2026-11-29 | rev 24 | draft");
  });

  it("says that a draft without a collection has none", async () => {
    const result = await search({ "/api/documents.list": page([document({ collectionId: null, publishedAt: null })], 1) }, { status: "draft" });
    expect(result.text).toContain("[cOEBRahSNV] 2026-11-28\n  in: no collection (also not the personal one) | updated 2026-11-29 | rev 24 | draft");
  });

  it("returns no structured content", async () => {
    const result = await search({ "/api/documents.search": page([hit()], 1) }, { query: "GCG" });
    expect(result.raw.result.structuredContent).toBeUndefined();
    expect(result.raw.result.content).toHaveLength(1);
  });

  it("keeps the collection name when the tree lookup fails", async () => {
    const result = await search(
      { "/api/documents.list": page([document()], 1), "/api/collections.documents": () => jsonResponse(500, { error: "x", message: "boom" }) },
      {},
    );
    expect(result.isError).toBe(false);
    expect(result.text).toContain("[cOEBRahSNV] 2026-11-28\n  in: music | updated 2026-11-29 | rev 24");
  });

  it("does not read a tree for drafts, archived, deleted and top-level documents", async () => {
    const docs = [
      document({ publishedAt: null }),
      document({ archivedAt: "2026-11-20T00:00:00Z" }),
      document({ deletedAt: "2026-11-20T00:00:00Z" }),
      document({ parentDocumentId: null }),
    ];
    const result = await search({ "/api/documents.list": page(docs, 4) }, {});
    expect(result.calls.filter((call) => call.url.endsWith("collections.documents"))).toHaveLength(0);
    expect(result.text.match(/in: music \|/g)).toHaveLength(4);
  });

  it("does not split an emoji at the end of a long match", async () => {
    const context = `${"a".repeat(298)}😀${"b".repeat(50)}`;
    const result = await search({ "/api/documents.search": page([hit({}, context)], 1) }, { query: "a" });
    expect(result.text.isWellFormed()).toBe(true);
    expect(result.text).toContain(`${"a".repeat(298)}…`);
  });

  it("still returns results when the breadcrumb lookup fails", async () => {
    const result = await search(
      { "/api/documents.list": page([document()], 1), "/api/collections.info": () => jsonResponse(500, { error: "x", message: "boom" }) },
      {},
    );
    expect(result.isError).toBe(false);
    expect(result.text).toContain("[cOEBRahSNV] 2026-11-28\n  updated 2026-11-29 | rev 24");
  });

  it("reads one collection and one tree for many results in the same collection", async () => {
    const docs = Array.from({ length: 10 }, (_, i) => document({ title: `doc ${i}` }));
    const result = await search({ "/api/documents.list": page(docs, 10) }, {});
    expect(result.calls.filter((call) => call.url.endsWith("collections.info"))).toHaveLength(1);
    expect(result.calls.filter((call) => call.url.endsWith("collections.list"))).toHaveLength(0);
    expect(result.calls.filter((call) => call.url.endsWith("collections.documents"))).toHaveLength(1);
  });

  it("loads the collection list once for results in more than 3 collections", async () => {
    const five = ["c1", "c2", "c3", "c4", "c5"];
    const docs = five.map((collectionId) => document({ collectionId, parentDocumentId: null }));
    const result = await search(
      { "/api/documents.list": page(docs, 5), "/api/collections.list": () => five.map((id) => ({ id, url: "", urlId: `Coll${id}000000`, name: id })) },
      {},
    );
    expect(result.text.match(/in: c\d \|/g)).toHaveLength(5);
    expect(result.calls.filter((call) => call.url.endsWith("collections.list"))).toHaveLength(1);
    expect(result.calls.filter((call) => call.url.endsWith("collections.info"))).toHaveLength(0);
  });

  it("shows an untitled document", async () => {
    const result = await search({ "/api/documents.list": page([document({ title: "" })], 1) }, {});
    expect(result.text).toContain("[cOEBRahSNV] (untitled)");
  });
});

describe("search_documents paging text", () => {
  const docs = (n: number) => Array.from({ length: n }, () => document());

  it("points to the next page when the total is known", async () => {
    const result = await search({ "/api/documents.list": page(docs(2), 78) }, { limit: 2, offset: 4 });
    expect(result.text.split("\n")[0]).toBe("78 documents match. Showing 5-6. Use offset=6 for the next page.");
  });

  it("does not point past the last page", async () => {
    const result = await search({ "/api/documents.list": page(docs(2), 6) }, { limit: 2, offset: 4 });
    expect(result.text.split("\n")[0]).toBe("6 documents match. Showing 5-6.");
  });

  it("says that more may exist when the total is unknown and the page is full", async () => {
    const result = await search({ "/api/documents.search_titles": page(docs(2)) }, { query: "a", title_only: true, limit: 2 });
    expect(result.text.split("\n")[0]).toBe("Showing 1-2. More may exist: use offset=2.");
  });

  it("says that there are no more when the total is unknown and the page is not full", async () => {
    const result = await search({ "/api/documents.search_titles": page(docs(1)) }, { query: "a", title_only: true, limit: 2 });
    expect(result.text.split("\n")[0]).toBe("Showing 1-1. No more results.");
  });

  it("gives hints for no results", async () => {
    const result = await search({ "/api/documents.search": page([], 0) }, { query: "zzz" });
    expect(result.isError).toBe(false);
    expect(result.text).toBe("No documents match. Full-text search matches whole words: try fewer or different words. Drafts, archived and deleted documents need the status parameter.");
  });

  it("gives no status hint when a status was given", async () => {
    const result = await search({ "/api/documents.list": page([], 0) }, { status: "draft" });
    expect(result.text).toBe("No documents match.");
  });

  it("uses the singular for one match before the offset", async () => {
    expect((await search({ "/api/documents.list": page([], 1) }, { offset: 20 })).text).toBe("No results at offset 20: only 1 document matches.");
  });

  it("gives the normal message and hints when nothing matches at all, also with an offset", async () => {
    expect((await search({ "/api/documents.search": page([], 0) }, { query: "zzz", offset: 20 })).text).toMatch(/^No documents match\. Full-text search/);
  });

  it("says that more may exist when Outline returns more than the limit", async () => {
    const result = await search({ "/api/documents.search_titles": page(docs(3)) }, { query: "a", title_only: true, limit: 2 });
    expect(result.text.split("\n")[0]).toBe("Showing 1-3. More may exist: use offset=3.");
  });

  it("explains an offset past the end", async () => {
    expect((await search({ "/api/documents.list": page([], 3) }, { offset: 20 })).text).toBe("No results at offset 20: only 3 documents match.");
    expect((await search({ "/api/documents.search_titles": page([]) }, { query: "a", title_only: true, offset: 20 })).text).toBe("No results at offset 20. Use a smaller offset.");
  });
});

describe("search_documents and tokens", () => {
  it("uses the token of each caller for all Outline calls", async () => {
    const outline = fakeOutline({
      "/api/auth.info": () => authInfo,
      ...workspaceRoutes,
      "/api/documents.list": page([document()], 1),
    });
    const app = createApp(testConfig, { fetch: outline.fetch });
    await callTool({}, "search_documents", {}, { app, token: "alice" });
    const afterAlice = outline.calls.length;
    await callTool({}, "search_documents", {}, { app, token: "bob" });

    expect(new Set(outline.calls.slice(0, afterAlice).map((call) => call.headers.authorization))).toEqual(new Set(["Bearer alice"]));
    expect(new Set(outline.calls.slice(afterAlice).map((call) => call.headers.authorization))).toEqual(new Set(["Bearer bob"]));
    // Bob's request looked up the collection again: nothing is shared between users.
    expect(outline.calls.slice(afterAlice).filter((call) => call.url.endsWith("collections.info"))).toHaveLength(1);
  });

  it("makes the next request fail with 401 after Outline answered 401 to a tool call", async () => {
    let expired = false;
    const outline = fakeOutline({
      "/api/auth.info": () => (expired ? jsonResponse(401, { error: "authentication_required", message: "expired" }) : authInfo),
      "/api/documents.list": () => {
        expired = true;
        return jsonResponse(401, { error: "authentication_required", message: "expired" });
      },
    });
    const app = createApp(testConfig, { fetch: outline.fetch });

    const first = await callTool({}, "search_documents", {}, { app });
    expect(first.status).toBe(200);
    expect(first.isError).toBe(true);
    expect(first.text).toMatch(/sign in/);

    const second = await app.fetch(mcpRequest("tools/list", {}, { token: "tok" }));
    expect(second.status).toBe(401);
    expect(second.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });
});
