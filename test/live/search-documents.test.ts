import { beforeAll, describe, expect, it } from "vitest";
import { liveEnabled } from "./env.js";
import { liveTool, resultIds } from "./tool.js";

// Read-only. These tests need a workspace with at least one published document.
describe.skipIf(!liveEnabled)("search_documents against a real Outline", () => {
  let firstId: string;
  let firstTitle: string;

  beforeAll(async () => {
    const result = await liveTool("search_documents", { limit: 3 });
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toMatch(/^\d+ documents? match/);
    firstId = resultIds(result.text)[0]!;
    firstTitle = /^\[[^\]]+\] (.+)$/m.exec(result.text)![1]!;
    expect(firstId).toMatch(/^[A-Za-z0-9]{10,15}$/);
  });

  it("lists with a location and without UUIDs", async () => {
    const result = await liveTool("search_documents", { limit: 5 });
    expect(result.text).toMatch(/^ {2}in: .+ \| updated \d{4}-\d{2}-\d{2} \| rev \d+$/m);
    expect(result.text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/);
  });

  it("finds a document by its title", async () => {
    const result = await liveTool("search_documents", { query: firstTitle, title_only: true, limit: 50 });
    expect(result.isError, result.text).toBe(false);
    expect(resultIds(result.text)).toContain(firstId);
  });

  it("accepts a full-text query with every sort", async () => {
    for (const sort of ["relevance", "updated", "created", "title"]) {
      const result = await liveTool("search_documents", { query: firstTitle, sort, limit: 2 });
      expect(result.isError, `${sort}: ${result.text}`).toBe(false);
    }
  });

  it("accepts every sort without a query", async () => {
    for (const sort of ["updated", "created", "title"]) {
      const result = await liveTool("search_documents", { sort, limit: 2 });
      expect(result.isError, `${sort}: ${result.text}`).toBe(false);
    }
  });

  it("accepts every status", async () => {
    for (const status of ["published", "draft", "archived", "deleted"]) {
      const result = await liveTool("search_documents", { status, limit: 2 });
      expect(result.isError, `${status}: ${result.text}`).toBe(false);
    }
  });

  it("accepts every filter, alone and together, with and without a query", async () => {
    const filters = {
      created_by: "me",
      edited_by: "me",
      updated_after: "-P1Y",
      updated_before: "2100-01-01",
      under: firstId,
    };
    for (const [name, value] of Object.entries(filters)) {
      const result = await liveTool("search_documents", { [name]: value, limit: 2 });
      expect(result.isError, `${name}: ${result.text}`).toBe(false);
    }
    expect((await liveTool("search_documents", { ...filters, limit: 2 })).isError).toBe(false);
    const withQuery = await liveTool("search_documents", { ...filters, query: firstTitle, limit: 2 });
    expect(withQuery.isError, withQuery.text).toBe(false);
    const titles = await liveTool("search_documents", { ...filters, query: firstTitle, title_only: true, limit: 2 });
    expect(titles.isError, titles.text).toBe(false);
  });

  it("accepts a date-time with offset", async () => {
    const result = await liveTool("search_documents", { updated_after: "2020-01-01T09:00:00+08:00", limit: 1 });
    expect(result.isError, result.text).toBe(false);
  });

  it("lists backlinks", async () => {
    const result = await liveTool("search_documents", { links_to: firstId, limit: 2 });
    expect(result.isError, result.text).toBe(false);
  });

  it("filters by the collection of a result", async () => {
    // The collection id is not in search output, so take the first collection through the tree endpoint of Outline itself.
    const { liveConfig, liveToken } = await import("./env.js");
    const response = await fetch(`${liveConfig().publicUrl}/api/collections.list`, {
      method: "POST",
      headers: { authorization: `Bearer ${liveToken}`, "content-type": "application/json" },
      body: JSON.stringify({ limit: 1 }),
    });
    const collection = (await response.json()).data[0];
    const result = await liveTool("search_documents", { collection: collection.urlId, limit: 50 });
    expect(result.isError, result.text).toBe(false);
    for (const line of result.text.split("\n").filter((l) => l.startsWith("  in: "))) {
      expect(line.startsWith(`  in: ${collection.name}`)).toBe(true);
    }
  });

  it("pages without overlap", async () => {
    const first = resultIds((await liveTool("search_documents", { sort: "title", limit: 2, offset: 0 })).text);
    const second = resultIds((await liveTool("search_documents", { sort: "title", limit: 2, offset: 2 })).text);
    expect(first.filter((id) => second.includes(id))).toEqual([]);
  });

  it("explains an unknown document in under", async () => {
    const result = await liveTool("search_documents", { under: "AAAAAAAAAA" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/did not find/);
  });
});
