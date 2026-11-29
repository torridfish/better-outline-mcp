import { describe, expect, it } from "vitest";
import { collections, ids, workspaceRoutes } from "../fixtures.js";
import { callTool, jsonResponse, toolDefinition, type Route } from "../helpers.js";

function run(args: Record<string, unknown>, routes: Record<string, Route> = {}) {
  const calls: Array<{ endpoint: string; body: any }> = [];
  const record = (endpoint: string) => (body: any) => {
    calls.push({ endpoint, body });
    return { success: true };
  };
  const result = callTool(
    {
      ...workspaceRoutes,
      "/api/documents.list": (body: { filters: Array<{ field: string; operator: string }> }) =>
        jsonResponse(200, { data: [], pagination: { total: body.filters.some((f) => f.field === "archivedAt" && f.operator === "isNotNull") ? 4 : 2 } }),
      "/api/collections.archive": record("archive"),
      "/api/collections.delete": record("delete"),
      ...routes,
    },
    "delete_collection",
    { collection: "D2vpoD4pxc", ...args },
  );
  return { calls, result };
}

describe("delete_collection definition", () => {
  it("is a destructive tool", async () => {
    const tool = await toolDefinition("delete_collection");
    expect(tool.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
    expect(tool.inputSchema.required.sort()).toEqual(["action", "collection"]);
  });
});

describe("delete_collection", () => {
  it("only counts by default, and asks for the user's agreement", async () => {
    const { calls, result } = run({ action: "delete" });
    const text = (await result).text;
    expect(text).toMatch(/^Dry run for \[D2vpoD4pxc\] music: nothing was changed\.\nIt holds 3 published documents, 2 of your drafts, 4 archived\. Drafts of other users are not counted, because only their authors can see them, but they are affected too\.\nDeleting removes the collection/);
    expect(text.split("\n").at(-1)).toBe("Ask the user to confirm, then call again with dry_run false.");
    expect(calls).toHaveLength(0);
  });

  it("says that already archived documents stay archived after a restore", async () => {
    const text = (await run({ action: "archive" }).result).text;
    expect(text).toContain("Documents that were already archived stay archived after the restore.");
  });

  it("shows a failed count as unknown and asks for another dry run instead of the user's agreement", async () => {
    const { result } = run({ action: "delete" }, { "/api/documents.list": () => jsonResponse(500, { error: "internal", message: "boom" }) });
    const text = (await result).text;
    expect(text).toContain("an unknown number of your drafts (the count failed), an unknown number of archived documents (the count failed)");
    expect(text.split("\n").at(-1)).toBe("Run the dry run again to get all counts before you ask the user to confirm.");
  });

  it("counts drafts and archived documents of the collection with filters", async () => {
    const { result } = run({ action: "archive" });
    const r = await result;
    const lists = r.calls.filter((call) => call.url.endsWith("/api/documents.list")).map((call) => (call.body as { filters: unknown[] }).filters);
    expect(lists).toContainEqual([{ field: "collectionId", operator: "eq", value: ids.music }, { field: "archivedAt", operator: "isNull" }, { field: "publishedAt", operator: "isNull" }]);
    expect(lists).toContainEqual([{ field: "collectionId", operator: "eq", value: ids.music }, { field: "archivedAt", operator: "isNotNull" }]);
  });

  it("archives and deletes with dry_run false", async () => {
    const archived = run({ action: "archive", dry_run: false, reason: "done" });
    expect((await archived.result).text).toMatch(/^Archived the collection \[D2vpoD4pxc\] music\. It holds/);
    expect(archived.calls).toEqual([{ endpoint: "archive", body: { id: ids.music, reason: "done" } }]);
    const deleted = run({ action: "delete", dry_run: false });
    expect((await deleted.result).text).toMatch(/^Deleted the collection \[D2vpoD4pxc\] music\..*are in the trash; restore one with organize_document/);
    expect(deleted.calls).toEqual([{ endpoint: "delete", body: { id: ids.music } }]);
  });

  it("refuses a personal collection and an archived one for archive", async () => {
    const personal = run({ action: "delete", dry_run: false }, { "/api/collections.info": () => jsonResponse(200, { data: { ...collections[0], ownerId: ids.user } }) });
    expect((await personal.result).text).toBe("[D2vpoD4pxc] music is a personal collection, which cannot be archived or deleted.");
    expect(personal.calls).toHaveLength(0);
    const already = run({ action: "archive" }, { "/api/collections.info": () => jsonResponse(200, { data: { ...collections[0], archivedAt: "2026-01-01T00:00:00Z" } }) });
    expect((await already.result).text).toBe("[D2vpoD4pxc] music is already archived.");
  });

  it("explains Outline's refusal to delete the last collection", async () => {
    const { result } = run({ action: "delete", dry_run: false }, { "/api/collections.delete": () => jsonResponse(400, { error: "validation_error", message: "Cannot delete last collection" }) });
    const r = await result;
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Cannot delete last collection");
  });
});
