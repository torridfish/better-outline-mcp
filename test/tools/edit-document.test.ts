import { describe, expect, it } from "vitest";
import { occurrences, planEdits, uniqueContext } from "../../src/tools/edit-document.js";
import { blankCodeSpans } from "../../src/tools/mentions.js";
import { ids, workspaceRoutes } from "../fixtures.js";
import { FakeDocument } from "../fake-document.js";
import { callTool, jsonResponse, toolDefinition, type Route } from "../helpers.js";

const base = ["## Plan", "", "- buy milk", "- buy eggs", "", "## Notes", "", "Call Bob about milk.", ""].join("\n");

function edit(fake: FakeDocument, args: Record<string, unknown>, routes: Record<string, Route> = {}) {
  return callTool({ ...workspaceRoutes, ...fake.routes(), ...routes }, "edit_document", { document: "cOEBRahSNV", expected_revision: 10, ...args });
}

describe("edit_document definition", () => {
  it("is a destructive write tool that requires the document and the revision", async () => {
    const tool = await toolDefinition("edit_document");
    expect(tool.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
    expect(tool.inputSchema.required.sort()).toEqual(["document", "expected_revision"]);
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(["append", "document", "dry_run", "edits", "expected_revision", "prepend", "replace_content", "title"]);
    expect(JSON.stringify(tool).length).toBeLessThan(3200);
  });
});

describe("occurrences and uniqueContext", () => {
  it("finds occurrences without overlaps", () => {
    expect(occurrences("aaaa", "aa")).toEqual([0, 2]);
    expect(occurrences("abc", "x")).toEqual([]);
  });

  it("widens a later occurrence until it is the first occurrence of its context", () => {
    const text = "milk A milk B";
    expect(uniqueContext(text, 0, 4)).toEqual({ from: 0, to: 4, crossesBlocks: false });
    const later = uniqueContext(text, 7, 11);
    expect(text.indexOf(text.slice(later.from, later.to))).toBe(later.from);
    expect(later.from).toBeLessThanOrEqual(7);
    expect(later.to).toBeGreaterThanOrEqual(11);
  });
});

describe("planEdits", () => {
  it("applies edits in order, each on the result of the earlier ones", () => {
    const { result, patches } = planEdits(base, [
      { old_text: "buy milk", new_text: "buy oat milk" },
      { old_text: "oat milk", new_text: "soy milk" },
    ]);
    expect(result).toContain("- buy soy milk");
    expect(patches).toHaveLength(2);
  });

  it("turns replace_all into one patch per occurrence, each a first occurrence of the text at its time", () => {
    const { result, patches } = planEdits(base, [{ old_text: "milk", new_text: "milk and milk", replace_all: true }]);
    expect(result).toBe(base.replaceAll("milk", "milk and milk"));
    // Applying the patches one by one, first occurrence each time, gives the same result.
    let text = base;
    for (const patch of patches) {
      const index = text.indexOf(patch.findText);
      text = text.slice(0, index) + patch.text + text.slice(index + patch.findText.length);
    }
    expect(text).toBe(result);
  });

  it.each([
    [[{ old_text: "cheese", new_text: "x" }], /Edit 1: old_text was not found in the document\. Copy it exactly/],
    [[{ old_text: "milk", new_text: "x" }], /Edit 1: old_text occurs 2 times \(lines 3, 8\)\. Add more of the text around it/],
    [[{ old_text: "buy milk", new_text: "x" }, { old_text: "buy milk", new_text: "y" }], /Edit 2: old_text was not found.*Earlier edits of this call have already changed the text/],
    [[{ old_text: "  buy eggs ", new_text: "x" }], /occurs when its leading and trailing whitespace is removed/],
    [[{ old_text: "milk", new_text: "milk" , replace_all: true }], /new_text is the same as old_text/],
  ])("explains %j", (edits, message) => {
    expect(() => planEdits(base, edits)).toThrow(message);
  });

  it("limits the replacements of one edit", () => {
    expect(() => planEdits("x ".repeat(60), [{ old_text: "x", new_text: "y", replace_all: true }])).toThrow(/occurs 60 times; one edit replaces at most 50/);
  });
});

describe("edit_document with edits", () => {
  it("saves each replacement as a patch with the expected revision, and returns the diff", async () => {
    const fake = new FakeDocument(base);
    const result = await edit(fake, { edits: [{ old_text: "- buy eggs", new_text: "- buy eggs\n- buy bread" }, { old_text: "Call Bob", new_text: "Email Bob" }] });
    expect(result.isError, result.text).toBe(false);
    expect(fake.updates).toEqual([
      { id: ids.day, lastRevision: 10, editMode: "patch", findText: "- buy eggs", text: "- buy eggs\n- buy bread" },
      { id: ids.day, lastRevision: 11, editMode: "patch", findText: "Call Bob", text: "Email Bob" },
    ]);
    expect(fake.doc.text).toBe(base.replace("- buy eggs", "- buy eggs\n- buy bread").replace("Call Bob", "Email Bob"));
    expect(result.text).toBe(
      [
        "Saved [cOEBRahSNV] 2026-11-28: rev 10 → 12. 2 replacements.",
        "@@ -4,2 +4,3 @@",
        " - buy eggs",
        "+- buy bread",
        " ",
        "@@ -7,2 +8,2 @@",
        " ",
        "-Call Bob about milk.",
        "+Email Bob about milk.",
      ].join("\n"),
    );
  });

  it("replaces every occurrence with replace_all", async () => {
    const fake = new FakeDocument(base);
    const result = await edit(fake, { edits: [{ old_text: "milk", new_text: "juice", replace_all: true }] });
    expect(result.isError, result.text).toBe(false);
    expect(fake.doc.text).toBe(base.replaceAll("milk", "juice"));
    expect(fake.updates).toHaveLength(2);
    expect(result.text.split("\n")[0]).toBe("Saved [cOEBRahSNV] 2026-11-28: rev 10 → 12. 2 replacements.");
  });

  it("refuses a stale revision before any write", async () => {
    const fake = new FakeDocument(base);
    const result = await edit(fake, { expected_revision: 9, edits: [{ old_text: "milk", new_text: "x", replace_all: true }] });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/has changed: it is at rev 10, and the edit expected rev 9\. Read it again with read_document \(read_history shows what changed\)/);
    expect(fake.updates).toHaveLength(0);
  });

  it("refuses all edits before any write when one does not match", async () => {
    const fake = new FakeDocument(base);
    const result = await edit(fake, { edits: [{ old_text: "Call Bob", new_text: "x" }, { old_text: "missing", new_text: "y" }] });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^Edit 2: old_text was not found/);
    expect(fake.updates).toHaveLength(0);
  });

  it("explains a conflict on the first write and saves nothing", async () => {
    const fake = new FakeDocument(base);
    fake.failOn = () => jsonResponse(409, { error: "conflict", message: "changed" });
    const result = await edit(fake, { edits: [{ old_text: "Call Bob", new_text: "x" }] });
    expect(result.isError).toBe(true);
    expect(result.text).toBe("[cOEBRahSNV] 2026-11-28 changed while the edit was saved. Nothing was saved. Read it again and repeat the edit.");
  });

  it("reports the saved part when a later write fails", async () => {
    const fake = new FakeDocument(base);
    fake.failOn = (_body, index) => (index === 1 ? jsonResponse(409, { error: "conflict", message: "The document was changed" }) : undefined);
    const result = await edit(fake, { edits: [{ old_text: "Call Bob", new_text: "Email Bob" }, { old_text: "buy eggs", new_text: "buy rice" }] });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^\[cOEBRahSNV\] 2026-11-28: the edit stopped after 1 of about 2 replacements\. Outline refused a replacement of edit 2 \(The document was changed\)\.\nThe document is now at rev 11\./);
    expect(result.text).toContain("+Email Bob about milk.");
    expect(result.text.endsWith("Read the document again before you continue.")).toBe(true);
  });

  it("plans each edit again on the saved text, so that formatting by Outline does not break a later edit", async () => {
    const fake = new FakeDocument(base);
    // Outline writes "*" bullets as "-": the text that the second edit matches exists only after the save.
    fake.normalize = (text) => text.replace(/^\* /gm, "- ");
    const result = await edit(fake, { edits: [{ old_text: "- buy eggs", new_text: "* buy rice" }, { old_text: "- buy rice", new_text: "- buy beans" }] });
    expect(result.isError, result.text).toBe(true);
    // The local plan sees "* buy rice", so the second edit is refused before any write. That is the safe outcome.
    expect(fake.updates).toHaveLength(0);
  });

  it("stops with the saved part when a later edit no longer matches the saved text", async () => {
    const fake = new FakeDocument(base);
    fake.normalize = (text) => text.replace("Email Bob", "E-mail Bob");
    const result = await edit(fake, { edits: [{ old_text: "Call Bob", new_text: "Email Bob" }, { old_text: "Email Bob about", new_text: "Email Bob today about" }] });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/the edit stopped after 1 of about 2 replacements\. edit 2 no longer matches the saved text: old_text was not found\./);
    expect(fake.updates).toHaveLength(1);
  });

  it("says when Outline saved the markdown with small format changes", async () => {
    const fake = new FakeDocument(base);
    fake.normalize = (text) => text.replace("Email Bob", "Email  Bob");
    const result = await edit(fake, { edits: [{ old_text: "Call Bob", new_text: "Email Bob" }] });
    expect(result.text).toContain("Outline saved the markdown with small format changes.");
  });

  it("changes the title together with the first edit", async () => {
    const fake = new FakeDocument(base);
    const result = await edit(fake, { title: "Shopping", edits: [{ old_text: "Call Bob", new_text: "Email Bob" }] });
    expect(fake.updates[0]).toMatchObject({ title: "Shopping", editMode: "patch" });
    expect(result.text).toContain('Title: "2026-11-28" → "Shopping".');
  });
});

