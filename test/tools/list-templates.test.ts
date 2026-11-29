import { describe, expect, it } from "vitest";
import type { OutlineTemplate } from "../../src/tools/list-templates.js";
import { ids, workspaceRoutes } from "../fixtures.js";
import { callTool, jsonResponse, toolDefinition, type Route } from "../helpers.js";

const content = { type: "doc", content: [{ type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Agenda" }] }, { type: "paragraph", content: [{ type: "text", text: "Notes here" }] }] };
const templates: OutlineTemplate[] = [
  { id: "t-1", url: "/settings/templates/meeting-Tmpl000001", urlId: "Tmpl000001", title: "Meeting", data: content, collectionId: ids.music, updatedAt: "2026-11-20T00:00:00Z", publishedAt: "2026-11-20T00:00:00Z" },
  { id: "t-2", url: "/settings/templates/weekly-Tmpl000002", urlId: "Tmpl000002", title: "Weekly", data: null, collectionId: null, updatedAt: "2026-11-21T00:00:00Z", publishedAt: null },
];

function run(args: Record<string, unknown>, routes: Record<string, Route> = {}) {
  return callTool(
    {
      ...workspaceRoutes,
      "/api/templates.list": (body: { limit: number; offset: number }) => jsonResponse(200, { data: templates.slice(body.offset, body.offset + body.limit), pagination: { total: templates.length } }),
      "/api/templates.info": (body: { id: string }) => templates.find((template) => template.urlId === body.id) ?? jsonResponse(404, { error: "not_found", message: "Not found" }),
      ...routes,
    },
    "list_templates",
    args,
  );
}

describe("list_templates definition", () => {
  it("is a read-only tool without required parameters", async () => {
    const tool = await toolDefinition("list_templates");
    expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(["collection", "limit", "offset", "query", "template"]);
    expect(tool.inputSchema.required ?? []).toEqual([]);
    expect(JSON.stringify(tool).length).toBeLessThan(1400);
  });
});

describe("list_templates list", () => {
  it("lists templates with their scope", async () => {
    const result = await run({});
    expect(result.isError).toBe(false);
    expect(result.text).toBe(
      ["2 templates.", "[Tmpl000001] Meeting | collection music | updated 2026-11-20", "[Tmpl000002] Weekly | workspace | updated 2026-11-21 | draft", "", "Give template to see the content of one."].join("\n"),
    );
    expect(result.calls.find((call) => call.url.endsWith("templates.list"))!.body).toEqual({ limit: 25, offset: 0, sort: "title", direction: "ASC" });
  });

  it("passes the collection and the query", async () => {
    const result = await run({ collection: "D2vpoD4pxc", query: " meet " });
    expect(result.calls.find((call) => call.url.endsWith("templates.list"))!.body).toMatchObject({ collectionId: ids.music, query: "meet" });
  });

  it("points to the next page, and explains no result", async () => {
    expect((await run({ limit: 1 })).text.split("\n")[0]).toBe("2 templates. Use offset=1 for the next page.");
    expect((await run({}, { "/api/templates.list": () => [] })).text).toBe("There are no templates that the user can read.");
    expect((await run({ query: "weekly" }, { "/api/templates.list": () => [] })).text).toBe("No templates match.");
    expect((await run({ offset: 9 }, { "/api/templates.list": () => [] })).text).toBe("No templates at offset 9.");
  });
});

/** The built-in MCP server of Outline, answering the fetch tool for templates. */
const builtin = (markdown: string): Route => (body: { params: { name: string; arguments: { id: string } } }) =>
  new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ id: body.params.arguments.id }) }, { type: "text", text: markdown }] } })}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });

describe("list_templates content", () => {
  it("shows Outline's own markdown of a template, from the built-in MCP server", async () => {
    const result = await run({ template: "https://outline.example.com/settings/templates/meeting-Tmpl000001" }, { "/mcp": builtin("## Agenda\n\n!!Owner!!") });
    expect(result.text).toBe(["[Tmpl000001] Meeting | collection music | updated 2026-11-20", "To use it: create_document with template set to this id.", "---", "## Agenda", "", "!!Owner!!"].join("\n"));
    const call = result.calls.find((c) => c.url === "http://outline:3000/mcp")!;
    expect(call.body).toEqual({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "fetch", arguments: { resource: "template", id: "t-1" } } });
    expect(call.headers.authorization).toBe("Bearer tok");
  });

  it.each([
    ["an HTTP error", () => jsonResponse(404, { error: "not_found" })],
    ["a tool error", () => jsonResponse(200, { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "no" }], isError: true } })],
    ["a protocol error", () => jsonResponse(200, { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } })],
  ])("converts the stored content itself after %s of the built-in server, and says so", async (_label, route) => {
    const result = await run({ template: "[Tmpl000001]" }, { "/mcp": route as Route });
    expect(result.text).toBe(
      [
        "[Tmpl000001] Meeting | collection music | updated 2026-11-20",
        "To use it: create_document with template set to this id. The content below is converted from the stored format and can differ in details.",
        "---",
        "## Agenda",
        "",
        "Notes here",
      ].join("\n"),
    );
  });

  it("shows a long template only up to the output limit, and says how to read the rest", async () => {
    // 2,000 lines of 30 CJK characters cost about 242,000 units.
    const long = Array.from({ length: 2000 }, (_, i) => `${i} ${"字".repeat(30)}`).join("\n");
    const result = await run({ template: "Tmpl000001" }, { "/mcp": builtin(long) });
    const note = result.text.split("\n").at(-1)!;
    const shown = Number(/lines 1-(\d+) of 2000/.exec(note)?.[1]);
    expect(shown).toBeGreaterThan(100);
    expect(shown).toBeLessThan(2000);
    expect(note).toBe(`(The template is longer than the output limit: lines 1-${shown} of 2000 are shown. To read the rest, create a document from it and use read_document.)`);
    expect(result.text).toContain(`\n${shown - 1} ${"字".repeat(30)}\n\n(The template`);
  });

  it("marks a draft and an empty template", async () => {
    const result = await run({ template: "Tmpl000002" }, { "/mcp": builtin("") });
    expect(result.text.split("\n")[0]).toBe("[Tmpl000002] Weekly | workspace | updated 2026-11-21 | draft");
    expect(result.text.endsWith("---\n(the template is empty)")).toBe(true);
  });

  it("rejects list parameters together with template, before any API call", async () => {
    const result = await run({ template: "Tmpl000001", query: "x", limit: 3 });
    expect(result.isError).toBe(true);
    expect(result.text).toBe("template shows one template and does not accept: query, limit. Remove them, or remove template to list templates.");
    expect(result.calls).toHaveLength(0);
  });

  it("rejects a document URL as a template", async () => {
    const result = await run({ template: "https://outline.example.com/doc/x-Tmpl000001" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/is not a template URL/);
  });

  it("explains an unknown template and points to list_templates", async () => {
    const result = await run({ template: "AAAAAAAAAA" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/did not find the resource \(templates\.info\).*list_templates/);
  });
});
