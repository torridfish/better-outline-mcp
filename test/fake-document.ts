import type { OutlineDocument } from "../src/outline/types.js";
import { document } from "./fixtures.js";
import { jsonResponse, type Route } from "./helpers.js";

/**
 * A fake Outline document that implements the parts of documents.update that the tools use:
 * lastRevision, title, and the edit modes replace, append, prepend and patch (first occurrence).
 */
export class FakeDocument {
  doc: OutlineDocument;
  updates: Array<Record<string, any>> = [];
  /** Called before each update; return a Response to fail it. */
  failOn?: (body: Record<string, any>, index: number) => Response | undefined;
  /** Changes the saved text, as Outline's serializer can. */
  normalize: (text: string) => string = (text) => text;

  constructor(text: string, overrides: Partial<OutlineDocument> = {}) {
    this.doc = document({ text, revision: 10, ...overrides });
  }

  routes(): Record<string, Route> {
    return {
      "/api/documents.info": () => this.doc,
      "/api/documents.update": (body: Record<string, any>) => {
        const failure = this.failOn?.(body, this.updates.length);
        this.updates.push(body);
        if (failure) {
          return failure;
        }
        if (body.lastRevision !== undefined && body.lastRevision !== this.doc.revision) {
          return jsonResponse(409, { error: "conflict", message: "The document was changed" });
        }
        let text = this.doc.text ?? "";
        if (body.text !== undefined) {
          switch (body.editMode ?? "replace") {
            case "patch": {
              const index = text.indexOf(body.findText);
              if (index < 0) {
                return jsonResponse(400, { error: "validation_error", message: "The specified text was not found in the document" });
              }
              text = text.slice(0, index) + body.text + text.slice(index + body.findText.length);
              break;
            }
            // Like Outline: text that does not start (append) or end (prepend) with a newline joins the paragraph next to it.
            case "append":
              text = /^\s*\n/.test(body.text) ? `${text.replace(/\s+$/, "")}\n\n${body.text.trim()}` : `${text}${body.text}`;
              break;
            case "prepend":
              text = /\n\s*$/.test(body.text) ? `${body.text.replace(/\s+$/, "")}\n\n${text}` : `${body.text}${text}`;
              break;
            default:
              text = body.text;
          }
          text = this.normalize(text);
        }
        this.doc = { ...this.doc, text, title: body.title ?? this.doc.title, revision: this.doc.revision + 1 };
        return this.doc;
      },
    };
  }
}
