import { describe, expect, it } from "vitest";
import { liveEnabled } from "./env.js";
import { liveTool } from "./tool.js";

// Read-only.
describe.skipIf(!liveEnabled)("list_users and list_templates against a real Outline", () => {
  it("lists the caller among the users, and finds the caller by name", async () => {
    const all = await liveTool("list_users", { limit: 100 });
    expect(all.isError, all.text).toBe(false);
    const me = all.text.split("\n").find((line) => line.endsWith("| this is you"));
    expect(me).toBeDefined();
    const [id, name] = me!.split(" | ");
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const found = await liveTool("list_users", { query: name!.split(" ")[0] });
    expect(found.text).toContain(id!);
    // The id works as a filter of search_documents.
    expect((await liveTool("search_documents", { created_by: id, limit: 1 })).isError).toBe(false);
  });

  it("reaches the built-in MCP server, which gives the exact markdown of templates", async () => {
    const { OutlineClient } = await import("../../src/outline/client.js");
    const { liveConfig, liveToken } = await import("./env.js");
    const result = await new OutlineClient(liveConfig(), liveToken!).callBuiltinTool("list_templates", { limit: 1 });
    expect(result.isError).toBe(false);
    expect(result.texts.length).toBeGreaterThan(0);
  });

  it("lists templates, and shows each of the first ones", async () => {
    const list = await liveTool("list_templates", { limit: 5 });
    expect(list.isError, list.text).toBe(false);
    for (const [, id] of list.text.matchAll(/^\[([A-Za-z0-9]+)\]/gm)) {
      const shown = await liveTool("list_templates", { template: id });
      expect(shown.isError, shown.text).toBe(false);
      expect(shown.text).toContain("\n---\n");
    }
  });
});
