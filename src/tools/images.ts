import { isUuid } from "../outline/ids.js";
import { UnsupportedTypeError } from "../outline/client.js";
import { codeLines, splitLines } from "../outline/markdown.js";
import { truncate } from "./format.js";
import type { ToolContext } from "./types.js";

export interface ImageRef {
  /** Attachment UUID, lower case. */
  id: string;
  /** 1-based line number in the document. */
  line: number;
  alt: string;
}

export interface LoadedImage extends ImageRef {
  /** base64 */
  data: string;
  mimeType: string;
}

export const MAX_IMAGES = 5;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** Markdown images on one line: ![alt](target "title"). The alt text can contain escaped brackets. */
const IMAGE = /!\[((?:\\.|[^\]\\\n])*)\]\(\s*<?([^\s)>]+)>?(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
/** Inline code spans on one line. Images inside them are examples, not images. */
const CODE_SPAN = /(`+)(?:(?!\1).)+?\1/g;

/**
 * Finds the images of markdown text that are stored in Outline (`/api/attachments.redirect?id=<uuid>`),
 * in order and without repeats. Images in code are ignored.
 * This server does not fetch other image URLs that a document names: they are only counted.
 *
 * @param firstLine the document line number of the first line of `markdown`.
 * @param inCodeLines for each line of `markdown`, whether it is in a code block. Give it when `markdown`
 *   is a part of a document, because a part can start inside a code block. Default: computed from `markdown`.
 */
export function findImages(markdown: string, publicUrl: string, firstLine = 1, inCodeLines?: boolean[]): { images: ImageRef[]; others: number } {
  const lines = splitLines(markdown);
  const inCode = inCodeLines ?? codeLines(lines);
  const images: ImageRef[] = [];
  let others = 0;
  lines.forEach((raw, index) => {
    if (inCode[index]) {
      return;
    }
    const line = raw.replace(CODE_SPAN, (span) => " ".repeat(span.length));
    for (const match of line.matchAll(IMAGE)) {
      let url: URL;
      try {
        url = new URL(match[2]!, publicUrl);
      } catch {
        others += 1;
        continue;
      }
      const id = url.searchParams.get("id");
      if (url.origin === publicUrl && url.pathname === "/api/attachments.redirect" && id && isUuid(id)) {
        if (!images.some((image) => image.id === id.toLowerCase())) {
          images.push({ id: id.toLowerCase(), line: firstLine + index, alt: match[1]!.replace(/\\(.)/g, "$1").trim() });
        }
      } else {
        others += 1;
      }
    }
  });
  return { images, others };
}

/** "line 12, "a cat"" */
export function imageLabel(image: ImageRef): string {
  return `line ${image.line}${image.alt ? `, "${truncate(image.alt.replace(/\s+/g, " "), 80)}"` : ""}`;
}

/**
 * Loads the images of a piece of markdown from Outline.
 * A failure for one image becomes a note and does not fail the others.
 */
export async function loadImages(markdown: string, firstLine: number, context: ToolContext, inCodeLines?: boolean[]): Promise<{ images: LoadedImage[]; notes: string[] }> {
  const { images: found, others } = findImages(markdown, context.publicUrl, firstLine, inCodeLines);
  const notes: string[] = [];
  if (others > 0) {
    notes.push(`${others} image${others === 1 ? " is" : "s are"} not stored in Outline and ${others === 1 ? "is" : "are"} not returned.`);
  }
  if (found.length > MAX_IMAGES) {
    notes.push(`These lines have ${found.length} images. Only the first ${MAX_IMAGES} are returned: read fewer lines to get the others.`);
  }
  const results = await Promise.all(
    found.slice(0, MAX_IMAGES).map(async (image): Promise<LoadedImage | string> => {
      try {
        const file = await context.client.download(image.id, MAX_IMAGE_BYTES, IMAGE_TYPES);
        // Convert at once, so that the raw bytes can be released before the next image.
        return { ...image, data: Buffer.from(file.bytes).toString("base64"), mimeType: file.mimeType };
      } catch (error) {
        if (error instanceof UnsupportedTypeError) {
          return `The image at ${imageLabel(image)} has the type ${error.mimeType}, which cannot be returned.`;
        }
        return `The image at ${imageLabel(image)} could not be loaded: ${error instanceof Error ? error.message : String(error)}`;
      }
    }),
  );
  const images: LoadedImage[] = [];
  for (const result of results) {
    if (typeof result === "string") {
      notes.push(result);
    } else {
      images.push(result);
    }
  }
  return { images, notes };
}
