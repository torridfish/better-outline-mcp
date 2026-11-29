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
    expect(await workspace.collection(ids.gcg)).toBeUndefined();
    expect(paths(outline)).toEqual(["/api/collections.list"]);
  });

  it.each([
    ["D2vpoD4pxc", "music"],
    ["[D2vpoD4pxc]", "music"],
    ["https://outline.example.com/collection/music-D2vpoD4pxc", "music"],
    [ids.school, "school"],
  ])("resolves the collection reference %s from the list", async (reference, name) => {
    const { outline, workspace } = setup();
    expect((await workspace.resolveCollection(reference)).name).toBe(name);
    expect(paths(outline)).toEqual(["/api/collections.list"]);
  });

  it("asks collections.info for a collection that is not in the list", async () => {
    const archived = { id: ids.gcg, url: "/collection/old-ArchivedCol1", urlId: "ArchivedCol1", name: "old" };
    const { outline, workspace } = setup({ ...workspaceRoutes, "/api/collections.info": () => archived });
    expect(await workspace.resolveCollection("ArchivedCol1")).toEqual(archived);
    expect(outline.calls.at(-1)!.body).toEqual({ id: "ArchivedCol1" });
  });

  it("passes on the 404 for an unknown collection", async () => {
    const { workspace } = setup({ ...workspaceRoutes, "/api/collections.info": () => jsonResponse(404, { error: "not_found", message: "Not found" }) });
    await expect(workspace.resolveCollection("Unknown0000")).rejects.toMatchObject({ status: 404 });
  });

  it("returns a UUID document reference without an API call", async () => {
    const { outline, workspace } = setup({});
    expect(await workspace.resolveDocumentId(ids.gcg.toUpperCase())).toBe(ids.gcg);
    expect(outline.calls).toHaveLength(0);
  });

  it("asks documents.info for the UUID of a url id", async () => {
    const { outline, workspace } = setup({ "/api/documents.info": () => ({ id: ids.gcg }) });
    expect(await workspace.resolveDocumentId("https://outline.example.com/doc/gcg-study-MUGzqqut4E")).toBe(ids.gcg);
    expect(outline.calls[0]!.body).toEqual({ id: "MUGzqqut4E" });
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

  it("gives only the collection name for a document that is not in the tree", async () => {
    const { workspace } = setup();
    expect(await workspace.breadcrumb({ id: ids.draft, collectionId: ids.music })).toBe("music");
  });

  it("gives no breadcrumb without a collection, or for a collection that the user cannot read", async () => {
    const { outline, workspace } = setup();
    expect(await workspace.breadcrumb({ id: ids.draft, collectionId: null })).toBeUndefined();
    expect(outline.calls).toHaveLength(0);
    expect(await workspace.breadcrumb({ id: ids.draft, collectionId: ids.gcg })).toBeUndefined();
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
