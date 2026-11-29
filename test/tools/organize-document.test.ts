import { describe, expect, it } from "vitest";
import { collections, document, ids, workspaceRoutes } from "../fixtures.js";
import { callTool, jsonResponse, toolDefinition, type Route } from "../helpers.js";

const published = document();
const draft = document({ publishedAt: null, title: "plan" });
const archived = document({ archivedAt: "2026-11-01T00:00:00Z", title: "old" });
const trashed = document({ deletedAt: "2026-11-01T00:00:00Z", title: "gone" });
const parentDoc = document({ id: ids.guitar, urlId: "mKdTAojAQw", title: "guitar", collectionId: ids.music, parentDocumentId: null });

function run(args: Record<string, unknown>, target = published, routes: Record<string, Route> = {}) {
  const calls: Array<{ endpoint: string; body: any }> = [];
  const record = (endpoint: string, answer: (body: any) => unknown) => (body: any) => {
    calls.push({ endpoint, body });
    return answer(body);
  };
  const result = callTool(
    {
      ...workspaceRoutes,
      "/api/documents.info": (body: { id: string }) => (body.id === "mKdTAojAQw" ? parentDoc : target),
      "/api/documents.move": record("move", () => ({ documents: [target] })),
      "/api/documents.update": record("update", (body) => ({ ...target, publishedAt: "2026-11-29T00:00:00Z", ...body })),
      "/api/documents.unpublish": record("unpublish", () => ({ ...target, publishedAt: null })),
      "/api/documents.restore": record("restore", () => ({ ...target, archivedAt: null, deletedAt: null, parentDocumentId: null })),
      "/api/documents.duplicate": record("duplicate", (body) => ({ documents: [document({ urlId: "Copy000001", url: "/doc/c-Copy000001", title: body.title ?? "Copy of 2026-11-28" })] })),
      ...routes,
    },
    "organize_document",
    { document: "cOEBRahSNV", ...args },
  );
  return { calls, result };
}

