import { describe, expect, it } from "vitest";
import { document, ids, workspaceRoutes } from "../fixtures.js";
import { callTool, jsonResponse, toolDefinition, type Route } from "../helpers.js";

const thread = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const reply = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function run(args: Record<string, unknown>, routes: Record<string, Route> = {}) {
  const calls: Array<{ endpoint: string; body: any }> = [];
  const record = (endpoint: string, answer: (body: any) => unknown) => (body: any) => {
    calls.push({ endpoint, body });
    return answer(body);
  };
  const comment = (id: string, parentCommentId: string | null = null) => ({ id, documentId: ids.day, parentCommentId, createdAt: "2026-11-29T00:00:00Z" });
  const result = callTool(
    {
      ...workspaceRoutes,
      "/api/documents.info": () => document(),
      "/api/comments.create": record("create", (body) => comment(body.parentCommentId ? "new-reply" : "new-thread", body.parentCommentId ?? null)),
      "/api/comments.update": record("update", (body) => comment(body.id)),
      "/api/comments.resolve": record("resolve", (body) => comment(body.id)),
      "/api/comments.unresolve": record("unresolve", (body) => comment(body.id)),
      "/api/comments.info": (body: { id: string }) => comment(body.id, body.id === reply ? thread : null),
      ...routes,
    },
    "write_comment",
    args,
  );
  return { calls, result };
}

