/** One line of a line diff. */
export interface DiffLine {
  kind: "same" | "removed" | "added";
  text: string;
  /** 1-based line number in the old text, for "same" and "removed". */
  oldLine?: number;
  /** 1-based line number in the new text, for "same" and "added". */
  newLine?: number;
}

/**
 * Computes a shortest line diff with the algorithm of Myers (1986), in O((N+M)·D) time.
 * Returns undefined when the number of differences D is larger than `maxEdits`, so that a very
 * different pair of texts does not use too much time or memory.
 */
export function diffLines(oldLines: string[], newLines: string[], maxEdits = 2000): DiffLine[] | undefined {
  // Common start and end are cheap to remove first, and usually most of a document.
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start++;
  }
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const a = oldLines.slice(start, oldEnd);
  const b = newLines.slice(start, newEnd);
  const n = a.length;
  const m = b.length;
  // D is at most n + m, and at least |n - m|.
  const limit = Math.min(n + m, maxEdits);
  if (Math.abs(n - m) > limit) {
    return undefined;
  }

  // v[k] is the furthest x on diagonal k. k stays within [-limit, limit], so the memory depends on
  // the edit limit and not on the length of the texts. The trace keeps, for each step d, the part
  // [-d, d] of v before the step: in total about limit² values.
  const offset = limit + 1;
  const v = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  let found = n + m === 0;
  for (let d = 0; d <= limit && !found; d++) {
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
  }
  if (!found) {
    return undefined;
  }

  // Walk back through the trace to collect the edit script.
  const middle: DiffLine[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0 && (x > 0 || y > 0); d--) {
    const before = trace[d]!;
    const at = (k: number) => before[k + d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      middle.push({ kind: "same", text: a[x]! });
    }
    if (x === prevX) {
      y--;
      middle.push({ kind: "added", text: b[y]! });
    } else {
      x--;
      middle.push({ kind: "removed", text: a[x]! });
    }
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    middle.push({ kind: "same", text: a[x]! });
  }
  middle.reverse();

  const lines: DiffLine[] = [
    ...oldLines.slice(0, start).map((text): DiffLine => ({ kind: "same", text })),
    ...middle,
    ...oldLines.slice(oldEnd).map((text): DiffLine => ({ kind: "same", text })),
  ];
  let oldLine = 0;
  let newLine = 0;
  for (const line of lines) {
    if (line.kind !== "added") {
      line.oldLine = ++oldLine;
    }
    if (line.kind !== "removed") {
      line.newLine = ++newLine;
    }
  }
  return lines;
}

/**
 * A diff that is valid but not always the shortest: the common start and end are kept, and everything
 * between them is removed and added. Use it when diffLines gives up. For a pure insertion or deletion
 * it is the shortest diff.
 */
export function blockDiff(oldLines: string[], newLines: string[]): DiffLine[] {
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start++;
  }
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const lines: DiffLine[] = [
    ...oldLines.slice(0, start).map((text, i): DiffLine => ({ kind: "same", text, oldLine: i + 1, newLine: i + 1 })),
    ...oldLines.slice(start, oldEnd).map((text, i): DiffLine => ({ kind: "removed", text, oldLine: start + i + 1 })),
    ...newLines.slice(start, newEnd).map((text, i): DiffLine => ({ kind: "added", text, newLine: start + i + 1 })),
    ...oldLines.slice(oldEnd).map((text, i): DiffLine => ({ kind: "same", text, oldLine: oldEnd + i + 1, newLine: newEnd + i + 1 })),
  ];
  return lines;
}

/**
 * Formats a diff in the unified format with `context` unchanged lines around each change.
 * Hunk headers give line numbers as "@@ -old,count +new,count @@".
 * @returns an empty string when nothing changed.
 */
export function unifiedDiff(lines: DiffLine[], context = 2): string {
  const changed = lines.map((line, index) => (line.kind === "same" ? -1 : index)).filter((index) => index >= 0);
  if (changed.length === 0) {
    return "";
  }
  // Group changes whose context overlaps into one hunk.
  const hunks: Array<[number, number]> = [];
  for (const index of changed) {
    const from = Math.max(0, index - context);
    const to = Math.min(lines.length - 1, index + context);
    const last = hunks.at(-1);
    if (last && from <= last[1] + 1) {
      last[1] = Math.max(last[1], to);
    } else {
      hunks.push([from, to]);
    }
  }
  const out: string[] = [];
  for (const [from, to] of hunks) {
    const slice = lines.slice(from, to + 1);
    const oldLines = slice.filter((line) => line.kind !== "added");
    const newLines = slice.filter((line) => line.kind !== "removed");
    // For an empty side, the unified format names the line before the hunk.
    const oldStart = oldLines[0]?.oldLine ?? (lines.slice(0, from).filter((line) => line.kind !== "added").length);
    const newStart = newLines[0]?.newLine ?? (lines.slice(0, from).filter((line) => line.kind !== "removed").length);
    out.push(`@@ -${oldStart},${oldLines.length} +${newStart},${newLines.length} @@`);
    for (const line of slice) {
      out.push(`${line.kind === "same" ? " " : line.kind === "removed" ? "-" : "+"}${line.text}`);
    }
  }
  return out.join("\n");
}
