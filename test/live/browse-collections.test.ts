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
      expect(tree).not.toMatch(/\(\+\d+\)/);
    }

    // Depth 1 shows the top level, and its hidden counts add up to the rest.
    const top = await liveTool("browse_collections", { collection: collectionId, depth: 1 });
    const hidden = [...top.text.matchAll(/\(\+(\d+)\)$/gm)].reduce((sum, match) => sum + Number(match[1]), 0);
    expect(treeIds(top.text).length + hidden).toBe(total);

    // A branch: the first document that has children.
    const withChildren = /^- \[([A-Za-z0-9]+)\] .*\(\+(\d+)\)$/m.exec(top.text);
    if (withChildren) {
      const branch = await liveTool("browse_collections", { document: withChildren[1], depth: 10 });
      expect(branch.isError, branch.text).toBe(false);
      expect(branch.text).toMatch(new RegExp(`^\\[${withChildren[1]}\\] .* \\(in: `));
      expect(treeIds(branch.text)).toHaveLength(Number(withChildren[2]));
    }

    // An id from the tree is accepted by search_documents.
    const search = await liveTool("search_documents", { under: treeIds(tree)[0], limit: 1 });
    expect(search.isError, search.text).toBe(false);
  });

  it("shows the top level of every collection", async () => {
    const result = await liveTool("browse_collections", { depth: 1 });
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toMatch(/^\d+ collections?, top level of each:/);
  });

  it("explains an unknown collection and an unknown document", async () => {
    for (const args of [{ collection: "AAAAAAAAAA" }, { document: "AAAAAAAAAA" }]) {
      const result = await liveTool("browse_collections", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(result.text).toMatch(/did not find|refused access/);
    }
  });
});
