import { z } from "zod";
import { shortId } from "../outline/workspace.js";
import { displayTitle, plural } from "./format.js";
import { guarded, ok, ToolInputError } from "./result.js";
import type { ToolContext, ToolRegistrar } from "./types.js";
import { UPLOAD_TICKET_HEADER } from "../uploads.js";

/** Upper limit for a file that is given as base64 in the tool call. */
export const MAX_DATA_BYTES = 10 * 1024 * 1024;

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
  name: z
    .string()
    .optional()
    .describe('The file name with extension, for example "chart.png". For a file on your disk, give name without url and data: the result is a curl command that uploads the file.'),
  url: z.string().optional().describe("Upload the file at this public http(s) URL. Outline downloads it. Do not give name."),
  data: z.string().optional().describe(`The file content as base64, at most ${MAX_DATA_BYTES / 1024 / 1024} MB. Needs name. Only for a small file: for a file on your disk, give name alone.`),
  content_type: z.string().optional().describe("With name: the MIME type. Default: from the extension of name."),
});

type Input = z.infer<typeof inputSchema>;

export interface UploadedAttachment {
  id: string;
  name: string;
  size: number;
  contentType: string;
}

/**
 * The text that tells the caller that the file is stored, and how to show it in the document.
 *
 * Outline shows a link to a stored file by the last word of the link text: a size in bytes makes a download
 * link, and WIDTHxHEIGHT makes a video player. An image has its own syntax.
 */
export function uploadedMessage(attachment: UploadedAttachment, documentLabel: string): string {
  const url = `/api/attachments.redirect?id=${attachment.id}`;
  // A bracket or a line break in the name would end the link text early. The stored name does not change.
  const label = attachment.name.replace(/\[/g, "(").replace(/\]/g, ")").replace(/\s+/g, " ").trim();
  const uploaded = `Uploaded "${attachment.name}" (${plural(attachment.size, "byte")}) to ${documentLabel}. It is not in the text yet:`;
  const download = `[${label} ${attachment.size}](${url})`;
  if (attachment.contentType.startsWith("video/")) {
    return [
      `${uploaded} add one of these two lines with edit_document.`,
      "A video player. Replace WIDTHxHEIGHT with the display size in pixels that you choose, for example 640x360, and keep the proportions of the video:",
      `[${label} WIDTHxHEIGHT](${url})`,
      "A download link:",
      download,
    ].join("\n");
  }
  return [`${uploaded} add this markdown with edit_document:`, attachment.contentType.startsWith("image/") ? `![${label}](${url})` : download].join("\n");
}

/** A size limit for a message, in MB, or in KB when it is below 1 MB. */
export function sizeLimit(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${Math.floor(bytes / 1024 / 1024)} MB` : `${Math.floor(bytes / 1024)} KB`;
}

/** The MIME type of a file: the given one, or the one for the extension of the name. */
function typeOf(fileName: string, given: string | undefined): string {
  const extension = /\.([A-Za-z0-9]+)$/.exec(fileName)?.[1]?.toLowerCase() ?? "";
  return given?.trim() || TYPES[extension] || "application/octet-stream";
}

async function upload(input: Input, context: ToolContext): Promise<string> {
  const url = input.url?.trim();
  const data = input.data?.trim();
  const fileName = input.name?.trim();
  if (input.url !== undefined && input.data !== undefined) {
    throw new ToolInputError("Give url or data, not the two.");
  }
  // An empty value is an error, and does not select another mode.
  if (input.url !== undefined && !url) {
    throw new ToolInputError("url is empty.");
  }
  if (input.data !== undefined && !data) {
    throw new ToolInputError("data is empty.");
  }
  if (!url && !data && !fileName) {
    throw new ToolInputError("Give name (for a file on your disk), url, or data with name.");
  }
  // The type is sent as an HTTP header, and the result shows it.
  if (input.content_type !== undefined && !url && !/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(;[ -~]*)?$/.test(input.content_type.trim())) {
    throw new ToolInputError('content_type must be a MIME type, for example "video/mp4".');
  }
  if (url && (input.name !== undefined || input.content_type !== undefined)) {
    throw new ToolInputError("name and content_type do not apply to url. Outline takes them from the URL.");
  }
  // The result of the ticket mode shows the name next to a shell command, so it must be one plain line.
  if (!url && !data && /[\u0000-\u001f\u007f/\\]/.test(fileName!)) {
    throw new ToolInputError(`name "${fileName!.replace(/[\u0000-\u001f\u007f]/g, " ")}" must be a file name without a path and without control characters.`);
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
  } else if (!data) {
    const contentType = typeOf(fileName!, input.content_type);
    const ticket = context.uploads.issue({ documentId: document.id, documentLabel: name, name: fileName!, contentType });
    if (!ticket) {
      throw new ToolInputError("There are too many upload tickets that are not used: yours, or those of all users together. Use yours, or wait until they expire.");
    }
    const minutes = Math.round(context.uploads.ttlMs / 60_000);
    return [
      `Nothing is uploaded yet. To upload "${fileName}" (${contentType}) to ${name}, run this command in a shell, with the path of the file on your disk:`,
      `curl -sS -T <path-of-the-file> -H "${UPLOAD_TICKET_HEADER}: ${ticket}" "${context.uploads.url}"`,
      `The command prints the markdown to add with edit_document. The ticket works one time, for ${plural(minutes, "minute")}, for a file of at most ${sizeLimit(context.uploads.maxBytes)}. For more than one file, run the commands one after the other, not at the same time.`,
    ].join("\n");
  } else {
    if (!fileName) {
      throw new ToolInputError('data needs name, the file name with extension (for example "chart.png").');
    }
    if (!/^[A-Za-z0-9+/=\s_-]+$/.test(data!)) {
      throw new ToolInputError("data is not base64. Give the file content encoded as base64, without a data: prefix.");
    }
    const bytes = Buffer.from(data!.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/"), "base64");
    if (bytes.length === 0) {
      throw new ToolInputError("data is empty.");
    }
    if (bytes.length > MAX_DATA_BYTES) {
      throw new ToolInputError(`The file has ${Math.ceil(bytes.length / 1024 / 1024)} MB; the limit for data is ${MAX_DATA_BYTES / 1024 / 1024} MB. For a larger file on your disk, give name without data.`);
    }
    const contentType = typeOf(fileName, input.content_type);
    attachment = await context.client.uploadAttachment({ name: fileName, contentType, bytes, documentId: document.id });
  }

  return uploadedMessage(attachment, name);
}

export const registerUploadAttachment: ToolRegistrar = (server, context) => {
  server.registerTool(
    "upload_attachment",
    {
      title: "Upload attachment",
      description:
        "Uploads a file (an image or any other file) to a document, and returns the markdown that shows it. Add that markdown with edit_document. For a file on your disk, give document and name: the result is a curl command that uploads it. A file at a public URL: give url. A small file as base64: give data and name.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema,
    },
    guarded(async (input: Input) => ok(await upload(input, context))),
  );
};
