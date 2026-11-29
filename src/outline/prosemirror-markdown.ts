import type { ProsemirrorMark, ProsemirrorNode } from "./prosemirror.js";

/*
 * Converts ProseMirror JSON, as Outline stores templates, into markdown in the form of Outline's own serializer
 * (shared/editor in the Outline source). It is the fallback for when the built-in MCP server cannot give
 * Outline's exact markdown, and it covers the common nodes and marks.
 */

const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** Escapes text like Outline's serializer: only characters that would start formatting. */
function escapeText(text: string, startOfLine: boolean, lineHasLink: boolean): string {
  let out = text.replace(/[`*\\~]/g, "\\$&");
  if (lineHasLink) {
    out = out.replace(/\[/g, "\\[");
  }
  if (startOfLine) {
    out = out.replace(/^[#\-+:]/, "\\$&").replace(/^(\d+)\./, "$1\\.");
  }
  return out;
}

function longestRun(text: string, char: string): number {
  let longest = 0;
  let current = 0;
  for (const c of text) {
    current = c === char ? current + 1 : 0;
    longest = Math.max(longest, current);
  }
  return longest;
}

const MARKS: Array<[string, string]> = [
  ["strong", "**"],
  ["em", "*"],
  ["strikethrough", "~~"],
  ["underline", "__"],
  ["highlight", "=="],
  ["mark", "=="],
  ["placeholder", "!!"],
];

/** Wraps text in emphasis marks. Spaces at the edges stay outside the marks, where markdown needs them. */
function wrap(text: string, marks: ProsemirrorMark[]): string {
  const types = new Set(marks.map((mark) => mark.type));
  const delimiters = MARKS.filter(([type]) => types.has(type)).map(([, delimiter]) => delimiter);
  if (delimiters.length === 0 || text.trim() === "") {
    return text;
  }
  const lead = /^\s*/.exec(text)![0];
  const trail = /\s*$/.exec(text)![0];
  const core = text.slice(lead.length, text.length - trail.length);
  const open = delimiters.join("");
  const close = [...delimiters].reverse().join("");
  return `${lead}${open}${core}${close}${trail}`;
}

interface InlineState {
  lineHasLink: boolean;
  inTable: boolean;
}

function codeSpan(text: string): string {
  const run = longestRun(text, "`");
  const fence = "`".repeat(run + 1);
  const pad = run > 0 || text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

function mention(attrs: Record<string, unknown> = {}): string {
  const type = str(attrs.type) || "user";
  const modelId = str(attrs.modelId);
  const label = str(attrs.label) || (type === "date" ? modelId : "");
  const href = str(attrs.href);
  const card = attrs.display === "card" ? ' "card"' : "";
  switch (type) {
    case "document":
      return `@[${label}](/doc/${modelId}${str(attrs.anchorId) ? `#${str(attrs.anchorId)}` : ""}${card})`;
    case "collection":
      return `@[${label}](/collection/${modelId}${card})`;
    case "issue":
    case "pull_request":
    case "project":
    case "url":
      return href ? `@[${label}](${href}${card})` : label;
    default:
      return label ? `@[${label}](mention://${type}/${modelId})` : "";
  }
}

function inlineNode(node: ProsemirrorNode, state: InlineState, atStart: boolean, isLast: boolean): string {
  switch (node.type) {
    case "text": {
      const marks = node.marks ?? [];
      if (marks.some((mark) => mark.type === "code_inline")) {
        return wrap(codeSpan(node.text ?? ""), marks);
      }
      return wrap(escapeText(node.text ?? "", atStart, state.lineHasLink), marks);
    }
    case "br":
    case "hard_break":
      // A break at the end of a paragraph has no meaning in markdown.
      return isLast ? "" : state.inTable ? "<br>" : "\\\n";
    case "image": {
      const alt = str(node.attrs?.alt).replace(/\n/g, " ").replace(/]/g, "\\]");
      const size = node.attrs?.width || node.attrs?.height ? ` =${node.attrs?.width ?? ""}x${node.attrs?.height ?? ""}` : "";
      const title = `${str(node.attrs?.title)}${size}`.trim();
      return `![${alt}](${str(node.attrs?.src)}${title ? ` "${title}"` : ""})`;
    }
    case "emoji":
      return str(node.attrs?.["data-name"]) ? `:${str(node.attrs?.["data-name"])}:` : "";
    case "mention":
      return mention(node.attrs);
    case "math_inline":
      return `$${(node.content ?? []).map((child) => child.text ?? "").join("")}$`;
    default:
      return inline(node.content ?? [], state);
  }
}

const linkOf = (node: ProsemirrorNode) => node.marks?.find((mark) => mark.type === "link");

function inline(nodes: ProsemirrorNode[], state: InlineState = { lineHasLink: false, inTable: false }): string {
  let out = "";
  for (let index = 0; index < nodes.length; ) {
    const link = linkOf(nodes[index]!);
    if (link) {
      // Consecutive nodes with the same link become one link.
      const href = str(link.attrs?.href);
      let end = index;
      while (end < nodes.length && str(linkOf(nodes[end]!)?.attrs?.href) === href) {
        end++;
      }
      const inner = nodes.slice(index, end).map((node) => ({ ...node, marks: (node.marks ?? []).filter((mark) => mark.type !== "link") }));
      const title = str(link.attrs?.title) ? ` "${str(link.attrs?.title)}"` : "";
      out += `[${inline(inner, state)}](${href}${title})`;
      index = end;
      continue;
    }
    out += inlineNode(nodes[index]!, state, out === "" || out.endsWith("\n"), index === nodes.length - 1);
    index++;
  }
  return out;
}

function paragraph(nodes: ProsemirrorNode[], inTable = false): string {
  const lineHasLink = nodes.some((node) => linkOf(node) !== undefined);
  return inline(nodes, { lineHasLink, inTable });
}

function indent(text: string, prefix: string, first: string): string {
  return text
    .split("\n")
    .map((line, index) => (index === 0 ? first : line === "" ? "" : prefix) + line)
    .join("\n");
}

const isList = (node: ProsemirrorNode | undefined) => ["bullet_list", "ordered_list", "checkbox_list"].includes(node?.type ?? "");

/** The blocks of a list item: a blank line between blocks, except before a nested list. */
function itemBody(item: ProsemirrorNode): string {
  const children = item.content ?? [];
  return children.map((child, index) => (index === 0 ? "" : isList(child) ? "\n" : "\n\n") + block(child)).join("");
}

function toggleHeight(node: ProsemirrorNode): number {
  const inner = (node.content ?? []).map(toggleHeight);
  return (node.type === "container_toggle" ? 1 : 0) + (inner.length > 0 ? Math.max(...inner) : 0);
}

function block(node: ProsemirrorNode): string {
  const children = node.content ?? [];
  switch (node.type) {
    case "doc":
      return children.map(block).filter((part) => part !== "").join("\n\n");
    case "paragraph":
      return paragraph(children);
    case "heading": {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level) || 1));
      return `${"#".repeat(level)} ${paragraph(children)}`;
    }
    case "blockquote":
      return children
        .map(block)
        .join("\n\n")
        .split("\n")
        .map((line) => (line === "" ? ">" : `> ${line}`))
        .join("\n");
    case "code_block":
    case "code_fence": {
      const code = children.map((child) => child.text ?? "").join("");
      const fence = "`".repeat(Math.max(3, longestRun(code, "`") + 1));
      return `${fence}${str(node.attrs?.language)}\n${code}\n${fence}`;
    }
    case "math_block":
      return `$$\n${children.map((child) => child.text ?? "").join("")}\n$$`;
    case "hr":
    case "horizontal_rule":
      return str(node.attrs?.markup) === "***" ? "***" : "---";
    case "bullet_list":
    case "checkbox_list":
      return children
        .map((item) => {
          const box = node.type === "checkbox_list" ? `[${item.attrs?.checked ? "x" : " "}] ` : "";
          return indent(box + itemBody(item), "  ", "- ");
        })
        .join("\n");
    case "ordered_list": {
      const start = typeof node.attrs?.order === "number" ? node.attrs.order : 1;
      const style = str(node.attrs?.listStyle);
      return children
        .map((item, index) => {
          const n = start + index;
          const label = style === "lower-alpha" ? String.fromCharCode(96 + n) : style === "upper-alpha" ? String.fromCharCode(64 + n) : String(n);
          const marker = `${label}. `;
          return indent(itemBody(item), " ".repeat(marker.length), marker);
        })
        .join("\n");
    }
    case "table": {
      const rows = children.map((row) =>
        (row.content ?? []).map((cell) =>
          (cell.content ?? [])
            .map((child) => (child.type === "paragraph" ? paragraph(child.content ?? [], true) : block(child).replace(/\n/g, "<br>")))
            .join("<br>")
            .replace(/\|/g, "\\|"),
        ),
      );
      if (rows.length === 0) {
        return "";
      }
      const width = Math.max(...rows.map((row) => row.length));
      const header = children[0]?.content ?? [];
      const separator = Array.from({ length: width }, (_, index) => {
        const alignment = str(header[index]?.attrs?.alignment);
        return alignment === "center" ? ":---:" : alignment === "right" ? "---:" : alignment === "left" ? ":---" : "---";
      });
      const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, index) => cells[index] ?? "").join(" | ")} |`;
      return [line(rows[0]!), `| ${separator.join(" | ")} |`, ...rows.slice(1).map(line)].join("\n");
    }
    case "notice":
    case "container_notice": {
      const style = str(node.attrs?.style) || "info";
      return `:::${style}\n${children.map(block).join("\n\n")}\n:::`;
    }
    case "container_toggle": {
      const fence = "+".repeat(2 + toggleHeight(node));
      return `${fence}\n${children.map(block).join("\n\n")}\n${fence}`;
    }
    case "image":
      return inlineNode(node, { lineHasLink: false, inTable: false }, true, false);
    case "attachment": {
      const title = str(node.attrs?.title);
      const size = node.attrs?.size ?? 0;
      return `[${title} ${size}](${str(node.attrs?.href)})`;
    }
    case "video": {
      const size = `${node.attrs?.width ?? ""}x${node.attrs?.height ?? ""}`;
      return `[${str(node.attrs?.title)} ${size}](${str(node.attrs?.src)})`;
    }
    case "embed": {
      const href = str(node.attrs?.href).replace(/_/g, "%5F");
      return href ? `[${href}](${href})` : "";
    }
    default:
      // An unknown block: its blocks, or its inline content.
      return children.length > 0 && children.every((child) => child.text !== undefined || child.type === "text") ? paragraph(children) : children.map(block).join("\n\n");
  }
}

/** Converts a ProseMirror document into markdown in the form of Outline's serializer. */
export function prosemirrorToMarkdown(doc: ProsemirrorNode | null | undefined): string {
  return doc ? block(doc) : "";
}
