import { describe, expect, it } from "vitest";
import type { NavigationNode } from "../../src/outline/types.js";
import { MAX_NODES, renderTree } from "../../src/tools/browse-collections.js";
import { collectionPolicies, collections, document, ids, musicTree, workspaceRoutes } from "../fixtures.js";
import { callTool, jsonResponse, toolDefinition, type Route } from "../helpers.js";

const info: Route = (body: { id: string }) => {
  const known: Record<string, object> = {
    mKdTAojAQw: document({ id: ids.guitar, urlId: "mKdTAojAQw", title: "guitar", parentDocumentId: null }),
    xx1Ea07nhJ: document({ id: ids.note, urlId: "xx1Ea07nhJ", title: "note", parentDocumentId: ids.guitar }),
    cOEBRahSNV: document(),
    DraftNoColl: document({ id: ids.draft, urlId: "DraftNoColl", title: "loose", collectionId: null, publishedAt: null }),
    DraftInColl: document({ id: ids.draft, urlId: "DraftInColl", title: "plan", publishedAt: null }),
    ArchivedDoc: document({ id: ids.draft, urlId: "ArchivedDoc", title: "old", archivedAt: "2026-11-01T00:00:00Z" }),
    DeletedDoc1: document({ id: ids.draft, urlId: "DeletedDoc1", title: "gone", deletedAt: "2026-11-01T00:00:00Z" }),
    DeletedNoCol: document({ id: ids.draft, urlId: "DeletedNoCol", title: "gone too", collectionId: null, deletedAt: "2026-11-01T00:00:00Z" }),
    NotInTree00: document({ id: ids.draft, urlId: "NotInTree00", title: "shared" }),
    OtherColl00: document({ id: ids.draft, urlId: "OtherColl00", title: "elsewhere", collectionId: ids.gcg }),
  };
  return known[body.id] ?? jsonResponse(404, { error: "not_found", message: "Document not found" });
};

function browse(args: Record<string, unknown>, routes: Record<string, Route> = {}) {
  return callTool({ ...workspaceRoutes, "/api/documents.info": info, ...routes }, "browse_collections", args);
}

const paths = (result: Awaited<ReturnType<typeof browse>>) => result.calls.map((call) => new URL(call.url).pathname.replace("/api/", ""));

/** A node without a url id in its URL, so that the output shows `id`. */
function node(id: string, children: NavigationNode[] = []): NavigationNode {
  return { id, url: "", title: id, children };
}

const listWith = (data: object[], policies: object[] = collectionPolicies) => () => jsonResponse(200, { data, policies });

describe("browse_collections definition", () => {
  it("is a read-only tool with documented parameters", async () => {
    const tool = await toolDefinition("browse_collections");
    expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(["collection", "depth", "document"]);
    expect(tool.inputSchema.required ?? []).toEqual([]);
    for (const [name, property] of Object.entries<any>(tool.inputSchema.properties)) {
      expect(property.description, name).toBeTruthy();
    }
    expect(tool.description).toContain("every collection");
    expect(JSON.stringify(tool).length).toBeLessThan(1900);
  });
});

