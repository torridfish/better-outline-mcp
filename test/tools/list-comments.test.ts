import { describe, expect, it } from "vitest";
import { buildThreads, wasEdited, type OutlineComment } from "../../src/tools/list-comments.js";
import { document, ids, workspaceRoutes } from "../fixtures.js";
import { callTool, jsonResponse, toolDefinition, type Route } from "../helpers.js";

const text = (value: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: value }] }] });
const alice = { id: ids.user, name: "Alice" };
const bob = { id: ids.other, name: "Bob" };

function comment(id: string, overrides: Partial<OutlineComment> = {}): OutlineComment {
  const createdAt = overrides.createdAt ?? "2026-11-20T10:00:00Z";
  return { id, data: text(`text of ${id}`), documentId: ids.day, parentCommentId: null, createdBy: alice, createdAt, updatedAt: createdAt, resolvedAt: null, anchorText: null, ...overrides };
}

const sample: OutlineComment[] = [
  comment("t1", { anchorText: "the   anchored\ntext", createdAt: "2026-11-20T10:00:00Z" }),
  comment("r1", { parentCommentId: "t1", createdBy: bob, createdAt: "2026-11-21T10:00:00Z", updatedAt: "2026-11-22T10:00:00Z" }),
  comment("t2", { createdAt: "2026-11-19T10:00:00Z", resolvedAt: "2026-11-23T10:00:00Z", resolvedBy: bob }),
  comment("t3", { createdAt: "2026-11-24T10:00:00Z", data: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "line one" }] }, { type: "paragraph", content: [{ type: "text", text: "line two" }] }] } }),
  comment("orphan", { parentCommentId: "missing", createdAt: "2026-11-25T10:00:00Z" }),
];

function list(args: Record<string, unknown>, comments: OutlineComment[] = sample, routes: Record<string, Route> = {}) {
  return callTool(
    {
      ...workspaceRoutes,
      "/api/documents.info": () => document(),
      "/api/comments.list": (body: { limit: number; offset: number }) => jsonResponse(200, { data: comments.slice(body.offset, body.offset + body.limit), pagination: { total: comments.length } }),
      ...routes,
    },
    "list_comments",
    args,
  );
}

describe("list_comments definition", () => {
  it("is a read-only tool that requires only the document", async () => {
    const tool = await toolDefinition("list_comments");
    expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(["document", "limit", "offset", "status"]);
    expect(tool.inputSchema.required).toEqual(["document"]);
    expect(JSON.stringify(tool).length).toBeLessThan(1400);
  });
});

describe("buildThreads", () => {
  it("groups replies under their thread in time order, and drops replies without a thread", () => {
    const threads = buildThreads(sample);
    expect(threads.map((thread) => [thread.root.id, thread.replies.map((reply) => reply.id)])).toEqual([
      ["t2", []],
      ["t1", ["r1"]],
      ["t3", []],
    ]);
  });
});

describe("wasEdited", () => {
  const base = comment("c", { createdAt: "2026-11-20T10:00:00Z" });
  it.each([
    ["the same time", { updatedAt: "2026-11-20T10:00:00Z" }, false],
    ["later on the same day", { updatedAt: "2026-11-20T15:00:00Z" }, true],
    ["a later day", { updatedAt: "2026-11-22T10:00:00Z" }, true],
    ["an invalid time", { updatedAt: "soon" }, false],
    ["a reply touched by the resolve of its thread", { parentCommentId: "t", resolvedAt: "2026-11-23T10:00:00Z", updatedAt: "2026-11-23T10:00:01Z" }, false],
    ["a reply edited before the resolve", { parentCommentId: "t", resolvedAt: "2026-11-23T10:00:00Z", updatedAt: "2026-11-21T10:00:00Z" }, true],
  ])("is %s", (_label, overrides, expected) => {
    expect(wasEdited({ ...base, ...overrides })).toBe(expected);
  });
});

