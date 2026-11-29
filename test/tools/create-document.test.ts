import { describe, expect, it } from "vitest";
import { splitTitle } from "../../src/tools/create-document.js";
import { collections, document, ids, workspaceRoutes } from "../fixtures.js";
import { callTool, jsonResponse, toolDefinition, type Route } from "../helpers.js";

/** A fake documents.create that records each call and returns a new document. */
function creator(fail?: (index: number) => Response | undefined) {
  const bodies: Array<Record<string, any>> = [];
  const route: Route = (body: Record<string, any>) => {
    const index = bodies.length;
    bodies.push(body);
    const failure = fail?.(index);
    if (failure) {
      return failure;
    }
    const urlId = `New${String(index).padStart(7, "0")}`;
    return document({
      id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      urlId,
      url: `/doc/new-${urlId}`,
      title: body.title ?? "From template",
      text: body.text ?? "",
      revision: 1,
      publishedAt: body.publish === false ? null : "2026-11-29T00:00:00Z",
      parentDocumentId: body.parentDocumentId ?? null,
    });
  };
  return { bodies, route };
}

function run(args: Record<string, unknown>, routes: Record<string, Route> = {}) {
  const c = creator();
  return { c, result: callTool({ ...workspaceRoutes, "/api/documents.create": c.route, "/api/documents.info": () => document({ id: ids.note, urlId: "xx1Ea07nhJ", title: "note" }), ...routes }, "create_document", args) };
}