describe("browse_collections without a target", () => {
  it("lists the collections with one API call", async () => {
    const result = await browse({});
    expect(result.isError).toBe(false);
    expect(result.text).toBe(["2 collections:", "[D2vpoD4pxc] music", "[Sch00lAbcd] school", "", "Give collection to see its document tree, or give depth alone (for example depth 10) to see the trees of all collections in one call."].join("\n"));
    expect(paths(result)).toEqual(["collections.list"]);
    expect(result.raw.result.structuredContent).toBeUndefined();
  });

  it("treats blank strings as no target", async () => {
    for (const args of [{ collection: "" }, { collection: "   " }, { document: " ", collection: "" }]) {
      expect((await browse(args)).text.split("\n")[0], JSON.stringify(args)).toBe("2 collections:");
    }
  });

  it("marks personal, private, read-only and archived collections, and shows a one-line description", async () => {
    const data = [
      { ...collections[0], ownerId: ids.user, permission: null, description: "Songs\nand   practice notes" },
      { ...collections[1], permission: null, description: "x".repeat(300) },
      { id: "c3", url: "", urlId: "ReadOnly000", name: "handbook", permission: "read", ownerId: null },
      { id: "c4", url: "", urlId: "Unknown0000", name: "no policy", permission: "read_write", ownerId: null, archivedAt: "2026-01-01T00:00:00Z" },
    ];
    const policies = [
      { id: ids.music, abilities: { createDocument: ["m"] } },
      { id: ids.school, abilities: { createDocument: true } },
      { id: "c3", abilities: { createDocument: [] } },
    ];
    const lines = (await browse({}, { "/api/collections.list": listWith(data, policies) })).text.split("\n");
    expect(lines[1]).toBe("[D2vpoD4pxc] music | personal | about: Songs and practice notes");
    expect(lines[2]).toBe(`[Sch00lAbcd] school | private | about: ${"x".repeat(99)}…`);
    expect(lines[3]).toBe("[ReadOnly000] handbook | read-only");
    // Without a policy for a collection, nothing is claimed about it.
    expect(lines[4]).toBe("[Unknown0000] no policy | archived");
  });

  it("treats createDocument false as read-only", async () => {
    const result = await browse({}, { "/api/collections.list": listWith(collections, [{ id: ids.music, abilities: { createDocument: false } }]) });
    expect(result.text).toContain("[D2vpoD4pxc] music | read-only");
    expect(result.text).toContain("[Sch00lAbcd] school\n");
  });

  it("says so when there are no collections", async () => {
    expect((await browse({}, { "/api/collections.list": listWith([]) })).text).toBe("The user can read no collections.");
  });

  it("shows the top levels of every collection when only depth is given", async () => {
    const result = await browse({ depth: 1 });
    expect(result.text).toBe(
      ["2 collections, top 1 level of each:", "", "[D2vpoD4pxc] music | 3 published documents", "  - [mKdTAojAQw] guitar (+2 below)", "", "[Sch00lAbcd] school", "  (no published documents; drafts are not in the tree)"].join("\n"),
    );
    expect((await browse({ depth: 2 })).text.split("\n")[0]).toBe("2 collections, top 2 levels of each:");
  });

  it.each([403, 500, 429])("marks a collection whose tree answers %i and still shows the others", async (status) => {
    const result = await browse(
      { depth: 1 },
      { "/api/collections.documents": (body: { id: string }) => (body.id === ids.music ? musicTree : jsonResponse(status, { error: "x", message: "no" }, { "retry-after": "60" })) },
    );
    expect(result.isError).toBe(false);
    expect(result.text).toContain("[Sch00lAbcd] school\n  (the tree is not readable)");
    expect(result.text).toContain("  - [mKdTAojAQw] guitar (+2 below)");
  });
});