describe("list_comments", () => {
  it("shows the unresolved threads by default, with counts, anchors, replies and ids", async () => {
    const result = await list({ document: "cOEBRahSNV" });
    expect(result.isError).toBe(false);
    expect(result.text).toBe(
      [
        "[cOEBRahSNV] 2026-11-28: 2 unresolved threads, 1 resolved.",
        "",
        'Thread t1 | unresolved | on the text: "the anchored text"',
        "  Alice (2026-11-20): text of t1",
        "    Bob (2026-11-21, edited 2026-11-22, reply r1): text of r1",
        "",
        "Thread t3 | unresolved",
        "  Alice (2026-11-24): line one",
        "    line two",
      ].join("\n"),
    );
    expect(result.raw.result.structuredContent).toBeUndefined();
  });

  it("calls comments.list with the UUID of the document, sorted by time, with anchor text", async () => {
    const result = await list({ document: "https://outline.example.com/doc/2026-11-28-cOEBRahSNV" });
    const call = result.calls.find((c) => c.url.endsWith("/api/comments.list"))!;
    expect(call.body).toEqual({ documentId: ids.day, includeAnchorText: true, sort: "createdAt", direction: "ASC", limit: 100, offset: 0 });
  });

  it("shows resolved threads with who resolved them", async () => {
    const result = await list({ document: "cOEBRahSNV", status: "resolved" });
    expect(result.text).toBe(["[cOEBRahSNV] 2026-11-28: 2 unresolved threads, 1 resolved.", "", "Thread t2 | resolved 2026-11-23 by Bob", "  Alice (2026-11-19): text of t2"].join("\n"));
  });

  it("pages through all threads", async () => {
    const first = await list({ document: "cOEBRahSNV", status: "all", limit: 2 });
    expect(first.text.split("\n")[0]).toBe("[cOEBRahSNV] 2026-11-28: 2 unresolved threads, 1 resolved. Showing threads 1-2 of 3. Use offset=2 for the next page.");
    expect(first.text.match(/^Thread /gm)).toHaveLength(2);
    const second = await list({ document: "cOEBRahSNV", status: "all", limit: 2, offset: 2 });
    expect(second.text.split("\n")[0]).toBe("[cOEBRahSNV] 2026-11-28: 2 unresolved threads, 1 resolved. Showing threads 3-3 of 3.");
    expect(second.text).toContain("Thread t3 |");
  });

  it("says so when there are no comments", async () => {
    expect((await list({ document: "cOEBRahSNV" }, [])).text).toBe("[cOEBRahSNV] 2026-11-28 has no comments.");
  });

  it("points to the resolved threads when no thread is unresolved", async () => {
    const result = await list({ document: "cOEBRahSNV" }, [sample[2]!]);
    expect(result.text).toBe('[cOEBRahSNV] 2026-11-28: 0 unresolved threads, 1 resolved. No unresolved threads. Use status "resolved" or "all" to see the resolved ones.');
  });

  it("explains an offset past the end", async () => {
    expect((await list({ document: "cOEBRahSNV", offset: 10 })).text).toBe("[cOEBRahSNV] 2026-11-28: 2 unresolved threads, 1 resolved. No threads at offset 10.");
  });

  it("shortens a very long comment and names an empty one", async () => {
    const result = await list({ document: "cOEBRahSNV" }, [comment("long", { data: text("z".repeat(5000)) }), comment("empty", { data: null, createdAt: "2026-11-21T00:00:00Z" })]);
    expect(result.text).toContain(`Alice (2026-11-20): ${"z".repeat(1999)}…`);
    expect(result.text).toContain("Alice (2026-11-21): (empty)");
  });

  it("shows a resolved thread with its replies, and unknown authors", async () => {
    const comments = [
      comment("t9", { resolvedAt: "2026-11-23T10:00:00Z", resolvedBy: null, createdBy: null }),
      comment("r9", { parentCommentId: "t9", createdAt: "2026-11-21T10:00:00Z", resolvedAt: "2026-11-23T10:00:00Z", updatedAt: "2026-11-23T10:00:00Z" }),
    ];
    const result = await list({ document: "cOEBRahSNV", status: "resolved" }, comments);
    expect(result.text).toContain("Thread t9 | resolved 2026-11-23\n  Unknown user (2026-11-20): text of t9\n    Alice (2026-11-21, reply r9): text of r9");
  });

  it("shortens a long anchor and omits a blank one", async () => {
    const result = await list({ document: "cOEBRahSNV" }, [comment("a", { anchorText: "w".repeat(200) }), comment("b", { anchorText: "   ", createdAt: "2026-11-21T00:00:00Z" })]);
    expect(result.text).toContain(`Thread a | unresolved | on the text: "${"w".repeat(119)}…"`);
    expect(result.text).toContain("Thread b | unresolved\n");
  });

  it("stops before the output gets too large and points to the next page", async () => {
    const big = Array.from({ length: 30 }, (_, i) => comment(`big${i}`, { data: text("中".repeat(1990)), createdAt: `2026-11-20T10:00:${String(i).padStart(2, "0")}Z` }));
    const result = await list({ document: "cOEBRahSNV" }, big);
    const shown = result.text.match(/^Thread /gm)!.length;
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(30);
    expect(result.text.split("\n")[0]).toBe(`[cOEBRahSNV] 2026-11-28: 30 unresolved threads, 0 resolved. Showing unresolved threads 1-${shown} of 30. Use offset=${shown} for the next page.`);
  });

  it("shows one thread even when it alone is larger than the output limit", async () => {
    const replies = Array.from({ length: 10 }, (_, i) => comment(`r${i}`, { parentCommentId: "huge", data: text("中".repeat(1990)), createdAt: `2026-11-21T10:00:0${i}Z` }));
    const result = await list({ document: "cOEBRahSNV" }, [comment("huge"), ...replies]);
    expect(result.text.match(/^Thread /gm)).toHaveLength(1);
  });

  it("reads only the selected status when the document has more comments than the tool reads", async () => {
    const total = 1500;
    const routes = {
      "/api/comments.list": (body: { limit: number; offset: number; statusFilter?: string[] }) => {
        if (body.statusFilter) {
          return jsonResponse(200, { data: body.offset === 0 ? [comment("new", { createdAt: "2026-11-28T00:00:00Z" })] : [], pagination: { total: 1 } });
        }
        const data = Array.from({ length: body.limit }, (_, i) => comment(`old${body.offset + i}`, { resolvedAt: "2026-01-01T00:00:00Z" }));
        return jsonResponse(200, { data, pagination: { total } });
      },
    };
    const result = await list({ document: "cOEBRahSNV" }, [], routes);
    const calls = result.calls.filter((c) => c.url.endsWith("/api/comments.list"));
    expect(calls.at(-1)!.body).toMatchObject({ statusFilter: ["unresolved"] });
    // The first read stopped after one page, because the total was too large.
    expect(calls.filter((c) => !(c.body as { statusFilter?: unknown }).statusFilter)).toHaveLength(1);
    expect(result.text.split("\n")[0]).toBe("[cOEBRahSNV] 2026-11-28: 1500 comments, more than this tool reads: only the first 1000 unresolved comments are shown.");
    expect(result.text).toContain("Thread new | unresolved");
  });

  it("gives no warning for exactly 1000 comments", async () => {
    const thousand = Array.from({ length: 1000 }, (_, i) => comment(`c${i}`, { createdAt: new Date(Date.parse("2026-11-20T00:00:00Z") + i * 1000).toISOString() }));
    const result = await list({ document: "cOEBRahSNV", limit: 1 }, thousand);
    expect(result.text).not.toContain("more than this tool reads");
    expect(result.calls.filter((c) => c.url.endsWith("/api/comments.list"))).toHaveLength(10);
  });

  it("rejects a bad reference without an API call", async () => {
    const result = await list({ document: "my notes" });
    expect(result.isError).toBe(true);
    expect(result.calls).toHaveLength(0);
  });

  it("reads all pages of comments", async () => {
    const many = Array.from({ length: 150 }, (_, i) => comment(`c${i}`, { createdAt: `2026-11-20T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z` }));
    const result = await list({ document: "cOEBRahSNV", limit: 1 }, many);
    expect(result.calls.filter((c) => c.url.endsWith("/api/comments.list"))).toHaveLength(2);
    expect(result.text.split("\n")[0]).toBe("[cOEBRahSNV] 2026-11-28: 150 unresolved threads, 0 resolved. Showing unresolved threads 1-1 of 150. Use offset=1 for the next page.");
  });

  it("explains an unknown document", async () => {
    const result = await list({ document: "AAAAAAAAAA" }, sample, { "/api/documents.info": () => jsonResponse(404, { error: "not_found", message: "Not found" }) });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/did not find.*documents\.info/);
  });

  it.each([{ status: "open" }, { limit: 0 }, { limit: 101 }, { offset: -1 }, "no document"])("rejects %j in schema validation", async (args) => {
    const result = await list(typeof args === "string" ? {} : { document: "cOEBRahSNV", ...args });
    expect(result.isError).toBe(true);
    expect(result.calls).toHaveLength(0);
  });
});
