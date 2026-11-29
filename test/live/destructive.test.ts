import { describe, expect, it } from "vitest";
import { liveEnabled } from "./env.js";
import { api, createTestDocument } from "./outline-api.js";
import { liveTool } from "./tool.js";

// Writes: archives and trashes test documents in the personal collection, then moves them to the trash.
// delete_collection is only called as a dry run, which changes nothing.
describe.skipIf(!liveEnabled)("archive_or_trash_document and delete_collection against a real Outline", () => {
  it("archives a test document with its child, restores it, and moves it to the trash", async () => {
    const parent = await createTestDocument("archive parent", "Parent.");
    const child = await api<{ id: string }>("documents.create", { parentDocumentId: parent.id, title: "better-outline-mcp live test: archive child", publish: true });
    try {
      const dry = await liveTool("archive_or_trash_document", { document: parent.urlId, action: "archive", dry_run: true });
      expect(dry.text).toContain("1 published document below it goes with it.");
      expect((await api<{ archivedAt: string | null }>("documents.info", { id: parent.id })).archivedAt).toBeNull();

      const archived = await liveTool("archive_or_trash_document", { document: parent.urlId, action: "archive", reason: "live test" });
      expect(archived.isError, archived.text).toBe(false);
      expect((await api<{ archivedAt: string | null }>("documents.info", { id: child.id })).archivedAt).not.toBeNull();

      expect((await liveTool("organize_document", { action: "restore", document: parent.urlId })).isError).toBe(false);

      const trashed = await liveTool("archive_or_trash_document", { document: parent.urlId, action: "trash" });
      expect(trashed.isError, trashed.text).toBe(false);
      expect((await api<{ deletedAt: string | null }>("documents.info", { id: parent.id })).deletedAt).not.toBeNull();
    } finally {
      await api("documents.delete", { id: child.id }).catch(() => undefined);
      await parent.trash().catch(() => undefined);
    }
  });

  it("counts a real collection in a dry run and changes nothing", async () => {
    const list = (await liveTool("browse_collections")).text;
    const match = /^\[([A-Za-z0-9]+)\] (?!.*\| personal)/m.exec(list);
    expect(match, "this test needs a collection that is not personal").not.toBeNull();
    const id = match![1]!;
    const result = await liveTool("delete_collection", { collection: id, action: "delete" });
    expect(result.text).toMatch(/^Dry run for \[\w+\] .*: nothing was changed\.\nIt holds \d+ published documents?/);
    // Still there.
    expect((await liveTool("browse_collections", { collection: id, depth: 1 })).isError).toBe(false);
  });
});