describe("organize_document definition", () => {
  it("is a write tool that is not destructive", async () => {
    const tool = await toolDefinition("organize_document");
    expect(tool.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(tool.inputSchema.required.sort()).toEqual(["action", "document"]);
    expect(JSON.stringify(tool).length).toBeLessThan(2600);
  });
});

describe("organize_document", () => {
  it("moves a document below another, at a position", async () => {
    const { calls, result } = run({ action: "move", parent: "mKdTAojAQw", position: 0 });
    expect((await result).text).toBe("Moved [cOEBRahSNV] 2026-11-28 below [mKdTAojAQw] guitar at position 0.");
    expect(calls).toEqual([{ endpoint: "move", body: { id: ids.day, parentDocumentId: ids.guitar, collectionId: ids.music, index: 0 } }]);
  });

  it("moves a document to the top of a collection", async () => {
    const { calls, result } = run({ action: "move", collection: "Sch00lAbcd" });
    expect((await result).text).toBe('Moved [cOEBRahSNV] 2026-11-28 in the collection "school".');
    expect(calls[0]!.body).toEqual({ id: ids.day, collectionId: ids.school });
  });

  it("refuses to move a draft, and a document below itself", async () => {
    expect((await run({ action: "move", collection: "Sch00lAbcd" }, draft).result).text).toMatch(/is a draft\. Only published documents can be moved; use "publish"/);
    const self = run({ action: "move", parent: "mKdTAojAQw" }, parentDoc);
    expect((await self.result).text).toBe("A document cannot be moved below itself.");
  });

  it("publishes a draft in a collection, and below a parent with a move", async () => {
    const inCollection = run({ action: "publish", collection: "D2vpoD4pxc" }, draft);
    expect((await inCollection.result).text).toBe('Published [cOEBRahSNV] plan in the collection "music".');
    expect(inCollection.calls).toEqual([{ endpoint: "update", body: { id: ids.day, publish: true, collectionId: ids.music } }]);

    const below = run({ action: "publish", parent: "mKdTAojAQw" }, draft);
    await below.result;
    expect(below.calls.map((c) => c.endpoint)).toEqual(["update", "move"]);
  });

  it("refuses to publish a document that is not a draft, or a draft without a place", async () => {
    expect((await run({ action: "publish" }).result).text).toBe("[cOEBRahSNV] 2026-11-28 is not a draft (it is published).");
    expect((await run({ action: "publish" }, document({ publishedAt: null, collectionId: null, parentDocumentId: null })).result).text).toMatch(/has no place yet\. Give collection or parent/);
  });

  it("unpublishes a published document", async () => {
    const { calls, result } = run({ action: "unpublish" });
    expect((await result).text).toBe("Unpublished [cOEBRahSNV] 2026-11-28: it is a draft now, which only its author sees.");
    expect(calls[0]).toEqual({ endpoint: "unpublish", body: { id: ids.day } });
  });

  it("explains that a document in a personal collection is not unpublished", async () => {
    const { calls, result } = run({ action: "unpublish" }, published, {
      "/api/collections.info": () => jsonResponse(200, { data: { ...collections[0], ownerId: ids.user } }),
    });
    expect((await result).text).toBe("[cOEBRahSNV] 2026-11-28 is in a personal collection, which only its owner sees, so Outline does not unpublish it.");
    expect(calls).toHaveLength(0);
  });

  it("restores from the trash and the archive, into another collection when asked", async () => {
    expect((await run({ action: "restore" }, trashed).result).text).toBe("Restored [cOEBRahSNV] gone from the trash (in: music).");
    const intoSchool = run({ action: "restore", collection: "Sch00lAbcd" }, archived);
    expect((await intoSchool.result).text).toMatch(/^Restored \[cOEBRahSNV\] old from the archive/);
    expect(intoSchool.calls[0]!.body).toEqual({ id: ids.day, collectionId: ids.school });
    expect((await run({ action: "restore" }).result).text).toMatch(/is not archived or in the trash \(it is published\)\. To go back to an older revision/);
  });

  it("duplicates with a title and children, into a place", async () => {
    const personal = { id: "p-uuid", url: "", urlId: "Personal00", name: "Personal", ownerId: ids.user };
    const { calls, result } = run({ action: "duplicate", title: "Copy", with_children: true, collection: "personal" }, published, {
      "/api/collections.list": () => [...collections, personal],
    });
    expect((await result).text).toBe("Duplicated [cOEBRahSNV] 2026-11-28 in the personal collection:\n- [Copy000001] Copy");
    expect(calls[0]!.body).toEqual({ id: ids.day, collectionId: "p-uuid", title: "Copy", recursive: true });
    const none = run({ action: "duplicate", collection: "personal" });
    expect((await none.result).text).toBe('The user has no personal collection yet. create_document with collection "personal" creates it.');
  });

  it.each([
    [{ action: "unpublish", collection: "personal" }, 'action "unpublish" does not accept: collection. Remove them.'],
    [{ action: "restore", parent: "mKdTAojAQw" }, 'action "restore" does not accept: parent. Remove them.'],
    [{ action: "publish", title: "x" }, 'action "publish" does not accept: title. Remove them.'],
    [{ action: "move" }, 'action "move" needs collection or parent.'],
    [{ action: "move", collection: "personal", parent: "mKdTAojAQw" }, "Give collection or parent, not both. parent puts the document below that document, in its collection."],
  ])("explains %j", async (args, message) => {
    const { calls, result } = run(args);
    const r = await result;
    expect(r.isError).toBe(true);
    expect(r.text).toBe(message);
    expect(calls).toHaveLength(0);
  });

  it("refuses a read-only collection and an archived parent", async () => {
    const readOnly = run({ action: "move", collection: "D2vpoD4pxc" }, published, {
      "/api/collections.info": () => jsonResponse(200, { data: collections[0], policies: [{ id: ids.music, abilities: { createDocument: [] } }] }),
    });
    expect((await readOnly.result).text).toBe('The user cannot add documents to the collection "music" (read-only).');
    const archivedParent = run({ action: "move", parent: "mKdTAojAQw" }, published, { "/api/documents.info": (body: { id: string }) => (body.id === "mKdTAojAQw" ? { ...parentDoc, archivedAt: "2026-01-01T00:00:00Z" } : published) });
    expect((await archivedParent.result).text).toBe("The parent [mKdTAojAQw] guitar is archived. Choose another parent.");
  });
});
