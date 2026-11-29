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
  it("is a write tool that is not destructive", async () => {
    const tool = await toolDefinition("write_comment");
    expect(tool.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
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
    expect((await result).text).toBe('Added a comment to [cOEBRahSNV] 2026-11-28 on the text "milk". Thread id: new-thread.');
    expect(calls[0]!.body).toEqual({ documentId: ids.day, text: "Ask @[Alice Chen](mention://user/u-alice)", anchorText: "milk", anchorPrefix: "buy ", anchorSuffix: "." });
  });

  it("explains an anchor that is not in the document", async () => {
    const { result } = run(
      { action: "add", document: "cOEBRahSNV", text: "x", anchor_text: "**bold**" },
      { "/api/comments.create": () => jsonResponse(400, { error: "validation_error", message: "Could not anchor comment to the provided location in the document" }) },
    );
    const r = await result;
    expect(r.isError).toBe(true);
    expect(r.text).toBe('The document has no text "**bold**". anchor_text is plain text as the reader sees it: without markdown marks, and within one paragraph.');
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
    expect((await result).text).toBe(`${reply} is a reply, not a thread. Reply to its thread instead: ${thread}.`);
    expect(calls).toHaveLength(0);
  });

  it("edits a comment, and resolves and unresolves a thread", async () => {
    expect((await run({ action: "edit", comment: reply, text: "Fixed" }).result).text).toBe(`Edited comment ${reply} of [cOEBRahSNV] 2026-11-28.`);
    expect((await run({ action: "resolve", thread }).result).text).toBe(`Resolved thread ${thread} of [cOEBRahSNV] 2026-11-28.`);
    expect((await run({ action: "unresolve", thread }).result).text).toBe(`Unresolved thread ${thread} of [cOEBRahSNV] 2026-11-28.`);
    expect((await run({ action: "resolve", thread: reply }).result).text).toMatch(/is a reply, not a thread/);
  });

  it.each([
    [{ action: "add", document: "cOEBRahSNV" }, 'action "add" needs: text.'],
    [{ action: "reply", text: "x" }, 'action "reply" needs: thread.'],
    [{ action: "resolve", thread, text: "x" }, 'action "resolve" does not accept: text. Remove them.'],
    [{ action: "edit", comment: reply, text: "x", document: "cOEBRahSNV" }, 'action "edit" does not accept: document. Remove them.'],
    [{ action: "add", document: "cOEBRahSNV", text: "x", anchor_prefix: "a" }, "anchor_prefix and anchor_suffix need anchor_text."],
    [{ action: "reply", thread: "Thread 1", text: "x" }, 'thread "Thread 1" is not a comment id. Use the ids that list_comments shows (the id after "Thread", or after "reply").'],
  ])("explains %j before any API call", async (args, message) => {
    const { calls, result } = run(args);
    const r = await result;
    expect(r.isError).toBe(true);
    expect(r.text).toBe(message);
    expect(calls).toHaveLength(0);
  });
});