describe("create_document definition", () => {
  it("is a write tool that is not destructive", async () => {
    const tool = await toolDefinition("create_document");
    expect(tool.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(["children", "collection", "parent", "publish", "template", "text", "title"]);
    expect(JSON.stringify(tool).length).toBeLessThan(3200);
  });
});

describe("splitTitle", () => {
  it.each([
    [undefined, "# Plan\n\nbody", { title: "Plan", text: "body" }],
    ["", "# Plan\nbody", { title: "Plan", text: "body" }],
    ["Plan", "# Plan\n\nbody", { title: "Plan", text: "body" }],
    ["Other", "# Plan\n\nbody", { title: "Other", text: "# Plan\n\nbody" }],
    ["T", "## Sub\n\nbody", { title: "T", text: "## Sub\n\nbody" }],
    ["T", undefined, { title: "T", text: undefined }],
    [undefined, "# Only", { title: "Only", text: "" }],
    [undefined, "# C#\n\nNotes", { title: "C#", text: "Notes" }],
    ["C#", "# C#\n\nNotes", { title: "C#", text: "Notes" }],
    [undefined, "# Closed ##\nx", { title: "Closed", text: "x" }],
    [undefined, "    # indented code\n    x = 1", { title: undefined, text: "    # indented code\n    x = 1" }],
    [undefined, "# Plan\n\n###\nBody", { title: "Plan", text: "###\nBody" }],
    [undefined, "#\tTabbed\r\nBody", { title: "Tabbed", text: "Body" }],
    [undefined, "# ###\n\nBody", { title: undefined, text: "# ###\n\nBody" }],
    [undefined, "\n\n# After blank\nx", { title: "After blank", text: "x" }],
  ])("splits %j and %j", (title, text, expected) => {
    expect(splitTitle(title, text)).toEqual(expected);
  });
});

describe("create_document", () => {
  it("creates a document at the top of a collection", async () => {
    const { c, result } = run({ title: "Plan", text: "Body.", collection: "D2vpoD4pxc" });
    const r = await result;
    expect(r.isError, r.text).toBe(false);
    expect(c.bodies).toEqual([{ collectionId: ids.music, publish: true, title: "Plan", text: "Body." }]);
    expect(r.text).toBe(['Created in the collection "music":', "- [New0000000] Plan | rev 1", "URL: https://outline.example.com/doc/new-New0000000"].join("\n"));
  });

  it("creates a document below a parent, and in the personal collection", async () => {
    const below = run({ title: "Child", parent: "xx1Ea07nhJ" });
    expect((await below.result).text.split("\n")[0]).toBe('Created below "note" [xx1Ea07nhJ]:');
    expect(below.c.bodies[0]).toEqual({ parentDocumentId: ids.note, publish: true, title: "Child" });

    const personal = run({ title: "Mine", collection: "personal", publish: false });
    const r = await personal.result;
    expect(personal.c.bodies[0]).toEqual({ collectionId: "personal", publish: false, title: "Mine" });
    expect(r.text).toContain("- [New0000000] Mine | rev 1 | draft");
  });

  it("takes the title from a leading level 1 heading", async () => {
    const { c, result } = run({ text: "# Weekly\n\nNotes", collection: "personal" });
    await result;
    expect(c.bodies[0]).toMatchObject({ title: "Weekly", text: "Notes" });
  });

  it("creates child documents below the new document, depth first", async () => {
    const { c, result } = run({
      title: "Project",
      collection: "D2vpoD4pxc",
      children: [{ title: "Design", children: [{ title: "API", text: "# API\n\nx" }] }, { title: "Notes" }],
    });
    const r = await result;
    expect(c.bodies.map((body) => [body.title, body.parentDocumentId ?? body.collectionId])).toEqual([
      ["Project", ids.music],
      ["Design", "00000000-0000-4000-8000-000000000000"],
      ["API", "00000000-0000-4000-8000-000000000001"],
      ["Notes", "00000000-0000-4000-8000-000000000000"],
    ]);
    expect(c.bodies[2]!.text).toBe("x");
    expect(r.text).toBe(
      [
        'Created 4 documents in the collection "music":',
        "- [New0000000] Project | rev 1",
        "  - [New0000001] Design | rev 1",
        "    - [New0000002] API | rev 1",
        "  - [New0000003] Notes | rev 1",
        "URL: https://outline.example.com/doc/new-New0000000",
      ].join("\n"),
    );
  });

  it("creates from a template, with the template id", async () => {
    const { c, result } = run({ template: "Tmpl000001", collection: "personal" }, { "/api/templates.info": () => ({ id: "t-uuid" }) });
    const r = await result;
    expect(r.isError, r.text).toBe(false);
    expect(c.bodies[0]).toEqual({ collectionId: "personal", publish: true, templateId: "t-uuid" });
  });

  it("resolves mentions in every document before the first create", async () => {
    const { c, result } = run(
      { title: "A", text: "Owner: @[Alice Chen]", collection: "personal", children: [{ title: "B", text: "@[Nobody]" }] },
      { "/api/users.list": (body: { query: string }) => (body.query === "Alice Chen" ? [{ id: "u-alice", name: "Alice Chen" }] : []) },
    );
    const r = await result;
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/@\[Nobody\] matches no user/);
    expect(c.bodies).toHaveLength(0);
  });

  it("reports the created documents when a later create fails", async () => {
    const c = creator((index) => (index === 1 ? jsonResponse(500, { error: "internal", message: "Server error" }) : undefined));
    const r = await callTool(
      { ...workspaceRoutes, "/api/documents.create": c.route },
      "create_document",
      { title: "Root", collection: "personal", children: [{ title: "Kid" }] },
    );
    expect(r.isError).toBe(true);
    expect(r.text).toBe(
      [
        'Created 1 of 2 documents in the personal collection, then the document "Kid" failed: Outline API error on documents.create (HTTP 500, internal): Server error',
        "Created:",
        "- [New0000000] Root | rev 1",
        "Create the rest with parent set to one of these ids.",
      ].join("\n"),
    );
  });

  it("does not tell to retry after a refused access", async () => {
    const c = creator((index) => (index === 1 ? jsonResponse(403, { error: "authorization_error", message: "Authorization error" }) : undefined));
    const r = await callTool({ ...workspaceRoutes, "/api/documents.create": c.route }, "create_document", { title: "Root", collection: "personal", children: [{ title: "Kid" }] });
    expect(r.text).toContain('the document "Kid" failed: Outline refused access');
    expect(r.text).not.toContain("Create the rest");
  });

  it("writes resolved mention links into the request", async () => {
    const { c, result } = run({ title: "A", text: "Owner: @[Alice Chen]", collection: "personal" }, { "/api/users.list": () => [{ id: "u-alice", name: "Alice Chen" }] });
    await result;
    expect(c.bodies[0]!.text).toBe("Owner: @[Alice Chen](mention://user/u-alice)");
  });

  it("takes a child title from its heading", async () => {
    const { c, result } = run({ title: "Root", collection: "personal", children: [{ text: "# Sub\n\nBody" }] });
    expect((await result).isError).toBe(false);
    expect(c.bodies[1]).toMatchObject({ title: "Sub", text: "Body" });
  });

  it("removes only the first heading of the root", async () => {
    const { c, result } = run({ title: "Plan", text: "# Plan\n\n# Plan\n\nx", collection: "personal" });
    await result;
    expect(c.bodies[0]!.text).toBe("# Plan\n\nx");
  });

  it("refuses a draft parent, and children of a new draft, before any create", async () => {
    const draftParent = run({ title: "X", parent: "xx1Ea07nhJ" }, { "/api/documents.info": () => document({ title: "plan", publishedAt: null }) });
    const r1 = await draftParent.result;
    expect(r1.text).toBe('The parent "plan" is a draft, and Outline does not allow documents below a draft. Publish it first (organize_document), or choose another parent.');
    expect(draftParent.c.bodies).toHaveLength(0);
    const draftWithChildren = run({ title: "X", collection: "personal", publish: false, children: [{ title: "Y" }] });
    expect((await draftWithChildren.result).text).toMatch(/^Outline does not allow documents below a draft/);
    expect(draftWithChildren.c.bodies).toHaveLength(0);
  });

  it("has no $ref in its schema", async () => {
    const tool = await toolDefinition("create_document");
    expect(JSON.stringify(tool)).not.toContain("$ref");
    expect(JSON.stringify(tool)).not.toContain("$defs");
  });

  it("refuses a read-only collection before any create", async () => {
    const { c, result } = run(
      { title: "X", collection: "D2vpoD4pxc" },
      { "/api/collections.info": () => jsonResponse(200, { data: collections[0], policies: [{ id: ids.music, abilities: { createDocument: [] } }] }) },
    );
    const r = await result;
    expect(r.isError).toBe(true);
    expect(r.text).toBe('The user cannot create documents in the collection "music". browse_collections marks such collections read-only.');
    expect(c.bodies).toHaveLength(0);
  });

  it("refuses an archived or deleted parent", async () => {
    const { result } = run({ title: "X", parent: "xx1Ea07nhJ" }, { "/api/documents.info": () => document({ title: "old", archivedAt: "2026-11-01T00:00:00Z" }) });
    expect((await result).text).toBe('The parent "old" is archived. Choose another parent.');
  });

  it.each([
    [{ title: "X" }, /Give collection .* or parent/],
    [{ title: "X", collection: "personal", parent: "xx1Ea07nhJ" }, /Give collection or parent, not both/],
    [{ title: "X", collection: "personal", template: "Tmpl000001", text: "y" }, /Give template or text, not both/],
    [{ text: "no heading", collection: "personal" }, /Give a title, or start text with a level 1 heading/],
    [{ title: "X", collection: "personal", children: [{ title: "" }] }, /A child title must not be empty/],
    [{ title: "X", collection: "personal", children: [{ text: "no heading" }] }, /Each child needs a title/],
    [{ title: "X", collection: "personal", children: Array.from({ length: 10 }, (_, i) => ({ title: `c${i}` })) }, /would create 11 documents; the limit is 10/],
    [{ title: "X", collection: "music" }, /is not a collection id/],
    [{ title: "   ", collection: "personal", template: "Tmpl000001" }, /title must not be empty/],
  ])("explains %j before any create", async (args, message) => {
    const { c, result } = run(args);
    const r = await result;
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(message);
    expect(c.bodies).toHaveLength(0);
  });

});
