import { describe, expect, it } from "vitest";
import { MAX_CHARS, takeLines } from "../../src/tools/read-document.js";
import { MAX_IMAGE_BYTES, attachmentIds } from "../../src/tools/images.js";
import { document, ids, workspaceRoutes } from "../fixtures.js";
import { callTool, jsonResponse, toolDefinition, type Route } from "../helpers.js";

const text = ["intro line", "", "## Methods", "method text", "### Results", "first results", "## Evaluation", "### Results", "second results", ""].join("\n");

function read(args: Record<string, unknown>, overrides: Parameters<typeof document>[0] = {}, routes: Record<string, Route> = {}) {
  return callTool({ ...workspaceRoutes, "/api/documents.info": () => document({ text, ...overrides }), ...routes }, "read_document", args);
}

const header = ["[cOEBRahSNV] 2026-11-28", "in: music › guitar › note | rev 24 | updated 2026-11-29 by Other User | 9 lines, 102 characters"];

describe("read_document definition", () => {
  it("is a read-only tool that requires only the document", async () => {
    const tool = await toolDefinition("read_document");
    expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(["document", "include_images", "limit", "offset", "section", "view"]);
    expect(tool.inputSchema.required).toEqual(["document"]);
    for (const [name, property] of Object.entries<any>(tool.inputSchema.properties)) {
      expect(property.description, name).toBeTruthy();
    }
    expect(JSON.stringify(tool).length).toBeLessThan(2600);
  });
});

describe("read_document content", () => {
  it("returns the header, a separator and the exact text, with one API call for a top-level document", async () => {
    const result = await read({ document: "cOEBRahSNV" }, { parentDocumentId: null });
    expect(result.isError).toBe(false);
    expect(result.text).toBe(["[cOEBRahSNV] 2026-11-28", "in: music | rev 24 | updated 2026-11-29 by Other User | 9 lines, 102 characters", "---", text.trimEnd()].join("\n"));
    expect(result.calls.map((call) => new URL(call.url).pathname)).toEqual(["/api/documents.info", "/api/collections.list"]);
    expect(result.raw.result.structuredContent).toBeUndefined();
  });

  it("shows the location of a nested document", async () => {
    const result = await read({ document: "https://outline.example.com/doc/2026-11-28-cOEBRahSNV" });
    expect(result.text.split("\n").slice(0, 3)).toEqual([...header, "---"]);
    expect(result.calls[0]!.body).toEqual({ id: "cOEBRahSNV" });
  });

  it("keeps the text byte for byte after the separator", async () => {
    const exact = "  leading spaces\n\ttab\n| a | b |\n|---|---|\ntrailing spaces  \n\n\nlast";
    const result = await read({ document: "cOEBRahSNV" }, { text: exact });
    expect(result.text.slice(result.text.indexOf("\n---\n") + 5)).toBe(exact);
  });

  it("marks a draft and omits a missing editor and location", async () => {
    const result = await read({ document: "cOEBRahSNV" }, { publishedAt: null, collectionId: null, updatedBy: null });
    expect(result.text.split("\n")[1]).toBe("rev 24 | updated 2026-11-29 | 9 lines, 102 characters | draft");
  });

  it("says that an empty document is empty", async () => {
    for (const empty of ["", undefined]) {
      const result = await read({ document: "cOEBRahSNV" }, { text: empty });
      expect(result.text.split("\n").slice(1)).toEqual(["in: music › guitar › note | rev 24 | updated 2026-11-29 by Other User | 0 lines, 0 characters", "", "The document is empty."]);
    }
  });

  it("still returns the text when the location lookup fails", async () => {
    const result = await read({ document: "cOEBRahSNV" }, {}, { "/api/collections.list": () => jsonResponse(500, { error: "x", message: "boom" }) });
    expect(result.isError).toBe(false);
    expect(result.text.split("\n")[1]).toBe("rev 24 | updated 2026-11-29 by Other User | 9 lines, 102 characters");
  });
});

