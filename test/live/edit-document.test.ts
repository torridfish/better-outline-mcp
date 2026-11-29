import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { liveEnabled } from "./env.js";
import { api, createTestDocument } from "./outline-api.js";
import { liveTool } from "./tool.js";

// Writes: creates one document in the personal collection of the token owner and moves it to the trash at the end.
describe.skipIf(!liveEnabled)("edit_document against a real Outline", () => {
  const text = ["## Plan", "", "- buy milk", "- buy eggs", "", "## Notes", "", "Call Bob about milk.", "", "A paragraph with **bold**, a [link](https://example.com) and `code`."].join("\n");
  let doc: Awaited<ReturnType<typeof createTestDocument>>;

  const current = () => api<{ text: string; revision: number; title: string }>("documents.info", { id: doc.id });

  beforeAll(async () => {
    doc = await createTestDocument("edit_document", text);
  });

  afterAll(async () => {
    await doc?.trash();
  });

  it("saves several edits and replace_all, and the result is the plain result of the edits", async () => {
    const before = await current();
    // Outline stores bullets as "*", so the edit copies the stored form, as an agent copies it from read_document.
    expect(before.text).toContain("* buy eggs");
    const result = await liveTool("edit_document", {
      document: doc.urlId,
      expected_revision: before.revision,
      edits: [
        { old_text: "* buy eggs", new_text: "* buy eggs\n* buy bread" },
        { old_text: "milk", new_text: "oat milk", replace_all: true },
      ],
    });
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toMatch(/^Saved \[\w+\] .*: rev \d+ → \d+\. 3 replacements\./);
    const after = await current();
    expect(after.text).toBe(before.text.replace("* buy eggs", "* buy eggs\n* buy bread").replaceAll("milk", "oat milk"));
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(result.text).not.toContain("small format changes");
  });

  it("refuses a stale revision and saves nothing", async () => {
    const before = await current();
    const result = await liveTool("edit_document", { document: doc.urlId, expected_revision: before.revision - 1, append: "should not appear" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/has changed: it is at rev/);
    expect((await current()).text).toBe(before.text);
  });

  it("shows a dry run without saving", async () => {
    const before = await current();
    const result = await liveTool("edit_document", { document: doc.urlId, expected_revision: before.revision, dry_run: true, edits: [{ old_text: "Call Bob", new_text: "Email Bob" }] });
    expect(result.text).toContain("+Email Bob about oat milk.");
    expect(await current()).toEqual(before);
  });

  it("keeps an inline comment when another part of the document is edited", async () => {
    const comment = await api<{ id: string }>("comments.create", { documentId: doc.id, text: "check this", anchorText: "Call Bob" });
    const before = await current();
    const result = await liveTool("edit_document", { document: doc.urlId, expected_revision: before.revision, edits: [{ old_text: "* buy bread", new_text: "* buy rice" }] });
    expect(result.isError, result.text).toBe(false);
    const comments = await api<Array<{ id: string; anchorText?: string }>>("comments.list", { documentId: doc.id, includeAnchorText: true });
    expect(comments.find((c) => c.id === comment.id)?.anchorText).toBe("Call Bob");
  });

  it("appends with a mention of the caller, and changes the title", async () => {
    const me = (await api<{ user: { name: string; id: string } }>("auth.info", {})).user;
    const before = await current();
    const result = await liveTool("edit_document", { document: doc.urlId, expected_revision: before.revision, append: `Owner: @[${me.name}]`, title: "better-outline-mcp live test: renamed" });
    expect(result.isError, result.text).toBe(false);
    const after = await current();
    expect(after.title).toBe("better-outline-mcp live test: renamed");
    // A new block, not joined to the last paragraph.
    expect(after.text).toMatch(new RegExp(`\\n\\nOwner: @\\[${me.name}\\]\\(mention://[^)]*${me.id}\\)$`));
    expect(after.text.startsWith(before.text)).toBe(true);
  });

  it("prepends as a new block", async () => {
    const before = await current();
    const result = await liveTool("edit_document", { document: doc.urlId, expected_revision: before.revision, prepend: "Intro line." });
    expect(result.isError, result.text).toBe(false);
    expect((await current()).text).toBe(`Intro line.\n\n${before.text}`);
  });

  it("explains text that is not in the document", async () => {
    const before = await current();
    const result = await liveTool("edit_document", { document: doc.urlId, expected_revision: before.revision, edits: [{ old_text: "not in the document", new_text: "x" }] });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^Edit 1: old_text was not found/);
  });

  describe("regressions found against the real Outline", () => {
    const fresh = async (title: string, body: string) => {
      const created = await createTestDocument(title, body);
      const info = await api<{ text: string; revision: number }>("documents.info", { id: created.id });
      return { ...created, info };
    };

    it("replaces every occurrence when Outline writes the new text so that it still contains old_text", async () => {
      const d = await fresh("replace_all normalized", "* buy milk\n* buy eggs\n* buy bread");
      try {
        const result = await liveTool("edit_document", { document: d.urlId, expected_revision: d.info.revision, edits: [{ old_text: "* ", new_text: "- TODO: ", replace_all: true }] });
        expect(result.isError, result.text).toBe(false);
        expect((await api<{ text: string }>("documents.info", { id: d.id })).text).toBe("* TODO: buy milk\n* TODO: buy eggs\n* TODO: buy bread");
      } finally {
        await d.trash();
      }
    });

    it("keeps the space before new inline formatting", async () => {
      const d = await fresh("spaces", "Owner: Alice\n\nReviewer: Alice\n\nHello world today.");
      try {
        const result = await liveTool("edit_document", {
          document: d.urlId,
          expected_revision: d.info.revision,
          edits: [
            { old_text: "Alice", new_text: "**Alice**", replace_all: true },
            { old_text: " world", new_text: " **earth**" },
          ],
        });
        expect(result.isError, result.text).toBe(false);
        expect((await api<{ text: string }>("documents.info", { id: d.id })).text).toBe("Owner: **Alice**\n\nReviewer: **Alice**\n\nHello **earth** today.");
      } finally {
        await d.trash();
      }
    });

    it("keeps an inline comment in a neighbor block when a later occurrence in a unique block is replaced", async () => {
      const d = await fresh("neighbor comment", "Intro: same line here.\n\nCommented block delta.\n\nNotes: same line there.");
      try {
        const comment = await api<{ id: string }>("comments.create", { documentId: d.id, text: "keep me", anchorText: "Commented block delta" });
        // An inline comment adds a mark to the content, which makes a new revision.
        const revision = (await api<{ revision: number }>("documents.info", { id: d.id })).revision;
        const result = await liveTool("edit_document", { document: d.urlId, expected_revision: revision, edits: [{ old_text: "same line", new_text: "same line (v2)", replace_all: true }] });
        expect(result.isError, result.text).toBe(false);
        const comments = await api<Array<{ id: string; anchorText?: string }>>("comments.list", { documentId: d.id, includeAnchorText: true });
        expect(comments.find((c) => c.id === comment.id)?.anchorText).toBe("Commented block delta");
      } finally {
        await d.trash();
      }
    });

    it("deletes adjacent occurrences, and replaces table cells once when Outline pads them", async () => {
      const d = await fresh("replace_all positions", "foofoo bar foofoo\n\n| ColumnOneHeading | Col2 |\n|---|---|\n| x | x |\n\n| ColumnOneHeading | Col2 |\n|---|---|\n| aaaa aaaa | b |");
      try {
        const result = await liveTool("edit_document", {
          document: d.urlId,
          expected_revision: d.info.revision,
          edits: [
            { old_text: "foo", new_text: "", replace_all: true },
            { old_text: "x", new_text: "pre x", replace_all: true },
            { old_text: "aaaa", new_text: "z", replace_all: true },
          ],
        });
        expect(result.isError, result.text).toBe(false);
        const text = (await api<{ text: string }>("documents.info", { id: d.id })).text;
        expect(text.startsWith(" bar \n") || text.startsWith("bar")).toBe(true);
        expect(text).not.toContain("foo");
        expect(text.match(/pre x/g)).toHaveLength(2);
        expect(text).not.toContain("pre pre");
        expect(text).not.toContain("aaaa");
        expect(text.match(/\bz\b/g)).toHaveLength(2);
      } finally {
        await d.trash();
      }
    });

    it("refuses an empty title", async () => {
      const before = await current();
      const result = await liveTool("edit_document", { document: doc.urlId, expected_revision: before.revision, title: "   " });
      expect(result.isError).toBe(true);
      expect((await current()).title).toBe(before.title);
    });
  });
});
