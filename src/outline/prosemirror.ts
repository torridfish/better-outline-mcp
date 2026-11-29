/** A mark of a ProseMirror text node, such as a link. */
export interface ProsemirrorMark {
  type?: string;
  attrs?: Record<string, unknown>;
}

/** A node of a ProseMirror document, as Outline stores comments. */
export interface ProsemirrorNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: ProsemirrorMark[];
  content?: ProsemirrorNode[];
}

const INLINE = new Set(["text", "mention", "emoji", "br", "hard_break", "image"]);
const LISTS = new Set(["bullet_list", "ordered_list", "checkbox_list"]);

const str = (value: unknown): string => (typeof value === "string" ? value : "");

function mention(attrs: Record<string, unknown> = {}): string {
  const label = str(attrs.label).trim();
  const href = str(attrs.href).trim();
  const modelId = str(attrs.modelId).trim();
  switch (attrs.type) {
    case "date":
      return label || modelId;
    case "document":
    case "collection":
      return label ? (modelId ? `${label} (${attrs.type} ${modelId})` : label) : modelId;
    case "issue":
    case "pull_request":
    case "project":
    case "url":
      return href ? (label ? `[${label}](${href})` : href) : label;
    default:
      // A user or group.
      return label ? (label.startsWith("@") ? label : `@${label}`) : "";
  }
}

function inline(node: ProsemirrorNode): string {
  switch (node.type) {
    case "text": {
      const text = node.text ?? "";
      const href = str(node.marks?.find((mark) => mark.type === "link")?.attrs?.href).trim();
      // A pasted URL is its own link text: do not write it twice.
      return href && text.trim() !== href ? `[${text}](${href})` : text;
    }
    case "mention":
      return mention(node.attrs);
    case "emoji":
      return str(node.attrs?.["data-name"]) ? `:${str(node.attrs?.["data-name"])}:` : "";
    case "br":
    case "hard_break":
      return "\n";
    case "image": {
      const alt = str(node.attrs?.alt).trim();
      return alt ? `(image: ${alt})` : "(image)";
    }
    default:
      return joinInline(node.content ?? []);
  }
}

/** Joins inline nodes. An image gets a space on each side where the next text would touch it. */
function joinInline(nodes: ProsemirrorNode[]): string {
  let out = "";
  nodes.forEach((node, index) => {
    let piece = inline(node);
    if (node.type === "image") {
      if (out !== "" && !/\s$/.test(out)) {
        piece = ` ${piece}`;
      }
      const next = nodes[index + 1];
      if (next && !/^\s/.test(inline(next))) {
        piece = `${piece} `;
      }
    }
    out += piece;
  });
  return out;
}

const isInline = (node: ProsemirrorNode) => INLINE.has(node.type ?? "") || node.text !== undefined;

function emitText(text: string, prefix: string, out: string[]): void {
  if (text.trim() !== "") {
    out.push(...text.split("\n").map((line) => `${prefix}${line}`));
  }
}

function blocks(node: ProsemirrorNode, prefix: string, out: string[]): void {
  const children = node.content ?? [];
  if (LISTS.has(node.type ?? "")) {
    const start = node.type === "ordered_list" && typeof node.attrs?.order === "number" ? node.attrs.order : 1;
    children.forEach((item, index) => {
      const mark = node.type === "ordered_list" ? `${start + index}. ` : node.type === "checkbox_list" ? (item.attrs?.checked ? "[x] " : "[ ] ") : "- ";
      const before = out.length;
      blocks(item, `${prefix}  `, out);
      if (out.length > before) {
        out[before] = `${prefix}${mark}${out[before]!.slice(prefix.length + 2)}`;
      }
    });
    return;
  }
  if (node.type === "table_row") {
    const cells = children.map((cell) => {
      const lines: string[] = [];
      blocks(cell, "", lines);
      return lines.join(" ");
    });
    emitText(cells.join(" | "), prefix, out);
    return;
  }
  if (isInline(node)) {
    emitText(inline(node), prefix, out);
    return;
  }
  if (children.length > 0 && children.every(isInline)) {
    emitText(joinInline(children), prefix, out);
    return;
  }
  // A container: each child is a block, or a run of inline nodes.
  let run: ProsemirrorNode[] = [];
  const flush = () => {
    if (run.length > 0) {
      emitText(joinInline(run), prefix, out);
      run = [];
    }
  };
  for (const child of children) {
    if (isInline(child)) {
      run.push(child);
    } else {
      flush();
      blocks(child, prefix, out);
    }
  }
  flush();
}

/**
 * Converts a ProseMirror document into plain text, one line per block.
 * Formatting is dropped, except link targets, which are kept as markdown links.
 */
export function prosemirrorToText(doc: ProsemirrorNode | null | undefined): string {
  if (!doc) {
    return "";
  }
  const out: string[] = [];
  blocks(doc, "", out);
  return out.join("\n");
}
