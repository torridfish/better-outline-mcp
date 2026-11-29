import { describe, expect, it } from "vitest";
import { OutlineClient } from "../src/outline/client.js";
import { shortId, Workspace } from "../src/outline/workspace.js";
import { collections, ids, musicTree, workspaceRoutes } from "./fixtures.js";
import { fakeOutline, jsonResponse, testConfig, type Route } from "./helpers.js";

function setup(routes: Record<string, Route> = workspaceRoutes) {
  const outline = fakeOutline(routes);
  return { outline, workspace: new Workspace(new OutlineClient(testConfig, "tok", { fetch: outline.fetch })) };
}

const paths = (outline: ReturnType<typeof fakeOutline>) => outline.calls.map((call) => new URL(call.url).pathname);

describe("Workspace", () => {
  it("loads the collection list once", async () => {
    const { outline, workspace } = setup();
    expect(await workspace.collections()).toEqual(collections);
    expect((await workspace.collection(ids.school))?.name).toBe("school");
    expect(paths(outline)).toEqual(["/api/collections.list"]);
    // A collection that is not in the list (for example an archived one) is asked for once.
    expect(await workspace.collection(ids.gcg)).toBeUndefined();
    expect(paths(outline)).toEqual(["/api/collections.list", "/api/collections.info"]);
  });

  it.each([
    ["D2vpoD4pxc", "music"],
    ["[D2vpoD4pxc]", "music"],
    ["https://outline.example.com/collection/music-D2vpoD4pxc", "music"],
    [ids.school, "school"],
  ])("resolves the collection reference %s from the list when the list is loaded", async (reference, name) => {
    const { outline, workspace } = setup();
    await workspace.collections();
    expect((await workspace.resolveCollection(reference)).name).toBe(name);
    expect(paths(outline)).toEqual(["/api/collections.list"]);
  });

  it("resolves one collection with one call when the list is not loaded", async () => {
    const { outline, workspace } = setup();
    expect((await workspace.resolveCollection("D2vpoD4pxc")).name).toBe("music");
    expect((await workspace.resolveCollection(ids.music)).name).toBe("music");
    expect(paths(outline)).toEqual(["/api/collections.info"]);
  });

  it("reads all pages of the collection list and stops at the total", async () => {
    const many = Array.from({ length: 150 }, (_, i) => ({ id: `c-${i}`, url: "", urlId: `u${i}`, name: `c${i}` }));
    const { outline, workspace } = setup({
      "/api/collections.list": (body: { limit: number; offset: number }) =>
        jsonResponse(200, { data: many.slice(body.offset, body.offset + body.limit), pagination: { total: 150 } }),
    });
    expect(await workspace.collections()).toHaveLength(150);
    expect(outline.calls.map((call) => call.body)).toEqual([{ limit: 100, offset: 0 }, { limit: 100, offset: 100 }]);
  });

  it("reports whether the user can create documents, from the policies of the list and of collections.info", async () => {
    const policies = [
      { id: ids.music, abilities: { createDocument: ["m1"] } },
      { id: ids.school, abilities: { createDocument: [] } },
    ];
    const { workspace } = setup({
      "/api/collections.list": () => jsonResponse(200, { data: collections, policies }),
      "/api/collections.info": () => jsonResponse(200, { data: { id: ids.gcg, url: "", urlId: "ArchivedCol1", name: "old" }, policies: [{ id: ids.gcg, abilities: { createDocument: false } }] }),
    });
    expect(workspace.canCreateDocument(ids.music)).toBeUndefined();
    await workspace.collections();
    expect(workspace.canCreateDocument(ids.music)).toBe(true);
    expect(workspace.canCreateDocument(ids.school)).toBe(false);
    await workspace.resolveCollection("ArchivedCol1");
    expect(workspace.canCreateDocument(ids.gcg)).toBe(false);
    expect(workspace.canCreateDocument("unknown")).toBeUndefined();
  });

  it("shows untitled and multi-line names on one line in a breadcrumb", async () => {
    const tree = [{ id: "p", url: "", title: "", children: [{ id: "c", url: "", title: "child", children: [{ id: "g", url: "", title: "leaf", children: [] }] }] }];
    const { workspace } = setup({
      "/api/collections.info": () => ({ id: ids.music, url: "", urlId: "D2vpoD4pxc", name: "mu\nsic" }),
      "/api/collections.documents": () => tree,
    });
    expect(await workspace.breadcrumb({ id: "g", collectionId: ids.music, parentDocumentId: "c", publishedAt: "2026-01-01T00:00:00Z", archivedAt: null, deletedAt: null })).toBe(
      "mu sic › (untitled) › child",
    );
  });

  it("never runs more than 4 tree calls when new calls arrive while others finish", async () => {
    let running = 0;
    let peak = 0;
    const { workspace } = setup({
      "/api/collections.documents": async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 4));
        running -= 1;
        return [];
      },
    });
    const pending: Promise<unknown>[] = [];
    for (let i = 0; i < 40; i++) {
      pending.push(workspace.tree(`collection-${i}`));
      if (i % 3 === 0) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    }
    await Promise.all(pending);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it("asks collections.info for a collection that is not in the list", async () => {
    const archived = { id: ids.gcg, url: "/collection/old-ArchivedCol1", urlId: "ArchivedCol1", name: "old" };
    const { outline, workspace } = setup({ ...workspaceRoutes, "/api/collections.info": () => archived });
    await workspace.collections();
    expect(await workspace.resolveCollection("ArchivedCol1")).toEqual(archived);
    expect(outline.calls.at(-1)!.body).toEqual({ id: "ArchivedCol1" });
  });

  it("passes on the 404 for an unknown collection", async () => {
    const { workspace } = setup({ ...workspaceRoutes, "/api/collections.info": () => jsonResponse(404, { error: "not_found", message: "Not found" }) });
    await expect(workspace.resolveCollection("Unknown0000")).rejects.toMatchObject({ status: 404 });
  });

  it("checks every form of document reference with documents.info", async () => {
    const { outline, workspace } = setup({ "/api/documents.info": () => ({ id: ids.gcg, urlId: "MUGzqqut4E" }) });
    expect((await workspace.resolveDocument("https://outline.example.com/doc/gcg-study-MUGzqqut4E")).id).toBe(ids.gcg);
    expect(outline.calls[0]!.body).toEqual({ id: "MUGzqqut4E" });
  });

  it("reads a document once for its url id and its UUID", async () => {
    const { outline, workspace } = setup({ "/api/documents.info": () => ({ id: ids.gcg, urlId: "MUGzqqut4E" }) });
    await workspace.resolveDocument("MUGzqqut4E");
    await workspace.resolveDocument(ids.gcg.toUpperCase());
    await workspace.resolveDocument("[MUGzqqut4E]");
    expect(outline.calls).toHaveLength(1);
  });

  it("fails in the same way for an unknown UUID and an unknown url id", async () => {
    const { workspace } = setup({ "/api/documents.info": () => jsonResponse(404, { error: "not_found", message: "Not found" }) });
    await expect(workspace.resolveDocument("AAAAAAAAAA")).rejects.toMatchObject({ status: 404 });
    await expect(workspace.resolveDocument("00000000-0000-4000-8000-000000000000")).rejects.toMatchObject({ status: 404 });
  });

  it("remembers a collection that came from collections.info", async () => {
    const archived = { id: ids.gcg, url: "/collection/old-ArchivedCol1", urlId: "ArchivedCol1", name: "old", archivedAt: "2026-01-01T00:00:00Z" };
    const { outline, workspace } = setup({ ...workspaceRoutes, "/api/collections.info": () => archived });
    await workspace.resolveCollection("ArchivedCol1");
    await workspace.resolveCollection(ids.gcg);
    expect(paths(outline).filter((path) => path === "/api/collections.info")).toHaveLength(1);
    expect(await workspace.breadcrumb({ id: ids.draft, collectionId: ids.gcg, parentDocumentId: null, publishedAt: "2026-01-01T00:00:00Z", archivedAt: "2026-01-01T00:00:00Z", deletedAt: null })).toBe("old");
  });

  it("runs at most 4 tree calls at the same time", async () => {
    let running = 0;
    let peak = 0;
    const { workspace } = setup({
      "/api/collections.documents": async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running -= 1;
        return [];
      },
    });
    const trees = await Promise.all(Array.from({ length: 12 }, (_, i) => workspace.tree(`collection-${i}`)));
    expect(trees).toHaveLength(12);
    expect(peak).toBe(4);
  });

  it("continues the queue after a tree call failed", async () => {
    let n = 0;
    const { workspace } = setup({ "/api/collections.documents": () => (++n <= 4 ? jsonResponse(500, { error: "x", message: "boom" }) : []) });
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => workspace.tree(`collection-${i}`)));
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(4);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(4);
  });

  it("loads the tree of a collection once, also for concurrent callers", async () => {
    const { outline, workspace } = setup();
    const [a, b] = await Promise.all([workspace.tree(ids.music), workspace.tree(ids.music)]);
    expect(a).toEqual(musicTree);
    expect(b).toBe(a);
    expect(paths(outline)).toEqual(["/api/collections.documents"]);
  });

  it.each([403, 404])("returns undefined for a tree that answers %i", async (status) => {
    const { workspace } = setup({ "/api/collections.documents": () => jsonResponse(status, { error: "x", message: "no" }) });
    expect(await workspace.tree(ids.music)).toBeUndefined();
  });

  it("passes on other tree errors", async () => {
    const { workspace } = setup({ "/api/collections.documents": () => jsonResponse(500, { error: "x", message: "boom" }) });
    await expect(workspace.tree(ids.music)).rejects.toMatchObject({ status: 500 });
  });

  it("locates a document and builds its breadcrumb", async () => {
    const { workspace } = setup();
    const location = await workspace.locate({ id: ids.day, collectionId: ids.music });
    expect(location?.ancestors).toEqual(["guitar", "note"]);
    expect(location?.node.title).toBe("2026-11-28");
    expect(await workspace.breadcrumb({ id: ids.day, collectionId: ids.music })).toBe("music › guitar › note");
    expect(await workspace.breadcrumb({ id: ids.guitar, collectionId: ids.music })).toBe("music");
  });

  const published = { publishedAt: "2026-01-01T00:00:00Z", archivedAt: null, deletedAt: null };

  it.each([
    ["a top-level document", { ...published, parentDocumentId: null }],
    ["a draft", { ...published, publishedAt: null, parentDocumentId: ids.note }],
    ["an archived document", { ...published, archivedAt: "2026-02-01T00:00:00Z", parentDocumentId: ids.note }],
    ["a deleted document", { ...published, deletedAt: "2026-02-01T00:00:00Z", parentDocumentId: ids.note }],
  ])("does not read the tree for %s", async (_label, fields) => {
    const { outline, workspace } = setup();
    expect(await workspace.breadcrumb({ id: ids.day, collectionId: ids.music, ...fields })).toBe("music");
    expect(paths(outline)).toEqual(["/api/collections.info"]);
  });

  it("does not read the tree of a collection that the user cannot read", async () => {
    const { outline, workspace } = setup();
    expect(await workspace.breadcrumb({ id: ids.day, collectionId: ids.gcg, ...published, parentDocumentId: ids.note })).toBeUndefined();
    expect(paths(outline)).toEqual(["/api/collections.info"]);
  });

  it.each([500, 429])("keeps the collection name when the tree answers %i", async (status) => {
    const outline = fakeOutline({ ...workspaceRoutes, "/api/collections.documents": () => jsonResponse(status, { error: "x", message: "boom" }) });
    // No retries, so that the 429 case does not wait.
    const client = new OutlineClient(testConfig, "tok", { fetch: outline.fetch, maxRetries: 0 });
    expect(await new Workspace(client).breadcrumb({ id: ids.day, collectionId: ids.music, ...published, parentDocumentId: ids.note })).toBe("music");
  });

  it("gives only the collection name for a document that is not in the tree", async () => {
    const { workspace } = setup();
    expect(await workspace.breadcrumb({ id: ids.draft, collectionId: ids.music })).toBe("music");
  });

  it("gives no breadcrumb without a collection, or for a collection that the user cannot read", async () => {
    const { outline, workspace } = setup();
    expect(await workspace.breadcrumb({ id: ids.draft, collectionId: null })).toBeUndefined();
    expect(outline.calls).toHaveLength(0);
    expect(await workspace.breadcrumb({ id: ids.draft, collectionId: ids.gcg })).toBeUndefined();
    expect(paths(outline)).toEqual(["/api/collections.info"]);
  });

  it("reads one collection with collections.info when the list is not loaded, once per collection", async () => {
    const { outline, workspace } = setup();
    const [a, b] = await Promise.all([workspace.collection(ids.music), workspace.collection(ids.music)]);
    expect(a?.name).toBe("music");
    expect(b).toBe(a);
    expect(await workspace.collection(ids.gcg)).toBeUndefined();
    expect(paths(outline)).toEqual(["/api/collections.info", "/api/collections.info"]);
  });

  it("passes on a collections.info error other than 403 and 404", async () => {
    const { workspace } = setup({ "/api/collections.info": () => jsonResponse(500, { error: "x", message: "boom" }) });
    await expect(workspace.collection(ids.music)).rejects.toMatchObject({ status: 500 });
  });

  it("loads the list for more than 3 unknown collections, and not for fewer", async () => {
    const few = setup();
    await few.workspace.prepareCollections([ids.music, ids.music, ids.school, null]);
    expect(few.outline.calls).toHaveLength(0);
    const many = setup();
    await many.workspace.prepareCollections(["a", "b", "c", "d"]);
    expect(paths(many.outline)).toEqual(["/api/collections.list"]);
    await many.workspace.collection(ids.music);
    expect(paths(many.outline)).toEqual(["/api/collections.list"]);
  });

  it("still gives the collection name when the tree cannot be read", async () => {
    const { workspace } = setup({ ...workspaceRoutes, "/api/collections.documents": () => jsonResponse(403, { error: "x", message: "no" }) });
    expect(await workspace.breadcrumb({ id: ids.day, collectionId: ids.music })).toBe("music");
  });
});

describe("shortId", () => {
  it("prefers urlId, then the URL, then the id", () => {
    expect(shortId({ id: ids.gcg, urlId: "MUGzqqut4E", url: "/doc/x-AAAAAAAAAA" })).toBe("MUGzqqut4E");
    expect(shortId({ id: ids.gcg, url: "/doc/gcg-study-MUGzqqut4E" })).toBe("MUGzqqut4E");
    expect(shortId({ id: ids.gcg })).toBe(ids.gcg);
  });
});