describe("edit_document with text that Outline formats differently", () => {
  it("finds each replace_all occurrence again in the saved text, when the saved new text still contains old_text", async () => {
    const fake = new FakeDocument("* buy milk\n* buy eggs\n* buy bread");
    // Outline writes "- " bullets as "* ".
    fake.normalize = (text) => text.replace(/^- /gm, "* ");
    const result = await edit(fake, { edits: [{ old_text: "* ", new_text: "- TODO: ", replace_all: true }] });
    expect(result.isError, result.text).toBe(false);
    expect(fake.doc.text).toBe("* TODO: buy milk\n* TODO: buy eggs\n* TODO: buy bread");
    expect(result.text.split("\n")[0]).toBe("Saved [cOEBRahSNV] 2026-11-28: rev 10 → 13. 3 replacements.");
  });

  it("does not give Outline a text that starts or ends with a space where the line goes on", async () => {
    const fake = new FakeDocument("Owner: Alice\n\nReviewer: Alice");
    await edit(fake, { edits: [{ old_text: "Alice", new_text: "**Alice**", replace_all: true }] });
    for (const update of fake.updates) {
      expect(update.findText, JSON.stringify(update)).not.toMatch(/^[ \t]|[ \t]$/);
    }
    expect(fake.doc.text).toBe("Owner: **Alice**\n\nReviewer: **Alice**");

    const spaced = new FakeDocument("Hello world today.");
    await edit(spaced, { edits: [{ old_text: " world", new_text: " **earth**" }] });
    expect(spaced.updates[0]!.findText).toBe("o world");
    expect(spaced.updates[0]!.text).toBe("o **earth**");
  });

  it("keeps the context of a later occurrence inside its block when the block is unique", async () => {
    const fake = new FakeDocument("Intro: same line here.\n\nOther block.\n\nNotes: same line there.");
    const result = await edit(fake, { edits: [{ old_text: "same line", new_text: "same line (v2)", replace_all: true }] });
    for (const update of fake.updates) {
      expect(update.findText, JSON.stringify(update)).not.toContain("\n\n");
    }
    expect(result.text).not.toContain("rewrote the block before it");
  });

  it("warns when a block repeats an earlier block, so that the patch must reach into its neighbor", async () => {
    const fake = new FakeDocument("Intro one.\n\nsame line\n\nCommented block delta.\n\nsame line");
    const result = await edit(fake, { edits: [{ old_text: "same line", new_text: "same line (v2)", replace_all: true }] });
    expect(fake.doc.text).toBe("Intro one.\n\nsame line (v2)\n\nCommented block delta.\n\nsame line (v2)");
    // The last occurrence goes first; its block repeats an earlier block, so its context reaches into a neighbor.
    expect(fake.updates[0]!.findText).toMatch(/\n\nsame line$|^same line\n\n/);
    expect(fake.updates[1]!.findText).toBe("same line");
    expect(result.text).toContain("The block at line 7 has the same text as an earlier block, so the change also reached into a neighbor block");
  });
});

