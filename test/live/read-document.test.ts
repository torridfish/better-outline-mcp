import { beforeAll, describe, expect, it } from "vitest";
import { liveConfig, liveEnabled, liveToken } from "./env.js";
import { liveTool, resultIds } from "./tool.js";

const body = (text: string) => text.slice(text.indexOf("\n---\n") + 5);

async function api(endpoint: string, payload: object): Promise<any> {
  const response = await fetch(`${liveConfig().publicUrl}/api/${endpoint}`, {
    method: "POST",
    headers: { authorization: `Bearer ${liveToken}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return (await response.json()).data;
}

// Read-only. These tests need a workspace with published documents, of which one has headings.
describe.skipIf(!liveEnabled)("read_document against a real Outline", () => {
  /** Documents of the workspace, as Outline returns them. */
  let documents: Array<{ urlId: string; text: string; revision: number; title: string; updatedAt: string }>;

  beforeAll(async () => {
    // Documents that someone edits during the test would not match the text that was read at the start.
    const hourAgo = Date.now() - 60 * 60 * 1000;
    documents = (await api("documents.list", { limit: 100 })).filter((d: { updatedAt: string }) => Date.parse(d.updatedAt) < hourAgo);
    expect(documents.length).toBeGreaterThan(0);
  });

  it("returns exactly the text that Outline has, with the revision", async () => {
    for (const document of documents.filter((d) => d.text.length > 0 && d.text.length < 30_000).slice(0, 5)) {
      const result = await liveTool("read_document", { document: document.urlId });
      expect(result.isError, result.text).toBe(false);
      expect(body(result.text)).toBe(document.text.replace(/\r?\n$/, ""));
      expect(result.text.split("\n")[1]).toContain(`rev ${document.revision} |`);
      expect(resultIds(result.text)[0]).toBe(document.urlId);
    }
  });

  it("returns an outline whose line numbers and sizes agree with the text, and reads each section", async () => {
    const withHeadings = documents.find((d) => /^#{1,6} \S/m.test(d.text) && d.text.length < 30_000);
    expect(withHeadings, "no document with headings").toBeDefined();
    const lines = withHeadings!.text.replace(/\r?\n$/, "").split("\n");

    const outline = await liveTool("read_document", { document: withHeadings!.urlId, view: "outline" });
    expect(outline.isError, outline.text).toBe(false);
    const rows = [...outline.text.matchAll(/^ *(\d+) +(#{1,6}) (.*) \((\d+) lines?\)$/gm)].map((m) => ({ line: Number(m[1]), marks: m[2]!, text: m[3]!, size: Number(m[4]) }));
    expect(rows.length).toBeGreaterThan(0);

    for (const row of rows.slice(0, 6)) {
      // The line of the outline is the heading line of the document.
      expect(lines[row.line - 1]!.trim().startsWith(`${row.marks} `)).toBe(true);
      // Reading by line number returns the same lines as the section size says.
      const byLines = await liveTool("read_document", { document: withHeadings!.urlId, offset: row.line, limit: row.size });
      expect(body(byLines.text)).toBe(lines.slice(row.line - 1, row.line - 1 + row.size).join("\n"));
    }

    // A heading text that occurs once reads the same lines by name.
    const unique = rows.find((row) => rows.filter((other) => other.text === row.text).length === 1 && !row.text.includes(" > ") && !row.text.endsWith("…"));
    if (unique) {
      const byName = await liveTool("read_document", { document: withHeadings!.urlId, section: unique.text });
      expect(byName.isError, byName.text).toBe(false);
      expect(body(byName.text)).toBe(lines.slice(unique.line - 1, unique.line - 1 + unique.size).join("\n"));
    }
  });

  it("reads a document in pages that join to the whole text", async () => {
    const document = documents.find((d) => d.text.split("\n").length > 12 && d.text.length < 30_000);
    expect(document, "no document with more than 12 lines").toBeDefined();
    const lines = document!.text.replace(/\r?\n$/, "").split("\n");
    const pages: string[] = [];
    for (let offset = 1; offset <= lines.length; offset += 5) {
      pages.push(body((await liveTool("read_document", { document: document!.urlId, offset, limit: 5 })).text));
    }
    expect(pages.join("\n")).toBe(lines.join("\n"));
  });

  it("returns the images of a document that has them", async () => {
    const withImage = documents.find((d) => /!\[[^\]]*\]\(\/api\/attachments\.redirect\?id=/.test(d.text));
    if (!withImage) {
      console.warn("skipped: no document with an image in the first 50 documents");
      return;
    }
    const result = await liveTool("read_document", { document: withImage.urlId, include_images: true });
    expect(result.isError, result.text).toBe(false);
    const images = result.content.filter((block) => block.type === "image");
    expect(images.length).toBeGreaterThan(0);
    for (const image of images) {
      expect(["image/png", "image/jpeg", "image/gif", "image/webp"]).toContain(image.mimeType);
      expect(Buffer.from(image.data!, "base64").length).toBeGreaterThan(100);
    }
    expect(result.text).toMatch(/\d+ images? of these lines follows? after the text/);
    const labels = result.content.filter((block) => block.type === "text").slice(1);
    expect(labels).toHaveLength(images.length);
    for (const label of labels) {
      expect(label.text).toMatch(/^Image at line \d+/);
    }
  });

  it("reads a document that is longer than the output limit in parts that join to the whole text", async () => {
    const long = documents.find((d) => d.text.length > 45_000);
    if (!long) {
      console.warn("skipped: no document longer than 45,000 characters");
      return;
    }
    const lines = long.text.replace(/\r?\n$/, "").split("\n");
    const parts: string[] = [];
    let offset = 1;
    for (let i = 0; i < 20 && offset <= lines.length; i++) {
      const result = await liveTool("read_document", { document: long.urlId, offset });
      expect(result.isError, result.text).toBe(false);
      parts.push(body(result.text));
      const next = /Continue with offset=(\d+)\./.exec(result.text);
      if (!next) {
        break;
      }
      offset = Number(next[1]);
    }
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("\n")).toBe(lines.join("\n"));
  });

  it("reads drafts and explains an unknown document", async () => {
    const draft = resultIds((await liveTool("search_documents", { status: "draft", limit: 1 })).text)[0];
    if (draft) {
      const result = await liveTool("read_document", { document: draft });
      expect(result.isError, result.text).toBe(false);
      expect(result.text.split("\n")[1]).toMatch(/\| draft$/);
    }
    const unknown = await liveTool("read_document", { document: "AAAAAAAAAA" });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toMatch(/did not find/);
  });
});
