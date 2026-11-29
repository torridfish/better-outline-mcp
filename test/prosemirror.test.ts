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
    expect(prosemirrorToText({ type: "doc", content: [p(t("x", [{ type: "code_inline" }]))] })).toBe("x");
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

  it("keeps link targets, and does not repeat a pasted URL", () => {
    const link = (href: string) => [{ type: "link", attrs: { href } }];
    const doc = { type: "doc", content: [p(t("See "), t("this PR", link("https://github.com/o/r/pull/42")), t(" and "), t("https://x.example/a", link("https://x.example/a")))] };
    expect(prosemirrorToText(doc)).toBe("See [this PR](https://github.com/o/r/pull/42) and https://x.example/a");
  });

  it("writes each kind of mention", () => {
    const m = (attrs: object) => ({ type: "mention", attrs });
    const doc = {
      type: "doc",
      content: [
        p(m({ type: "user", label: "Alice" }), t(" "), m({ type: "group", label: "@Team" }), t(" "), m({ type: "user", label: "" })),
        p(m({ type: "document", label: "Design Doc", modelId: "d-1" }), t(" "), m({ type: "collection", label: "Eng", modelId: "c-1" }), t(" "), m({ type: "document", label: "NoId" })),
        p(m({ type: "date", label: "", modelId: "2026-12-01" }), t(" "), m({ type: "date", label: "Dec 1", modelId: "2026-12-01" })),
        p(m({ type: "issue", label: "Bug #1", href: "https://github.com/o/r/issues/1" }), t(" "), m({ type: "url", label: "", href: "https://x.example" })),
      ],
    };
    expect(prosemirrorToText(doc)).toBe(
      ["@Alice @Team ", "Design Doc (document d-1) Eng (collection c-1) NoId", "2026-12-01 Dec 1", "[Bug #1](https://github.com/o/r/issues/1) https://x.example"].join("\n"),
    );
  });

  it("writes an image with its alt text, apart from the text around it", () => {
    const doc = { type: "doc", content: [p(t("before"), { type: "image", attrs: { alt: "chart" } }, t("after")), p({ type: "image", attrs: {} }, t(" x"))] };
    expect(prosemirrorToText(doc)).toBe("before (image: chart) after\n(image) x");
  });

  it("starts an ordered list at its order", () => {
    const doc = { type: "doc", content: [{ type: "ordered_list", attrs: { order: 3 }, content: [{ type: "list_item", content: [p(t("third"))] }, { type: "list_item", content: [p(t("fourth"))] }] }] };
    expect(prosemirrorToText(doc)).toBe("3. third\n4. fourth");
  });

  it("keeps line breaks of blocks inside an unknown container, and of hard breaks", () => {
    const doc = { type: "doc", content: [{ type: "notice", content: [p(t("first")), p(t("second"), { type: "br" }, t("third"))] }] };
    expect(prosemirrorToText(doc)).toBe("first\nsecond\nthird");
  });

  it("writes table rows with cells apart", () => {
    const cell = (text: string) => ({ type: "td", content: [p(t(text))] });
    const doc = { type: "doc", content: [{ type: "table", content: [{ type: "table_row", content: [cell("a"), cell("b")] }] }] };
    expect(prosemirrorToText(doc)).toBe("a | b");
  });

  it("reads unknown nodes through their content", () => {
    expect(prosemirrorToText({ type: "doc", content: [{ type: "notice", content: [p(t("inside"))] }] })).toBe("inside");
  });
});
