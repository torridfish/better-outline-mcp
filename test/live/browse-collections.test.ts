import { describe, expect, it } from "vitest";
import { liveEnabled } from "./env.js";
import { liveTool, resultIds } from "./tool.js";

const treeIds = (text: string) => [...text.matchAll(/^\s*- \[([A-Za-z0-9]+)\]/gm)].map((match) => match[1]!);

// Read-only. These tests need a workspace with at least one collection that has a published document.
describe.skipIf(!liveEnabled)("browse_collections against a real Outline", () => {
  it("lists collections, then a tree, then a branch, and agrees with search_documents", async () => {
    const list = await liveTool("browse_collections");
    expect(list.isError, list.text).toBe(false);
    expect(list.text).toMatch(/^\d+ collections?:/);
    const collectionIds = resultIds(list.text);
    expect(collectionIds.length).toBeGreaterThan(0);

    // The first collection that has documents.
    let tree = "";
    let collectionId = "";
    for (const id of collectionIds) {
      const result = await liveTool("browse_collections", { collection: id, depth: 10 });
      expect(result.isError, result.text).toBe(false);
      if (treeIds(result.text).length > 0) {
        tree = result.text;
        collectionId = id;
        break;
      }
    }
    expect(tree, "no collection with published documents").not.toBe("");
    expect(tree).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/);

    // The header count is the number of lines when nothing is hidden.
    const total = Number(/^(\d+) published documents?/m.exec(tree)![1]);
    if (!tree.includes("Output stopped")) {
      expect(treeIds(tree)).toHaveLength(total);
      expect(tree).not.toMatch(/\(\+\d+ below\)/);
      expect(tree).toContain("showing all levels");
    }

    // Depth 1 shows the top level, and its hidden counts add up to the rest.
    const top = await liveTool("browse_collections", { collection: collectionId, depth: 1 });
    const hidden = [...top.text.matchAll(/\(\+(\d+) below\)$/gm)].reduce((sum, match) => sum + Number(match[1]), 0);
    expect(treeIds(top.text).length + hidden).toBe(total);

    // An id from the tree is accepted by search_documents.
    const search = await liveTool("search_documents", { under: treeIds(tree)[0], limit: 1 });
    expect(search.isError, search.text).toBe(false);
  });

  it("opens a branch with as many documents as its (+N below) mark says", async () => {
    // Look in every collection for a top-level document that has children.
    const all = await liveTool("browse_collections", { depth: 1 });
    const withChildren = /^ {2}- \[([A-Za-z0-9]+)\] .*\(\+(\d+) below\)$/m.exec(all.text);
    expect(withChildren, "no document with children in this workspace").not.toBeNull();
    const branch = await liveTool("browse_collections", { document: withChildren![1], depth: 10 });
    expect(branch.isError, branch.text).toBe(false);
    expect(branch.text).toMatch(new RegExp(`^\\[${withChildren![1]}\\] .* \\(in: `));
    if (!branch.text.includes("Output stopped")) {
      expect(treeIds(branch.text)).toHaveLength(Number(withChildren![2]));
    }
  });

  it("shows the top level of every collection", async () => {
    const list = resultIds((await liveTool("browse_collections")).text);
    const result = await liveTool("browse_collections", { depth: 1 });
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toMatch(/^\d+ collections?, top 1 level of each:/);
    // Every collection of the list has a block, in the same order.
    expect(resultIds(result.text)).toEqual(list);
    expect(treeIds(result.text).length).toBeGreaterThan(0);
  });

  it("explains a draft, an archived and a deleted document by status", async () => {
    for (const status of ["draft", "archived", "deleted"]) {
      const id = resultIds((await liveTool("search_documents", { status, limit: 1 })).text)[0];
      if (!id) {
        continue;
      }
      const result = await liveTool("browse_collections", { document: id });
      expect(result.isError, `${status}: ${result.text}`).toBe(true);
      expect(result.text).toContain(`status "${status}"`);
    }
  });

  it("explains an unknown collection and an unknown document", async () => {
    for (const args of [{ collection: "AAAAAAAAAA" }, { document: "AAAAAAAAAA" }]) {
      const result = await liveTool("browse_collections", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(result.text).toMatch(/did not find|refused access/);
    }
  });
});
