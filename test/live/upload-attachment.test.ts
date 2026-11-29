import { describe, expect, it } from "vitest";
import { liveEnabled } from "./env.js";
import { api, createTestDocument } from "./outline-api.js";
import { liveTool } from "./tool.js";

// A 1x1 transparent PNG.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

// Writes: creates a test document in the personal collection, uploads a file to it, and moves it to the trash.
describe.skipIf(!liveEnabled)("upload_attachment against a real Outline", () => {
  it("uploads an image, adds it with edit_document, and read_document returns it as an image", async () => {
    const doc = await createTestDocument("upload", "Before the image.");
    try {
      const uploaded = await liveTool("upload_attachment", { document: doc.urlId, data: PNG, name: "pixel.png" });
      expect(uploaded.isError, uploaded.text).toBe(false);
      const markdown = uploaded.text.split("\n").at(-1)!;
      expect(markdown).toMatch(/^!\[pixel\.png\]\(\/api\/attachments\.redirect\?id=[0-9a-f-]{36}\)$/);

      const revision = (await api<{ revision: number }>("documents.info", { id: doc.id })).revision;
      const edited = await liveTool("edit_document", { document: doc.urlId, expected_revision: revision, append: markdown });
      expect(edited.isError, edited.text).toBe(false);

      const read = await liveTool("read_document", { document: doc.urlId, include_images: true });
      const images = read.content.filter((block) => block.type === "image");
      expect(images).toHaveLength(1);
      expect(images[0]!.mimeType).toBe("image/png");
    } finally {
      await doc.trash();
    }
  });

  it("reports a URL that Outline cannot download as an error", async () => {
    const doc = await createTestDocument("upload 404", "No file.");
    try {
      const uploaded = await liveTool("upload_attachment", { document: doc.urlId, url: "https://example.com/better-outline-mcp-missing-file.pdf" });
      expect(uploaded.isError, uploaded.text).toBe(true);
      expect(uploaded.text).toContain("could not download it");
    } finally {
      await doc.trash();
    }
  });
});
