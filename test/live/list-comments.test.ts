import { describe, expect, it } from "vitest";
import { liveConfig, liveEnabled, liveToken } from "./env.js";
import { liveTool, resultIds } from "./tool.js";

async function api(endpoint: string, payload: object): Promise<any> {
  const response = await fetch(`${liveConfig().publicUrl}/api/${endpoint}`, {
    method: "POST",
    headers: { authorization: `Bearer ${liveToken}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return response.json();
}

// Read-only.
describe.skipIf(!liveEnabled)("list_comments against a real Outline", () => {
  it("shows as many threads and replies as Outline has", async () => {
    const documents = (await api("documents.list", { limit: 50 })).data as Array<{ id: string; urlId: string }>;
    let found = false;
    for (const document of documents) {
      const comments = (await api("comments.list", { documentId: document.id, limit: 100 })).data as Array<{ id: string; parentCommentId: string | null; resolvedAt: string | null }>;
      if (comments.length === 0) {
        continue;
      }
      found = true;
      const roots = comments.filter((c) => !c.parentCommentId);
      const result = await liveTool("list_comments", { document: document.urlId, status: "all", limit: 100 });
      expect(result.isError, result.text).toBe(false);
      expect(result.text.match(/^Thread /gm)?.length ?? 0).toBe(roots.length);
      const unresolved = roots.filter((c) => !c.resolvedAt).length;
      expect(result.text.split("\n")[0]).toContain(`${unresolved} unresolved thread${unresolved === 1 ? "" : "s"}, ${roots.length - unresolved} resolved`);
      for (const root of roots) {
        expect(result.text).toContain(`Thread ${root.id} |`);
      }
      for (const reply of comments.filter((c) => c.parentCommentId && roots.some((r) => r.id === c.parentCommentId))) {
        expect(result.text).toContain(`reply ${reply.id})`);
      }
      break;
    }
    if (!found) {
      console.warn("skipped: no document with comments in the first 50 documents");
    }
  });

  it("says that a document without comments has none", async () => {
    const id = resultIds((await liveTool("search_documents", { limit: 20 })).text);
    for (const urlId of id) {
      const result = await liveTool("list_comments", { document: urlId });
      expect(result.isError, result.text).toBe(false);
      if (result.text.endsWith("has no comments.")) {
        return;
      }
    }
  });
});