describe("browse_collections with a collection", () => {
  it("shows all levels of a small collection by default, in three API calls", async () => {
    const result = await browse({ collection: "D2vpoD4pxc" });
    expect(result.text).toBe(["[D2vpoD4pxc] music", "3 published documents, showing all levels:", "- [mKdTAojAQw] guitar", "  - [xx1Ea07nhJ] note", "    - [cOEBRahSNV] 2026-11-28"].join("\n"));
    expect(paths(result)).toEqual(["collections.info", "collections.documents", "documents.list"]);
  });

  it("shows all levels of a small branch by default in document mode, and two levels of a larger one", async () => {
    const branch = (below: number) => [{ id: ids.guitar, url: "/doc/guitar-mKdTAojAQw", title: "guitar", children: Array.from({ length: 10 }, (_, i) => node(`m${i}`, [node(`n${i}`, Array.from({ length: below }, (_, j) => node(`l${i}-${j}`)))])) }];
    const small = await browse({ document: "mKdTAojAQw" }, { "/api/collections.documents": () => branch(3) });
    expect(small.text.split("\n")[1]).toBe("50 documents below, showing all levels:");
    const large = await browse({ document: "mKdTAojAQw" }, { "/api/collections.documents": () => branch(4) });
    expect(large.text.split("\n")[1]).toBe("60 documents below, showing 2 levels:");
    expect(large.text).toContain("- [m0] m0\n  - [n0] n0 (+4 below)");
  });

  it("names the real number of shown documents when long titles stop the overview", async () => {
    const long = (prefix: string) => Array.from({ length: 150 }, (_, i) => ({ id: `${prefix}-${i}`, url: `/doc/d-${prefix}${String(i).padStart(9, "A")}`, title: "長".repeat(100), children: [] }));
    const result = await browse({ depth: 1 }, { "/api/collections.documents": (body: { id: string }) => long(body.id.slice(0, 4)) });
    const shown = result.text.split("\n").filter((line) => line.startsWith("  - [")).length;
    expect(shown).toBeLessThan(MAX_NODES);
    expect(result.text.split("\n").at(-1)).toBe(`Output stopped after ${shown} documents (the output limit). Give collection to see one collection.`);
  });

  it("stops before the output limit when long titles fill it, and says how many documents it shows", async () => {
    // 250 titles of 100 CJK characters cost about 100,000 units, more than OUTPUT_UNITS.
    const long = Array.from({ length: 250 }, (_, i) => ({ id: `id-${i}`, url: `/doc/d-${String(i).padStart(10, "A")}`, title: "長".repeat(100), children: [] }));
    const result = await browse({ collection: "D2vpoD4pxc", depth: 1 }, { "/api/collections.documents": () => long });
    const lines = result.text.split("\n");
    const shown = lines.filter((line) => line.startsWith("- [")).length;
    expect(shown).toBeGreaterThan(50);
    expect(shown).toBeLessThan(250);
    expect(lines[1]).toBe(`250 published documents, showing the first ${shown}:`);
    expect(lines.at(-1)).toBe(`Output stopped after ${shown} documents (the output limit). Give document to open one branch.`);
  });

  it("shows two levels of a collection with more than SMALL_TREE documents by default, with the number of hidden documents", async () => {
    const deep = (top: number, below: number): NavigationNode[] => Array.from({ length: top }, (_, i) => node(`t${i}`, [node(`m${i}`, Array.from({ length: below }, (_, j) => node(`l${i}-${j}`)))]));
    const small = await browse({ collection: "D2vpoD4pxc" }, { "/api/collections.documents": () => deep(10, 3) });
    expect(small.text.split("\n")[1]).toBe("50 published documents, showing all levels:");
    const large = await browse({ collection: "D2vpoD4pxc" }, { "/api/collections.documents": () => deep(10, 4) });
    expect(large.text.split("\n")[1]).toBe("60 published documents, showing 2 levels:");
    expect(large.text).toContain("- [t0] t0\n  - [m0] m0 (+4 below)");
  });

  it("marks documents without text as empty, from one documents.list call", async () => {
    const list = (body: { filters: unknown[] }) => {
      expect(body.filters).toEqual([{ field: "collectionId", operator: "eq", value: ids.music }]);
      return jsonResponse(200, { data: [{ id: ids.guitar, text: "  \n" }, { id: ids.note, text: "Notes." }, { id: ids.day, text: "" }], pagination: { total: 3 } });
    };
    const result = await browse({ collection: "D2vpoD4pxc", depth: 3 }, { "/api/documents.list": list });
    expect(result.text).toBe(["[D2vpoD4pxc] music", "3 published documents, showing all levels:", "- [mKdTAojAQw] guitar (empty)", "  - [xx1Ea07nhJ] note", "    - [cOEBRahSNV] 2026-11-28 (empty)"].join("\n"));
    const overview = await browse({ depth: 1 }, { "/api/documents.list": list });
    expect(overview.text).toContain("[D2vpoD4pxc] music | 3 published documents\n  - [mKdTAojAQw] guitar (empty) (+2 below)");
    // The school collection has no documents, so it is not looked up.
    expect(paths(overview).filter((path) => path === "documents.list")).toHaveLength(1);
  });

  it("shows no marks when documents.list fails, and no mark for a document without the text field", async () => {
    const failed = await browse({ collection: "D2vpoD4pxc" }, { "/api/documents.list": () => jsonResponse(500, { error: "x", message: "boom" }) });
    expect(failed.isError).toBe(false);
    expect(failed.text).not.toContain("(empty)");
    const partial = await browse({ collection: "D2vpoD4pxc" }, { "/api/documents.list": () => jsonResponse(200, { data: [{ id: ids.guitar }, { id: ids.note, text: "" }], pagination: { total: 2 } }) });
    expect(partial.text).toContain("- [mKdTAojAQw] guitar\n  - [xx1Ea07nhJ] note (empty)");
  });

  it("reads up to 3 pages for one collection, and skips a larger collection", async () => {
    const offsets: number[] = [];
    const pages = (body: { offset: number; limit: number }) => {
      offsets.push(body.offset);
      const ids = Array.from({ length: Math.min(body.limit, 250 - body.offset) }, (_, i) => ({ id: `id-${body.offset + i}`, text: body.offset + i === 249 ? "" : "x" }));
      return jsonResponse(200, { data: ids, pagination: { total: 250 } });
    };
    const flat = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `id-${i}`, url: `/doc/d-${String(i).padStart(10, "A")}`, title: `doc ${i}`, children: [] }));
    const result = await browse({ collection: "D2vpoD4pxc" }, { "/api/collections.documents": () => flat(250), "/api/documents.list": pages });
    expect(offsets).toEqual([0, 100, 200]);
    expect(result.text).toContain("doc 249 (empty)");

    const large = await browse({ collection: "D2vpoD4pxc" }, { "/api/collections.documents": () => flat(MAX_NODES + 1), "/api/documents.list": pages });
    expect(paths(large)).not.toContain("documents.list");
  });

  it("looks up only collections of up to 100 documents in the overview", async () => {
    const flat = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `id-${i}`, url: "", title: `doc ${i}`, children: [] }));
    const result = await browse({ depth: 1 }, { "/api/collections.documents": (body: { id: string }) => (body.id === ids.music ? flat(101) : flat(100)) });
    // music has 101 documents and is skipped; school has 100 and is looked up.
    expect(result.calls.filter((call) => call.url.endsWith("/api/documents.list"))).toHaveLength(1);
  });

  it("says that all levels are shown when nothing is hidden", async () => {
    const result = await browse({ collection: "[D2vpoD4pxc]", depth: "10" });
    expect(result.text).toBe(
      ["[D2vpoD4pxc] music", "3 published documents, showing all levels:", "- [mKdTAojAQw] guitar", "  - [xx1Ea07nhJ] note", "    - [cOEBRahSNV] 2026-11-28"].join("\n"),
    );
  });

  it("shows one level", async () => {
    const result = await browse({ collection: ids.music, depth: 1 });
    expect(result.text).toBe(["[D2vpoD4pxc] music", "3 published documents, showing 1 level:", "- [mKdTAojAQw] guitar (+2 below)"].join("\n"));
  });

  it("shows the read-only mark from the policy of collections.info", async () => {
    const result = await browse(
      { collection: "D2vpoD4pxc" },
      { "/api/collections.info": () => jsonResponse(200, { data: collections[0], policies: [{ id: ids.music, abilities: { createDocument: [] } }] }) },
    );
    expect(result.text.split("\n")[0]).toBe("[D2vpoD4pxc] music | read-only");
  });

  it("shows an archived collection", async () => {
    const archived = { id: ids.gcg, url: "", urlId: "ArchivedCol1", name: "old", permission: "read", ownerId: null, archivedAt: "2026-01-01T00:00:00Z" };
    const result = await browse({ collection: "ArchivedCol1" }, { "/api/collections.info": () => jsonResponse(200, { data: archived }), "/api/collections.documents": () => [node("a")] });
    expect(result.text.split("\n")[0]).toBe("[ArchivedCol1] old | archived");
  });

  it("explains an empty collection", async () => {
    const result = await browse({ collection: "Sch00lAbcd" });
    expect(result.text).toBe("[Sch00lAbcd] school\nNo published documents. The tree has published documents only. For drafts and archived documents use search_documents with status.");
  });

  it("explains a tree that is not readable", async () => {
    const result = await browse({ collection: "D2vpoD4pxc" }, { "/api/collections.documents": () => jsonResponse(403, { error: "authorization_error", message: "no" }) });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('The document tree of the collection "music" is not readable');
  });

  it.each([
    [{ collection: "music" }, /is not a collection id/],
    [{ collection: "https://outline.example.com/doc/guitar-mKdTAojAQw" }, /is not a collection URL/],
  ])("explains the bad reference %j", async (args, message) => {
    const result = await browse(args);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(message);
  });

  it("explains an unknown collection", async () => {
    const result = await browse({ collection: "Unknown0000" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/did not find.*collections\.info/);
  });

  it.each([{ depth: 0 }, { depth: -1 }, { depth: 11 }, { depth: 1.5 }, { depth: "deep" }])("rejects %j in schema validation", async (args) => {
    for (const target of [{ collection: "D2vpoD4pxc" }, { document: "mKdTAojAQw" }, {}]) {
      const result = await browse({ ...target, ...args });
      expect(result.isError, JSON.stringify({ ...target, ...args })).toBe(true);
      expect(result.calls).toHaveLength(0);
    }
  });
});