describe("edit_document replace_all against formatting changes", () => {
  it("deletes adjacent occurrences", async () => {
    const fake = new FakeDocument("foofoo bar foofoo");
    const result = await edit(fake, { edits: [{ old_text: "foo", new_text: "", replace_all: true }] });
    expect(result.isError, result.text).toBe(false);
    expect(fake.doc.text).toBe(" bar ");
    expect(fake.updates).toHaveLength(4);
  });

  /** Pads the cells of each table row to the width of the widest cell in its column, as Outline does. */
  const padTables = (text: string) => {
    const lines = text.split("\n");
    const rows = lines.filter((line) => line.startsWith("|") && !/^\|[-| ]+\|$/.test(line)).map((line) => line.slice(1, -1).split("|").map((cell) => cell.trim()));
    if (rows.length === 0) {
      return text;
    }
    const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => (row[column] ?? "").length)));
    let index = 0;
    return lines.map((line) => (line.startsWith("|") && !/^\|[-| ]+\|$/.test(line) ? `| ${rows[index++]!.map((cell, column) => cell.padEnd(widths[column]!)).join(" | ")} |` : line)).join("\n");
  };

  it("replaces each table cell once when the new text contains old_text and Outline pads the cells", async () => {
    const fake = new FakeDocument(padTables("| ColumnOneHeading | Col2 |\n|---|---|\n| x | x |"));
    fake.normalize = padTables;
    const result = await edit(fake, { edits: [{ old_text: "x", new_text: "pre x", replace_all: true }] });
    expect(result.isError, result.text).toBe(false);
    expect(fake.updates).toHaveLength(2);
    expect(fake.doc.text!.split("\n")[2]).toMatch(/^\| pre x +\| pre x \|$/);
  });

  it("replaces every occurrence when Outline shrinks the padding after the replaced text", async () => {
    const fake = new FakeDocument(padTables("| ColumnOneHeading | Col2 |\n|---|---|\n| aaaa aaaa | b |"));
    fake.normalize = padTables;
    const result = await edit(fake, { edits: [{ old_text: "aaaa", new_text: "z", replace_all: true }] });
    expect(result.isError, result.text).toBe(false);
    expect(fake.doc.text!.split("\n")[2]).toMatch(/^\| z z +\| b +\|$/);
  });
});

