import { describe, expect, it } from "vitest";
import { revisionBody, type OutlineRevision } from "../../src/tools/read-history.js";
import { document, ids, workspaceRoutes } from "../fixtures.js";
import { callTool, jsonResponse, toolDefinition, type Route } from "../helpers.js";

const r = (id: string, createdAt: string, by = { id: ids.user, name: "Test User" }, text?: string): OutlineRevision => ({
  id,
  documentId: ids.day,
  title: "2026-11-28",
  createdAt,
  createdBy: by,
  createdById: by.id,
  ...(text === undefined ? {} : { text }),
});
const other = { id: ids.other, name: "Other User" };
const uuid = (n: number) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;

/** Newest first, as Outline returns them. */
const revisions = [r(uuid(3), "2026-11-28T12:00:00Z", other), r(uuid(2), "2026-11-27T12:00:00Z"), r(uuid(1), "2026-11-26T12:00:00Z")];
const texts: Record<string, string> = {
  [uuid(1)]: "# 2026-11-28\n\nline a\nline b\n",
  [uuid(2)]: "# 2026-11-28\n\nline a\nline b\nline c\n",
  [uuid(3)]: "# 2026-11-28\n\nline a\nline B\nline c\n",
};

function history(args: Record<string, unknown>, routes: Record<string, Route> = {}) {
  return callTool(
    {
      ...workspaceRoutes,
      "/api/documents.info": () => document({ text: "line a\nline B\nline c\nline d", revision: 30 }),
      "/api/revisions.list": (body: { limit: number; offset: number }) => revisions.slice(body.offset, body.offset + body.limit),
      "/api/revisions.info": (body: { id: string }) => {
        const found = revisions.find((revision) => revision.id === body.id);
        return found ? { ...found, text: texts[found.id] } : jsonResponse(404, { error: "not_found", message: "Not found" });
      },
      ...routes,
    },
    "read_history",
    args,
  );
}

describe("read_history definition", () => {
  it("is a read-only tool that requires only the document", async () => {
    const tool = await toolDefinition("read_history");
    expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(["document", "limit", "since", "until"]);
    expect(tool.inputSchema.required).toEqual(["document"]);
    expect(JSON.stringify(tool).length).toBeLessThan(2000);
  });
});

describe("revisionBody", () => {
  it("removes the title heading and the blank line after it", () => {
    expect(revisionBody({ title: "T", text: "# T\n\nbody\n" })).toBe("body\n");
    expect(revisionBody({ title: "T", text: "# T\nbody" })).toBe("body");
  });

  it("keeps a first heading that is not the title, and handles no text", () => {
    expect(revisionBody({ title: "T", text: "# Other\n\nbody" })).toBe("# Other\n\nbody");
    expect(revisionBody({ title: "T", text: undefined })).toBe("");
  });
});

describe("read_history list", () => {
  it("lists the revisions newest first with time and author", async () => {
    const result = await history({ document: "cOEBRahSNV" });
    expect(result.isError).toBe(false);
    expect(result.text).toBe(
      [
        "[cOEBRahSNV] 2026-11-28 | current rev 30",
        "3 revisions, newest first. Give one id as since to see what changed after it.",
        `${uuid(3)} | 2026-11-28 12:00 UTC | Other User`,
        `${uuid(2)} | 2026-11-27 12:00 UTC | Test User`,
        `${uuid(1)} | 2026-11-26 12:00 UTC | Test User`,
      ].join("\n"),
    );
    expect(result.calls.find((call) => call.url.endsWith("/api/revisions.list"))!.body).toEqual({ documentId: ids.day, limit: 20, offset: 0 });
  });

  it("says that more may exist when the list is full, and shows a revision name", async () => {
    const result = await history({ document: "cOEBRahSNV", limit: 1 }, { "/api/revisions.list": () => [{ ...revisions[0]!, name: "Release" }] });
    expect(result.text.split("\n")[1]).toBe("1 revision, newest first: more may exist, raise limit to see them. Give one id as since to see what changed after it.");
    expect(result.text.split("\n")[2]).toBe(`${uuid(3)} | 2026-11-28 12:00 UTC | Other User | named "Release"`);
  });

  it("says so when there are no revisions", async () => {
    expect((await history({ document: "cOEBRahSNV" }, { "/api/revisions.list": () => [] })).text).toBe("[cOEBRahSNV] 2026-11-28 | current rev 30\nNo saved revisions.");
  });
});