describe("browse_collections with a document", () => {
  it("shows the tree below a document, and where the document is", async () => {
    const result = await browse({ document: "https://outline.example.com/doc/note-xx1Ea07nhJ" });
    expect(result.text).toBe(["[xx1Ea07nhJ] note (in: music › guitar)", "1 document below, showing all levels:", "- [cOEBRahSNV] 2026-11-28"].join("\n"));
    expect(paths(result).sort()).toEqual(["collections.documents", "collections.info", "documents.info", "documents.list"]);
  });

  it("limits the depth below a document", async () => {
    const result = await browse({ document: "mKdTAojAQw", depth: 1 });
    expect(result.text).toBe(["[mKdTAojAQw] guitar (in: music)", "2 documents below, showing 1 level:", "- [xx1Ea07nhJ] note (+1 below)"].join("\n"));
  });

  it("marks the document itself as empty from its own text", async () => {
    const result = await browse({ document: "EmptyDoc01" }, { "/api/documents.info": () => document({ urlId: "EmptyDoc01", text: "" }) });
    expect(result.text.split("\n")[0]).toBe("[cOEBRahSNV] 2026-11-28 (empty) (in: music › guitar › note)");
  });

  it("says so when nothing is below the document", async () => {
    expect((await browse({ document: "cOEBRahSNV" })).text).toBe("[cOEBRahSNV] 2026-11-28 (in: music › guitar › note)\nNo documents below this document.");
  });

  it("rejects document together with collection, before any API call", async () => {
    const result = await browse({ document: "mKdTAojAQw", collection: "D2vpoD4pxc" });
    expect(result.isError).toBe(true);
    expect(result.text).toBe("Give document or collection, not both. document alone shows the tree below that document.");
    expect(result.calls).toHaveLength(0);
  });

  it.each([
    ["DraftNoColl", /^The document "loose" \[DraftNoColl\] is a draft, so it has no place in a tree\..*status "draft"\.$/],
    ["DraftInColl", /^The document "plan" \[DraftInColl\] is a draft,.*status "draft"\.$/],
    ["ArchivedDoc", /^The document "old" \[ArchivedDoc\] is an archived document,.*status "archived"\.$/],
    ["DeletedDoc1", /^The document "gone" \[DeletedDoc1\] is a deleted document \(in the trash\),.*status "deleted"\.$/],
    ["DeletedNoCol", /^The document "gone too" \[DeletedNoCol\] is a deleted document \(in the trash\),.*status "deleted"\.$/],
  ])("names the status of %s with one API call", async (reference, message) => {
    const result = await browse({ document: reference });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(message);
    expect(paths(result)).toEqual(["documents.info"]);
  });

  it("explains a published document whose collection tree is not readable", async () => {
    const result = await browse({ document: "OtherColl00" }, { "/api/collections.documents": () => jsonResponse(403, { error: "authorization_error", message: "no" }) });
    expect(result.isError).toBe(true);
    expect(result.text).toBe('The document tree of the collection of "elsewhere" [OtherColl00] is not readable for this user. The document itself is readable: use read_document.');
  });

  it("explains a published document that is not in its tree", async () => {
    const result = await browse({ document: "NotInTree00" });
    expect(result.isError).toBe(true);
    expect(result.text).toBe('The document "shared" [NotInTree00] is not in the tree of its collection. Use read_document to read it.');
  });

  it("shows untitled and multi-line ancestors on one line", async () => {
    const tree = [node("top", [{ id: ids.guitar, url: "/doc/guitar-mKdTAojAQw", title: "guitar", children: [node("leaf")] }])];
    tree[0]!.title = "";
    const result = await browse(
      { document: "mKdTAojAQw" },
      { "/api/collections.info": () => jsonResponse(200, { data: { ...collections[0], name: "mu\nsic" } }), "/api/collections.documents": () => tree },
    );
    expect(result.text.split("\n")[0]).toBe("[mKdTAojAQw] guitar (in: mu sic › (untitled))");
  });

  it("explains an unknown document", async () => {
    const result = await browse({ document: "AAAAAAAAAA" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/did not find.*documents\.info/);
  });
});

describe("renderTree", () => {
  it("counts all hidden descendants", () => {
    const tree = [node("a", [node("b", [node("c"), node("d", [node("e")])])])];
    expect(renderTree(tree, 1, { left: 100 })).toEqual({ lines: ["- [a] a (+4 below)"], truncated: false, collapsed: true });
    expect(renderTree(tree, 2, { left: 100 }).lines).toEqual(["- [a] a", "  - [b] b (+3 below)"]);
    expect(renderTree(tree, 4, { left: 100 }).collapsed).toBe(false);
  });

  it("renders nothing for a depth below 1", () => {
    expect(renderTree([node("a")], 0, { left: 100 })).toEqual({ lines: [], truncated: false, collapsed: true });
  });

  it("stops at the node limit and reports it", () => {
    const wide = Array.from({ length: 10 }, (_, i) => node(`n${i}`, [node(`c${i}`)]));
    const rendered = renderTree(wide, 2, { left: 5 });
    expect(rendered.truncated).toBe(true);
    expect(rendered.lines).toEqual(["- [n0] n0", "  - [c0] c0", "- [n1] n1", "  - [c1] c1", "- [n2] n2"]);
  });

  it("is not truncated when the tree has exactly as many nodes as the limit", () => {
    const rendered = renderTree(Array.from({ length: 5 }, (_, i) => node(`n${i}`)), 2, { left: 5 });
    expect(rendered.truncated).toBe(false);
    expect(rendered.lines).toHaveLength(5);
  });

  it("handles a node without a children field", () => {
    const broken = [{ id: "x", url: "/doc/x-AAAAAAAAAA", title: "x" } as unknown as NavigationNode];
    expect(renderTree(broken, 2, { left: 5 }).lines).toEqual(["- [AAAAAAAAAA] x"]);
  });

  it("keeps a title that looks like a marker apart from the marker", () => {
    const rendered = renderTree([node("a", [node("b")]), { ...node("c"), title: "Score (+3)" }], 1, { left: 5 });
    expect(rendered.lines).toEqual(["- [a] a (+1 below)", "- [c] Score (+3)"]);
  });
});

describe("browse_collections output limit", () => {
  const wide = (count: number, children: NavigationNode[] = []): NavigationNode[] =>
    Array.from({ length: count }, (_, i) => ({ id: `id-${i}`, url: `/doc/d-${String(i).padStart(10, "A")}`, title: `doc ${i}`, children }));

  it("stops a collection tree after the limit and says how to continue", async () => {
    const result = await browse({ collection: "D2vpoD4pxc" }, { "/api/collections.documents": () => wide(MAX_NODES + 50) });
    const lines = result.text.split("\n");
    expect(lines[1]).toBe(`${MAX_NODES + 50} published documents, showing the first ${MAX_NODES}:`);
    expect(lines.filter((line) => line.startsWith("- ["))).toHaveLength(MAX_NODES);
    expect(lines.at(-1)).toBe(`Output stopped after ${MAX_NODES} documents (the output limit). Use a smaller depth, or give document to open one branch.`);
  });

  it("does not suggest a smaller depth at depth 1", async () => {
    const result = await browse({ collection: "D2vpoD4pxc", depth: 1 }, { "/api/collections.documents": () => wide(MAX_NODES + 1) });
    expect(result.text.split("\n").at(-1)).toBe(`Output stopped after ${MAX_NODES} documents (the output limit). Give document to open one branch.`);
  });

  it("does not report a stop for a tree of exactly the limit", async () => {
    const result = await browse({ collection: "D2vpoD4pxc" }, { "/api/collections.documents": () => wide(MAX_NODES) });
    expect(result.text).not.toContain("Output stopped");
  });

  it("stops the tree below a document after the limit", async () => {
    const tree = [{ id: ids.guitar, url: "/doc/guitar-mKdTAojAQw", title: "guitar", children: wide(MAX_NODES + 5) }];
    const result = await browse({ document: "mKdTAojAQw" }, { "/api/collections.documents": () => tree });
    expect(result.text.split("\n")[1]).toBe(`${MAX_NODES + 5} documents below, showing the first ${MAX_NODES}:`);
    expect(result.text.split("\n").at(-1)).toMatch(/^Output stopped after 300 documents \(the output limit\)\. Use a smaller depth, or give document/);
  });

  it("shares the limit between collections, and does not read trees after the output is full", async () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ id: `c-${i}`, url: "", urlId: `Collection${i}`, name: `c${i}`, permission: "read", ownerId: null }));
    const result = await browse(
      { depth: 2 },
      { "/api/collections.list": listWith(many, []), "/api/collections.documents": (body: { id: string }) => (body.id === "c-0" ? wide(MAX_NODES - 1) : wide(7)) },
    );
    // The first batch of 4 is read. c0 uses 299 lines, c1 the last line, c2 and c3 are counted, and no later tree is read.
    expect(paths(result).filter((path) => path === "collections.documents")).toHaveLength(4);
    // Empty documents are looked up only for the collections that the output shows (c0 and c1), and c0 has more than 100.
    expect(result.calls.filter((call) => call.url.endsWith("/api/documents.list")).map((call) => (call.body as { filters: Array<{ value: string }> }).filters[0]!.value)).toEqual(["c-1"]);
    expect(result.text).toContain("[Collection1] c1 | 7 published documents\n  - [AAAAAAAAA0] doc 0\n\n");
    expect(result.text).toContain("[Collection2] c2 | 7 published documents\n  (not shown: give collection to see them)");
    expect(result.text).toContain("[Collection9] c9\n  (not shown: give collection to see it)");
    expect(result.text.split("\n").at(-1)).toBe(`Output stopped after ${MAX_NODES} documents (the output limit). Give collection to see one collection, or use a smaller depth.`);
  });

  it("reads every tree when the output is not full", async () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ id: `c-${i}`, url: "", urlId: `Collection${i}`, name: `c${i}` }));
    const result = await browse({ depth: 1 }, { "/api/collections.list": listWith(many, []), "/api/collections.documents": () => wide(2) });
    expect(paths(result).filter((path) => path === "collections.documents")).toHaveLength(10);
    expect(result.text).not.toContain("Output stopped");
    expect(result.text.match(/^\[Collection\d\]/gm)).toHaveLength(10);
  });
});
