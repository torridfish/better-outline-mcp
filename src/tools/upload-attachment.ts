import { z } from "zod";
import { shortId } from "../outline/workspace.js";
import { displayTitle, plural } from "./format.js";
import { guarded, ok, ToolInputError } from "./result.js";
import type { ToolContext, ToolRegistrar } from "./types.js";

/** Upper limit for a file that is given as base64 in the tool call. */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

const TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  zip: "application/zip",
  mp4: "video/mp4",
};

const inputSchema = z.object({
  document: z.string().describe("The document that the file belongs to: its id in [brackets] or its URL. The result is markdown to put into it with edit_document."),
  url: z.string().optional().describe("Upload the file at this public http(s) URL. Outline downloads it. Use instead of data."),
  data: z.string().optional().describe(`The file content as base64, at most ${MAX_UPLOAD_BYTES / 1024 / 1024} MB. Needs name. Use instead of url.`),
  name: z.string().optional().describe('For data: the file name with extension, for example "chart.png".'),
  content_type: z.string().optional().describe("For data: the MIME type. Default: from the extension of name."),
});

type Input = z.infer<typeof inputSchema>;

interface UploadedAttachment {
  id: string;
  name: string;
  size: number;
  contentType: string;
}

function markdownFor(attachment: UploadedAttachment): string {
  const url = `/api/attachments.redirect?id=${attachment.id}`;
  // A bracket or a line break in the name would end the link text early. The stored name does not change.
  const label = attachment.name.replace(/\[/g, "(").replace(/\]/g, ")").replace(/\s+/g, " ").trim();
  return attachment.contentType.startsWith("image/") ? `![${label}](${url})` : `[${label} ${attachment.size}](${url})`;
}

async function upload(input: Input, context: ToolContext): Promise<string> {
  const url = input.url?.trim();
  const data = input.data?.trim();
  if (!!url === !!data) {
    throw new ToolInputError("Give url or data, one of them.");
  }
  if (url && (input.name !== undefined || input.content_type !== undefined)) {
    throw new ToolInputError("name and content_type apply to data only. Outline takes them from the URL.");
  }
  if (url && !/^https?:\/\//i.test(url)) {
    throw new ToolInputError(`url "${url}" is not an http or https URL.`);
  }
  const document = await context.workspace.resolveDocument(input.document);
  const name = `[${shortId(document)}] ${displayTitle(document.title)}`;
  if (document.deletedAt || document.archivedAt) {
    throw new ToolInputError(`${name} is ${document.deletedAt ? "in the trash" : "archived"}. Restore it first.`);
  }

  let attachment: UploadedAttachment;
  if (url) {
    const created = (await context.client.post<UploadedAttachment>("attachments.createFromUrl", { url, documentId: document.id })).data;
    // Outline sends the size as a string, because the column is a BIGINT.
    attachment = { ...created, size: Number(created.size) };
    if (!(attachment.size > 0)) {
      // Outline answers with an empty attachment when it cannot download the URL.
      await context.client.post("attachments.delete", { id: attachment.id }).catch(() => undefined);
      throw new ToolInputError(`Outline got 0 bytes from "${url}": it could not download it, or the file is empty. Check that the URL is public and points at the file itself, not at a page. Or give the file as data.`);
    }
  } else {
    if (!input.name?.trim()) {
      throw new ToolInputError('data needs name, the file name with extension (for example "chart.png").');
    }
    const fileName = input.name.trim();
    if (!/^[A-Za-z0-9+/=\s_-]+$/.test(data!)) {
      throw new ToolInputError("data is not base64. Give the file content encoded as base64, without a data: prefix.");
    }
    const bytes = Buffer.from(data!.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/"), "base64");
    if (bytes.length === 0) {
      throw new ToolInputError("data is empty.");
    }
    if (bytes.length > MAX_UPLOAD_BYTES) {
      throw new ToolInputError(`The file has ${Math.ceil(bytes.length / 1024 / 1024)} MB; the limit for data is ${MAX_UPLOAD_BYTES / 1024 / 1024} MB. Use url for a larger file.`);
    }
    const extension = /\.([A-Za-z0-9]+)$/.exec(fileName)?.[1]?.toLowerCase() ?? "";
    const contentType = input.content_type?.trim() || TYPES[extension] || "application/octet-stream";
    attachment = await context.client.uploadAttachment({ name: fileName, contentType, bytes, documentId: document.id });
  }

  return [
    `Uploaded "${attachment.name}" (${plural(attachment.size, "byte")}) to ${name}. It is not in the text yet: add this markdown with edit_document:`,
    markdownFor(attachment),
  ].join("\n");
}

export const registerUploadAttachment: ToolRegistrar = (server, context) => {
  server.registerTool(
    "upload_attachment",
    {
      title: "Upload attachment",
      description:
        "Uploads a file (an image or any other file) from a URL or from base64 data, and returns the markdown that shows it in a document. Add that markdown with edit_document.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema,
    },
    guarded(async (input: Input) => ok(await upload(input, context))),
  );
};
