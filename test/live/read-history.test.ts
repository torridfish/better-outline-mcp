import { describe, expect, it } from "vitest";
import { liveConfig, liveEnabled, liveToken } from "./env.js";
import { liveTool } from "./tool.js";

async function api(endpoint: string, payload: object): Promise<any> {
  const response = await fetch(`${liveConfig().publicUrl}/api/${endpoint}`, {
    method: "POST",
    headers: { authorization: `Bearer ${liveToken}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return (await response.json()).data;
}

// Read-only. Needs a document with at least two revisions that nobody edits during the test.
describe.skipIf(!liveEnabled)("read_history against a real Outline", () => {
  it("lists revisions, and a diff from the newest revision to the document is empty", async () => {
    const hourAgo = Date.now() - 60 * 60 * 1000;
    const documents = (await api("documents.list", { limit: 50 })).filter((d: { updatedAt: string }) => Date.parse(d.updatedAt) < hourAgo);
    let tested = false;
    for (const document of documents) {
      const revisions = await api("revisions.list", { documentId: document.id, limit: 5 });
      if (revisions.length < 2) {
        continue;
      }
      const list = await liveTool("read_history", { document: document.urlId, limit: 5 });
      expect(list.isError, list.text).toBe(false);
      for (const revision of revisions) {
        expect(list.text).toContain(revision.id);
      }

      // The newest revision is the current text, when the document has no unsaved change.
      const latest = await api("revisions.info", { id: revisions[0].id });
      const fromLatest = await liveTool("read_history", { document: document.urlId, since: revisions[0].id });
      expect(fromLatest.isError, fromLatest.text).toBe(false);
      if (latest.title === document.title) {
        expect(fromLatest.text.endsWith("The text did not change."), fromLatest.text).toBe(true);
      }

      // A diff over a range names the end revision.
      const range = await liveTool("read_history", { document: document.urlId, since: revisions[1].id, until: revisions[0].id });
      expect(range.isError, range.text).toBe(false);
      expect(range.text).toContain(`to revision ${revisions[0].id}`);
      tested = true;
      break;
    }
    expect(tested, "no document with two revisions").toBe(true);
  });

  it("accepts a date and my_last_edit", async () => {
    const document = (await api("documents.list", { limit: 1 }))[0];
    for (const since of ["2020-01-01", "my_last_edit", new Date().toISOString()]) {
      const result = await liveTool("read_history", { document: document.urlId, since });
      // An error is fine when no revision matches; it must be an explained error.
      if (result.isError) {
        expect(result.text).toMatch(/No saved revision is older|has no saved revision/);
      }
    }
  });
});
