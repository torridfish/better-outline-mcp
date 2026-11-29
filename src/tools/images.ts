import { isUuid } from "../outline/ids.js";
import type { ToolContext } from "./types.js";

export interface LoadedImage {
  /** base64 */
  data: string;
  mimeType: string;
}

export const MAX_IMAGES = 5;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** Markdown images: ![alt](target "title"). The target is the first run of characters without a space or ")". */
const IMAGE = /!\[[^\]]*\]\(\s*<?([^\s)>]+)>?[^)]*\)/g;

/**
 * Finds the attachment ids of the images in markdown text, in order and without repeats.
 * Only images that are stored in Outline (`/api/attachments.redirect?id=<uuid>`) are returned:
 * this server does not fetch URLs of other hosts that a document names.
 */
export function attachmentIds(markdown: string, publicUrl: string): { ids: string[]; external: number } {
  const ids: string[] = [];
  let external = 0;
  for (const match of markdown.matchAll(IMAGE)) {
    let url: URL;
    try {
      url = new URL(match[1]!, publicUrl);
    } catch {
      continue;
    }
    const id = url.searchParams.get("id");
    if (url.origin === publicUrl && url.pathname === "/api/attachments.redirect" && id && isUuid(id)) {
      if (!ids.includes(id.toLowerCase())) {
        ids.push(id.toLowerCase());
      }
    } else {
      external += 1;
    }
  }
  return { ids, external };
}

/**
 * Loads the images of a piece of markdown from Outline.
 * A failure for one image becomes a note and does not fail the others.
 */
export async function loadImages(markdown: string, context: ToolContext): Promise<{ images: LoadedImage[]; notes: string[] }> {
  const { ids, external } = attachmentIds(markdown, context.publicUrl);
  const notes: string[] = [];
  if (external > 0) {
    notes.push(`${external} image${external === 1 ? " is" : "s are"} on another host and ${external === 1 ? "is" : "are"} not returned.`);
  }
  if (ids.length > MAX_IMAGES) {
    notes.push(`The lines have ${ids.length} images. Only the first ${MAX_IMAGES} are returned: read fewer lines to get the others.`);
  }
  const results = await Promise.all(
    ids.slice(0, MAX_IMAGES).map(async (id, index) => {
      try {
        return await context.client.download(id, MAX_IMAGE_BYTES);
      } catch (error) {
        return `Image ${index + 1} could not be loaded: ${error instanceof Error ? error.message : String(error)}`;
      }
    }),
  );
  const images: LoadedImage[] = [];
  results.forEach((result, index) => {
    if (typeof result === "string") {
      notes.push(result);
    } else if (!IMAGE_TYPES.has(result.mimeType)) {
      notes.push(`Image ${index + 1} has the type ${result.mimeType}, which cannot be returned.`);
    } else {
      images.push({ data: Buffer.from(result.bytes).toString("base64"), mimeType: result.mimeType });
    }
  });
  return { images, notes };
}
