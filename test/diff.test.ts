import { describe, expect, it } from "vitest";
import { blockDiff, diffLines, unifiedDiff, type DiffLine } from "../src/outline/diff.js";

const sides = (lines: DiffLine[]) => ({
  old: lines.filter((line) => line.kind !== "added").map((line) => line.text),
  new: lines.filter((line) => line.kind !== "removed").map((line) => line.text),
});

function lcsLength(a: string[], b: string[]): number {
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i]![j] = a[i - 1] === b[j - 1] ? dp[i - 1]![j - 1]! + 1 : Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
    }
  }
  return dp[a.length]![b.length]!;
}

describe("diffLines", () => {
  it("rebuilds both texts and keeps the longest common subsequence, on random inputs", () => {
    let seed = 42;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const text = (length: number) => Array.from({ length }, () => "abcd"[Math.floor(random() * 4)]!);
    for (let run = 0; run < 2000; run++) {
      const a = text(Math.floor(random() * 15));
      const b = text(Math.floor(random() * 15));
      const lines = diffLines(a, b)!;
      expect(sides(lines)).toEqual({ old: a, new: b });
      expect(lines.filter((line) => line.kind === "same")).toHaveLength(lcsLength(a, b));
    }
  });

  it("numbers the lines of both sides", () => {
    expect(diffLines(["a", "b"], ["a", "c", "b"])).toEqual([
      { kind: "same", text: "a", oldLine: 1, newLine: 1 },
      { kind: "added", text: "c", newLine: 2 },
      { kind: "same", text: "b", oldLine: 2, newLine: 3 },
    ]);
  });

  it("handles empty texts", () => {
    expect(diffLines([], [])).toEqual([]);
    expect(diffLines([], ["a"])).toEqual([{ kind: "added", text: "a", newLine: 1 }]);
    expect(diffLines(["a"], [])).toEqual([{ kind: "removed", text: "a", oldLine: 1 }]);
  });

  it("gives up on texts with more differences than the limit", () => {
    const a = Array.from({ length: 300 }, (_, i) => `a${i}`);
    const b = Array.from({ length: 300 }, (_, i) => `b${i}`);
    expect(diffLines(a, b, 100)).toBeUndefined();
    expect(diffLines(a, b, 600)).toBeDefined();
  });

  it("gives up quickly and with little memory on long texts that differ at both ends", () => {
    const a = Array.from({ length: 50_000 }, (_, i) => `a${i}`);
    const b = Array.from({ length: 50_000 }, (_, i) => `b${i}`);
    const started = Date.now();
    expect(diffLines(a, b)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("finds a diff with exactly as many edits as the limit, and not one more", () => {
    expect(diffLines(["a", "b"], ["c", "d"], 4)).toBeDefined();
    expect(diffLines(["a", "b"], ["c", "d"], 3)).toBeUndefined();
    expect(diffLines(["a"], ["a", "b", "c"], 1)).toBeUndefined();
  });

  it("is fast for a long text with a small change", () => {
    const a = Array.from({ length: 50_000 }, (_, i) => `line ${i}`);
    const b = [...a];
    b[25_000] = "changed";
    const started = Date.now();
    const lines = diffLines(a, b)!;
    expect(Date.now() - started).toBeLessThan(500);
    expect(lines.filter((line) => line.kind !== "same")).toHaveLength(2);
  });
});

describe("unifiedDiff", () => {
  it("returns an empty string when nothing changed", () => {
    expect(unifiedDiff(diffLines(["a"], ["a"])!)).toBe("");
  });

  it("writes hunks with two lines of context and merges close changes", () => {
    const old = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"];
    const changed = ["1", "2", "X", "4", "5", "6", "7", "8", "9", "10", "11"];
    expect(unifiedDiff(diffLines(old, changed)!)).toBe(["@@ -1,5 +1,5 @@", " 1", " 2", "-3", "+X", " 4", " 5", "@@ -9,2 +9,3 @@", " 9", " 10", "+11"].join("\n"));
    expect(unifiedDiff(diffLines(["a", "b", "c", "d"], ["A", "b", "c", "D"])!)).toBe(["@@ -1,4 +1,4 @@", "-a", "+A", " b", " c", "-d", "+D"].join("\n"));
  });

  it("names the line before a hunk for an empty side", () => {
    expect(unifiedDiff(diffLines([], ["a", "b"])!)).toBe(["@@ -0,0 +1,2 @@", "+a", "+b"].join("\n"));
    expect(unifiedDiff(diffLines(["a", "b"], ["a"])!, 0)).toBe(["@@ -2,1 +1,0 @@", "-b"].join("\n"));
    expect(unifiedDiff(diffLines(["a", "b"], [])!)).toBe(["@@ -1,2 +0,0 @@", "-a", "-b"].join("\n"));
    expect(unifiedDiff(diffLines(["a", "c"], ["a", "b", "c"])!, 0)).toBe(["@@ -1,0 +2,1 @@", "+b"].join("\n"));
  });
});

describe("blockDiff", () => {
  it("keeps the common start and end and replaces the middle", () => {
    const lines = blockDiff(["a", "b", "c", "z"], ["a", "x", "y", "z"]);
    expect(lines.map((line) => `${line.kind[0]}${line.text}${line.oldLine ?? "-"}${line.newLine ?? "-"}`)).toEqual(["sa11", "rb2-", "rc3-", "ax-2", "ay-3", "sz44"]);
    expect(unifiedDiff(lines, 0)).toBe(["@@ -2,2 +2,2 @@", "-b", "-c", "+x", "+y"].join("\n"));
  });

  it("is the shortest diff for a pure insertion", () => {
    const old = ["a", "b"];
    const added = ["a", ...Array.from({ length: 3000 }, (_, i) => `n${i}`), "b"];
    expect(blockDiff(old, added).filter((line) => line.kind !== "same")).toHaveLength(3000);
  });
});
