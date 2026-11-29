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

// Read-only. The first test needs at least one comment in the workspace.
describe.skipIf(!liveEnabled)("list_comments against a real Outline", () => {
  it("shows as many threads and replies as Outline has", async () => {
    // The newest comment of the workspace names a document with comments.
    const newest = (await api("comments.list", { limit: 1 })).data?.[0];
    expect(newest, "no comment in this workspace").toBeDefined();
    const document = (await api("documents.info", { id: newest.documentId })).data;

    const comments: Array<{ id: string; parentCommentId: string | null; resolvedAt: string | null }> = [];
    for (let offset = 0; offset < 1000; offset += 100) {
      const page = (await api("comments.list", { documentId: document.id, limit: 100, offset })).data;
      comments.push(...page);
      if (page.length < 100) {
        break;
      }
    }
    const roots = comments.filter((c) => !c.parentCommentId);
    const result = await liveTool("list_comments", { document: document.urlId, status: "all", limit: 100 });
    expect(result.isError, result.text).toBe(false);
    const unresolved = roots.filter((c) => !c.resolvedAt).length;
    expect(result.text.split("\n")[0]).toContain(`${unresolved} unresolved thread${unresolved === 1 ? "" : "s"}, ${roots.length - unresolved} resolved`);
    if (!/Use offset=/.test(result.text.split("\n")[0]!)) {
      expect(result.text.match(/^Thread /gm)?.length ?? 0).toBe(roots.length);
      for (const root of roots) {
        expect(result.text).toContain(`Thread ${root.id} |`);
      }
      for (const reply of comments.filter((c) => c.parentCommentId && roots.some((r) => r.id === c.parentCommentId))) {
        expect(result.text).toContain(`reply ${reply.id})`);
      }
    }
  });

  it("says that a document without comments has none", async () => {
    const ids = resultIds((await liveTool("search_documents", { limit: 50 })).text);
    let checked = false;
    for (const urlId of ids) {
      const result = await liveTool("list_comments", { document: urlId });
      expect(result.isError, result.text).toBe(false);
      if (result.text.endsWith("has no comments.")) {
        checked = true;
        break;
      }
    }
    expect(checked, "every document of the first 50 has comments").toBe(true);
  });
});
