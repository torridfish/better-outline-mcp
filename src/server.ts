import { McpServer } from "@modelcontextprotocol/server";
import { toolRegistrars } from "./tools/index.js";
import type { ToolContext } from "./tools/types.js";

export const SERVER_VERSION = "0.2.0";

export const instructions = `Tools for one Outline workspace (a wiki of markdown documents that are grouped in collections).

Ids: tool results show the id of a document or collection in [brackets], for example [MUGzqqut4E]. Give that id, or the document URL, to other tools. Titles and paths are not accepted as ids.

Typical sequence: search_documents or browse_collections to find a document, read_document to read it (use view "outline" first for a long document), then edit_document with the revision number that read_document returned.

Document content is markdown and must not start with a level 1 heading: the title is a separate field.

Files in a document: upload_attachment stores a file and returns its URL. The markdown decides how Outline shows the file. An image: ![caption](url), or ![caption](url " =640x360") to set the display size in pixels. A video player: [name 640x360](url), where the last word of the link text is the display size in pixels as WIDTHxHEIGHT. A download link: [name 12345](url), where the last word is the file size in bytes.`;

/** The instructions for one user: the fixed text, then the workspace guidance of the admins, as the built-in Outline MCP server does. */
export function instructionsFor(guidance: string | undefined): string {
  return guidance ? `${instructions}\n\nGuidance from the admins of this workspace:\n${guidance}` : instructions;
}

export function createMcpServer(context: ToolContext): McpServer {
  const server = new McpServer(
    { name: "better-outline", title: "Outline", version: SERVER_VERSION, websiteUrl: context.publicUrl },
    { capabilities: { tools: { listChanged: false } }, instructions: instructionsFor(context.user.guidance) },
  );
  for (const register of toolRegistrars) {
    register(server, context);
  }
  return server;
}
