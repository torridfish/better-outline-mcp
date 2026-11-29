import { describe, expect, it } from "vitest";
import type { OutlineTemplate } from "../../src/tools/list-templates.js";
import { ids, workspaceRoutes } from "../fixtures.js";
import { callTool, jsonResponse, toolDefinition, type Route } from "../helpers.js";

const content = { type: "doc", content: [{ type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Agenda" }] }, { type: "paragraph", content: [{ type: "text", text: "Notes here" }] }] };
const templates: OutlineTemplate[] = [
  { id: "t-1", url: "/doc/meeting-Tmpl000001", urlId: "Tmpl000001", title: "Meeting", data: content, collectionId: ids.music, updatedAt: "2026-11-20T00:00:00Z", publishedAt: "2026-11-20T00:00:00Z" },
  { id: "t-2", url: "/doc/weekly-Tmpl000002", urlId: "Tmpl000002", title: "Weekly", data: null, collectionId: null, updatedAt: "2026-11-21T00:00:00Z", publishedAt: null },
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
      ["2 templates.", "[Tmpl000001] Meeting | collection music | updated 2026-11-20", "[Tmpl000002] Weekly | workspace | updated 2026-11-21", "", "Give template to see the content of one."].join("\n"),
    );
    expect(result.calls.find((call) => call.url.endsWith("templates.list"))!.body).toEqual({ limit: 25, offset: 0, sort: "title", direction: "ASC" });
  });

  it("passes the collection and the query", async () => {
    const result = await run({ collection: "D2vpoD4pxc", query: " meet " });
    expect(result.calls.find((call) => call.url.endsWith("templates.list"))!.body).toMatchObject({ collectionId: ids.music, query: "meet" });
  });

  it("points to the next page, and explains no result", async () => {
    expect((await run({ limit: 1 })).text.split("\n")[0]).toBe("2 templates. Use offset=1 for the next page.");
    expect((await run({}, { "/api/templates.list": () => [] })).text).toBe("No templates match.");
    expect((await run({ offset: 9 }, { "/api/templates.list": () => [] })).text).toBe("No templates at offset 9.");
  });
});

describe("list_templates content", () => {
  it("shows the content of a template as markdown", async () => {
    const result = await run({ template: "[Tmpl000001]" });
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

  it("marks a draft and an empty template", async () => {
    const result = await run({ template: "Tmpl000002" });
    expect(result.text.split("\n")[0]).toBe("[Tmpl000002] Weekly | workspace | updated 2026-11-21 | draft");
    expect(result.text.endsWith("---\n(the template is empty)")).toBe(true);
  });

  it("rejects list parameters together with template, before any API call", async () => {
    const result = await run({ template: "Tmpl000001", query: "x", limit: 3 });
    expect(result.isError).toBe(true);
    expect(result.text).toBe("template shows one template and does not accept: query, limit. Remove them, or remove template to list templates.");
    expect(result.calls).toHaveLength(0);
  });

  it("explains an unknown template and points to list_templates", async () => {
    const result = await run({ template: "AAAAAAAAAA" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/did not find the resource \(templates\.info\).*list_templates/);
  });
});
