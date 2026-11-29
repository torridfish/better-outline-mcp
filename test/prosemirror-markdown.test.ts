import { describe, expect, it } from "vitest";
import { prosemirrorToMarkdown } from "../src/outline/prosemirror-markdown.js";

const t = (text: string, marks: object[] = []) => ({ type: "text", text, marks });
const p = (...content: object[]) => ({ type: "paragraph", content });
const doc = (...content: object[]) => ({ type: "doc", content });

describe("prosemirrorToMarkdown", () => {
  it("returns an empty string for no document", () => {
    expect(prosemirrorToMarkdown(null)).toBe("");
    expect(prosemirrorToMarkdown(doc())).toBe("");
  });

  it("writes headings, paragraphs and inline marks", () => {
    const md = prosemirrorToMarkdown(
      doc(
        { type: "heading", attrs: { level: 2 }, content: [t("Goals")] },
        p(t("bold", [{ type: "strong" }]), t(" "), t("it", [{ type: "em" }]), t(" "), t("a*b", [{ type: "code_inline" }]), t(" "), t("link", [{ type: "link", attrs: { href: "https://x.example" } }])),
        p(t("a_b [c]"), t("x", [{ type: "strikethrough" }]), t("y", [{ type: "highlight" }])),
      ),
    );
    expect(md).toBe(["## Goals", "", "**bold** *it* `a*b` [link](https://x.example)", "", "a\\_b \\[c\\]~~x~~==y=="].join("\n"));
  });

  it("writes nested lists, checkboxes and an ordered list start", () => {
    const item = (text: string, ...nested: object[]) => ({ type: "list_item", content: [p(t(text)), ...nested] });
    const md = prosemirrorToMarkdown(
      doc(
        { type: "bullet_list", content: [item("a", { type: "ordered_list", attrs: { order: 3 }, content: [item("three"), item("four")] }), item("b")] },
        { type: "checkbox_list", content: [{ type: "checkbox_item", attrs: { checked: true }, content: [p(t("done"))] }, { type: "checkbox_item", attrs: { checked: false }, content: [p(t("todo"))] }] },
      ),
    );
    expect(md).toBe(["- a", "  3. three", "  4. four", "- b", "", "- [x] done", "- [ ] todo"].join("\n"));
  });

  it("writes code, quotes, rules, notices, math and tables", () => {
    const cell = (text: string) => ({ type: "td", content: [p(t(text))] });
    const md = prosemirrorToMarkdown(
      doc(
        { type: "code_fence", attrs: { language: "ts" }, content: [t("const a = 1;\nconst b = `x`;")] },
        { type: "blockquote", content: [p(t("quoted")), p(t("more"))] },
        { type: "hr" },
        { type: "notice", attrs: { style: "warning" }, content: [p(t("careful"))] },
        { type: "math_block", content: [t("x^2")] },
        { type: "table", content: [{ type: "tr", content: [cell("h1"), cell("h|2")] }, { type: "tr", content: [cell("a")] }] },
      ),
    );
    expect(md).toBe(
      ["```ts", "const a = 1;", "const b = `x`;", "```", "", "> quoted", ">", "> more", "", "---", "", ":::warning", "careful", ":::", "", "$$", "x^2", "$$", "", "| h1 | h\\|2 |", "| --- | --- |", "| a |  |"].join("\n"),
    );
  });

  it("writes images, mentions, emoji, hard breaks and attachments", () => {
    const md = prosemirrorToMarkdown(
      doc(
        p({ type: "image", attrs: { src: "/api/attachments.redirect?id=x", alt: "chart" } }),
        p({ type: "mention", attrs: { type: "user", label: "Alice", modelId: "u-1" } }, t(" hi "), { type: "emoji", attrs: { "data-name": "wave" } }, { type: "br" }, t("next")),
        { type: "attachment", attrs: { href: "/api/attachments.redirect?id=y", title: "report.pdf" } },
      ),
    );
    expect(md).toBe(["![chart](/api/attachments.redirect?id=x)", "", "@[Alice](mention://user/u-1) hi :wave:\\", "next", "", "[report.pdf](/api/attachments.redirect?id=y)"].join("\n"));
  });

  it("uses a longer fence for code that contains a fence", () => {
    expect(prosemirrorToMarkdown(doc({ type: "code_block", content: [t("```\nx\n```")] }))).toBe("````\n```\nx\n```\n````");
  });

  it("reads unknown nodes through their content", () => {
    expect(prosemirrorToMarkdown(doc({ type: "toggle_block", content: [p(t("inside"))] }))).toBe("inside");
  });
});
