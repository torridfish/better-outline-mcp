import type { ProsemirrorMark, ProsemirrorNode } from "./prosemirror.js";

const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** Escapes characters that markdown would read as formatting at the start or inside text. */
function escapeText(text: string): string {
  return text.replace(/([\\`*_[\]])/g, "\\$1");
}

function wrapMarks(text: string, marks: ProsemirrorMark[] = []): string {
  let out = text;
  const types = new Set(marks.map((mark) => mark.type));
  if (types.has("code_inline")) {
    // Code text is not escaped. Use a longer fence when the code contains backticks.
    const fence = text.includes("`") ? "``" : "`";
    out = `${fence}${text}${fence}`;
  } else {
    out = escapeText(text);
    if (types.has("strong")) out = `**${out}**`;
    if (types.has("em")) out = `*${out}*`;
    if (types.has("strikethrough")) out = `~~${out}~~`;
    if (types.has("highlight") || types.has("mark")) out = `==${out}==`;
  }
  const link = marks.find((mark) => mark.type === "link");
  const href = str(link?.attrs?.href);
  return href ? `[${out}](${href})` : out;
}

function inline(nodes: ProsemirrorNode[] = []): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
          return wrapMarks(node.text ?? "", node.marks);
        case "br":
        case "hard_break":
          return "\\\n";
        case "image":
          return `![${str(node.attrs?.alt)}](${str(node.attrs?.src)})`;
        case "emoji":
          return str(node.attrs?.["data-name"]) ? `:${str(node.attrs?.["data-name"])}:` : "";
        case "mention": {
          const label = str(node.attrs?.label);
          const type = str(node.attrs?.type) || "user";
          const id = str(node.attrs?.modelId);
          return label ? `@[${label}](mention://${type}/${id})` : "";
        }
        case "math_inline":
          return `$${inline(node.content)}$`;
        default:
          return inline(node.content);
      }
    })
    .join("");
}

function indent(text: string, prefix: string, first: string): string {
  return text
    .split("\n")
    .map((line, index) => (index === 0 ? first : line === "" ? "" : prefix) + line)
    .join("\n");
}

function block(node: ProsemirrorNode): string {
  const children = node.content ?? [];
  switch (node.type) {
    case "doc":
      return children.map(block).filter((part) => part !== "").join("\n\n");
    case "paragraph":
      return inline(children);
    case "heading": {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level) || 1));
      return `${"#".repeat(level)} ${inline(children)}`;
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
      const fence = code.includes("```") ? "````" : "```";
      return `${fence}${str(node.attrs?.language)}\n${code}\n${fence}`;
    }
    case "math_block":
      return `$$\n${children.map((child) => child.text ?? "").join("")}\n$$`;
    case "hr":
    case "horizontal_rule":
      return "---";
    case "bullet_list":
    case "ordered_list":
    case "checkbox_list": {
      const start = node.type === "ordered_list" && typeof node.attrs?.order === "number" ? node.attrs.order : 1;
      return children
        .map((item, index) => {
          const marker = node.type === "ordered_list" ? `${start + index}. ` : node.type === "checkbox_list" ? `- [${item.attrs?.checked ? "x" : " "}] ` : "- ";
          const body = (item.content ?? []).map(block).join("\n");
          return indent(body, " ".repeat(marker.length), marker);
        })
        .join("\n");
    }
    case "table": {
      const rows = children.map((row) => (row.content ?? []).map((cell) => (cell.content ?? []).map(block).join(" ").replace(/\|/g, "\\|").replace(/\n/g, " ")));
      if (rows.length === 0) {
        return "";
      }
      const width = Math.max(...rows.map((row) => row.length));
      const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, index) => cells[index] ?? "").join(" | ")} |`;
      return [line(rows[0]!), `|${" --- |".repeat(width)}`, ...rows.slice(1).map(line)].join("\n");
    }
    case "notice":
    case "container_notice": {
      const style = str(node.attrs?.style) || "info";
      return `:::${style}\n${children.map(block).join("\n\n")}\n:::`;
    }
    case "image":
      return inline([node]);
    case "embed":
    case "attachment": {
      const href = str(node.attrs?.href);
      const title = str(node.attrs?.title) || href;
      return href ? `[${title}](${href})` : "";
    }
    default:
      // An unknown block: its blocks, or its inline content.
      return children.length > 0 && children.every((child) => child.type === "text" || child.text !== undefined) ? inline(children) : children.map(block).join("\n\n");
  }
}

/**
 * Converts a ProseMirror document, as Outline stores templates, into markdown.
 * It covers the common nodes and marks; the result is for reading and for use as the text of a new document.
 */
export function prosemirrorToMarkdown(doc: ProsemirrorNode | null | undefined): string {
  return doc ? block(doc) : "";
}
