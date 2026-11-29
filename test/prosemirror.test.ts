import { describe, expect, it } from "vitest";
import { prosemirrorToText } from "../src/outline/prosemirror.js";

const p = (...content: object[]) => ({ type: "paragraph", content });
const t = (text: string, marks: object[] = []) => ({ type: "text", text, marks });

describe("prosemirrorToText", () => {
  it("returns an empty string for no document", () => {
    expect(prosemirrorToText(undefined)).toBe("");
    expect(prosemirrorToText(null)).toBe("");
    expect(prosemirrorToText({ type: "doc", content: [] })).toBe("");
  });

  it("joins paragraphs with newlines and drops marks", () => {
    expect(prosemirrorToText({ type: "doc", content: [p(t("Hello "), t("world", [{ type: "strong" }])), p(t("second"))] })).toBe("Hello world\nsecond");
  });

  it("writes mentions, emoji, hard breaks and images as text", () => {
    const doc = {
      type: "doc",
      content: [
        p(
          { type: "mention", attrs: { label: "Kuan-Ting Wu", modelId: "x" } },
          t(" see "),
          { type: "emoji", attrs: { "data-name": "smile" } },
          { type: "br" },
          t("next line "),
          { type: "image", attrs: { src: "/api/attachments.redirect?id=x" } },
        ),
      ],
    };
    expect(prosemirrorToText(doc)).toBe("@Kuan-Ting Wu see :smile:\nnext line (image)");
  });

  it("writes lists with marks and nesting", () => {
    const item = (text: string, ...nested: object[]) => ({ type: "list_item", content: [p(t(text)), ...nested] });
    const doc = {
      type: "doc",
      content: [
        { type: "bullet_list", content: [item("a", { type: "ordered_list", content: [item("one"), item("two")] }), item("b")] },
        { type: "checkbox_list", content: [{ type: "checkbox_item", attrs: { checked: true }, content: [p(t("done"))] }, { type: "checkbox_item", attrs: { checked: false }, content: [p(t("todo"))] }] },
      ],
    };
    expect(prosemirrorToText(doc)).toBe(["- a", "  1. one", "  2. two", "- b", "[x] done", "[ ] todo"].join("\n"));
  });

  it("keeps code blocks line by line, and skips empty paragraphs", () => {
    const doc = { type: "doc", content: [p(), { type: "code_block", content: [t("x = 1\ny = 2")] }, { type: "blockquote", content: [p(t("quoted"))] }] };
    expect(prosemirrorToText(doc)).toBe("x = 1\ny = 2\nquoted");
  });

  it("reads unknown nodes through their content", () => {
    expect(prosemirrorToText({ type: "doc", content: [{ type: "notice", content: [p(t("inside"))] }] })).toBe("inside");
  });
});