describe("read_history diff", () => {
  it("shows the changes from a revision to the current document, with the authors in between", async () => {
    const result = await history({ document: "cOEBRahSNV", since: uuid(1) });
    expect(result.text).toBe(
      [
        "[cOEBRahSNV] 2026-11-28",
        `Changes from revision ${uuid(1)} (2026-11-26 12:00 UTC) to the current document (rev 30).`,
        "2 revisions in between, by: Other User, Test User.",
        'Unified diff. "-" lines were removed, "+" lines were added, other lines are unchanged context. In "@@ -a,b +c,d @@", c is the line number in the newer text.',
        "---",
        "@@ -1,2 +1,4 @@",
        " line a",
        "-line b",
        "+line B",
        "+line c",
        "+line d",
      ].join("\n"),
    );
  });

  it("starts at the state of a date", async () => {
    const result = await history({ document: "cOEBRahSNV", since: "2026-11-27T13:00:00+00:00" });
    expect(result.text).toContain(`Changes from revision ${uuid(2)} (2026-11-27 12:00 UTC)`);
    expect(result.text).toContain("1 revision in between, by: Other User.");
  });

  it("starts at the last edit of the user", async () => {
    const result = await history({ document: "cOEBRahSNV", since: "my_last_edit" });
    expect(result.text).toContain(`Changes from revision ${uuid(2)}`);
  });

  it("ends at a given revision", async () => {
    const result = await history({ document: "cOEBRahSNV", since: uuid(1), until: uuid(2) });
    expect(result.text).toContain(`to revision ${uuid(2)}.`);
    expect(result.text).toContain("1 revision in between, by: Test User.");
    expect(result.text.split("---\n")[1]).toBe(["@@ -1,2 +1,3 @@", " line a", " line b", "+line c"].join("\n"));
  });

  it("reports a title change and no text change", async () => {
    const result = await history(
      { document: "cOEBRahSNV", since: uuid(3) },
      { "/api/documents.info": () => document({ title: "Renamed", text: "line a\nline B\nline c\n" }) },
    );
    expect(result.text).toContain('Title changed from "2026-11-28" to "Renamed".');
    expect(result.text).toContain("No saved revision in between: only changes that are not saved as a revision yet.");
    expect(result.text.endsWith("The text did not change.")).toBe(true);
  });

  it.each([
    [{ since: "yesterday" }, /since "yesterday" is not valid/],
    [{ since: uuid(9) }, /is not one of the last 3 revisions.*without since/],
    [{ since: "2020-01-01" }, /No saved revision is older than 2020-01-01/],
    [{ since: uuid(2), until: uuid(1) }, /is not newer than the start revision/],
    [{ since: uuid(1), until: "latest" }, /until "latest" is not a revision id/],
    [{ until: uuid(1) }, /until needs since/],
    [{ since: uuid(1), limit: 5 }, /limit applies to the list of revisions/],
  ])("explains %j", async (args, message) => {
    const result = await history({ document: "cOEBRahSNV", ...args });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(message);
  });

  it("explains a user without an edit", async () => {
    const result = await history({ document: "cOEBRahSNV", since: "my_last_edit" }, { "/api/revisions.list": () => [revisions[0]!] });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/The user has no saved revision/);
  });

  it("rejects bad combinations before any API call", async () => {
    for (const args of [{ until: uuid(1) }, { since: uuid(1), limit: 5 }]) {
      expect((await history({ document: "cOEBRahSNV", ...args })).calls).toHaveLength(0);
    }
  });

  it("stops a long diff and says so", async () => {
    const long = Array.from({ length: 3000 }, (_, i) => `new line ${i} ${"x".repeat(20)}`).join("\n");
    const result = await history({ document: "cOEBRahSNV", since: uuid(1) }, { "/api/documents.info": () => document({ text: long }) });
    expect(result.text).toMatch(/\(The diff stops here: it has \d+ characters\. Give a later since to see less\.\)$/);
    expect(result.text.length).toBeLessThan(32_000);
  });
});
