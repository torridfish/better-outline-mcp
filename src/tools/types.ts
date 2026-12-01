import type { McpServer } from "@modelcontextprotocol/server";
import type { AuthUser } from "../auth.js";
import type { OutlineClient } from "../outline/client.js";
import type { Workspace } from "../outline/workspace.js";

/** What every tool can use. Built once per MCP request, for one user. */
export interface ToolContext {
  client: OutlineClient;
  /** Collection and tree lookups, remembered for the time of this request. */
  workspace: Workspace;
  user: AuthUser;
  /** Public origin of the Outline instance, without a trailing slash. */
  publicUrl: string;
  /** Issues upload tickets for this user, and says where to send a file with one. */
  uploads: UploadIssuer;
}

export interface UploadIssuer {
  /** The URL that accepts a file with a ticket. */
  url: string;
  /** Largest file that the URL accepts, in bytes. */
  maxBytes: number;
  /** How long a ticket is valid, in milliseconds. */
  ttlMs: number;
  /** @returns a ticket for one file of one document, or undefined when the user, or all users together, have too many valid tickets. */
  issue: (target: { documentId: string; documentLabel: string; name: string; contentType: string }) => string | undefined;
}

export type ToolRegistrar = (server: McpServer, context: ToolContext) => void;
