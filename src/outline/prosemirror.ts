/** A node of a ProseMirror document, as Outline stores comments. */
export interface ProsemirrorNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: ProsemirrorNode[];
}

const BLOCKS = new Set(["paragraph", "heading", "blockquote", "code_block", "code_fence", "list_item", "checkbox_item", "table_row", "hr"]);

function inline(node: ProsemirrorNode): string {
  switch (node.type) {
    case "text":
      return node.text ?? "";
    case "mention": {
      const label = typeof node.attrs?.label === "string" ? node.attrs.label : "";
      return label.startsWith("@") ? label : `@${label}`;
    }
    case "emoji":
      return typeof node.attrs?.["data-name"] === "string" ? `:${node.attrs["data-name"]}:` : "";
    case "br":
    case "hard_break":
      return "\n";
    case "image":
      return "(image)";
    default:
      return (node.content ?? []).map(inline).join("");
  }
}

function blocks(node: ProsemirrorNode, prefix: string, out: string[]): void {
  const children = node.content ?? [];
  switch (node.type) {
    case "bullet_list":
    case "ordered_list":
    case "checkbox_list":
      children.forEach((item, index) => {
        const mark = node.type === "ordered_list" ? `${index + 1}. ` : node.type === "checkbox_list" ? (item.attrs?.checked ? "[x] " : "[ ] ") : "- ";
        const before = out.length;
        blocks(item, `${prefix}  `, out);
        if (out.length > before) {
          out[before] = `${prefix}${mark}${out[before]!.slice(prefix.length + 2)}`;
        }
      });
      return;
    case "doc":
    case "list_item":
    case "checkbox_item":
    case "blockquote":
    case "table":
    case "table_row":
      for (const child of children) {
        if (BLOCKS.has(child.type ?? "") || child.type?.endsWith("_list") || child.type === "table") {
          blocks(child, prefix, out);
        } else {
          const text = inline(child);
          if (text.trim() !== "") {
            out.push(`${prefix}${text}`);
          }
        }
      }
      return;
    default: {
      const text = inline(node);
      if (text.trim() !== "") {
        out.push(...text.split("\n").map((line) => `${prefix}${line}`));
      }
    }
  }
}

/**
 * Converts a ProseMirror document into plain text, one line per block.
 * Formatting marks (bold, links) are dropped: the result is for reading, not for writing back.
 */
export function prosemirrorToText(doc: ProsemirrorNode | null | undefined): string {
  if (!doc) {
    return "";
  }
  const out: string[] = [];
  blocks(doc, "", out);
  return out.join("\n");
}
