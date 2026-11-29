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
    expect(md).toBe(["## Goals", "", "**bold** *it* `a*b` [link](https://x.example)", "", "a_b [c]~~x~~==y=="].join("\n"));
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
    expect(md).toBe(["![chart](/api/attachments.redirect?id=x)", "", "@[Alice](mention://user/u-1) hi :wave:\\", "next", "", "[report.pdf 0](/api/attachments.redirect?id=y)"].join("\n"));
  });

  it("uses a longer fence for code that contains a fence", () => {
    expect(prosemirrorToMarkdown(doc({ type: "code_block", content: [t("```\nx\n```")] }))).toBe("````\n```\nx\n```\n````");
  });

  it("reads unknown nodes through their content", () => {
    expect(prosemirrorToMarkdown(doc({ type: "unknown_block", content: [p(t("inside"))] }))).toBe("inside");
  });

  it("writes placeholder and underline marks, and keeps spaces outside marks", () => {
    const md = prosemirrorToMarkdown(doc(p(t("Project Name", [{ type: "placeholder" }]), t(" "), t("under", [{ type: "underline" }]), t(" "), t("bold ", [{ type: "strong" }]), t("next"))));
    expect(md).toBe("!!Project Name!! __under__ **bold** next");
  });

  it("escapes like Outline: formatting characters, brackets only on a line with a link, and block marks at the line start", () => {
    expect(prosemirrorToMarkdown(doc(p(t("a*b `c` ~d~ \\ [Owner] service_name"))))).toBe("a\\*b \\`c\\` \\~d\\~ \\\\ [Owner] service_name");
    expect(prosemirrorToMarkdown(doc(p(t("[x] "), t("link", [{ type: "link", attrs: { href: "/doc/a" } }]))))).toBe("\\[x\\] [link](/doc/a)".replace("\\]", "]"));
    expect(prosemirrorToMarkdown(doc(p(t("# not a heading")), p(t("1. not a list")), p(t("- not a bullet"))))).toBe("\\# not a heading\n\n1\\. not a list\n\n\\- not a bullet");
  });

  it("keeps inline math raw", () => {
    expect(prosemirrorToMarkdown(doc(p(t("see "), { type: "math_inline", content: [t("x_1 + \\alpha + a*b")] })))).toBe("see $x_1 + \\alpha + a*b$");
  });

  it("indents checkbox lists by two spaces and keeps paragraphs of an item apart", () => {
    const md = prosemirrorToMarkdown(
      doc({
        type: "checkbox_list",
        content: [
          {
            type: "checkbox_item",
            attrs: { checked: false },
            content: [p(t("Parent")), p(t("Second para")), { type: "checkbox_list", content: [{ type: "checkbox_item", attrs: { checked: true }, content: [p(t("Child"))] }] }],
          },
        ],
      }),
    );
    expect(md).toBe(["- [ ] Parent", "", "  Second para", "  - [x] Child"].join("\n"));
  });

  it("writes mentions in Outline's forms", () => {
    const m = (attrs: object) => ({ type: "mention", attrs });
    const md = prosemirrorToMarkdown(
      doc(
        p(m({ type: "date", label: "", modelId: "2026-12-01" })),
        p(m({ type: "document", label: "Spec", modelId: "d1", anchorId: "h-x" }), t(" "), m({ type: "collection", label: "Eng", modelId: "c1", display: "card" })),
        p(m({ type: "issue", label: "Bug", href: "https://github.com/o/r/issues/1" })),
      ),
    );
    expect(md).toBe(["@[2026-12-01](mention://date/2026-12-01)", "", '@[Spec](/doc/d1#h-x) @[Eng](/collection/c1 "card")', "", "@[Bug](https://github.com/o/r/issues/1)"].join("\n"));
  });

  it("writes table alignment and breaks inside cells", () => {
    const cell = (content: object[], attrs = {}) => ({ type: "th", attrs, content });
    const md = prosemirrorToMarkdown(
      doc({
        type: "table",
        content: [
          { type: "tr", content: [cell([p(t("L"))], { alignment: "left" }), cell([p(t("C"))], { alignment: "center" }), cell([p(t("R"))], { alignment: "right" })] },
          { type: "tr", content: [cell([p(t("a"), { type: "br" }, t("b"))]), cell([p(t("x")), p(t("y"))]), cell([p(t("z"))])] },
        ],
      }),
    );
    expect(md).toBe(["| L | C | R |", "| :--- | :---: | ---: |", "| a<br>b | x<br>y | z |"].join("\n"));
  });

  it("writes toggles, videos, attachments with size, image titles and sizes", () => {
    const md = prosemirrorToMarkdown(
      doc(
        { type: "container_toggle", content: [p(t("Summary")), p(t("Body"))] },
        { type: "video", attrs: { src: "/v.mp4", title: "Demo", width: 640, height: 360 } },
        { type: "attachment", attrs: { href: "/a", title: "Q4 report.pdf", size: 1024 } },
        p({ type: "image", attrs: { src: "/i.png", alt: "a]b", title: "Chart", width: 100, height: 50 } }),
      ),
    );
    expect(md).toBe(["+++", "Summary", "", "Body", "+++", "", "[Demo 640x360](/v.mp4)", "", "[Q4 report.pdf 1024](/a)", "", '![a\\]b](/i.png "Chart =100x50")'].join("\n"));
  });

  it("joins one link over nodes with different marks, and keeps its title", () => {
    const link = { type: "link", attrs: { href: "/doc/x", title: "Docs" } };
    expect(prosemirrorToMarkdown(doc(p(t("see ", [link]), t("docs", [link, { type: "strong" }]))))).toBe('[see **docs**](/doc/x "Docs")');
  });

  it("uses code fences longer than any backtick run", () => {
    expect(prosemirrorToMarkdown(doc(p(t("a``b", [{ type: "code_inline" }]))))).toBe("``` a``b ```");
    expect(prosemirrorToMarkdown(doc(p(t("`x`", [{ type: "code_inline" }]))))).toBe("`` `x` ``");
    expect(prosemirrorToMarkdown(doc({ type: "code_block", content: [t("````\nx")] }))).toBe("`````\n````\nx\n`````");
  });

  it("drops a break at the end of a paragraph, and writes ordered letter lists and a page break", () => {
    const item = (text: string) => ({ type: "list_item", content: [p(t(text))] });
    const md = prosemirrorToMarkdown(doc(p(t("end"), { type: "br" }), { type: "ordered_list", attrs: { listStyle: "lower-alpha" }, content: [item("one"), item("two")] }, { type: "hr", attrs: { markup: "***" } }));
    expect(md).toBe(["end", "", "a. one", "b. two", "", "***"].join("\n"));
  });
});
