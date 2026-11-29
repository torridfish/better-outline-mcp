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
export function diffLines(oldLines: string[], newLines: string[], maxEdits = 5000): DiffLine[] | undefined {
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
  const max = n + m;
  if (max > 0 && Math.min(max, maxEdits) < Math.abs(n - m)) {
    return undefined;
  }

  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = max === 0;
  for (let d = 0; d <= max && !found; d++) {
    if (d > maxEdits) {
      return undefined;
    }
    trace.push(v.slice());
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

  // Walk back through the trace to collect the edit script.
  const middle: DiffLine[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0 && (x > 0 || y > 0); d--) {
    const vd = trace[d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && vd[offset + k - 1]! < vd[offset + k + 1]!) ? k + 1 : k - 1;
    const prevX = vd[offset + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      middle.push({ kind: "same", text: a[x]! });
    }
    if (d === 0) {
      break;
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