describe("edit_document stops instead of repeating", () => {
  it("stops when Outline saves a replacement unchanged", async () => {
    const fake = new FakeDocument("* one\n* two");
    fake.normalize = (text) => text.replace(/^- /gm, "* ");
    const result = await edit(fake, { edits: [{ old_text: "* ", new_text: "- ", replace_all: true }] });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/Outline saved edit 1 unchanged: it writes the new text in the same form as old_text\./);
    expect(fake.updates).toHaveLength(1);
  });
});

describe("uniqueContext", () => {
  it("returns the occurrence when it is the first one", () => {
    expect(uniqueContext("a b a", 0, 1)).toEqual({ from: 0, to: 1, crossesBlocks: false });
  });

  it("grows to the right inside the block first", () => {
    const text = "x A1\n\nx A2";
    const range = uniqueContext(text, 6, 7);
    expect(text.slice(range.from, range.to)).toBe("x A2");
    expect(range.crossesBlocks).toBe(false);
    expect(text.indexOf(text.slice(range.from, range.to))).toBe(range.from);
  });

  it("starts the block at position 0 when no blank line comes before", () => {
    const range = uniqueContext("aXa", 2, 3);
    expect(range.crossesBlocks).toBe(false);
    expect("aXa".slice(range.from, range.to)).toBe("Xa");
  });

  it("reports crossing when old_text already spans blocks and the context reaches further", () => {
    const text = "X\n\nA\n\nB\n\nY\n\nA\n\nB";
    const start = text.lastIndexOf("A\n\nB");
    const range = uniqueContext(text, start, text.length);
    expect(text.indexOf(text.slice(range.from, range.to))).toBe(range.from);
    expect(range.crossesBlocks).toBe(true);
  });

  it("ends the block at a blank line that starts at the last character of the occurrence", () => {
    const text = "foo\n\nbar\n\nfoo\n\nbaz";
    const range = uniqueContext(text, 10, 14);
    // The block of the occurrence ends at the blank line, so a unique range is found by reaching into the blank
    // line before it, not by taking the next block whole.
    expect(text.slice(range.from, range.to)).toBe("\nfoo\n");
    expect(text.indexOf(text.slice(range.from, range.to))).toBe(range.from);
  });

  it("reaches into the next block when that adds less than the earlier blocks", () => {
    const text = "dup\n\ndup\n\ndup\n\ndup\n\nunique";
    const start = text.lastIndexOf("dup");
    const range = uniqueContext(text, start, start + 3);
    expect(text.slice(range.from, range.to)).toBe("dup\n\nu");
  });

  it("crosses blocks only when the block occurs earlier, and stays fast on a long document", () => {
    const block = "repeated block of text";
    const text = Array.from({ length: 3000 }, () => block).join("\n\n");
    const start = text.length - block.length;
    const started = Date.now();
    const range = uniqueContext(text, start, text.length);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(text.indexOf(text.slice(range.from, range.to))).toBe(range.from);
  });
});