describe("read_document ranges", () => {
  it("reads a range of lines and says how to continue", async () => {
    const result = await read({ document: "cOEBRahSNV", offset: 3, limit: 2 });
    expect(result.text).toBe([...header, "Lines 3-4 of 9.", "Continue with offset=5.", "---", "## Methods", "method text"].join("\n"));
  });

  it("reads to the end from an offset, without a continue note", async () => {
    const result = await read({ document: "cOEBRahSNV", offset: "8" });
    expect(result.text).toBe([...header, "Lines 8-9 of 9.", "---", "### Results", "second results"].join("\n"));
  });

  it("reads the first lines with limit alone", async () => {
    const result = await read({ document: "cOEBRahSNV", limit: 1 });
    expect(result.text).toBe([...header, "Lines 1-1 of 9.", "Continue with offset=2.", "---", "intro line"].join("\n"));
  });

  it("adds no range note when the range is the whole document", async () => {
    const result = await read({ document: "cOEBRahSNV", offset: 1, limit: 500 });
    expect(result.text.split("\n")[2]).toBe("---");
  });

  it("explains an offset past the end", async () => {
    const result = await read({ document: "cOEBRahSNV", offset: 10 });
    expect(result.isError).toBe(true);
    expect(result.text).toBe("offset 10 is past the end: the document has 9 lines.");
  });

  it.each([{ offset: 0 }, { limit: 0 }, { offset: -1 }, { offset: 1.5 }, { view: "full" }, { include_images: "yes" }, {}])("rejects %j in schema validation", async (args) => {
    const result = await read("offset" in args || "limit" in args || "view" in args || "include_images" in args ? { document: "cOEBRahSNV", ...args } : args);
    expect(result.isError).toBe(true);
    expect(result.calls).toHaveLength(0);
  });
});

describe("read_document sections", () => {
  it("reads a section with its subsections", async () => {
    const result = await read({ document: "cOEBRahSNV", section: "methods" });
    expect(result.text).toBe([...header, 'Lines 3-6 of 9 (section "Methods").', "---", "## Methods", "method text", "### Results", "first results"].join("\n"));
  });

  it("chooses between equal headings with a path", async () => {
    const result = await read({ document: "cOEBRahSNV", section: "Evaluation > Results" });
    expect(result.text).toBe([...header, 'Lines 8-9 of 9 (section "Results").', "---", "### Results", "second results"].join("\n"));
  });

  it("limits the lines of a section and says how to continue", async () => {
    const result = await read({ document: "cOEBRahSNV", section: "Methods", limit: 2 });
    expect(result.text).toBe([...header, 'Lines 3-4 of 9 (section "Methods").', "---", "## Methods", "method text"].join("\n"));
  });

  it("lists the candidates for an ambiguous heading, with their lines and paths", async () => {
    const result = await read({ document: "cOEBRahSNV", section: "Results" });
    expect(result.isError).toBe(true);
    expect(result.text).toBe(
      [
        '2 headings match "Results":',
        "  line 5: Methods > Results",
        "  line 8: Evaluation > Results",
        'Give the path of one of them as section ("Parent > Heading"), or read by line number with offset and limit.',
      ].join("\n"),
    );
  });

  it("lists the headings when none matches", async () => {
    const result = await read({ document: "cOEBRahSNV", section: "Conclusion" });
    expect(result.isError).toBe(true);
    expect(result.text).toBe(
      ['No heading matches "Conclusion". Headings of this document (line number, heading):', "  3  ## Methods", "  5  ### Results", "  7  ## Evaluation", "  8  ### Results"].join("\n"),
    );
  });

  it("explains a document without headings", async () => {
    const result = await read({ document: "cOEBRahSNV", section: "Intro" }, { text: "just text\n" });
    expect(result.isError).toBe(true);
    expect(result.text).toBe('The document has no headings, so no section "Intro". Read it with offset and limit.');
  });

  it("rejects section together with offset", async () => {
    const result = await read({ document: "cOEBRahSNV", section: "Methods", offset: 2 });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^section cannot be combined with offset/);
  });

  it("treats a blank section as not given", async () => {
    const result = await read({ document: "cOEBRahSNV", section: "  " });
    expect(result.isError).toBe(false);
    expect(result.text.split("\n")[2]).toBe("---");
  });
});

