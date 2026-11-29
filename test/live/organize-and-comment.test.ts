import { describe, expect, it } from "vitest";
import { liveEnabled } from "./env.js";
import { api, createTestDocument } from "./outline-api.js";
import { liveTool } from "./tool.js";

// Writes: creates documents titled "better-outline-mcp live test: ..." in the personal collection, and moves them to the trash.
describe.skipIf(!liveEnabled)("organize_document and write_comment against a real Outline", () => {
  it("moves, duplicates, unpublishes, publishes and restores test documents", async () => {
    const parent = await createTestDocument("organize parent", "Parent.");
    const child = await createTestDocument("organize child", "Child.");
    const copies: string[] = [];
    try {
      const moved = await liveTool("organize_document", { action: "move", document: child.urlId, parent: parent.urlId });
      expect(moved.isError, moved.text).toBe(false);
      expect((await api<{ parentDocumentId: string }>("documents.info", { id: child.id })).parentDocumentId).toBe(parent.id);

      const duplicated = await liveTool("organize_document", { action: "duplicate", document: child.urlId, title: "better-outline-mcp live test: copy" });
      expect(duplicated.isError, duplicated.text).toBe(false);
      copies.push(...[...duplicated.text.matchAll(/^- \[([A-Za-z0-9]+)\]/gm)].map((m) => m[1]!));
      expect(copies).toHaveLength(1);

      // Outline does not unpublish documents in a personal collection: the tool says so.
      const unpublished = await liveTool("organize_document", { action: "unpublish", document: copies[0] });
      expect(unpublished.isError).toBe(true);
      expect(unpublished.text).toMatch(/is in a personal collection/);

      // A draft in the personal collection is published.
      const draft = await api<{ id: string; urlId: string }>("documents.create", { collectionId: "personal", title: "better-outline-mcp live test: draft to publish", publish: false });
      copies.push(draft.id);
      const published = await liveTool("organize_document", { action: "publish", document: draft.urlId, collection: "personal" });
      expect(published.isError, published.text).toBe(false);
      expect((await api<{ publishedAt: string | null }>("documents.info", { id: draft.id })).publishedAt).not.toBeNull();

      await api("documents.delete", { id: copies[0] });
      const restored = await liveTool("organize_document", { action: "restore", document: copies[0] });
      expect(restored.isError, restored.text).toBe(false);
      expect((await api<{ deletedAt: string | null }>("documents.info", { id: copies[0] })).deletedAt).toBeNull();
    } finally {
      for (const id of copies) {
        await api("documents.delete", { id }).catch(() => undefined);
      }
      await child.trash().catch(() => undefined);
      await parent.trash().catch(() => undefined);
    }
  });

  it("adds an inline comment, replies, edits, resolves and unresolves", async () => {
    const doc = await createTestDocument("comments", "We should buy milk today.");
    try {
      const added = await liveTool("write_comment", { action: "add", document: doc.urlId, text: "Which milk?", anchor_text: "milk" });
      expect(added.isError, added.text).toBe(false);
      // The new revision that the attached comment made is the one that edit_document accepts.
      const revision = Number(/The document is now at rev (\d+)\./.exec(added.text)![1]);
      expect((await api<{ revision: number }>("documents.info", { id: doc.id })).revision).toBe(revision);
      const dry = await liveTool("edit_document", { document: doc.urlId, expected_revision: revision, dry_run: true, edits: [{ old_text: "today", new_text: "tomorrow" }] });
      expect(dry.isError, dry.text).toBe(false);
      const thread = /Thread id: ([0-9a-f-]{36})/.exec(added.text)![1]!;

      const replied = await liveTool("write_comment", { action: "reply", thread, text: "Oat milk." });
      expect(replied.isError, replied.text).toBe(false);
      const reply = /Reply id: ([0-9a-f-]{36})/.exec(replied.text)![1]!;

      expect((await liveTool("write_comment", { action: "edit", comment: reply, text: "Oat milk, 2 liters." })).isError).toBe(false);
      expect((await liveTool("write_comment", { action: "resolve", thread })).isError).toBe(false);

      const listed = await liveTool("list_comments", { document: doc.urlId, status: "resolved" });
      expect(listed.text).toContain(`Thread ${thread} | resolved`);
      expect(listed.text).toContain('on the text: "milk"');
      expect(listed.text).toContain("Oat milk, 2 liters.");

      expect((await liveTool("write_comment", { action: "resolve", thread })).text).toBe(`Thread ${thread} is already resolved. Nothing changed.`);
      expect((await liveTool("write_comment", { action: "unresolve", thread })).isError).toBe(false);
      expect((await liveTool("list_comments", { document: doc.urlId })).text).toContain(`Thread ${thread} | unresolved`);

      const badAnchor = await liveTool("write_comment", { action: "add", document: doc.urlId, text: "x", anchor_text: "not in the text" });
      expect(badAnchor.isError).toBe(true);
      expect(badAnchor.text).toMatch(/The document has no text/);
    } finally {
      await doc.trash();
    }
  });
});

describe.skipIf(!liveEnabled)("organize_document regressions found against the real Outline", () => {
  it("publishes a draft below a new parent, not at its old place", async () => {
    const oldParent = await createTestDocument("old parent", "Old.");
    const newParent = await createTestDocument("new parent", "New.");
    const draft = await api<{ id: string; urlId: string }>("documents.create", { parentDocumentId: oldParent.id, title: "better-outline-mcp live test: draft below old", publish: false });
    try {
      const result = await liveTool("organize_document", { action: "publish", document: draft.urlId, parent: newParent.urlId });
      expect(result.isError, result.text).toBe(false);
      const after = await api<{ parentDocumentId: string | null; publishedAt: string | null }>("documents.info", { id: draft.id });
      expect(after.parentDocumentId).toBe(newParent.id);
      expect(after.publishedAt).not.toBeNull();
    } finally {
      await api("documents.delete", { id: draft.id }).catch(() => undefined);
      await newParent.trash().catch(() => undefined);
      await oldParent.trash().catch(() => undefined);
    }
  });

  it("moves a document to the position that was asked for, within the same parent", async () => {
    const parent = await createTestDocument("position parent", "P.");
    const children: Array<{ id: string; urlId: string }> = [];
    try {
      for (const title of ["A", "B", "C"]) {
        children.push(await api("documents.create", { parentDocumentId: parent.id, title: `better-outline-mcp live test: ${title}`, publish: true }));
      }
      const order = async () => {
        const info = await api<{ collectionId: string }>("documents.info", { id: parent.id });
        const find = (nodes: Array<{ id: string; children: unknown[] }>): Array<{ id: string }> | undefined => {
          for (const node of nodes) {
            if (node.id === parent.id) return node.children as Array<{ id: string }>;
            const inner = find(node.children as Array<{ id: string; children: unknown[] }>);
            if (inner) return inner;
          }
          return undefined;
        };
        return find(await api("collections.documents", { id: info.collectionId }))!.map((node) => node.id);
      };
      const before = await order();
      const first = before[0]!;
      const result = await liveTool("organize_document", { action: "move", document: first, parent: parent.urlId, position: 1 });
      expect(result.isError, result.text).toBe(false);
      expect((await order()).indexOf(first)).toBe(1);
    } finally {
      for (const child of children) {
        await api("documents.delete", { id: child.id }).catch(() => undefined);
      }
      await parent.trash().catch(() => undefined);
    }
  });
});
