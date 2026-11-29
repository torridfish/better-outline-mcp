import { describe, expect, it } from "vitest";
import type { NavigationNode } from "../../src/outline/types.js";
import { MAX_NODES, renderTree } from "../../src/tools/browse-collections.js";
import { collections, document, ids, musicTree, workspaceRoutes } from "../fixtures.js";
import { callTool, jsonResponse, toolDefinition, type Route } from "../helpers.js";

const info: Route = (body: { id: string }) => {
  const known: Record<string, object> = {
    mKdTAojAQw: document({ id: ids.guitar, urlId: "mKdTAojAQw", title: "guitar", parentDocumentId: null }),
    xx1Ea07nhJ: document({ id: ids.note, urlId: "xx1Ea07nhJ", title: "note", parentDocumentId: ids.guitar }),
    cOEBRahSNV: document(),
    DraftNoColl: document({ id: ids.draft, urlId: "DraftNoColl", title: "loose", collectionId: null, publishedAt: null }),
    DraftInColl: document({ id: ids.draft, urlId: "DraftInColl", title: "plan", publishedAt: null }),
  };
  return known[body.id] ?? jsonResponse(404, { error: "not_found", message: "Document not found" });
};

function browse(args: Record<string, unknown>, routes: Record<string, Route> = {}) {
  return callTool({ ...workspaceRoutes, "/api/documents.info": info, ...routes }, "browse_collections", args);
}

/** A node without a url id in its URL, so that the output shows `id`. */
function node(id: string, children: NavigationNode[] = []): NavigationNode {
  return { id, url: "", title: id, children };
}

describe("browse_collections definition", () => {
  it("is a read-only tool with documented parameters", async () => {
    const tool = await toolDefinition("browse_collections");
    expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(["collection", "depth", "document"]);
    expect(tool.inputSchema.required ?? []).toEqual([]);
    for (const [name, property] of Object.entries<any>(tool.inputSchema.properties)) {
      expect(property.description, name).toBeTruthy();
    }
    expect(JSON.stringify(tool).length).toBeLessThan(1800);
  });
});

describe("browse_collections without a target", () => {
  it("lists the collections with one API call", async () => {
    const result = await browse({});
    expect(result.isError).toBe(false);
    expect(result.text).toBe(["2 collections:", "[D2vpoD4pxc] music", "[Sch00lAbcd] school", "", "Give collection to see its document tree."].join("\n"));
    expect(result.calls.map((call) => new URL(call.url).pathname)).toEqual(["/api/collections.list"]);
    expect(result.raw.result.structuredContent).toBeUndefined();
  });

  it("marks personal collections and shows a one-line description", async () => {
    const result = await browse(
      {},
      {
        "/api/collections.list": () => [
          { ...collections[0], isPersonal: true, description: "Songs\nand   practice notes" },
          { ...collections[1], description: "x".repeat(300) },
        ],
      },
    );
    const lines = result.text.split("\n");
    expect(lines[1]).toBe("[D2vpoD4pxc] music (personal): Songs and practice notes");
    expect(lines[2]).toBe(`[Sch00lAbcd] school: ${"x".repeat(99)}…`);
  });

  it("says so when there are no collections", async () => {
    expect((await browse({}, { "/api/collections.list": () => [] })).text).toBe("The user can read no collections.");
  });

  it("shows the top levels of every collection for depth 1 or more", async () => {
    const result = await browse({ depth: 1 });
    expect(result.text).toBe(
      ["2 collections, top level of each:", "", "[D2vpoD4pxc] music", "  - [mKdTAojAQw] guitar (+2)", "", "[Sch00lAbcd] school", "  (no published documents)"].join("\n"),
    );
    expect((await browse({ depth: 2 })).text.split("\n")[0]).toBe("2 collections, top 2 levels of each:");
  });

  it("marks a collection whose tree is not readable and still shows the others", async () => {
    const result = await browse(
      { depth: 1 },
      { "/api/collections.documents": (body: { id: string }) => (body.id === ids.music ? musicTree : jsonResponse(403, { error: "authorization_error", message: "no" })) },
    );
    expect(result.isError).toBe(false);
    expect(result.text).toContain("[Sch00lAbcd] school\n  (the tree is not readable)");
    expect(result.text).toContain("  - [mKdTAojAQw] guitar (+2)");
  });
});

