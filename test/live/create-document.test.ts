import { describe, expect, it } from "vitest";
import { liveEnabled } from "./env.js";
import { api } from "./outline-api.js";
import { liveTool } from "./tool.js";

// Writes: creates documents titled "better-outline-mcp live test: ..." in the personal collection and moves them to the trash.
describe.skipIf(!liveEnabled)("create_document against a real Outline", () => {
  it("creates a document with children in the personal collection, with the content and places that were asked for", async () => {
    const result = await liveTool("create_document", {
      text: "# better-outline-mcp live test: create\n\nIntro with **bold**.",
      collection: "personal",
      children: [{ title: "better-outline-mcp live test: child", text: "Child body.", children: [{ title: "better-outline-mcp live test: grandchild" }] }],
    });
    const ids = [...result.text.matchAll(/\[([A-Za-z0-9]{10,15})\]/g)].map((match) => match[1]!);
    try {
      expect(result.isError, result.text).toBe(false);
      expect(ids).toHaveLength(3);
      const [root, child, grandchild] = await Promise.all(ids.map((id) => api<{ id: string; title: string; text: string; parentDocumentId: string | null; publishedAt: string | null }>("documents.info", { id })));
      expect(root!.title).toBe("better-outline-mcp live test: create");
      expect(root!.text).toBe("Intro with **bold**.");
      expect(root!.publishedAt).not.toBeNull();
      expect(child!.parentDocumentId).toBe(root!.id);
      expect(child!.text).toBe("Child body.");
      expect(grandchild!.parentDocumentId).toBe(child!.id);
      // The new document is found by the other tools.
      const tree = await liveTool("browse_collections", { document: ids[0] });
      expect(tree.text).toContain(`[${ids[1]}]`);
    } finally {
      // Deleting the root also moves its children to the trash.
      for (const id of ids.reverse()) {
        await api("documents.delete", { id }).catch(() => undefined);
      }
    }
  });

  it("creates a draft", async () => {
    const result = await liveTool("create_document", { title: "better-outline-mcp live test: draft", collection: "personal", publish: false });
    const id = /\[([A-Za-z0-9]{10,15})\]/.exec(result.text)?.[1];
    try {
      expect(result.isError, result.text).toBe(false);
      expect(result.text).toContain("| draft");
      expect((await api<{ publishedAt: string | null }>("documents.info", { id })).publishedAt).toBeNull();
    } finally {
      if (id) {
        await api("documents.delete", { id }).catch(() => undefined);
      }
    }
  });

  it("refuses children of a new draft before creating anything", async () => {
    const result = await liveTool("create_document", { title: "better-outline-mcp live test: draft parent", collection: "personal", publish: false, children: [{ title: "better-outline-mcp live test: draft child" }] });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/does not allow documents below a draft/);
  });
});
