import { describe, expect, it } from "vitest";
import { collections, ids, workspaceRoutes } from "../fixtures.js";
import { callTool, jsonResponse, toolDefinition, type Route } from "../helpers.js";

function run(args: Record<string, unknown>, routes: Record<string, Route> = {}) {
  const calls: Array<{ endpoint: string; body: any }> = [];
  const record = (endpoint: string) => (body: any) => {
    calls.push({ endpoint, body });
    return { id: body.id ?? "new-collection", url: "/collection/new-NewColl001", urlId: body.id ? "D2vpoD4pxc" : "NewColl001", name: body.name ?? "music", permission: body.permission === undefined ? "read" : body.permission, ownerId: null };
  };
  const result = callTool({ ...workspaceRoutes, "/api/collections.create": record("create"), "/api/collections.update": record("update"), ...routes }, "manage_collection", args);
  return { calls, result };
}

describe("manage_collection definition", () => {
  it("is a write tool that can overwrite fields", async () => {
    const tool = await toolDefinition("manage_collection");
    expect(tool.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
    expect(tool.inputSchema.required).toEqual(["action"]);
    expect(JSON.stringify(tool).length).toBeLessThan(2000);
  });
});

describe("manage_collection", () => {
  it("creates a collection that members can edit by default", async () => {
    const { calls, result } = run({ action: "create", name: " Projects ", description: "All **projects**.", icon: "🚀" });
    expect((await result).text).toBe("Created the collection [NewColl001] Projects | members can edit. Create documents in it with create_document and collection NewColl001.");
    expect(calls).toEqual([{ endpoint: "create", body: { permission: "read_write", name: "Projects", description: "All **projects**.", icon: "🚀" } }]);
  });

  it("creates a private collection", async () => {
    const { calls, result } = run({ action: "create", name: "Secret", access: "private" });
    expect((await result).text).toContain("| private");
    expect(calls[0]!.body).toEqual({ permission: null, name: "Secret" });
  });

  it("updates the given fields only, and clears with empty strings", async () => {
    const { calls, result } = run({ action: "update", collection: "D2vpoD4pxc", access: "read", description: "", color: "#00AA11", icon: "" });
    expect((await result).text).toBe("Updated the description, access, icon and color of the collection [D2vpoD4pxc] music | members can read.");
    expect(calls[0]!.body).toEqual({ id: ids.music, description: null, permission: "read", icon: null, color: "#00AA11" });
  });

  it("leaves cleared fields out on create, because Outline refuses a null icon there", async () => {
    const { calls, result } = run({ action: "create", name: "Plain", icon: "", description: "", color: "", access: "private" });
    expect((await result).isError).toBeFalsy();
    expect(calls[0]!.body).toEqual({ permission: null, name: "Plain" });
  });

  it("accepts a 3-digit hex color like Outline", async () => {
    const { calls, result } = run({ action: "update", collection: "D2vpoD4pxc", color: "#F0a" });
    expect((await result).text).toBe("Updated the color of the collection [D2vpoD4pxc] music | members can read.");
    expect(calls[0]!.body).toEqual({ id: ids.music, color: "#F0a" });
  });

  it("refuses to change an archived collection before any change", async () => {
    const { calls, result } = run({ action: "update", collection: "D2vpoD4pxc", description: "x" }, { "/api/collections.info": () => jsonResponse(200, { data: { ...collections[0], archivedAt: "2026-11-01T00:00:00.000Z" } }) });
    const r = await result;
    expect(r.isError).toBe(true);
    expect(r.text).toBe("music is archived, and Outline does not change an archived collection. Restore it in Outline first.");
    expect(calls).toHaveLength(0);
  });

  it("refuses to rename or change the access of a personal collection", async () => {
    const { calls, result } = run({ action: "update", collection: "D2vpoD4pxc", name: "Mine" }, { "/api/collections.info": () => jsonResponse(200, { data: { ...collections[0], ownerId: ids.user } }) });
    expect((await result).text).toBe("music is a personal collection: its name and access cannot change.");
    expect(calls).toHaveLength(0);
  });

  it.each([
    [{ action: "create" }, 'action "create" needs name.'],
    [{ action: "create", name: "  " }, "name must not be empty."],
    [{ action: "create", name: "x", collection: "D2vpoD4pxc" }, 'action "create" does not accept collection. Use action "update" to change an existing collection.'],
    [{ action: "update", name: "x" }, 'action "update" needs collection.'],
    [{ action: "update", collection: "D2vpoD4pxc" }, "Nothing to change. Give name, description, access, icon or color."],
    [{ action: "create", name: "x", color: "red" }, 'color "red" is not a hex color such as "#FF0000".'],
  ])("explains %j before any change", async (args, message) => {
    const { calls, result } = run(args);
    const r = await result;
    expect(r.isError).toBe(true);
    expect(r.text).toBe(message);
    expect(calls).toHaveLength(0);
  });
});