describe("browse_collections with a collection", () => {
  it("shows two levels by default, with the number of hidden documents", async () => {
    const result = await browse({ collection: "D2vpoD4pxc" });
    expect(result.text).toBe(["[D2vpoD4pxc] music", "3 published documents, showing 2 levels:", "- [mKdTAojAQw] guitar", "  - [xx1Ea07nhJ] note (+1)"].join("\n"));
  });

  it("shows the whole tree when the depth is large enough", async () => {
    const result = await browse({ collection: "[D2vpoD4pxc]", depth: "3" });
    expect(result.text).toBe(
      ["[D2vpoD4pxc] music", "3 published documents, showing 3 levels:", "- [mKdTAojAQw] guitar", "  - [xx1Ea07nhJ] note", "    - [cOEBRahSNV] 2026-11-28"].join("\n"),
    );
  });

  it("shows one level", async () => {
    const result = await browse({ collection: ids.music, depth: 1 });
    expect(result.text).toBe(["[D2vpoD4pxc] music", "3 published documents, showing 1 level:", "- [mKdTAojAQw] guitar (+2)"].join("\n"));
  });

  it("explains an empty collection", async () => {
    const result = await browse({ collection: "Sch00lAbcd" });
    expect(result.text).toBe("[Sch00lAbcd] school\nNo published documents. The tree has published documents only. For drafts and archived documents use search_documents with status.");
  });

  it("rejects depth 0 with a collection", async () => {
    const result = await browse({ collection: "D2vpoD4pxc", depth: 0 });
    expect(result.isError).toBe(true);
    expect(result.text).toBe("depth must be 1 or more when collection is given.");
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
    const result = await browse({ collection: "Unknown0000" }, { "/api/collections.info": () => jsonResponse(404, { error: "not_found", message: "Not found" }) });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/did not find.*collections\.info/);
  });

  it.each([{ depth: -1 }, { depth: 11 }, { depth: 1.5 }, { depth: "deep" }])("rejects %j in schema validation", async (args) => {
    const result = await browse({ collection: "D2vpoD4pxc", ...args });
    expect(result.isError).toBe(true);
    expect(result.calls).toHaveLength(0);
  });
});

describe("browse_collections with a document", () => {
  it("shows the tree below a document, and where the document is", async () => {
    const result = await browse({ document: "https://outline.example.com/doc/note-xx1Ea07nhJ" });
    expect(result.text).toBe(["[xx1Ea07nhJ] note (in: music › guitar)", "1 document below, showing 2 levels:", "- [cOEBRahSNV] 2026-11-28"].join("\n"));
  });

  it("limits the depth below a document", async () => {
    const result = await browse({ document: "mKdTAojAQw", depth: 1 });
    expect(result.text).toBe(["[mKdTAojAQw] guitar (in: music)", "2 documents below, showing 1 level:", "- [xx1Ea07nhJ] note (+1)"].join("\n"));
  });

  it("says so when nothing is below the document", async () => {
    expect((await browse({ document: "cOEBRahSNV" })).text).toBe("[cOEBRahSNV] 2026-11-28 (in: music › guitar › note)\nNo documents below this document.");
  });

  it("accepts the matching collection and rejects another", async () => {
    expect((await browse({ document: "mKdTAojAQw", collection: "D2vpoD4pxc" })).isError).toBe(false);
    const result = await browse({ document: "mKdTAojAQw", collection: "Sch00lAbcd" });
    expect(result.isError).toBe(true);
    expect(result.text).toBe('The document "guitar" is not in the collection "school". Give document without collection.');
  });

  it("explains a draft without a collection", async () => {
    const result = await browse({ document: "DraftNoColl" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^The document "loose" is a draft without a collection.*search_documents with status\.$/);
  });

  it("explains a document that is not in the tree", async () => {
    const result = await browse({ document: "DraftInColl" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^The document "plan" \[DraftInColl\] is not in the tree of its collection: it is a draft, archived or deleted\./);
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
    expect(renderTree(tree, 1, { left: 100 }).lines).toEqual(["- [a] a (+4)"]);
    expect(renderTree(tree, 2, { left: 100 }).lines).toEqual(["- [a] a", "  - [b] b (+3)"]);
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
});

describe("browse_collections output limit", () => {
  const wide = (count: number): NavigationNode[] =>
    Array.from({ length: count }, (_, i) => ({ id: `id-${i}`, url: `/doc/d-${String(i).padStart(10, "A")}`, title: `doc ${i}`, children: [] }));

  it("stops a collection tree after the limit and says how to continue", async () => {
    const result = await browse({ collection: "D2vpoD4pxc" }, { "/api/collections.documents": () => wide(MAX_NODES + 50) });
    const lines = result.text.split("\n");
    expect(lines[1]).toBe(`${MAX_NODES + 50} published documents, showing 2 levels:`);
    expect(lines.filter((line) => line.startsWith("- ["))).toHaveLength(MAX_NODES);
    expect(lines.at(-1)).toBe(`Output stopped after ${MAX_NODES} documents. Use a smaller depth, or give document to open one branch.`);
  });

  it("does not report a stop for a tree of exactly the limit", async () => {
    const result = await browse({ collection: "D2vpoD4pxc" }, { "/api/collections.documents": () => wide(MAX_NODES) });
    expect(result.text).not.toContain("Output stopped");
  });

  it("shares the limit between collections and shows the rest as counts", async () => {
    const result = await browse({ depth: 1 }, { "/api/collections.documents": (body: { id: string }) => (body.id === ids.music ? wide(MAX_NODES) : wide(7)) });
    expect(result.text).toContain("[Sch00lAbcd] school (+7)");
    expect(result.text.split("\n").at(-1)).toMatch(/^Output stopped after/);
  });
});