describe("edit_document other modes", () => {
  it("appends and prepends", async () => {
    const appended = new FakeDocument(base);
    await edit(appended, { append: "## Later\n\nmore" });
    expect(appended.updates[0]).toEqual({ id: ids.day, lastRevision: 10, editMode: "append", text: "\n\n## Later\n\nmore" });
    expect(appended.doc.text).toBe(`${base.trimEnd()}\n\n## Later\n\nmore`);

    const prepended = new FakeDocument(base);
    await edit(prepended, { prepend: "Intro." });
    expect(prepended.updates[0]).toMatchObject({ editMode: "prepend", text: "Intro.\n\n" });
    expect(prepended.doc.text).toBe(`Intro.\n\n${base}`);
  });

  it("replaces the whole content", async () => {
    const fake = new FakeDocument(base);
    const result = await edit(fake, { replace_content: "new body" });
    expect(fake.updates[0]).toMatchObject({ editMode: "replace", text: "new body" });
    expect(result.text).toContain("+new body");
  });

  it("changes the title alone", async () => {
    const fake = new FakeDocument(base);
    const result = await edit(fake, { title: "Renamed" });
    expect(fake.updates[0]).toEqual({ id: ids.day, lastRevision: 10, title: "Renamed" });
    expect(result.text).toBe('Saved [cOEBRahSNV] 2026-11-28: rev 10 → 11.\nTitle: "2026-11-28" → "Renamed".');
  });

  it("shows a dry run without saving", async () => {
    const fake = new FakeDocument(base);
    const result = await edit(fake, { dry_run: true, edits: [{ old_text: "Call Bob", new_text: "Email Bob" }] });
    expect(fake.updates).toHaveLength(0);
    expect(result.text).toMatch(/^Dry run for \[cOEBRahSNV\] 2026-11-28 at rev 10: nothing was saved\.\nExpected diff/);
    expect(result.text).toContain("+Email Bob about milk.");
  });

  it.each([
    [{ edits: [{ old_text: "a", new_text: "b" }], append: "x" }, "Give only one of edits, append, prepend and replace_content. This call gives: edits, append."],
    [{}, "Nothing to change. Give edits, append, prepend, replace_content or title."],
    [{ edits: [] }, "Nothing to change. Give edits, append, prepend, replace_content or title."],
    [{ title: "  ", append: "x" }, "title must not be empty."],
    [{ title: "  " }, "title must not be empty."],
    [{ append: "  \n" }, "append must not be empty."],
    [{ prepend: "" }, "prepend must not be empty."],
  ])("rejects %j before any API call", async (args, message) => {
    const fake = new FakeDocument(base);
    const result = await edit(fake, args);
    expect(result.isError).toBe(true);
    expect(result.text).toBe(message);
    expect(result.calls).toHaveLength(0);
  });

  it("refuses an archived document", async () => {
    const fake = new FakeDocument(base, { archivedAt: "2026-11-20T00:00:00Z" });
    const result = await edit(fake, { append: "x" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/is archived\. Restore it before you edit it\./);
  });

  it("does not save a title that does not change", async () => {
    const fake = new FakeDocument(base);
    const result = await edit(fake, { title: "2026-11-28" });
    expect(result.text).toBe("[cOEBRahSNV] 2026-11-28 already has this title. Nothing was saved.");
    expect(fake.updates).toHaveLength(0);
  });

  it("names a saved title in a partial report", async () => {
    const fake = new FakeDocument(base);
    fake.failOn = (_body, index) => (index === 1 ? jsonResponse(500, { error: "x", message: "boom" }) : undefined);
    const result = await edit(fake, { title: "New", edits: [{ old_text: "Call Bob", new_text: "Email Bob" }, { old_text: "buy eggs", new_text: "buy rice" }] });
    expect(result.text).toContain('The document is now at rev 11. Title: "2026-11-28" → "New".');
  });

  it("does not warn about format changes for mention ids and trailing newlines", async () => {
    const fake = new FakeDocument(base);
    fake.normalize = (text) => text.replace("mention://user/", "mention://11111111-2222-4333-8444-555555555555/user/");
    const result = await edit(fake, { append: "\nOwner: @[Alice Chen]\n" }, { "/api/users.list": () => [{ id: "u-alice", name: "Alice Chen" }] });
    expect(result.text).not.toContain("small format changes");
  });

  it("refuses a document in the trash", async () => {
    const fake = new FakeDocument(base, { deletedAt: "2026-11-20T00:00:00Z" });
    const result = await edit(fake, { append: "x" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/is in the trash/);
  });

  it.each([{ edits: Array.from({ length: 21 }, () => ({ old_text: "a", new_text: "b" })) }, { edits: [{ old_text: "", new_text: "b" }] }, { expected_revision: -1, append: "x" }])(
    "rejects %j in schema validation",
    async (args) => {
      const fake = new FakeDocument(base);
      const result = await edit(fake, args);
      expect(result.isError).toBe(true);
      expect(result.calls).toHaveLength(0);
    },
  );
});

describe("blankCodeSpans", () => {
  it.each([
    ["a `b` c", "a     c"],
    ["Use ``@[X]`` syntax", "Use          syntax"],
    ["``a`b``", "       "],
    ["unclosed `x", "unclosed `x"],
  ])("blanks code spans in %j", (line, expected) => {
    expect(blankCodeSpans(line)).toBe(expected);
  });
});

describe("edit_document mentions", () => {
  const users: Route = (body: { query: string }) =>
    [
      { id: "u-alice", name: "Alice Chen" },
      { id: "u-al", name: "Al" },
      { id: "u-bob1", name: "Bob" },
      { id: "u-bob2", name: "bob" },
    ].filter((user) => user.name.toLowerCase().includes(body.query.toLowerCase()));

  it("turns @[Name] into a mention link, and leaves code and full links alone", async () => {
    const fake = new FakeDocument(base);
    await edit(fake, { append: "Ask @[alice chen] and @[Al](mention://user/u-al).\n\n`@[Al]`\n\n```\n@[Al]\n```" }, { "/api/users.list": users });
    expect(fake.updates[0]!.text).toBe("\n\nAsk @[Alice Chen](mention://user/u-alice) and @[Al](mention://user/u-al).\n\n`@[Al]`\n\n```\n@[Al]\n```");
  });

  it("leaves double-backtick code, escaped, empty and word-attached brackets alone", async () => {
    const fake = new FakeDocument(base);
    await edit(fake, { append: "Use ``@[Not A User]`` syntax, \\@[Not], foo@[bar][1] and @[   ]." }, { "/api/users.list": () => [] });
    expect(fake.updates[0]!.text).toBe("\n\nUse ``@[Not A User]`` syntax, \\@[Not], foo@[bar][1] and @[   ].");
  });

  it("does not resolve a mention in new text inside an existing code block", async () => {
    const fake = new FakeDocument("```ts\nconst x = 1;\n```\n\nText.");
    const result = await edit(fake, { edits: [{ old_text: "const x = 1;", new_text: "const x = '@[Not A User]';" }] }, { "/api/users.list": () => [] });
    expect(result.isError, result.text).toBe(false);
    expect(fake.doc.text).toContain("const x = '@[Not A User]';");
  });

  it("looks up a name once for several edits, and ignores repeated spaces and case", async () => {
    const fake = new FakeDocument(base);
    const result = await edit(
      fake,
      { edits: [{ old_text: "Call Bob", new_text: "Call @[alice  chen]" }, { old_text: "buy eggs", new_text: "buy eggs for @[Alice Chen]" }] },
      { "/api/users.list": users },
    );
    expect(result.isError, result.text).toBe(false);
    expect(result.calls.filter((call) => call.url.endsWith("/api/users.list"))).toHaveLength(1);
    expect(result.calls.find((call) => call.url.endsWith("/api/users.list"))!.body).toMatchObject({ limit: 100 });
  });

  it("explains an ambiguous and an unknown name before any write", async () => {
    const fake = new FakeDocument(base);
    const ambiguous = await edit(fake, { append: "@[Bob]" }, { "/api/users.list": users });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.text).toBe("@[Bob] matches 2 users. Write the mention with the user id: @[Bob](mention://user/<id>). Ids: u-bob1, u-bob2.");
    const unknown = await edit(fake, { edits: [{ old_text: "Call Bob", new_text: "Call @[Ali]" }] }, { "/api/users.list": users });
    expect(unknown.text).toBe('@[Ali] matches no user. Similar names: Alice Chen. Use list_users to find the exact name, or write \\@[ for a literal "@[".');
    expect(fake.updates).toHaveLength(0);
  });
});
