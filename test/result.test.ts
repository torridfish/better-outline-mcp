import { describe, expect, it } from "vitest";
import { OutlineApiError } from "../src/outline/client.js";
import { InvalidReferenceError } from "../src/outline/ids.js";
import { describeError, fail, guarded, ok, ToolInputError } from "../src/tools/result.js";

describe("ok", () => {
  it("returns text, and structured content only when given", () => {
    expect(ok("hi")).toEqual({ content: [{ type: "text", text: "hi" }] });
    expect(ok("hi", { a: 1 })).toEqual({ content: [{ type: "text", text: "hi" }], structuredContent: { a: 1 } });
  });
});

describe("describeError", () => {
  const api = (status: number, message = "msg") => new OutlineApiError("documents.info", status, "code", message);

  it("passes on messages that are written for the model", () => {
    expect(describeError(new ToolInputError("Give a query."))).toBe("Give a query.");
    expect(describeError(new InvalidReferenceError("Bad id."))).toBe("Bad id.");
  });

  it.each([
    [401, /sign in/],
    [403, /refused access \(documents\.info: msg\).*no permission.*does not exist.*trash\.$/],
    [404, /did not find.*documents\.info.*search_documents/],
    [409, /^Conflict: msg$/],
    [429, /rate limit/i],
    [500, /HTTP 500, code\): msg/],
  ])("explains HTTP %i", (status, pattern) => {
    expect(describeError(api(status))).toMatch(pattern);
  });

  it("names the collection rights for a 403 on collections.create and collections.update", () => {
    const forbidden = (endpoint: string) => describeError(new OutlineApiError(endpoint, 403, "authorization_error", "Authorization error"));
    expect(forbidden("collections.create")).toContain("may not create collections");
    expect(forbidden("collections.create")).not.toContain("trash");
    expect(forbidden("collections.update")).toContain("manager of the collection");
  });

  it("names the write scope for a 403 on an endpoint that changes data, and not for one that reads", () => {
    const forbidden = (endpoint: string) => describeError(new OutlineApiError(endpoint, 403, "authorization_error", "Authorization error"));
    for (const endpoint of ["documents.update", "documents.create", "comments.create", "collections.delete", "documents.move"]) {
      expect(forbidden(endpoint), endpoint).toContain('"write" scope');
    }
    for (const endpoint of ["documents.info", "documents.search", "documents.search_titles", "documents.list", "collections.documents", "documents.deleted", "users.list", "revisions.info"]) {
      expect(forbidden(endpoint), endpoint).not.toContain("write");
    }
  });

  it.each([
    ["templates.info", "list_templates"],
    ["comments.update", "list_comments"],
    ["revisions.info", "read_history"],
    ["users.info", "list_users"],
    ["collections.info", "Use browse_collections"],
    ["documents.info", "search_documents or browse_collections"],
  ])("names the tool that gives current ids for a 404 on %s", (endpoint, hint) => {
    expect(describeError(new OutlineApiError(endpoint, 404, "not_found", "x"))).toContain(hint);
  });

  it("labels unknown errors as internal", () => {
    expect(describeError(new Error("boom"))).toBe("Internal error: boom");
    expect(describeError("boom")).toBe("Internal error: boom");
  });
});

describe("guarded", () => {
  it("returns the result of the handler", async () => {
    expect(await guarded(async (a: { x: number }) => ok(String(a.x)))({ x: 2 })).toEqual(ok("2"));
  });

  it("converts a thrown error into an isError result", async () => {
    const result = await guarded(async () => {
      throw new ToolInputError("Give a query.");
    })({});
    expect(result).toEqual(fail(new ToolInputError("Give a query.")));
    expect(result.isError).toBe(true);
  });
});
