import { describe, expect, it } from "vitest";
import { revisionBody, type OutlineRevision } from "../../src/tools/read-history.js";
import { OUTPUT_UNITS, textCost } from "../../src/tools/format.js";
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
      // The document was last changed at the time of the newest revision: no unsaved changes.
      "/api/documents.info": () => document({ text: "line a\nline B\nline c\nline d", revision: 30, updatedAt: "2026-11-28T12:00:00Z" }),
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

  it("removes a title heading that starts with the emoji icon", () => {
    expect(revisionBody({ title: "guitar", icon: "🎸", text: "# 🎸 guitar\n\nbody" })).toBe("body");
    expect(revisionBody({ title: "", text: "#\n\nbody" })).toBe("body");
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
    expect(result.calls.find((call) => call.url.endsWith("/api/revisions.list"))!.body).toEqual({ documentId: ids.day, sort: "createdAt", direction: "DESC", limit: 20, offset: 0 });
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
      { "/api/documents.info": () => document({ title: "Renamed", text: "line a\nline B\nline c\n", updatedAt: "2026-11-28T12:00:00Z" }) },
    );
    expect(result.text).toBe(
      [
        "[cOEBRahSNV] Renamed",
        `Changes from revision ${uuid(3)} (2026-11-28 12:00 UTC) to the current document (rev 24).`,
        'Title changed from "2026-11-28" to "Renamed".',
        "The text did not change.",
      ].join("\n"),
    );
  });

  it("names changes that are newer than the newest revision, and their author", async () => {
    const result = await history(
      { document: "cOEBRahSNV", since: uuid(3) },
      { "/api/documents.info": () => document({ text: "line a\nline B\nline c\nnew", updatedAt: "2026-11-29T08:00:00Z", updatedBy: { id: ids.other, name: "Other User" } }) },
    );
    expect(result.text.split("\n")[2]).toBe("changes after the newest revision (2026-11-29 08:00 UTC), by: Other User.");
    expect(result.text.endsWith("+new")).toBe(true);
  });

  it("counts the collaborators of a revision as authors", async () => {
    const withCollaborators = revisions.map((revision, index) => (index === 0 ? { ...revision, collaborators: [{ id: "x", name: "Carol" }] } : revision));
    const result = await history({ document: "cOEBRahSNV", since: uuid(1) }, { "/api/revisions.list": (body: { offset: number }) => withCollaborators.slice(body.offset, body.offset + 100) });
    expect(result.text).toContain("2 revisions in between, by: Other User, Carol, Test User.");
  });

  it("reports no change after the last edit when the user made the latest edit, without reading revisions", async () => {
    const result = await history(
      { document: "cOEBRahSNV", since: "my_last_edit" },
      { "/api/documents.info": () => document({ updatedAt: "2026-11-29T08:00:00Z", updatedBy: { id: ids.user, name: "Test User" } }) },
    );
    expect(result.text).toBe("[cOEBRahSNV] 2026-11-28\nThe user made the latest edit of this document (2026-11-29 08:00 UTC), so nothing changed after it.");
    expect(result.calls.filter((call) => call.url.includes("revisions"))).toHaveLength(0);
  });

  it("reports no change after a time that is not before the last change", async () => {
    const result = await history({ document: "cOEBRahSNV", since: "2026-11-28T12:00:00Z" });
    expect(result.text).toBe("[cOEBRahSNV] 2026-11-28\nThe document was last changed at 2026-11-28 12:00 UTC, which is not after 2026-11-28T12:00:00Z: nothing changed after it.");
  });

  it("accepts a bare date", async () => {
    const result = await history({ document: "cOEBRahSNV", since: "2026-11-27" });
    expect(result.text).toContain(`Changes from revision ${uuid(1)}`);
  });

  it.each([
    [{ since: "yesterday" }, /since "yesterday" is not valid/],
    [{ since: uuid(9) }, /is not a revision of this document.*without since/],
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

  it("loads a revision that is older than the listed ones, and checks its document", async () => {
    const old = r(uuid(7), "2026-10-01T00:00:00Z");
    const result = await history(
      { document: "cOEBRahSNV", since: uuid(7) },
      {
        "/api/revisions.info": (body: { id: string }) =>
          body.id === uuid(7) ? { ...old, text: "# 2026-11-28\n\nold\n" } : jsonResponse(404, { error: "not_found", message: "Not found" }),
      },
    );
    expect(result.text).toContain(`Changes from revision ${uuid(7)} (2026-10-01 00:00 UTC)`);
    expect(result.text).toContain("3 revisions in between");

    const foreign = await history({ document: "cOEBRahSNV", since: uuid(7) }, { "/api/revisions.info": () => ({ ...old, documentId: "another" }) });
    expect(foreign.isError).toBe(true);
    expect(foreign.text).toMatch(/is not a revision of this document/);
  });

  it("passes on an error other than 403 or 404 while it loads an older revision", async () => {
    const result = await history({ document: "cOEBRahSNV", since: uuid(7) }, { "/api/revisions.info": () => jsonResponse(500, { error: "x", message: "boom" }) });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/HTTP 500/);
    expect(result.text).not.toMatch(/is not a revision of this document/);
  });

  it("finds the last edit of the user in the collaborators of a revision", async () => {
    const merged = [{ ...revisions[0]!, collaborators: [other, { id: ids.user, name: "Test User" }] }, ...revisions.slice(1)];
    const result = await history({ document: "cOEBRahSNV", since: "my_last_edit" }, { "/api/revisions.list": (body: { offset: number }) => merged.slice(body.offset, body.offset + 100) });
    expect(result.text).toContain(`Changes from revision ${uuid(3)}`);
  });

  it("names an unknown author of unsaved changes", async () => {
    const result = await history({ document: "cOEBRahSNV", since: uuid(3) }, { "/api/documents.info": () => document({ text: "x", updatedAt: "2026-11-29T08:00:00Z", updatedBy: null }) });
    expect(result.text.split("\n")[2]).toBe("changes after the newest revision (2026-11-29 08:00 UTC), by: unknown.");
  });

  it("qualifies the authors when the start is older than the revisions that were read, and accepts an older end", async () => {
    const many = Array.from({ length: 500 }, (_, i) => r(`${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`, new Date(Date.parse("2026-11-28T00:00:00Z") - i * 60_000).toISOString()));
    const start = r(uuid(7), "2026-01-01T00:00:00Z");
    const end = r(uuid(8), "2026-02-01T00:00:00Z");
    const routes = {
      "/api/revisions.list": (body: { offset: number; limit: number }) => many.slice(body.offset, body.offset + body.limit),
      "/api/revisions.info": (body: { id: string }) => (body.id === uuid(7) ? { ...start, text: "old" } : body.id === uuid(8) ? { ...end, text: "older end" } : jsonResponse(404, { error: "not_found" })),
    };
    const toCurrent = await history({ document: "cOEBRahSNV", since: uuid(7) }, routes);
    expect(toCurrent.text).toContain("More than 500 revisions in between: the authors are from the newest 500 only: Test User, Other User.");
    const toEnd = await history({ document: "cOEBRahSNV", since: uuid(7), until: uuid(8) }, routes);
    expect(toEnd.isError, toEnd.text).toBe(false);
    expect(toEnd.text).toContain(`to revision ${uuid(8)}`);
  });

  it("stops reading revisions at the page that has the start", async () => {
    const many = Array.from({ length: 250 }, (_, i) => r(`${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`, new Date(Date.parse("2026-11-28T00:00:00Z") - i * 60_000).toISOString()));
    const result = await history(
      { document: "cOEBRahSNV", since: many[50]!.id },
      { "/api/revisions.list": (body: { offset: number; limit: number }) => many.slice(body.offset, body.offset + body.limit), "/api/revisions.info": (body: { id: string }) => ({ ...many.find((x) => x.id === body.id)!, text: "x" }) },
    );
    expect(result.calls.filter((call) => call.url.endsWith("/api/revisions.list"))).toHaveLength(1);
    expect(result.text).toContain("50 revisions in between");
  });

  it("says that the list holds only the newest 100 at the maximum limit", async () => {
    const hundred = Array.from({ length: 100 }, (_, i) => r(uuid(1).replace("11111111", String(i).padStart(8, "0")), "2026-11-20T00:00:00Z"));
    const result = await history({ document: "cOEBRahSNV", limit: 100 }, { "/api/revisions.list": () => hundred });
    expect(result.text.split("\n")[1]).toBe("100 revisions, newest first: only the newest 100 are listed; give a date as since to compare with an older state. Give one id as since to see what changed after it.");
  });

  it("rejects bad input before any API call", async () => {
    for (const args of [{ until: uuid(1) }, { since: uuid(1), limit: 5 }, { since: "yesterday" }, { since: uuid(1), until: "latest" }]) {
      expect((await history({ document: "cOEBRahSNV", ...args })).calls).toHaveLength(0);
    }
  });

  it("stops a long diff and says so", async () => {
    const long = Array.from({ length: 3000 }, (_, i) => `new line ${i} ${"x".repeat(20)}`).join("\n");
    const result = await history({ document: "cOEBRahSNV", since: uuid(1) }, { "/api/documents.info": () => document({ text: long }) });
    expect(result.text).toContain("The changes are large: the diff shows the whole changed part as removed and added lines.");
    expect(result.text.endsWith("(The diff stops here at the output limit. Give a later since to see less.)")).toBe(true);
    expect(textCost(result.text)).toBeLessThan(OUTPUT_UNITS + 2000);
  });
});