describe("write_comment definition", () => {
  it("is a destructive write tool, because edit overwrites a comment without history", async () => {
    const tool = await toolDefinition("write_comment");
    expect(tool.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
    expect(tool.inputSchema.required).toEqual(["action"]);
    expect(JSON.stringify(tool).length).toBeLessThan(2600);
  });
});

describe("write_comment", () => {
  it("adds a comment on the whole document", async () => {
    const { calls, result } = run({ action: "add", document: "cOEBRahSNV", text: "Looks good." });
    expect((await result).text).toBe("Added a comment to [cOEBRahSNV] 2026-11-28. Thread id: new-thread.");
    expect(calls).toEqual([{ endpoint: "create", body: { documentId: ids.day, text: "Looks good." } }]);
  });

  it("adds an inline comment with prefix and suffix, and resolves mentions", async () => {
    const { calls, result } = run(
      { action: "add", document: "cOEBRahSNV", text: "Ask @[Alice Chen]", anchor_text: "milk", anchor_prefix: "buy ", anchor_suffix: "." },
      { "/api/users.list": () => [{ id: "u-alice", name: "Alice Chen" }] },
    );
    expect((await result).text).toBe('Added a comment to [cOEBRahSNV] 2026-11-28 on the text "milk". Thread id: new-thread. The document is now at rev 24.');
    expect(calls[0]!.body).toEqual({ documentId: ids.day, text: "Ask @[Alice Chen](mention://user/u-alice)", anchorText: "milk", anchorPrefix: "buy ", anchorSuffix: "." });
  });

  it("explains an anchor that is not in the document", async () => {
    const { result } = run(
      { action: "add", document: "cOEBRahSNV", text: "x", anchor_text: "**bold**" },
      { "/api/comments.create": () => jsonResponse(400, { error: "validation_error", message: "Could not anchor comment to the provided location in the document" }) },
    );
    const r = await result;
    expect(r.isError).toBe(true);
    expect(r.text).toBe('The document has no text "**bold**". Check the exact words and line breaks with read_document; markdown marks in the anchor are allowed.');
  });

  it("explains a 404 for an anchor as a missing anchor text", async () => {
    const { result } = run(
      { action: "add", document: "cOEBRahSNV", text: "x", anchor_text: "absent" },
      { "/api/comments.create": () => jsonResponse(404, { error: "not_found", message: "Resource not found" }) },
    );
    expect((await result).text).toMatch(/^The document has no text "absent"\./);
  });

  it("replies in a thread with the document of the thread", async () => {
    const { calls, result } = run({ action: "reply", thread, text: "Done." });
    expect((await result).text).toBe(`Replied in thread ${thread} of [cOEBRahSNV] 2026-11-28. Reply id: new-reply.`);
    expect(calls[0]!.body).toEqual({ documentId: ids.day, parentCommentId: thread, text: "Done." });
  });

  it("refuses a reply to a reply, and names its thread", async () => {
    const { calls, result } = run({ action: "reply", thread: reply, text: "x" });
    expect((await result).text).toBe(`${reply} is a reply, not a thread. Use its thread id instead: ${thread}.`);
    expect(calls).toHaveLength(0);
  });

  it("edits a comment, and resolves and unresolves a thread", async () => {
    expect((await run({ action: "edit", comment: reply, text: "Fixed" }).result).text).toBe(`Edited comment ${reply} of [cOEBRahSNV] 2026-11-28.`);
    expect((await run({ action: "resolve", thread }).result).text).toBe(`Resolved thread ${thread} of [cOEBRahSNV] 2026-11-28.`);
    const resolvedThread = { "/api/comments.info": () => ({ id: thread, documentId: ids.day, parentCommentId: null, createdAt: "2026-11-29T00:00:00Z", resolvedAt: "2026-11-29T01:00:00Z" }) };
    expect((await run({ action: "unresolve", thread }, resolvedThread).result).text).toBe(`Unresolved thread ${thread} of [cOEBRahSNV] 2026-11-28.`);
    expect((await run({ action: "resolve", thread: reply }).result).text).toBe(`${reply} is a reply, not a thread. Use its thread id instead: ${thread}.`);
  });

  it("changes nothing for a thread that is already in the requested state", async () => {
    const resolvedThread = { "/api/comments.info": () => ({ id: thread, documentId: ids.day, parentCommentId: null, createdAt: "2026-11-29T00:00:00Z", resolvedAt: "2026-11-29T01:00:00Z" }) };
    const again = run({ action: "resolve", thread }, resolvedThread);
    expect((await again.result).text).toBe(`Thread ${thread} is already resolved. Nothing changed.`);
    expect(again.calls).toHaveLength(0);
    const notResolved = run({ action: "unresolve", thread });
    expect((await notResolved.result).text).toBe(`Thread ${thread} is not resolved. Nothing changed.`);
    expect(notResolved.calls).toHaveLength(0);
  });

  it("refuses comments on an archived document", async () => {
    const { calls, result } = run({ action: "add", document: "cOEBRahSNV", text: "x" }, { "/api/documents.info": () => document({ archivedAt: "2026-11-01T00:00:00Z" }) });
    expect((await result).text).toBe("[cOEBRahSNV] 2026-11-28 is archived, and Outline does not allow comments on it. Restore it first with organize_document.");
    expect(calls).toHaveLength(0);
  });

  it("does not report a revision for a comment on the whole document", async () => {
    expect((await run({ action: "add", document: "cOEBRahSNV", text: "x" }).result).text).not.toContain("rev");
  });

  it("refuses a text over the length limit before any call, and explains Outline's length error", async () => {
    const long = run({ action: "reply", thread, text: "x".repeat(10_001) });
    expect((await long.result).text).toBe("text has 10001 characters; Outline allows 10000 in one comment. Shorten it, or split it into a comment and replies.");
    const refused = run({ action: "edit", comment: reply, text: "y" }, { "/api/comments.update": () => jsonResponse(400, { error: "validation_error", message: "Comment must be less than 10000 characters (data)" }) });
    expect((await refused.result).text).toBe("text is too long for Outline (Comment must be less than 10000 characters). Shorten it, or split it into a comment and replies.");
  });

  it.each([
    [{ action: "add", document: "cOEBRahSNV" }, 'action "add" needs: text.'],
    [{ action: "reply", text: "x" }, 'action "reply" needs: thread.'],
    [{ action: "resolve", thread, text: "x" }, 'action "resolve" does not accept: text. Remove them.'],
    [{ action: "edit", comment: reply, text: "x", document: "cOEBRahSNV" }, 'action "edit" does not accept: document. Remove them.'],
    [{ action: "add", document: "cOEBRahSNV", text: "x", anchor_prefix: "a" }, "anchor_prefix and anchor_suffix need anchor_text."],
    [{ action: "add", document: "cOEBRahSNV", text: "x", anchor_suffix: "a" }, "anchor_prefix and anchor_suffix need anchor_text."],
    [{ action: "reply", thread, text: "   " }, 'action "reply" needs: text.'],
    [{ action: "reply", thread: "Thread 1", text: "x" }, 'thread "Thread 1" is not a comment id. Use the ids that list_comments shows (the id after "Thread", or after "reply").'],
  ])("explains %j before any API call", async (args, message) => {
    const { calls, result } = run(args);
    const r = await result;
    expect(r.isError).toBe(true);
    expect(r.text).toBe(message);
    expect(calls).toHaveLength(0);
  });
});