describe("read_document outline", () => {
  it("lists headings with line numbers, indentation by level and section sizes", async () => {
    const result = await read({ document: "cOEBRahSNV", view: "outline" });
    expect(result.text).toBe(
      [
        ...header,
        "",
        "Line numbers and headings. A size includes subsections.",
        "1  (text before the first heading, 2 lines)",
        "3  ## Methods (4 lines)",
        "5    ### Results (2 lines)",
        "7  ## Evaluation (3 lines)",
        "8    ### Results (2 lines)",
      ].join("\n"),
    );
  });

  it("does not return the document text", async () => {
    const result = await read({ document: "cOEBRahSNV", view: "outline" });
    expect(result.text).not.toContain("method text");
    expect(result.text).not.toContain("---");
  });

  it("aligns line numbers and omits the note for blank lines before the first heading", async () => {
    const long = ["", "# A", ...Array.from({ length: 120 }, () => "x"), "## B"].join("\n");
    const result = await read({ document: "cOEBRahSNV", view: "outline" }, { text: long });
    expect(result.text.split("\n").slice(4)).toEqual(["  2  # A (122 lines)", "123    ## B (1 line)"]);
  });

  it("explains a document without headings and an empty document", async () => {
    expect((await read({ document: "cOEBRahSNV", view: "outline" }, { text: "a\nb" })).text).toContain("The document has no headings. Read it with offset and limit.");
    expect((await read({ document: "cOEBRahSNV", view: "outline" }, { text: "" })).text).toContain("The document is empty.");
  });

  it("rejects parameters that do not apply to the outline", async () => {
    const result = await read({ document: "cOEBRahSNV", view: "outline", section: "Methods", limit: 5, include_images: true });
    expect(result.isError).toBe(true);
    expect(result.text).toBe('view "outline" shows the headings only and does not accept: section, limit, include_images. Remove them, or remove view.');
  });

  it("limits the number of headings", async () => {
    const many = Array.from({ length: 450 }, (_, i) => `## H${i}`).join("\n");
    const lines = (await read({ document: "cOEBRahSNV", view: "outline" }, { text: many })).text.split("\n");
    expect(lines.filter((line) => /## H\d+/.test(line))).toHaveLength(400);
    expect(lines.at(-1)).toBe("(50 more headings are not shown. Read the rest with offset and limit.)");
  });
});

describe("read_document output limit", () => {
  const big = Array.from({ length: 2000 }, (_, i) => `line ${i + 1} ${"x".repeat(40)}`);

  it("stops at a line boundary under the limit and says where to continue", async () => {
    const result = await read({ document: "cOEBRahSNV" }, { text: big.join("\n") });
    const body = result.text.slice(result.text.indexOf("\n---\n") + 5);
    expect(body.length).toBeLessThanOrEqual(MAX_CHARS);
    const lastLine = body.split("\n").length;
    expect(body.endsWith(big[lastLine - 1]!)).toBe(true);
    expect(result.text).toContain(`Lines 1-${lastLine} of 2000.\nStopped at the output limit. Continue with offset=${lastLine + 1}.`);

    // The continuation starts at the next line: nothing is lost or repeated.
    const next = await read({ document: "cOEBRahSNV", offset: lastLine + 1 }, { text: big.join("\n") });
    expect(next.text.slice(next.text.indexOf("\n---\n") + 5).startsWith(big[lastLine]!)).toBe(true);
  });

  it("tells how to continue a section that is longer than the limit", async () => {
    const result = await read({ document: "cOEBRahSNV", section: "Big" }, { text: ["## Big", ...big].join("\n") });
    expect(result.text).toMatch(/Lines 1-\d+ of 2001 \(section "Big"\)\.\nStopped at the output limit\. Continue with offset=\d+ \(without section\)\./);
  });

  it("cuts one line that is longer than the limit", async () => {
    const result = await read({ document: "cOEBRahSNV" }, { text: `${"y".repeat(MAX_CHARS + 500)}\nnext` });
    expect(result.text).toContain(`Lines 1-1 of 2.\nLine 1 is longer than the output limit of ${MAX_CHARS} characters and was cut.`);
    expect(result.text.endsWith("…")).toBe(true);
  });
});

describe("takeLines", () => {
  it("takes whole lines up to the limit, and at least one", () => {
    const lines = ["aaaa", "bbbb", "cccc"];
    expect(takeLines(lines, { start: 1, end: 3 }, 100)).toEqual({ text: "aaaa\nbbbb\ncccc", end: 3, cutLine: false });
    expect(takeLines(lines, { start: 1, end: 3 }, 10)).toEqual({ text: "aaaa\nbbbb", end: 2, cutLine: false });
    expect(takeLines(lines, { start: 2, end: 3 }, 5)).toEqual({ text: "bbbb", end: 2, cutLine: false });
    expect(takeLines(lines, { start: 2, end: 3 }, 3)).toEqual({ text: "bb…", end: 2, cutLine: true });
  });
});

describe("read_document images", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const withImages = [`![one](/api/attachments.redirect?id=${a})`, "text", `![two](https://outline.example.com/api/attachments.redirect?id=${b} "title")`, "![ext](https://other.example/x.png)"].join("\n");

  const storage: Record<string, Route> = {
    "/api/attachments.redirect": (body: { id: string }) => new Response(null, { status: 302, headers: { location: `/api/files.get?sig=${body.id}` } }),
    "/api/files.get": () => new Response(png, { status: 200, headers: { "content-type": "image/png; charset=binary" } }),
  };

  it("returns no images by default and makes no attachment call", async () => {
    const result = await read({ document: "cOEBRahSNV" }, { text: withImages }, storage);
    expect(result.raw.result.content).toHaveLength(1);
    expect(result.calls.filter((call) => call.url.includes("attachments"))).toHaveLength(0);
  });

  it("returns the images of the lines after the text, and does not send the token to the signed URL", async () => {
    const result = await read({ document: "cOEBRahSNV", include_images: true }, { text: withImages }, storage);
    const content = result.raw.result.content;
    expect(content.map((block: { type: string }) => block.type)).toEqual(["text", "image", "image"]);
    expect(content[1]).toEqual({ type: "image", mimeType: "image/png", data: Buffer.from(png).toString("base64") });
    expect(content[0].text).toContain("2 images of the lines above follow, in the order of the text.\n1 image is on another host and is not returned.\n---\n");

    const redirects = result.calls.filter((call) => call.url.endsWith("/api/attachments.redirect"));
    expect(redirects.map((call) => (call.body as { id: string }).id)).toEqual([a, b]);
    expect(redirects[0]!.headers.authorization).toBe("Bearer tok");
    const files = result.calls.filter((call) => call.url.includes("/api/files.get"));
    expect(files).toHaveLength(2);
    expect(files[0]!.url).toBe(`http://outline:3000/api/files.get?sig=${a}`);
    expect(files[0]!.headers).not.toHaveProperty("authorization");
  });

  it("returns only the images of the lines that are read", async () => {
    const result = await read({ document: "cOEBRahSNV", include_images: true, offset: 3, limit: 1 }, { text: withImages }, storage);
    expect(result.calls.filter((call) => call.url.endsWith("/api/attachments.redirect")).map((call) => (call.body as { id: string }).id)).toEqual([b]);
  });

  it("returns at most 5 images and says so", async () => {
    const many = Array.from({ length: 7 }, (_, i) => `![](/api/attachments.redirect?id=${a.slice(0, -1)}${i})`).join("\n");
    const result = await read({ document: "cOEBRahSNV", include_images: true }, { text: many }, storage);
    expect(result.raw.result.content.filter((block: { type: string }) => block.type === "image")).toHaveLength(5);
    expect(result.text).toContain("The lines have 7 images. Only the first 5 are returned: read fewer lines to get the others.");
  });

  it("loads an image once when the text repeats it", async () => {
    const result = await read({ document: "cOEBRahSNV", include_images: true }, { text: `![](/api/attachments.redirect?id=${a})\n![](/api/attachments.redirect?id=${a.toUpperCase()})` }, storage);
    expect(result.raw.result.content.filter((block: { type: string }) => block.type === "image")).toHaveLength(1);
  });

  it("keeps the text and the other images when one image fails", async () => {
    const result = await read(
      { document: "cOEBRahSNV", include_images: true },
      { text: withImages },
      { ...storage, "/api/attachments.redirect": (body: { id: string }) => (body.id === a ? jsonResponse(404, { error: "not_found", message: "Not found" }) : new Response(null, { status: 302, headers: { location: `/api/files.get?sig=${body.id}` } })) },
    );
    expect(result.isError).toBe(false);
    expect(result.raw.result.content.filter((block: { type: string }) => block.type === "image")).toHaveLength(1);
    expect(result.text).toContain("Image 1 could not be loaded:");
    expect(result.text).toContain("1 image of the lines above follows");
  });

  it("does not return a file that is not an image or is too large", async () => {
    const notImage = await read({ document: "cOEBRahSNV", include_images: true }, { text: `![](/api/attachments.redirect?id=${a})` }, { ...storage, "/api/files.get": () => new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } }) });
    expect(notImage.raw.result.content).toHaveLength(1);
    expect(notImage.text).toContain("Image 1 has the type image/svg+xml, which cannot be returned.");

    const large = await read({ document: "cOEBRahSNV", include_images: true }, { text: `![](/api/attachments.redirect?id=${a})` }, { ...storage, "/api/files.get": () => new Response(png, { headers: { "content-type": "image/png", "content-length": String(MAX_IMAGE_BYTES + 1) } }) });
    expect(large.raw.result.content).toHaveLength(1);
    expect(large.text).toContain("Image 1 could not be loaded: the file is larger than 4 MB");
  });

  it("says nothing about images when the lines have none", async () => {
    const result = await read({ document: "cOEBRahSNV", include_images: true });
    expect(result.text.split("\n")[2]).toBe("---");
  });
});

describe("attachmentIds", () => {
  const publicUrl = "https://outline.example.com";
  const a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  it("finds Outline attachments and counts other images", () => {
    const markdown = [
      `![a](/api/attachments.redirect?id=${a})`,
      `![b](<https://outline.example.com/api/attachments.redirect?id=${a.replace(/a/g, "b")}> "t")`,
      "![c](https://evil.example/api/attachments.redirect?id=" + a + ")",
      "![d](/api/attachments.redirect?id=not-a-uuid)",
      "![e](/api/other?id=" + a + ")",
      "[link, not image](/api/attachments.redirect?id=" + a.replace(/a/g, "c") + ")",
    ].join("\n");
    expect(attachmentIds(markdown, publicUrl)).toEqual({ ids: [a, a.replace(/a/g, "b")], external: 3 });
  });

  it("returns nothing for text without images", () => {
    expect(attachmentIds("no images here", publicUrl)).toEqual({ ids: [], external: 0 });
  });
});
