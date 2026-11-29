import { describe, expect, it } from "vitest";
import type { OutlineUser } from "../../src/tools/list-users.js";
import { ids } from "../fixtures.js";
import { callTool, jsonResponse, toolDefinition, type Route } from "../helpers.js";

const users: OutlineUser[] = [
  { id: ids.user, name: "Test User", role: "admin", email: "test@example.com", lastActiveAt: "2026-11-29T01:00:00Z" },
  { id: ids.other, name: "Other\nUser", role: "member", lastActiveAt: null, isSuspended: true },
];

function list(args: Record<string, unknown>, routes: Record<string, Route> = {}) {
  return callTool({ "/api/users.list": (body: { limit: number; offset: number }) => jsonResponse(200, { data: users.slice(body.offset, body.offset + body.limit), pagination: { total: users.length } }), ...routes }, "list_users", args);
}

describe("list_users definition", () => {
  it("is a read-only tool without required parameters", async () => {
    const tool = await toolDefinition("list_users");
    expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(["include_suspended", "limit", "offset", "query", "role"]);
    expect(tool.inputSchema.required ?? []).toEqual([]);
    expect(JSON.stringify(tool).length).toBeLessThan(1400);
  });
});

describe("list_users", () => {
  it("lists users in fixed columns, marks the caller, and fills missing values", async () => {
    const result = await list({});
    expect(result.isError).toBe(false);
    expect(result.text).toBe(
      [
        "2 users. Columns: id | name | role | email | last active date.",
        `${ids.user} | Test User | admin | test@example.com | 2026-11-29 | this is you`,
        `${ids.other} | Other User | member | - | never | suspended`,
      ].join("\n"),
    );
    expect(result.calls[0]!.body).toEqual({ limit: 25, offset: 0, sort: "name", direction: "ASC" });
  });

  it("passes the filters", async () => {
    const result = await list({ query: "  test ", role: "viewer", include_suspended: true, limit: 5, offset: 10 });
    expect(result.calls[0]!.body).toEqual({
      limit: 5,
      offset: 10,
      sort: "name",
      direction: "ASC",
      query: "test",
      filters: [
        { field: "role", operator: "eq", value: "viewer" },
        { operator: "OR", filters: [{ field: "suspendedAt", operator: "isNull" }, { field: "suspendedAt", operator: "isNotNull" }] },
      ],
    });
  });

  it("sends no filters, query or suspended filter when they are blank or false", async () => {
    const result = await list({ query: "   ", include_suspended: false });
    expect(result.calls[0]!.body).toEqual({ limit: 25, offset: 0, sort: "name", direction: "ASC" });
  });

  it("names an unnamed user", async () => {
    const result = await list({}, { "/api/users.list": () => [{ id: "u", name: "  ", role: "member", lastActiveAt: null }] });
    expect(result.text.split("\n")[1]).toBe("u | (unnamed) | member | - | never");
  });

  it("points to the next page", async () => {
    expect((await list({ limit: 1 })).text.split("\n")[0]).toBe("2 users. Showing 1-1. Use offset=1 for the next page. Columns: id | name | role | email | last active date.");
    expect((await list({ offset: 1 })).text.split("\n")[0]).toBe("2 users. Showing 2-2. Columns: id | name | role | email | last active date.");
  });

  it("says so when no user matches, and explains an offset past the end", async () => {
    expect((await list({}, { "/api/users.list": () => [] })).text).toBe("No users match.");
    expect((await list({ offset: 5 })).text).toBe("No users at offset 5: only 2 users match. Use a smaller offset.");
    expect((await list({ offset: 5 }, { "/api/users.list": () => jsonResponse(200, { data: [], pagination: { total: 0 } }) })).text).toBe("No users match.");
    expect((await list({ offset: 5 }, { "/api/users.list": () => [] })).text).toBe("No users at offset 5. Use a smaller offset.");
  });

  it.each([{ role: "owner" }, { limit: 0 }, { limit: 101 }, { offset: -1 }])("rejects %j in schema validation", async (args) => {
    const result = await list(args);
    expect(result.isError).toBe(true);
    expect(result.calls).toHaveLength(0);
  });
});
