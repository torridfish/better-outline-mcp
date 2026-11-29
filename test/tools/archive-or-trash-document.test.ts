import { describe, expect, it } from "vitest";
import { document, ids, workspaceRoutes } from "../fixtures.js";
import { callTool, jsonResponse, toolDefinition, type Route } from "../helpers.js";

/** The guitar document of the fixtures has 2 published documents below it. */
const guitar = document({ id: ids.guitar, urlId: "mKdTAojAQw", title: "guitar", parentDocumentId: null });

function run(args: Record<string, unknown>, target = guitar, routes: Record<string, Route> = {}) {
  const calls: Array<{ endpoint: string; body: any }> = [];
  const record = (endpoint: string) => (body: any) => {
    calls.push({ endpoint, body });
    return { success: true };
  };
  const result = callTool(
    {
      ...workspaceRoutes,
      "/api/documents.info": () => target,
      "/api/documents.list": (body: { backlinkDocumentId?: string }) =>
        body.backlinkDocumentId
          ? jsonResponse(200, { data: [document({ urlId: "Linker0001", title: "index" })], pagination: { total: 3 } })
          : jsonResponse(200, { data: [], pagination: { total: 0 } }),
      "/api/documents.archive": record("archive"),
      "/api/documents.delete": record("delete"),
      ...routes,
    },
    "archive_or_trash_document",
    { document: "mKdTAojAQw", ...args },
  );
  return { calls, result };
}

describe("archive_or_trash_document definition", () => {
  it("is a destructive tool", async () => {
    const tool = await toolDefinition("archive_or_trash_document");
    expect(tool.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
    expect(tool.inputSchema.required.sort()).toEqual(["action", "document"]);
  });
});

describe("archive_or_trash_document", () => {
  it("shows a dry run with the documents below and the links, and changes nothing", async () => {
    const { calls, result } = run({ action: "archive", dry_run: true });
    expect((await result).text).toBe(
      [
        "Dry run: nothing was changed. Archiving [mKdTAojAQw] guitar also affects:",
        "- 2 published documents below it go with it.",
        "- 3 published documents that are not archived link to it: [Linker0001] index, …. Those links will lead to an archived or deleted document.",
      ].join("\n"),
    );
    expect(calls).toHaveLength(0);
  });

  it("says when nothing else is affected", async () => {
    const leaf = document();
    const { result } = run({ action: "trash", dry_run: true }, leaf, { "/api/documents.list": () => jsonResponse(200, { data: [], pagination: { total: 0 } }) });
    expect((await result).text).toBe("Dry run: nothing was changed. Moving to the trash [cOEBRahSNV] 2026-11-28 affects no other document.");
  });

  it("archives with a reason and says how to undo it", async () => {
    const { calls, result } = run({ action: "archive", reason: " outdated " });
    const text = (await result).text;
    expect(text.split("\n")[0]).toBe("Archived [mKdTAojAQw] guitar.");
    expect(text.split("\n").at(-1)).toBe('To undo: organize_document with action "restore" and document mKdTAojAQw.');
    expect(calls).toEqual([{ endpoint: "archive", body: { id: ids.guitar, reason: "outdated" } }]);
  });

  it("lists the documents below a trashed document to restore one by one, and names the 30 days", async () => {
    const { calls, result } = run({ action: "trash" });
    const lines = (await result).text.split("\n");
    expect(lines[0]).toBe("Moved to the trash: [mKdTAojAQw] guitar.");
    expect(lines.at(-2)).toBe('To undo: organize_document with action "restore" and document mKdTAojAQw, then restore each document below it in this order, because Outline does not restore them with it: xx1Ea07nhJ, cOEBRahSNV.');
    expect(lines.at(-1)).toBe("Outline deletes documents permanently after 30 days in the trash.");
    expect(calls).toEqual([{ endpoint: "delete", body: { id: ids.guitar } }]);
  });

  it("names the drafts directly below it, which archive takes along and trash leaves", async () => {
    const drafts = {
      "/api/documents.list": (body: { backlinkDocumentId?: string; filters?: unknown[] }) => {
        if (body.backlinkDocumentId) {
          return jsonResponse(200, { data: [], pagination: { total: 0 } });
        }
        expect(body.filters).toEqual([
          { field: "parentDocumentId", operator: "eq", value: ids.guitar },
          { field: "archivedAt", operator: "isNull" },
          { field: "publishedAt", operator: "isNull" },
        ]);
        return jsonResponse(200, { data: [], pagination: { total: 2 } });
      },
    };
    expect((await run({ action: "archive", dry_run: true }, guitar, drafts).result).text).toContain("- 2 of your drafts are directly below it and are archived with it. Drafts deeper below it are archived too.");
    expect((await run({ action: "trash", dry_run: true }, guitar, drafts).result).text).toContain("- 2 of your drafts are directly below it. Outline does not move drafts to the trash with it, so they stay drafts.");
  });

  it("moves a draft to the trash", async () => {
    const { calls, result } = run({ action: "trash" }, document({ publishedAt: null }), { "/api/documents.list": () => [] });
    expect((await result).text.split("\n")[0]).toBe("Moved to the trash: [cOEBRahSNV] 2026-11-28.");
    expect(calls).toEqual([{ endpoint: "delete", body: { id: ids.day } }]);
  });

  it.each([
    [document({ deletedAt: "2026-11-01T00:00:00Z" }), "trash", "[cOEBRahSNV] 2026-11-28 is already in the trash."],
    [document({ archivedAt: "2026-11-01T00:00:00Z" }), "archive", '[cOEBRahSNV] 2026-11-28 is already archived. To move it to the trash, use action "trash".'],
    [document({ publishedAt: null }), "archive", '[cOEBRahSNV] 2026-11-28 is a draft, and Outline archives only published documents. Use action "trash" for a draft.'],
  ])("explains a document that cannot take the action", async (target, action, message) => {
    const { calls, result } = run({ action }, target);
    expect((await result).text).toBe(message);
    expect(calls).toHaveLength(0);
  });

  it("still works when the lookups fail, and says that the draft count is unknown", async () => {
    const { result } = run({ action: "archive", dry_run: true }, guitar, { "/api/documents.list": () => jsonResponse(500, { error: "x", message: "boom" }) });
    expect((await result).text).toBe(
      "Dry run: nothing was changed. Archiving [mKdTAojAQw] guitar also affects:\n- 2 published documents below it go with it.\n- An unknown number of your drafts (the count failed) are directly below it and are archived with it. Drafts deeper below it are archived too.",
    );
  });
});
